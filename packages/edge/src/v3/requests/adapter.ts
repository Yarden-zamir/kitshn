import {
  EVERYONE_MEMBER_ID,
  canonicalJson,
  type MemberId,
  type RequestAction,
  type RequestReceipt,
  type RequestResponse,
} from "@kitshn/core";
import type { BrowserVerifier } from "../identity/enrollment.ts";
import { issue } from "../identity/challenge.ts";
import { checkProof, prove, reusableProof, type Evidence } from "../identity/proof.ts";
import { randomId, requireValid, type Sessions } from "../identity/session.ts";
import { ASK_TTL_MS, fingerprint } from "../kernel/asks.ts";
import { reserveSignedCheck, validSignedCheck, verifySignedCheck } from "../plugins/signed-check.ts";
import type {
  Actor,
  Answer,
  Attempt,
  Change,
  FrozenAsk,
  RequestAuthority,
  Review,
  Row,
} from "./authority.ts";
import { answerProofs, callerProof, consume, live, methods, verification } from "./evidence.ts";
import { Requests } from "./lifecycle.ts";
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

export type Authenticated = { identity: Identity; login: { sessionRef: string; device: string } | null };
export interface Kernel {
  /** Enforce the storage and rollout gate before reading private state. */
  enabled(): boolean;
  browser?: BrowserVerifier;
  source(): Source;
  /** Reconstruct current verifier and workflow constraints independently of the responding device. */
  identity(locator: Locator): Identity | null;
  /** Null for observed drift, Pause, failed owner simulation or restrictions. Throw on transient failure. */
  operation(locator: Locator): Operation | null;
  /** Persist redacted operation references needed by the two lookups above. */
  reserve(locator: Locator): undefined;
  commit(
    ask: Pick<FrozenAsk, "id" | "completion" | "op" | "target" | "scopeDigest">,
  ): RequestReceipt["outcome"];
  stage(
    change: Change & { prompts: readonly { rowId: string; nonce: string; leaves: readonly string[] }[] },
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
  requireValid(rule?.kind === "signed-check");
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
  private plans = new WeakMap<Review["origin"], Plan>();
  constructor(
    readonly s: Sessions,
    readonly kernel: Kernel,
  ) {}
  source() {
    const source = this.kernel.source();
    const settings = source.settings;
    return index(
      {
        input: source.input,
        providers: (row, locator) => source.providers(row, locator),
        settings: {
          defaultAgeMs: settings.defaultAgeMs,
          methods: (leaf) =>
            settings.methods(leaf).filter((method) => {
              if (method.id === methods.access) return this.s.auth.passkeyPolicyConfirmed();
              if (method.id === methods.browser) return !!this.kernel.browser;
              return method.id === methods.native;
            }),
        },
      },
      this.s.auth.trustVersion(),
    );
  }
  origin(review: Review) {
    const identity = this.kernel.identity(locate(review));
    if (!identity || identity.memberId !== review.origin.caller) return false;
    const source = this.source();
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
  current(review: Review) {
    const locator = locate(review);
    const operation = this.kernel.operation(locator);
    if (!operation) return false;
    const plan = this.source().plan(locator, operation, review.now, review.paths);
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
  plan(review: Review) {
    if (!this.plans.has(review.origin)) requireValid(this.current(review));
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
  valid(review: Review, row: Row, answer: Answer) {
    const plan = this.plan(review);
    if (plan.actor(answer.leaf as MemberId)?.principal !== answer.principal) return false;
    const rule = plan.rows.get(row.id);
    if (rule?.kind === "verification")
      return answer.action === "verify" && !!callerProof(this.s, plan, review, row, answer);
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
      const proofs = answerProofs(this.s, plan, { ...review, rows: [{ ...row, answer }] });
      return plan.canDeny(rule.memberId, answer.leaf as MemberId, proofs.verified);
    }
    const proposed = { ...review, rows: review.rows.map((r) => (r.id === row.id ? { ...r, answer } : r)) };
    return (
      plan.evaluate(reservations(plan, proposed), answerProofs(this.s, plan, proposed).verified).verdict !==
      "refuse"
    );
  }
  visible(review: Review, actor: Actor) {
    if (actor.leaf === EVERYONE_MEMBER_ID || (!this.plans.has(review.origin) && !this.origin(review)))
      return false;
    if (actor.leaf === review.origin.caller && actor.principal === review.origin.principal) return true;
    if (!this.plans.has(review.origin) && !this.current(review)) return false;
    const plan = this.plan(review);
    return review.rows.some(
      (row) =>
        row.answer?.leaf === actor.leaf || recipients(plan, review, row).some((leaf) => leaf === actor.leaf),
    );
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
    requireValid(review.rows.every((row) => row.answer && this.valid(review, row, row.answer)));
    const ref = review.origin.reference;
    // Another path must never dispatch a command already reserved by this parent.
    if (ref.kind === "command")
      requireValid(
        !this.s.sql.exec("SELECT id FROM command_receipts WHERE scope=?", ref.scope).toArray().length,
      );
    consume(this.s, this.plan(review), review);
    const { id, op, completion, target, scopeDigest } = review;
    return this.kernel.commit({ id, op, completion, target, scopeDigest });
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
    requireValid(this.kernel.stage({ ...change, prompts }) === undefined);
    return undefined;
  }
}

type Method = "access" | { keyId: string };
type Submission =
  | Extract<Evidence, { method: "access" }>
  | Omit<Extract<Evidence, { method: "native" }>, "verifierSession">
  | Omit<Extract<Evidence, { method: "browser" }>, "verifierSession" | "adapter">;

/** Construct per authenticated kernel action. No wire or transport decoder accepts this context. */
export function requestAdapter(s: Sessions, kernel: Kernel, auth: Authenticated) {
  const authority = new Authority(s, kernel);
  const requests = new Requests(s.store, authority);
  const { identity, login } = auth;
  function context() {
    requireValid(kernel.enabled() === true);
    const source = authority.source();
    const actor = source.actor(identity.memberId);
    requireValid(actor && (!login || live(s, login.sessionRef, actor.leaf)));
    return { source, actor };
  }
  function inspect<T>(
    response: RequestResponse,
    visit: (review: Review, row: Row, plan: Plan, actor: Actor) => T,
  ) {
    const { actor } = context();
    return requests.inspect(response, actor, s.now(), (review, row) =>
      visit(review, row, authority.plan(review), actor),
    );
  }
  // A caller waiting for approvals needs its matching code before verification becomes actionable.
  function pendingCode(id: string) {
    if (!login) return;
    const row = s.sql
      .exec<{ attempt: string; scope: string }>(
        `SELECT json_extract(attempt,'$.attemptId') AS attempt,json_extract(frozen,'$.scopeDigest') AS scope
    FROM request_parents WHERE id=? AND caller=? AND json_extract(attempt,'$.sessionRef')=? AND closed IS NULL AND expires_at>?`,
        id,
        identity.memberId,
        login.sessionRef,
        s.now(),
      )
      .toArray()[0];
    if (row) return codeFor(row.attempt, id, row.scope);
  }
  function codeFor(attempt: string, id: string, scope: string) {
    return fingerprint(attempt, [id, scope]).slice(0, 8);
  }
  function matchingCode(review: Review) {
    requireValid(review.attempt);
    return codeFor(review.attempt.attemptId, review.id, review.scopeDigest);
  }
  function bound(call: Call, continuation?: string) {
    if (identity.memberId !== EVERYONE_MEMBER_ID) {
      requireValid(!continuation);
      return call;
    }
    requireValid(continuation && !call.command);
    return { ...call, argsHash: fingerprint(call.argsHash, continuation) };
  }
  function start(call: Call, id?: string) {
    return s.store.transactionSync(() => {
      const { source, actor } = context();
      const now = s.now();
      const anonymous = identity.memberId === EVERYONE_MEMBER_ID;
      const continuation =
        anonymous && !id && call.continuation === undefined ? randomId() : call.continuation;
      const origin = source.origin(identity, s.auth.installation, bound(call, continuation));
      const ref = origin.reference;
      if (ref.kind === "command") {
        const link = s.sql
          .exec<{ id: string }>("SELECT id FROM command_receipts WHERE scope=?", "ask:" + ref.scope)
          .toArray()[0];
        if (link) {
          requireValid(!id || id === link.id);
          id = link.id;
        } else
          requireValid(
            !s.sql.exec("SELECT id FROM command_receipts WHERE scope=?", ref.scope).toArray().length,
          );
      }
      id ??= requests.pending(call.op, origin) ?? undefined;
      if (id === undefined) {
        requireValid(call.continuation === undefined);
        id = crypto.randomUUID();
        const locator = { id, op: call.op, origin };
        const operation = kernel.operation(locator);
        requireValid(operation);
        const plan = source.plan(locator, operation, now);
        requireValid(plan);
        if (!plan.decision) return { state: "refused", reason: plan.refused } as const;
        if (plan.decision.verdict === "run") return { state: "direct" } as const;
        if (ref.kind === "command")
          s.sql.exec(
            "INSERT INTO command_receipts(scope,id,op,binding,accepted_at,outcome,result) VALUES(?,?,?,?,?,'unknown',NULL)",
            "ask:" + ref.scope,
            id,
            call.op,
            ref.binding,
            now,
          );
        requireValid(kernel.reserve(locator) === undefined);
        requests.create({ ...plan.ask, expiresAt: now + ASK_TTL_MS }, plan.requirements, login, now);
      }
      let result = requests.retry(id, origin, login, now);
      let code: string | undefined;
      if (result.state === "pending" && login) {
        const view = requests.read(id, actor, now);
        for (const row of view?.rows ?? []) {
          if (!row.nonce || !row.actions.includes("verify")) continue;
          const response = { requestId: id, rowId: row.id, nonce: row.nonce, action: "verify" } as const;
          requests.challenge(response, actor, now, (review, current, attempt) => {
            if (attempt.sessionRef !== login.sessionRef) return;
            const plan = authority.plan(review);
            const rule = plan.rows.get(row.id);
            requireValid(rule?.kind === "verification");
            const proof = reusableProof(
              s,
              verification(plan, review, current, rule, actor.leaf, login.sessionRef),
            );
            if (!proof) {
              code = matchingCode(review);
              return;
            }
            requireValid(
              requests.answer(response, actor, { evidenceRef: proof.id, validUntil: proof.expires }, now),
            );
          });
        }
        if (!code && view?.rows.some((r) => r.actions.includes("verify")))
          result = requests.retry(id, origin, login, now);
      }
      if (result.state === "pending" && login && !code) code = pendingCode(id);
      return {
        id,
        ...result,
        ...(code ? { code } : {}),
        ...(continuation && result.state === "pending" ? { continuation } : {}),
      };
    });
  }
  function approval(action: RequestAction, review: Review, row: Row, plan: Plan, actor: Actor) {
    requireValid(row.kind === "approval");
    const rule = plan.rows.get(row.id);
    requireValid(rule?.kind === "approval");
    const proofs = answerProofs(s, plan, review, {
      row,
      leaf: actor.leaf,
      session: login?.sessionRef ?? null,
    });
    if (action === "deny")
      return { proofs, ready: plan.canDeny(rule.memberId, actor.leaf as MemberId, proofs.verified) };
    const answers = reservations(plan, review);
    answers.set(rule.memberId, actor.leaf as MemberId);
    const result = plan.evaluate(answers, proofs.verified);
    return { proofs, ready: result.verdict !== "refuse" };
  }
  function binding(response: RequestResponse, requirement?: string, code?: string) {
    return inspect(response, (review, row, plan, actor) => {
      requireValid(login);
      if (row.kind === "verification") {
        const rule = plan.rows.get(row.id);
        requireValid(rule?.kind === "verification" && review.attempt);
        requireValid(
          login.sessionRef === review.attempt.sessionRef || (code && code === matchingCode(review)),
        );
        return verification(plan, review, row, rule, actor.leaf, review.attempt.sessionRef);
      }
      const { proofs, ready } = approval(response.action, review, row, plan, actor);
      const rule = requirement && proofs.missing.get(requirement);
      requireValid(!ready && rule);
      return verification(plan, review, row, rule, actor.leaf, login.sessionRef);
    });
  }
  function issueProof(response: RequestResponse, method: Method, requirement?: string, code?: string) {
    return s.store.transactionSync(() => {
      const a = binding(response, requirement, code);
      requireValid(a);
      if (method === "access") {
        requireValid(a.methods.includes("access"));
        return issue(s, a, "access");
      }
      const key = s.key(s.live(a.session), method.keyId);
      requireValid((key.method === "native" || key.method === "browser") && a.methods.includes(key.method));
      return issue(s, a, `key:${method.keyId}`);
    });
  }
  async function submitProof(
    response: RequestResponse,
    nonce: string,
    evidence: Submission,
    requirement?: string,
    code?: string,
  ) {
    const a = binding(response, requirement, code);
    requireValid(a && login);
    if (evidence.method === "browser") requireValid(kernel.browser);
    const checked: Evidence =
      evidence.method === "access"
        ? evidence
        : evidence.method === "browser"
          ? { ...evidence, adapter: kernel.browser!, verifierSession: login.sessionRef }
          : { ...evidence, verifierSession: login.sessionRef };
    await prove(s, a, nonce, checked, (id) => {
      if (response.action !== "verify")
        return (
          inspect(response, (review, row, plan, actor) => {
            const { proofs } = approval(response.action, review, row, plan, actor);
            return proofs.proofs.has(id);
          }) === true
        );
      const current = binding(response, requirement, code);
      if (!current || canonicalJson(current) !== canonicalJson(a)) return false;
      return requests.answer(
        response,
        context().actor,
        { evidenceRef: id, validUntil: checkProof(s, a, id).expires },
        s.now(),
      );
    });
  }
  function signed(response: RequestResponse, providerId: string) {
    return inspect(response, (review, row, plan, actor) => {
      const c = challenge(review, row, plan);
      const provider = plan.providers(c.row).find((p) => p.id === providerId && p.leaf === actor.leaf);
      requireValid(provider);
      return { provider, c };
    });
  }
  async function attest(response: RequestResponse, providerId: string, jwt: string) {
    const initial = signed(response, providerId);
    requireValid(initial);
    const result = await verifySignedCheck(jwt, initial.provider, initial.c, s.now());
    requireValid(result);
    return s.store.transactionSync(() => {
      const current = signed(response, providerId);
      requireValid(current);
      const id = reserveSignedCheck(s.sql, result, current.provider, current.c, s.now());
      requireValid(
        id &&
          requests.answer(
            response,
            context().actor,
            { evidenceRef: id, validUntil: result.validUntil },
            s.now(),
          ),
      );
      return true;
    });
  }
  return {
    start,
    issueProof,
    submitProof,
    attest,
    signedChallenge: (response: RequestResponse, providerId: string) => signed(response, providerId)?.c,
    promptView(id: string) {
      requireValid(kernel.enabled() === true);
      const actor = authority.source().actor(identity.memberId);
      return actor ? requests.read(id, actor, s.now()) : null;
    },
    read: (id: string) => requests.read(id, context().actor, s.now()),
    cancel: (call: Call, id: string) =>
      requests.cancel(
        id,
        context().source.origin(identity, s.auth.installation, bound(call, call.continuation)),
        s.now(),
      ),
    answerRequirements: (response: RequestResponse) =>
      inspect(response, (...args) => {
        const { proofs, ready } = approval(response.action, ...args);
        return ready
          ? []
          : [...proofs.missing].map(([id, rule]) => ({
              id,
              ...rule,
              maxAgeMs: rule.maxAgeMs ?? args[2].settings.defaultAgeMs,
            }));
      }),
    answer: (response: RequestResponse) =>
      inspect(response, (review, row, plan, actor) => {
        const { proofs, ready } = approval(response.action, review, row, plan, actor);
        return ready && requests.answer(response, actor, proofs.evidence(), review.now);
      }) === true,
  };
}

// Only the DO alarm and the reconciler that observed a committed effect use these methods.
export function requestMaintenance(s: Sessions, kernel: Kernel) {
  const requests = new Requests(s.store, new Authority(s, kernel));
  return {
    nextDue: () => (kernel.enabled() === true ? requests.nextDue() : null),
    sweep: () => {
      if (kernel.enabled() === true) requests.sweep(s.now());
    },
    confirm: (id: string) => {
      requireValid(kernel.enabled() === true);
      return requests.confirm(id);
    },
  };
}
