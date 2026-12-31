import {
  EVERYONE_MEMBER_ID,
  canonicalJson,
  type MemberId,
  type RequestAction,
  type RequestResponse,
  type RequestView,
} from "@kitshn/core";
import type { Refusal } from "@kitshn/core";
import type { BrowserVerifier } from "../identity/enrollment.ts";
import type { Need } from "../identity/transport.ts";
import { issue } from "../identity/challenge.ts";
import { checkProof, prove, reusableProof, type Evidence } from "../identity/proof.ts";
import { type Ending, type Sessions, allow, Refused, steady } from "../identity/session.ts";
import { askedTooOften } from "../db/store.ts";
import { ASK_TTL_MS } from "../kernel/asks.ts";
import { reserveSignedCheck, validSignedCheck, verifySignedCheck } from "../plugins/signed-check.ts";
import type {
  Actor,
  Answer,
  Attempt,
  Change,
  FrozenAsk,
  Needs,
  Part,
  RequestAuthority,
  Review,
  Row,
  StartedBy,
  AskerPage,
} from "./authority.ts";
import { answerProofs, callerProof, consume, live, verification } from "./evidence.ts";
import { methods } from "./methods.ts";
import { Requests } from "./lifecycle.ts";
import { disownPast, keepPast, pastPage, shownNow, withoutLines, type PastPage } from "./past.ts";
import {
  index,
  reservations,
  type Call,
  type Identity,
  type Locator,
  type Operation,
  type Plan,
  type Source,
} from "./planning.ts";

export type Authenticated = {
  identity: Identity;
  login: { sessionRef: string; device: string } | null;
  /** The login that sent the call, also where the request does not count on it. The request only names it. */
  sentBy?: StartedBy | undefined;
};
export interface Kernel {
  /** Enforce the storage and rollout gate before reading private state. */
  enabled(): boolean;
  paused?(): boolean;
  browser?: BrowserVerifier;
  source(): Source;
  /** Reconstruct current verifier and workflow constraints independently of the responding device. */
  identity(locator: Locator): Identity | null;
  /** Null for observed drift, Pause, failed owner simulation or restrictions. Throw on transient failure. */
  operation(
    locator: Locator &
      Partial<Pick<Review, "started">> & {
        scope: ReturnType<typeof index>["scope"];
        needs?: Needs;
        /** Only to say who could read it: a Pause goes over, and what `past` writes stays. */
        paused?: boolean;
      },
  ): Operation | null;
  /** What whoever asks reads of a new request, if they have to do something for it too. After `reserve`. */
  asker?(): AskerPage;
  /** Persist redacted operation references needed by the two lookups above. */
  reserve(locator: Locator): undefined;
  commit(
    ask: Pick<FrozenAsk, "id" | "completion" | "op" | "target" | "scopeDigest">,
  ): "committed" | "confirmed";
  /** `ready`: everybody approved, and the call may come. */
  /** The closed requests that something still runs on. */
  kept?(): readonly string[];
  /** What the page of a request shows beside the request itself. */
  past?(id: string): Pick<PastPage, "command" | "intent" | "ran" | "why" | "code" | "takenBackBy" | "job"> & {
    /** The Room of a new app. */
    readonly room?: string;
  };
  stage(
    change: Change & {
      ready: boolean;
      /** The request is over. */
      closed?: boolean;
      prompts: readonly { rowId: string; nonce: string; leaves: readonly string[] }[];
    },
  ): undefined;
}

function recipients(plan: Plan, review: Review, row: Row, action?: RequestAction) {
  const rule = plan.rows.get(row.id);
  if (rule?.kind === "verification") return [review.origin.caller];
  if (rule?.kind === "signed-check") return plan.providers(rule).map((p) => p.leaf);
  if (!rule) return [];
  const deniers = plan.decision.deniers.get(rule.memberId) ?? [];
  if (action === "deny") return deniers;
  const decision = plan.evaluate(reservations(plan, review), answerProofsForEligibility);
  if (decision.verdict === "refuse") return [];
  const approvers = decision.eligible.get(rule.memberId) ?? [];
  return action === "approve" ? approvers : [...new Set([...approvers, ...deniers])].sort();
}
// Only for potential candidates. Validate all real reservations with answerProofs before accepting.
const answerProofsForEligibility = () => true;
function challenge(review: Review, row: Row, plan: Plan) {
  const rule = plan.rows.get(row.id);
  steady(rule?.kind === "signed-check");
  return {
    audience: review.origin.installation,
    nonce: row.nonce,
    effectDigest: review.scopeDigest,
    row: rule,
    issuedAt: review.expiresAt - ASK_TTL_MS,
    expiresAt: review.expiresAt,
  };
}

const locate = ({ id, op, origin }: Review): Locator => ({ id, op, origin });

class Authority implements RequestAuthority {
  // A review object never survives a transition. Rebuild after any asynchronous verification.
  private sources = new WeakMap<Review["origin"], ReturnType<typeof index>>();
  private plans = new WeakMap<Review["origin"], Plan>();
  /** A kernel that gives the same source for many requests has it indexed once. */
  private indexed = new WeakMap<Source, ReturnType<typeof index>>();
  constructor(
    readonly s: Sessions,
    readonly kernel: Kernel,
  ) {}
  source(review?: Review) {
    const cached = review && this.sources.get(review.origin);
    if (cached) return cached;
    const source = this.kernel.source();
    const settings = source.settings;
    const known = this.indexed.get(source);
    const result =
      known ??
      index(
        {
          input: source.input,
          providers: (row, locator) => source.providers(row, locator),
          settings: {
            defaultAgeMs: settings.defaultAgeMs,
            methods: (leaf) =>
              settings.methods(leaf).filter((method) => {
                if (method.id === methods.access) return this.s.canPlanPasskey();
                if (method.id === methods.browser) return !!this.kernel.browser;
                return method.id === methods.native;
              }),
          },
        },
        this.s.auth.trustVersion(),
      );
    this.indexed.set(source, result);
    if (review) this.sources.set(review.origin, result);
    return result;
  }
  origin(review: Review) {
    const identity = this.kernel.identity(locate(review));
    if (!identity || identity.memberId !== review.origin.caller) return false;
    const source = this.source(review);
    if (!source.actor(identity.memberId)) return false;
    const { argsHash, reference } = review.origin;
    return (
      canonicalJson(
        source.origin(identity, this.s.auth.installation, {
          argsHash,
          op: review.op,
          ...(reference.kind === "command" ? { command: reference } : {}),
        }),
      ) === canonicalJson(review.origin)
    );
  }
  private replan(review: Review) {
    const locator = locate(review);
    const source = this.source(review);
    const { started, rows, now, paths } = review;
    const operation = this.kernel.operation({
      ...locator,
      scope: source.scope,
      started,
      paused: this.moving,
    });
    const answered = new Set(rows.flatMap(({ answer }) => (answer ? [answer.leaf as MemberId] : [])));
    return operation && source.plan(locator, operation, now, paths, started ? answered : undefined);
  }
  paused = () => this.kernel.paused?.() === true;
  digest(review: Review) {
    const plan = this.replan(review);
    steady(plan?.decision);
    return plan.ask.scopeDigest;
  }
  current(review: Review) {
    const plan = this.replan(review);
    if (
      !plan?.decision ||
      plan.ask.scopeDigest !== review.scopeDigest ||
      plan.ask.text !== review.text ||
      plan.ask.target !== review.target ||
      plan.ask.completion !== review.completion ||
      canonicalJson(plan.ask.effects) !== canonicalJson(review.effects) ||
      plan.requirements.length !== review.rows.length ||
      !review.rows.every(
        (row) =>
          plan.rows.get(row.id)?.kind === row.kind &&
          plan.requirements.find((r) => r.id === row.id)?.label === row.label,
      )
    )
      return false;
    this.plans.set(review.origin, plan);
    return true;
  }
  part(review: Review, needs: Needs, noted: Part | undefined) {
    const locator = locate(review);
    const source = this.source(review);
    const operation = this.kernel.operation({ ...locator, scope: source.scope, started: true, needs });
    if (!operation) return null;
    // Whoever set it up holds all of it alone, so no share of this request can take it away (`Named.covers`).
    if (needs.length === 0) return { digest: "alone", paths: [] };
    // Only who answered a question of this part. Another approver of the same request says nothing about it.
    const answered = (rows: readonly string[]) =>
      new Set(
        review.rows.flatMap(({ id, answer }) =>
          answer && rows.includes(id) ? [answer.leaf as MemberId] : [],
        ),
      );
    // The page was one for everybody. Only the shares of this part, and the people who answered for them, count.
    const { readers: _all, lent: _lent, ...own } = operation;
    // One share for each need, in the same order.
    const all = own.spec.requirements.map((need) => canonicalJson(need));
    const paths = noted?.paths ?? needs.map((need) => review.paths[all.indexOf(canonicalJson(need))]!);
    const plan = source.plan(
      locator,
      { ...own, spec: { ...own.spec, requirements: needs } },
      review.now,
      paths,
      answered,
    );
    if (!plan?.decision) return null;
    const yes = reservations(plan, review);
    // Somebody who said yes left kitshn since.
    if ([...yes.values()].some((leaf) => !plan.actor(leaf))) return null;
    if (plan.evaluate(yes, answerProofsForEligibility).verdict === "refuse") return null;
    return { digest: plan.ask.scopeDigest, paths: plan.ask.paths };
  }
  plan(review: Review) {
    if (!this.plans.has(review.origin)) steady(this.current(review));
    return this.plans.get(review.origin)!;
  }
  session(review: Review, ref: string) {
    return live(this.s, ref, review.origin.caller) ? ("live" as const) : ("ended" as const);
  }
  feasible(review: Review) {
    const plan = this.plan(review);
    // Requests also previews a synthetic reservation before it has collected answer proof.
    return plan.evaluate(reservations(plan, review), answerProofsForEligibility).verdict !== "refuse";
  }
  takenBack({ leaf, holder, at, action }: Answer) {
    // A yes from before kitshn kept its moment stands. Its request ends within a day.
    if (action !== "approve" || at === undefined) return false;
    return holder !== undefined && holder === this.s.holder(leaf) && !this.s.standsSince(leaf, at);
  }
  valid(review: Review, row: Row, answer: Answer) {
    let waits = false;
    const valid = this.holds(review, row, answer, () => (waits = true));
    return valid && waits ? "waits" : valid;
  }
  private holds(review: Review, row: Row, answer: Answer, away: () => void) {
    const plan = this.plan(review);
    if (plan.actor(answer.leaf as MemberId)?.principal !== answer.principal) return false;
    const rule = plan.rows.get(row.id);
    if (rule?.kind === "verification")
      return answer.action === "verify" && !!callerProof(this.s, plan, review, row, answer, away);
    if (rule?.kind === "signed-check")
      return (
        answer.action === "attest" &&
        !!answer.evidenceRef &&
        plan
          .providers(rule)
          .some(
            (provider) =>
              provider.leaf === answer.leaf &&
              validSignedCheck(
                this.s.sql,
                answer.evidenceRef!,
                provider,
                challenge(review, row, plan),
                review.now,
              ),
          )
      );
    if (!rule || (answer.action !== "approve" && answer.action !== "deny")) return false;
    if (answer.action === "deny") {
      // Refresh has checked every reservation. Check the denial with only this row's proof.
      const proofs = answerProofs(this.s, plan, { ...review, rows: [{ ...row, answer }] }, undefined, away);
      return plan.canDeny(rule.memberId, answer.leaf as MemberId, proofs.verified);
    }
    const proposed = { ...review, rows: review.rows.map((r) => (r.id === row.id ? { ...r, answer } : r)) };
    return (
      plan.evaluate(
        reservations(plan, proposed),
        answerProofs(this.s, plan, proposed, undefined, away).verified,
      ).verdict !== "refuse"
    );
  }
  asked(review: Review, actor: Actor) {
    const { caller, argsHash, identity } = review.origin;
    if (actor.leaf === EVERYONE_MEMBER_ID || actor.leaf !== caller) return false;
    // The next person with the same Member ID and address is somebody else.
    if (review.holder !== undefined && review.holder !== this.holder(caller)) return false;
    // `identity` holds the leaf and the email address or key behind it, and not the account that an owner groups it in.
    // A change of shares keeps no asker once something about it changed. Only a person asks for one.
    const asker = this.kernel.identity(locate(review)) ?? {
      memberId: actor.leaf as MemberId,
      plugin: null,
      preview: false,
    };
    const source = this.source(review);
    return (
      !!source.actor(asker.memberId) &&
      source.origin(asker, this.s.auth.installation, { op: review.op, argsHash }).identity === identity
    );
  }
  holder = (member: string) => this.s.holder(member);
  visible(review: Review, actor: Actor) {
    // Also after an owner grouped their sign-ins into another account, or the caller has nothing any more. Of an older
    // request nobody can say whether the caller is still the same person, so it has to hold as it was sent.
    if (this.asked(review, actor) && (review.holder !== undefined || this.origin(review))) return true;
    if (actor.leaf === EVERYONE_MEMBER_ID) return false;
    const holds = this.plans.has(review.origin) || this.origin(review);
    // Whoever answered may read the end of it, also after its effects changed what it was about, or after whoever asked
    // left. Of an older answer nobody can say whether they are still the same person.
    const answered = review.rows.flatMap(({ answer }) => (answer?.leaf === actor.leaf ? [answer] : []));
    if (answered.some(({ holder }) => (holder === undefined ? holds : holder === this.holder(actor.leaf))))
      return true;
    if (!holds) return false;
    if (!this.plans.has(review.origin) && !this.current(review)) return false;
    const plan = this.plan(review);
    return review.rows.some((row) => recipients(plan, review, row).some((leaf) => leaf === actor.leaf));
  }
  readers(review: Review) {
    const plan = this.plan(review);
    const rules = [...plan.rows.values()].flatMap((rule): readonly string[] =>
      rule.kind === "approval"
        ? [rule.memberId]
        : rule.kind === "signed-check"
          ? plan.providers(rule).map(({ leaf }) => leaf)
          : [],
    );
    return [review.origin.caller, ...rules];
  }
  eligible(review: Review, row: Row, actor: Actor, action: RequestAction) {
    return recipients(this.plan(review), review, row, action).some((leaf) => leaf === actor.leaf);
  }
  invalidate(review: Review, _attempt: Attempt) {
    this.clear(review.id + ":caller:");
    return undefined;
  }
  private clear(prefix: string) {
    for (const table of ["verification_challenges", "verification_proofs"]) {
      this.s.sql.exec(
        `DELETE FROM ${table} WHERE substr(attempt,1,?)=?${table === "verification_proofs" ? " AND reusable=0" : ""}`,
        prefix.length,
        prefix,
      );
    }
  }
  commit(review: Review) {
    const valid = review.rows.map((row) => row.answer && this.valid(review, row, row.answer));
    const waits = review.rows.filter((_, at) => valid[at] === "waits");
    // The verification of whoever asked is their own.
    const own = waits.every(({ kind }) => kind === "verification");
    allow(waits.length === 0, { reason: own ? "provider-unreachable" : "approval-waits" });
    steady(valid.every((each) => each === true));
    const ref = review.origin.reference;
    // Another path must never dispatch a command already reserved by this parent.
    if (ref.kind === "command")
      steady(!this.s.sql.exec("SELECT id FROM command_receipts WHERE scope=?", ref.scope).toArray().length);
    consume(this.s, this.plan(review), review);
    const { id, op, completion, target, scopeDigest } = review;
    return this.kernel.commit({ id, op, completion, target, scopeDigest });
  }
  kept = () => this.kernel.kept?.() ?? [];
  /** A sweep changes nothing of the map, so it reads that once for all of its requests. */
  private swept: { readonly now: number; readonly source: ReturnType<typeof index> } | undefined;
  /** `past` runs. */
  private moving = false;
  past(review: Review, state: RequestView["state"], closedAt: number) {
    this.moving = true;
    try {
      this.move(review, state, closedAt);
    } finally {
      this.moving = false;
    }
  }
  private move(review: Review, state: RequestView["state"], closedAt: number) {
    const { now } = review;
    if (this.swept?.now !== now) this.swept = { now, source: this.source() };
    const { source } = this.swept;
    this.sources.set(review.origin, source);
    const { op, target, text, startedBy, disowned, endedByPause, why, origin } = review;
    const { effects, decision } = shownNow(review);
    const { caller } = origin;
    const plan = this.origin(review) && this.current(review) ? this.plan(review) : null;
    const could = plan ? review.rows.flatMap((row): readonly string[] => recipients(plan, review, row)) : [];
    const answered = review.rows.flatMap(({ answer }) => (answer ? [answer.leaf] : []));
    // The page opens for nobody for whom it did not open until now.
    const took = [...new Set([caller, ...answered])].filter((member) => {
      const actor = source.actor(member as MemberId);
      return actor !== null && this.visible(review, actor);
    });
    const readers = [...new Set([...took, ...could])];
    const callerDecides =
      answered.includes(caller) || review.rows.some(({ kind }) => kind === "verification");
    /** Somebody reads the lines. The caller alone does not, unless they decided too. */
    const lines = callerDecides || readers.some((member) => member !== caller);
    const { room, ...beside } = this.kernel.past?.(review.id) ?? {};
    keepPast(
      this.s,
      { ...review, room },
      {
        op,
        target,
        text,
        effects: lines ? effects : [],
        caller,
        state,
        callerDecides,
        ...(review.asker && callerDecides ? { asker: shownNow({ rows: review.rows, ...review.asker }) } : {}),
        ...(decision ? { decision: lines ? decision : withoutLines(decision) } : {}),
        ...(startedBy ? { startedBy } : {}),
        ...(disowned ? { disowned } : {}),
        ...(endedByPause ? { endedByPause } : {}),
        ...(why ? { why } : {}),
        rows: review.rows.map(({ id, kind, label, answer }) => ({
          id,
          kind,
          label,
          answered: answer !== null,
          ...(answer?.without && { without: answer.without }),
        })),
        ...beside,
      },
      readers.map((member) => ({ member, took: took.includes(member) })),
      closedAt,
    );
  }
  stage(change: Change, review: Review, closed: boolean) {
    // An answer can remove other choices for the same principal. Reconcile the remaining
    // rows against their previous recipients without notifying unchanged subscriptions twice.
    const remaining =
      closed || !change.dismiss.some((id) => review.rows.some((r) => r.id === id && r.kind === "approval"))
        ? []
        : review.rows.filter((r) => r.kind === "approval" && !r.answer).map((r) => r.id);
    const prompts = [...new Set([...change.prompt, ...remaining])].map((rowId) => {
      const row = review.rows.find((r) => r.id === rowId)!;
      return { rowId, nonce: row.nonce, leaves: recipients(this.plan(review), review, row) };
    });
    if (closed) this.clear(review.id + ":answer:");
    const ready = !closed && review.rows.every((row) => row.answer !== null);
    steady(this.kernel.stage({ ...change, prompts, ready, closed }) === undefined);
    return undefined;
  }
}

type Method = "access" | { keyId: string };
type Submission =
  | Extract<Evidence, { method: "access" }>
  | Omit<Extract<Evidence, { method: "native" }>, "verifierSession">
  | Omit<Extract<Evidence, { method: "browser" }>, "verifierSession" | "adapter">;

/** What a page says of the login that sent the request, to a login of the same person. */
export function senderOf(s: Sessions, session: string, { login, since }: StartedBy) {
  const current = login === s.starter(session).login;
  return {
    since,
    current,
    shared: !current && s.shares(session, s.signIns(login)),
    ...(current || s.lives(login) ? {} : { ended: true as const }),
  };
}

/** Construct per authenticated kernel action. No wire or transport decoder accepts this context. */
export function requestAdapter(s: Sessions, kernel: Kernel, auth: Authenticated, still = false) {
  const authority = new Authority(s, kernel);
  const requests = new Requests(s.store, authority, still);
  const { identity, login } = auth;
  function context() {
    allow(kernel.enabled() === true, { reason: "switched-off" });
    const source = authority.source();
    const actor = source.actor(identity.memberId);
    allow(actor && (!login || live(s, login.sessionRef, actor.leaf)), { reason: "signed-out" });
    return { source, actor };
  }
  /** Throws why this person cannot give this answer now. */
  function inspect<T>(
    response: RequestResponse,
    visit: (review: Review, row: Row, plan: Plan, actor: Actor) => T,
  ): T {
    const { actor } = context();
    const result = requests.inspect(response, actor, s.now(), (review, row) =>
      visit(review, row, authority.plan(review), actor),
    );
    if ("refusal" in result) throw new Refused(result.refusal);
    return result.value;
  }
  /** For many requests in one look: what the page says of each login that sent some of them. */
  const logins = new Map<string, NonNullable<RequestView["login"]>>();
  const originOf = (call: Call) => authority.source().origin(identity, s.auth.installation, call);
  /** Whom a new request of this call would ask. It writes nothing. */
  function would(call: Call) {
    const { source } = context();
    const locator = { id: "", op: call.op, origin: originOf(call) };
    const operation = kernel.operation({ ...locator, scope: source.scope });
    const plan = operation && source.plan(locator, { ...operation, cannotVerify: !login }, s.now());
    steady(plan);
    return plan;
  }
  /** `repeats`: only for a request that is there already. */
  function start(call: Call, id?: string, repeats = false) {
    return s.store.transactionSync(() => {
      const { source, actor } = context();
      const now = s.now();
      let origin = source.origin(identity, s.auth.installation, call);
      const ref = origin.reference;
      if (ref.kind === "command") {
        const link = s.sql
          .exec<{ id: string }>("SELECT id FROM command_receipts WHERE scope=?", "ask:" + ref.scope)
          .toArray()[0];
        if (link) {
          steady(!id || id === link.id);
          id = link.id;
        } else
          steady(!s.sql.exec("SELECT id FROM command_receipts WHERE scope=?", ref.scope).toArray().length);
      }
      // Another ID of this caller can have made it: another page, or an earlier run of the CLI.
      const open = requests.pending(call.op, origin, now);
      if (open && (id === undefined || id === open.id)) ({ id, origin } = open);
      if (id === undefined) {
        id = crypto.randomUUID();
        const locator = { id, op: call.op, origin };
        const operation = kernel.operation({ ...locator, scope: source.scope });
        steady(operation);
        const plan = source.plan(locator, { ...operation, cannotVerify: !login }, now);
        steady(plan);
        if (!plan.decision) return { state: "refused", reason: plan.refused } as const;
        if (plan.decision.verdict === "run") return { state: "direct" } as const;
        if (repeats) return { state: "gone" } as const;
        // Only a login of a person can verify.
        if (!login && plan.requirements.some(({ kind }) => kind === "verification"))
          return { state: "refused", reason: "verification" } as const;
        const often = askedTooOften(s.sql, { caller: origin.caller, op: call.op, page: call.page }, now);
        if (often) {
          // The older deploy ends all the same, or people could approve it later.
          if (operation.replaces) requests.replace(operation.replaces, operation.target, actor.leaf, now);
          return { state: "often", refusal: often } as const;
        }
        if (ref.kind === "command")
          s.sql.exec(
            "INSERT INTO command_receipts(scope,id,op,binding,accepted_at,outcome,result) VALUES(?,?,?,?,?,'unknown',NULL)",
            "ask:" + ref.scope,
            id,
            call.op,
            ref.binding,
            now,
          );
        // A newer deploy of the same app ends the older request, or an old build could go live after a new one.
        if (operation.replaces) requests.replace(operation.replaces, operation.target, actor.leaf, now);
        steady(kernel.reserve(locator) === undefined);
        // The request is about what was reserved, which can say more than what decided whether to ask.
        const reserved = kernel.operation({ ...locator, scope: source.scope });
        const asked = reserved && source.plan(locator, { ...reserved, cannotVerify: !login }, now);
        steady(asked?.decision);
        const startedBy = login ? s.starter(login.sessionRef) : auth.sentBy;
        const { rows, eligible } = asked.decision;
        const decides =
          rows.some(({ kind }) => kind === "verification") ||
          [...eligible.values()].some((who) => who.includes(actor.leaf as MemberId));
        const asker = decides ? kernel.asker?.() : undefined;
        requests.create(
          {
            ...asked.ask,
            ...(asker ? { asker } : {}),
            ...(reserved?.spec.client ? { until: reserved.spec.client.expiresAt } : {}),
            ...(startedBy ? { startedBy } : {}),
            ...(call.page === undefined ? {} : { page: call.page }),
            expiresAt: now + ASK_TTL_MS,
          },
          asked.requirements,
          login,
          now,
        );
      }
      let answered = false;
      let result = requests.retry(id, origin, login, now, (review, rows) => {
        const plan = authority.plan(review);
        for (const row of rows) {
          const rule = plan.rows.get(row.id);
          steady(rule?.kind === "verification" && review.attempt);
          const proof = reusableProof(
            s,
            verification(plan, review, row, rule, actor.leaf, review.attempt.sessionRef),
          );
          if (!proof) continue;
          steady(
            requests.answer(
              { requestId: review.id, rowId: row.id, nonce: row.nonce, action: "verify" },
              actor,
              { evidenceRef: proof.id, validUntil: proof.expires },
              now,
            ) === true,
          );
          answered = true;
        }
      });
      if (answered) result = requests.retry(id, origin, login, now);
      return {
        id,
        ...result,
        /** Whether the request ID of this command finds the request. */
        named: ref.kind === "command" && canonicalJson(origin.reference) === canonicalJson(ref),
      };
    });
  }
  /** `planned`: only says what is missing. A proof that waits for a look at Cloudflare counts, and nothing is released. */
  function approval(
    action: RequestAction,
    review: Review,
    row: Row,
    plan: Plan,
    actor: Actor,
    planned = false,
  ) {
    steady(row.kind === "approval");
    const rule = plan.rows.get(row.id);
    steady(rule?.kind === "approval");
    let waits = false;
    const candidate = { row, leaf: actor.leaf, session: login?.sessionRef ?? null };
    const proofs = answerProofs(s, plan, review, candidate, () => (waits = true), planned);
    if (action === "deny")
      return { proofs, ready: plan.canDeny(rule.memberId, actor.leaf as MemberId, proofs.verified) };
    const answers = reservations(plan, review);
    answers.set(rule.memberId, actor.leaf as MemberId);
    const result = plan.evaluate(answers, proofs.verified);
    // The yes of somebody else waits for Cloudflare, so this one cannot be the last.
    allow(planned || !waits, { reason: "approval-waits" });
    return { proofs, ready: result.verdict !== "refuse" };
  }
  const missing = ({ proofs, ready }: ReturnType<typeof approval>, plan: Plan) =>
    ready
      ? []
      : [...proofs.missing].map(([id, rule]) => ({
          id,
          ...rule,
          maxAgeMs: rule.maxAgeMs ?? plan.settings.defaultAgeMs,
        }));
  function binding(response: RequestResponse, requirement?: string) {
    return inspect(response, (review, row, plan, actor) => {
      allow(login, { reason: "signed-out" });
      if (row.kind === "verification") {
        const rule = plan.rows.get(row.id);
        steady(rule?.kind === "verification" && review.attempt);
        return verification(plan, review, row, rule, actor.leaf, review.attempt.sessionRef);
      }
      const { proofs, ready } = approval(response.action, review, row, plan, actor);
      const rule = requirement && proofs.missing.get(requirement);
      allow(!ready && rule, { reason: "request-changed" });
      return verification(plan, review, row, rule, actor.leaf, login.sessionRef);
    });
  }
  function issueProof(response: RequestResponse, method: Method, requirement?: string) {
    // In a transaction of its own, so a request that this look closes stays closed.
    const a = binding(response, requirement);
    return s.store.transactionSync(() => {
      if (method === "access") {
        allow(a.methods.includes("access"), { reason: "method-not-allowed" });
        return issue(s, a, "access");
      }
      const key = s.key(s.live(a.session), method.keyId);
      allow((key.method === "native" || key.method === "browser") && a.methods.includes(key.method), {
        reason: "method-not-allowed",
      });
      return issue(s, a, `key:${method.keyId}`);
    });
  }
  async function submitProof(
    response: RequestResponse,
    nonce: string,
    evidence: Submission,
    requirement?: string,
  ) {
    const a = binding(response, requirement);
    allow(login, { reason: "signed-out" });
    if (evidence.method === "browser") allow(kernel.browser, { reason: "method-not-allowed" });
    const checked: Evidence =
      evidence.method === "access"
        ? evidence
        : evidence.method === "browser"
          ? { ...evidence, adapter: kernel.browser!, verifierSession: login.sessionRef }
          : { ...evidence, verifierSession: login.sessionRef };
    const proved = prove(s, a, nonce, checked, (id) => {
      if (response.action !== "verify")
        return inspect(response, (review, row, plan, actor) => {
          const { proofs } = approval(response.action, review, row, plan, actor);
          return proofs.proofs.has(id);
        });
      const current = binding(response, requirement);
      if (canonicalJson(current) !== canonicalJson(a)) return false;
      const answered = requests.answer(
        response,
        context().actor,
        { evidenceRef: id, validUntil: checkProof(s, a, id).expires },
        s.now(),
      );
      if (answered !== true) throw new Refused(answered);
      return true;
    });
    await proved.catch((error: unknown) => {
      // As in `issueProof`: a look of its own, which also says why.
      if (error instanceof Refused) binding(response, requirement);
      throw error;
    });
  }
  function signed(response: RequestResponse, providerId: string) {
    return inspect(response, (review, row, plan, actor) => {
      const c = challenge(review, row, plan);
      const provider = plan.providers(c.row).find((p) => p.id === providerId && p.leaf === actor.leaf);
      allow(provider, { reason: "not-an-approver" });
      return { provider, c };
    });
  }
  async function attest(response: RequestResponse, providerId: string, jwt: string) {
    const initial = signed(response, providerId);
    const result = await verifySignedCheck(jwt, initial.provider, initial.c, s.now());
    allow(result, { reason: "check-failed" });
    // As in `issueProof`: a look of its own.
    signed(response, providerId);
    return s.store.transactionSync(() => {
      const current = signed(response, providerId);
      const id = reserveSignedCheck(s.sql, result, current.provider, current.c, s.now());
      steady(
        id &&
          requests.answer(
            response,
            context().actor,
            { evidenceRef: id, validUntil: result.validUntil },
            s.now(),
          ) === true,
      );
      return true;
    });
  }
  return {
    start,
    would,
    /** Whether a request of exactly this call is open. */
    waits: (call: Call) => requests.pending(call.op, originOf(call), s.now()) !== null,
    /** The open request of exactly this call. */
    open: (call: Call) => requests.pending(call.op, originOf(call), s.now())?.id ?? null,
    /** The request on which exactly this call ran within a day, if its people could still approve it. */
    ran(call: Call) {
      const id = this.used(call);
      return id !== null && requests.holds(id, s.now()) ? id : null;
    },
    /** The same, whoever could approve it now. A share changes who can. */
    used: (call: Call) => requests.ran(call.op, originOf(call), s.now() - 24 * 60 * 60 * 1000),
    issueProof,
    take: (id: string) => requests.take(id, s.now()),
    submitProof,
    attest,
    signedChallenge: (response: RequestResponse, providerId: string) => signed(response, providerId).c,
    promptView(id: string) {
      steady(kernel.enabled() === true);
      const actor = authority.source().actor(identity.memberId);
      return actor ? requests.read(id, actor, s.now()) : null;
    },
    read(id: string, needs?: (id: string, need: Need) => void) {
      const { actor } = context();
      return requests.read(
        id,
        actor,
        s.now(),
        ({ startedBy }) => {
          if (!login || !startedBy) return {};
          const known = still ? logins.get(startedBy.login) : undefined;
          if (known) return { login: known };
          const view = senderOf(s, login.sessionRef, startedBy);
          logins.set(startedBy.login, view);
          return { login: view };
        },
        needs &&
          ((review, row, action) => {
            if (action !== "approve" && action !== "deny") return;
            const plan = authority.plan(review);
            const requirements = missing(approval(action, review, row, plan, actor, true), plan);
            if (requirements.length > 0) needs(id, { rowId: row.id, action, requirements });
          }),
      );
    },
    /** The person did not start this request: close it if it is open, and end the login that did if it still lives. */
    disown: (id: string) =>
      s.store.transactionSync(() => {
        const own = login && s.starter(login.sessionRef).login;
        let ends: Ending = { member: identity.memberId, logins: [], stays: [], signIns: [] };
        const { actor } = context();
        const refuse = ({ startedBy }: Pick<Review, "startedBy">): Refusal | null => {
          if (startedBy !== undefined && startedBy.login === own) return { reason: "this-login" };
          if (startedBy !== undefined) ends = s.ending([startedBy.login], identity.memberId, own ?? "");
          return null;
        };
        const past = pastPage(s, id, actor.leaf, () => false);
        const forgotten = past?.caller === actor.leaf ? past : null;
        const refusal = forgotten && refuse(forgotten);
        if (refusal) throw new Refused(refusal);
        const result = forgotten
          ? {
              value: {
                startedBy: forgotten.startedBy ?? null,
                before: forgotten.state,
                undo: forgotten.decision?.undo,
                others: requests.disownOthers(actor.leaf, ends.logins, s.now()),
                past: forgotten,
              },
            }
          : requests.disown(id, actor, s.now(), refuse, () => ends.logins);
        if ("refusal" in result) throw new Refused(result.refusal);
        if (forgotten) disownPast(s.sql, id);
        const { startedBy, ...rest } = result.value;
        const here = login !== null && s.shares(login.sessionRef, ends.signIns);
        const ended = startedBy !== null && s.lives(startedBy.login);
        if (startedBy !== null) s.end(ends);
        const name = startedBy?.name ?? "The other login";
        return { name, ended, here, ends, ...rest };
      }),
    endRequests: (logins: readonly string[]) => requests.endOf(identity.memberId, logins, s.now()).length,
    takeBack: <No>(id: string, refuse: (mine: boolean) => No | null) =>
      requests.takeBack(id, context().actor, s.now(), refuse),
    answerRequirements: (response: RequestResponse) =>
      inspect(response, (...args) => missing(approval(response.action, ...args), args[2])),
    answer(response: RequestResponse) {
      const { actor } = context();
      const answered = requests.answer(
        response,
        actor,
        (review, row) => {
          const { proofs, ready } = approval(response.action, review, row, authority.plan(review), actor);
          allow(ready, { reason: "verify-first" });
          return proofs.evidence();
        },
        s.now(),
      );
      if (answered !== true) throw new Refused(answered);
      return true;
    },
  };
}

// Only the DO alarm and the reconciler that observed a committed effect use these methods.
export function requestMaintenance(s: Sessions, kernel: Kernel) {
  const authority = new Authority(s, kernel);
  const requests = new Requests(s.store, authority);
  return {
    readers: (...call: Parameters<ReturnType<typeof index>["readers"]>) =>
      kernel.enabled() === true ? authority.source().readers(...call) : null,
    givers: (...call: Parameters<ReturnType<typeof index>["givers"]>) =>
      kernel.enabled() === true ? authority.source().givers(...call) : [],
    staysWithin: (...call: Parameters<ReturnType<typeof index>["staysWithin"]>) =>
      kernel.enabled() === true && authority.source().staysWithin(...call),
    asksLess: (...call: Parameters<ReturnType<typeof index>["asksLess"]>) =>
      kernel.enabled() === true && authority.source().asksLess(...call),
    owners: (now: number) => (kernel.enabled() === true ? authority.source().owners(now) : []),
    verifies: (...call: Parameters<ReturnType<typeof index>["verifies"]>) =>
      kernel.enabled() === true && authority.source().verifies(...call),
    nextDue: () => (kernel.enabled() === true ? requests.nextDue() : null),
    sweep: () => {
      if (kernel.enabled() === true) requests.sweep(s.now());
    },
    stale: (id: string) => requests.stale(id, s.now()),
    holds: (id: string, at = s.now()) => kernel.enabled() === true && requests.holds(id, at),
    couldStill: (id: string, needs: Needs, at: number) =>
      kernel.enabled() === true && requests.couldStill(id, needs, at),
    parts: <T extends { readonly needs: Needs; readonly part?: Part }>(
      id: string,
      all: readonly T[],
      at: number,
    ) => requests.parts(id, all, at),
    confirm: (id: string) => {
      steady(kernel.enabled() === true);
      return requests.confirm(id);
    },
  };
}
