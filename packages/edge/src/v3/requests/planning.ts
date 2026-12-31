import { publicName } from "../kernel/shown-members.ts";
import {
  ACCESS_WINDOW_MS,
  ageLabel,
  asTarget,
  buildGraph,
  buildWirePolicy,
  canonicalJson,
  covers,
  coversScope,
  effectiveAudience,
  getLeaf,
  isApprover,
  EVERYONE_MEMBER_ID,
  roomTarget,
  KITSHN_ROOM_ID,
  leavesOf,
  methodLabel,
  normalizeWireRequirements,
  distinctAssignment,
  preservesRequirements,
  principalOf,
  requirementKey,
  supportsVerification,
  unionRequirements,
  type MemberId,
  type PolicyCall,
  type PolicyDecision,
  type PolicyGrant,
  type SignedCheckRow,
  type VerificationRow,
  type VerificationSettings,
  type WireId,
  type Requirement as PolicyRequirement,
  type RequestRow,
  type WireRequirement,
} from "@kitshn/core";
import { digest } from "../identity/session.ts";
import { decisionOf, fingerprint, reviewKey, type AskSpec, type Classified } from "../kernel/asks.ts";
import { reviewMember } from "../kernel/graph.ts";
import type { Caller } from "../kernel/op.ts";
import type { CheckTrust } from "../plugins/signed-check.ts";
import type { Actor, FrozenAsk, Origin, Requirement, Review } from "./authority.ts";

export type Identity = Pick<
  Caller,
  | "memberId"
  | "plugin"
  | "preview"
  | "oidcRepoId"
  | "oidcPr"
  | "oidcHeadRef"
  | "oidcEvent"
  | "oidcRunId"
  | "siteButton"
  | "cause"
>;
export type Source = {
  input: Parameters<typeof buildWirePolicy>[0];
  settings: VerificationSettings;
  /** Return only enabled providers authorized for these exact parameters and effects. */
  providers(row: SignedCheckRow, locator: Locator): readonly (CheckTrust & { leaf: MemberId })[];
};
export type Operation = {
  spec: AskSpec & Classified;
  target: string;
  completion: FrozenAsk["completion"];
  requestedWire?: PolicyGrant | undefined;
  /** `PolicyCall.approversGive` */
  approversGive?: true;
  /** `PolicyCall.approversProve` */
  approversProve?: VerificationRow | undefined;
  /** `PolicyCall.provers` */
  provers?: readonly MemberId[] | undefined;
  /** `PolicyCall.alone` */
  alone?: boolean;
  /** `PolicyCall.cannotVerify` */
  cannotVerify?: boolean;
  /** What the operation needs besides `spec.requirements`, and checks itself. The request is bound to it too. */
  lent?: readonly PolicyRequirement[];
  /**
   * For whom the page was written, and who lends (`readers`). The plan has to ask exactly these people: a share that
   * they would answer for can be unavailable.
   */
  readers?: readonly MemberId[];
  /** Whom it asks as if a share of the caller said so (`asIf`). */
  instead?: Instead | undefined;
  /** false: the page does not say who can open the target, so another share changes nothing about the request. */
  audience?: false | undefined;
  /** Operation-specific versions including affected extended grants, trust and owner simulation. */
  revision: string;
  /** A new request of the same caller for the same target ends its open ones for these operations. */
  replaces?: readonly string[];
};
/**
 * Whom one request asks as if a share of its caller said so. An owner, because nobody of the shares can give it alone. Or
 * the one whom a share asks for the rest, also for these `needs`, which the caller lacks and they hold.
 */
export type Instead = {
  readonly who: MemberId;
  readonly needs?: readonly PolicyRequirement[] | undefined;
  /** For an owner: whom the shares ask for all but these needs, and who cannot give all of it. null: nobody can answer. */
  readonly passes?:
    { readonly who: MemberId | null; readonly needs: readonly PolicyRequirement[] } | undefined;
  /** Its caller has a login that can verify, so their shares with a passkey count as the others do. */
  readonly verifies?: true;
  /** The caller could do it alone, and a person has to say yes. So no share of theirs counts here. */
  readonly only?: true;
};
export type Locator = Pick<FrozenAsk, "id" | "op" | "origin">;
export type Call = {
  op: string;
  /** K-1714 keyed binding. */
  argsHash: string;
  command?: Extract<Origin["reference"], { kind: "command" }>;
  /** The Site whose page makes it for its visitor (`askedTooOften`). */
  page?: string;
};

export const rowId = (row: WireRequirement) => digest(requirementKey(row));
type Decision = Exclude<PolicyDecision, { verdict: "refuse" }>;
const whoReads = ({ rows }: Decision, caller: MemberId) =>
  rows.map((row) =>
    row.kind === "approval" ? row.memberId : row.kind === "verification" ? caller : EVERYONE_MEMBER_ID,
  );
/** What the policy decided, as a reason for the person who asked. */
export const decisionReasons = {
  missing: "no-access",
  "no-page": "no-page",
  "grant-above-caller": "more-than-you-hold",
  infeasible: "approvals-missing",
  "search-limit": "too-many-shares",
  verification: "cannot-verify-here",
} as const;

export function index(source: Source, trustVersion: string) {
  // Scope index for reviewKey and principal resolution only. Authorization always uses buildWirePolicy.
  const { input, settings } = source;
  const graph = buildGraph({
    ...input,
    wires: input.wires.map((wire) => ({
      id: wire.id,
      who: wire.who,
      ...asTarget(wire),
      level: wire.level,
      ops: wire.ops,
      endsAt: wire.endsAt,
      asks: wire.asks ?? null,
      needsPasskey: wire.needsPasskey ?? false,
    })),
  });
  const policy = buildWirePolicy(input, settings);
  const actor = (leaf: MemberId): Actor | null => {
    const member = graph.members.get(leaf);
    return member?.kind === "leaf" ? { leaf, principal: principalOf(graph, leaf).id } : null;
  };
  function origin(identity: Identity, installation: string, call: Call): Origin {
    const { memberId } = identity;
    const who = actor(memberId);
    const member = graph.members.get(memberId);
    if (
      !who ||
      member?.kind !== "leaf" ||
      !call.argsHash ||
      // Whoever did not sign in cannot ask.
      memberId === EVERYONE_MEMBER_ID
    )
      throw Error("Request unavailable");
    const binding = fingerprint(call.argsHash, [
      installation,
      call.op,
      memberId,
      member.verifier,
      member.externalId,
      identity.plugin,
      identity.preview,
      identity.oidcRepoId,
      identity.oidcPr,
      identity.oidcHeadRef,
      identity.oidcEvent,
      identity.oidcRunId,
      identity.siteButton,
      identity.cause,
    ]);
    return {
      installation,
      caller: memberId,
      principal: who.principal,
      identity: binding,
      argsHash: call.argsHash,
      reference: call.command
        ? { kind: "command", scope: call.command.scope, binding: call.command.binding }
        : { kind: "exact", binding },
    };
  }
  const trusted = (row: SignedCheckRow, locator: Locator) =>
    source
      .providers(row, locator)
      .filter(
        (p) =>
          p.leaf !== EVERYONE_MEMBER_ID &&
          actor(p.leaf) &&
          row.issuers.includes(p.id) &&
          p.predicate === row.predicate &&
          p.subject === row.subject &&
          p.revision,
      );
  const conditions = (wire: (typeof input.wires)[number]) => normalizeWireRequirements(wire);
  /** The people who control all of kitshn without an approval, in a fixed order: a permanent share first. */
  const owners = (now: number): MemberId[] => [
    ...new Set(
      input.wires
        .filter(
          (wire) =>
            wire.targetId === KITSHN_ROOM_ID &&
            wire.level === "control" &&
            wire.ops === null &&
            (wire.endsAt === null || wire.endsAt > now) &&
            conditions(wire).every(({ kind }) => kind === "verification") &&
            // Only a login of a person can answer on the page. An agent can be an owner too.
            [...leavesOf(graph, wire.who)].some((id) => getLeaf(graph, id).verifier === "person"),
        )
        .toSorted((a, b) => Number(a.endsAt !== null) - Number(b.endsAt !== null) || (a.id < b.id ? -1 : 1))
        .map(({ who }) => who),
    ),
  ];
  /** Every share but those that the caller has. What a group has with the caller in it stays for its other people. */
  const othersOf = (caller: MemberId) =>
    input.wires.flatMap((wire) => {
      const leaves = leavesOf(graph, wire.who);
      if (!leaves.has(caller)) return [wire];
      return [...leaves]
        .filter((leaf) => leaf !== caller)
        .map((leaf) => ({ ...wire, id: `${wire.id}:${leaf}` as WireId, who: leaf }));
    });
  /**
   * How the caller has to verify, by their own shares for these needs. An owner takes the place of whom these shares ask,
   * and never of this. It is read anew at each look, so a share that changes meanwhile ends the request.
   */
  const ownProofs = (caller: MemberId, needs: readonly PolicyRequirement[], now: number) =>
    needs.flatMap((need) => {
      const shares = effectiveAudience(graph, need, now)
        .grants.filter((grant) => grant.leafId === caller && covers(grant, need, true))
        .flatMap(({ source }) => input.wires.filter(({ id }) => id === source.wireId))
        .map((wire) => ({
          proofs: conditions(wire).filter(({ kind }) => kind === "verification"),
          rest: conditions(wire).filter(({ kind }) => kind !== "verification"),
        }))
        // Only a share that asks one person at most can lead to an owner in their place.
        .filter(({ rest }) => rest.length <= 1);
      // A signed check never leads there, nor a share that nobody can approve.
      const leading = shares.filter(({ rest }) =>
        rest.every(
          (row) =>
            row.kind === "approval" &&
            [...graph.members.values()].some(
              ({ id, kind }) => kind === "leaf" && isApprover(graph, id, row.memberId, caller, row.self),
            ),
        ),
      );
      if (leading.length === 0) return shares.flatMap(({ proofs }) => proofs);
      // One share is enough, so what another one asks besides is not needed.
      return leading.toSorted((a, b) => a.proofs.length - b.proofs.length)[0]!.proofs;
    });
  /**
   * The rule for one request that asks somebody as if a share of the caller said so (`Instead`), for the operations of
   * this request. It lives only in the answer of this function. No list, no map and no check of another call sees it.
   * null: this Member is no owner any more.
   */
  function asIf(
    request: string,
    {
      caller,
      instead,
      needs,
    }: {
      readonly caller: MemberId;
      readonly instead: Instead;
      readonly needs: readonly PolicyRequirement[];
    },
    now: number,
  ): ReturnType<typeof buildWirePolicy> | null {
    const { who } = instead;
    if (!instead.needs && !owners(now).includes(who)) return null;
    // A share of the caller can say that its approvers approve no request of their own. That holds for this one if it
    // names one of their people, also through a group or with another login.
    const people = (id: MemberId) => [...leavesOf(graph, id)].map((leaf) => principalOf(graph, leaf).id);
    const theirs = new Set(people(who));
    const self = !input.wires.some(
      (wire) =>
        leavesOf(graph, wire.who).has(caller) &&
        conditions(wire).some(
          (row) => row.kind === "approval" && !row.self && people(row.memberId).some((id) => theirs.has(id)),
        ),
    );
    // An owner answers for the operations of this request, and for nothing else.
    const whole = needs.some(({ op }) => op === null) ? null : [...new Set(needs.map(({ op }) => op!))];
    const all = instead.needs
      ? instead.needs.map((need) => ({ need, ops: need.op === null ? null : [need.op] }))
      : [{ need: { ...roomTarget(KITSHN_ROOM_ID), level: "control" as const }, ops: whole }];
    const proofs = instead.verifies && !instead.needs ? ownProofs(caller, needs, now) : [];
    const wires = all.map(({ need, ops }, at) => ({
      ...asTarget(need),
      id: `as-if:${request}:${at}` as WireId,
      who: caller,
      level: need.level,
      ops,
      endsAt: null,
      requirements: unionRequirements([...proofs, { kind: "approval" as const, memberId: who, self }]),
    }));
    return buildWirePolicy(
      { ...input, wires: [...(instead.only ? othersOf(caller) : input.wires), ...wires] },
      settings,
    );
  }
  /** `answers`: who approved a call that runs. Nobody else counts any more, and no share that it does not run on. */
  function plan(
    locator: Locator,
    operation: Operation,
    now: number,
    frozen?: readonly string[],
    answers?: ReadonlySet<MemberId> | ((rows: readonly string[]) => ReadonlySet<MemberId>),
  ) {
    const { spec, target, completion, revision } = operation;
    const { op, origin } = locator;
    const providers = (row: SignedCheckRow) => trusted(row, locator);
    const caller = origin.caller as MemberId;
    if (!revision || op !== spec.op || actor(caller)?.principal !== origin.principal) return null;
    const { instead } = operation;
    const rule = instead ? asIf(locator.id, { caller, instead, needs: spec.requirements }, now) : policy;
    if (!rule) return { refused: "missing" as const };
    const requestedWire = operation.requestedWire ?? spec.requestedWire;
    if (op === "wire.set" && !requestedWire && !operation.approversGive) return null;
    const base = {
      caller,
      requirements: spec.requirements,
      alone: operation.alone,
      approversProve: operation.approversProve,
      provers: operation.provers,
      cannotVerify: operation.cannotVerify,
      gains: spec.gains as readonly MemberId[] | undefined,
      ...(requestedWire ? { requestedWire, approversGive: operation.approversGive } : {}),
      ...(spec.client
        ? { requestedGrants: spec.client.wires as readonly PolicyGrant[], approversGive: true }
        : {}),
      verified: () => false,
      answerVerified: () => false,
      signedCheck: (row: SignedCheckRow) =>
        providers(row).length ? ("pending" as const) : ("unavailable" as const),
    };
    const decision = rule.evaluate({ ...base, ...(frozen ? { frozen: frozen as WireId[] } : {}) }, now);
    if (decision.verdict === "refuse") return { refused: decision.reason };
    const same = (ids: readonly MemberId[]) => canonicalJson([...new Set(ids)].sort());
    if (operation.readers && same(operation.readers) !== same(whoReads(decision, caller)))
      return { refused: "infeasible" as const };
    const paths = decision.selected.map((path) => path.wireId);
    // A share can take an older passkey than the one that opens the call, and then the request asks for a new one.
    const asked = (row: RequestRow): RequestRow =>
      operation.alone &&
      row.kind === "verification" &&
      (row.maxAgeMs ?? settings.defaultAgeMs) > ACCESS_WINDOW_MS
        ? { ...row, maxAgeMs: ACCESS_WINDOW_MS }
        : row;
    const rows = new Map(decision.rows.map((row) => [rowId(row), asked(row)]));
    const answered = typeof answers === "function" ? answers([...rows.keys()]) : answers;
    const audience = !answered && operation.audience !== false;
    const counting = (leaves: readonly MemberId[] = []) =>
      leaves.filter((leaf) => !answered || answered.has(leaf));
    const known = (leaves: readonly MemberId[] | undefined) =>
      counting(leaves).map((leaf) => [actor(leaf), reviewMember(graph.members.get(leaf))]);
    const eligible = [...decision.eligible].map(([id, leaves]) => [
      id,
      known(leaves),
      known(decision.deniers.get(id)),
    ]);
    const involved = new Set([
      caller,
      ...counting([...decision.eligible.values(), ...decision.deniers.values()].flat()),
      EVERYONE_MEMBER_ID,
    ]);
    // The shares that this rests on: those that let the caller ask, and those that let an approver say yes. A share of
    // somebody else at the same place, or one that is too small for a yes, leaves the request alone.
    const wireIds = new Set(paths);
    const needs = [
      ...spec.requirements.map((need) => ({ ...need, ops: [need.op] })),
      ...(requestedWire ? [{ ...requestedWire, ops: requestedWire.ops ?? [null] }] : []),
    ];
    for (const need of audience ? needs : [])
      for (const grant of effectiveAudience(graph, need, now).grants)
        if (involved.has(grant.leafId) && need.ops.some((each) => coversScope(grant, need.level, each)))
          wireIds.add(grant.source.wireId);
    const wires = input.wires.filter((w) => wireIds.has(w.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
    const checks = decision.rows
      .filter((r) => r.kind === "signed-check")
      .map((r) => providers(r).map((p) => [p, actor(p.leaf), reviewMember(graph.members.get(p.leaf))]));
    const verificationRules = wires
      .flatMap(normalizeWireRequirements)
      .filter((r) => r.kind === "verification");
    const assurance = verificationRules.length
      ? [
          trustVersion,
          verificationRules.some((r) => r.maxAgeMs === null) ? settings.defaultAgeMs : null,
          [...involved]
            .filter((id) => {
              const member = graph.members.get(id);
              return member?.kind === "leaf" && member.verifier === "person";
            })
            .sort()
            .map((leaf) => [
              leaf,
              settings.methods(leaf).filter((m) => verificationRules.some((r) => r.methods.includes(m.id))),
            ]),
        ]
      : null;
    const review = reviewKey(
      graph,
      { caller, argsHash: origin.argsHash, approver: canonicalJson(eligible) },
      operation.lent ? { ...spec, requirements: [...spec.requirements, ...operation.lent] } : spec,
      now,
      undefined,
      audience,
    );
    const scopeDigest = fingerprint(origin.argsHash, [
      origin.installation,
      origin.identity,
      op,
      spec.text,
      target,
      completion,
      revision,
      review,
      requestedWire,
      paths,
      wires,
      decision.rows,
      checks,
      eligible,
      assurance,
      ...(operation.approversProve ? [operation.approversProve] : []),
      ...(operation.provers ? [operation.provers] : []),
    ]);
    function label(row: RequestRow) {
      // Whoever asks may not know who the owners are. It stands in sentences, such as "Waiting for an owner".
      if (row.kind === "approval" && instead && !instead.needs && row.memberId === instead.who)
        return "an owner";
      if (row.kind === "approval") return publicName(graph, row.memberId);
      if (row.kind === "signed-check")
        return [row.predicate, row.subject, canonicalJson(row.parameters)].join(" · ");
      const age = row.maxAgeMs ?? settings.defaultAgeMs;
      const names = settings
        .methods(caller)
        .filter((method) => supportsVerification(row, method, settings.defaultAgeMs))
        .map((method) => methodLabel(method.id));
      return [names.join(" or "), ageLabel(age)].join(" · ");
    }
    const requirements: Requirement[] = decision.rows.map((row) => ({
      id: rowId(row),
      kind: row.kind,
      label: label(asked(row)),
    }));
    const ask = {
      id: locator.id,
      op,
      origin,
      target,
      completion,
      paths,
      scopeDigest,
      text: spec.text,
      effects: spec.effects,
      decision: decisionOf(spec),
      ...(spec.forGood ? { forGood: spec.forGood } : {}),
    };
    const evaluate = (
      answers: ReadonlyMap<MemberId, MemberId>,
      answerVerified: PolicyCall["answerVerified"],
      verified: PolicyCall["verified"] = base.verified,
      signedCheck: PolicyCall["signedCheck"] = base.signedCheck,
    ) => rule.evaluate({ ...base, frozen: paths, answers, answerVerified, verified, signedCheck }, now);
    const canDeny = (member: MemberId, denier: MemberId, answerVerified: PolicyCall["answerVerified"]) => {
      const result = rule.evaluate({ ...base, frozen: paths, denier, answerVerified }, now);
      return result.verdict !== "refuse" && result.deniers.get(member)?.includes(denier) === true;
    };
    const { approversProve } = operation;
    return {
      ask,
      requirements,
      decision,
      rows,
      approversProve,
      evaluate,
      canDeny,
      providers,
      actor,
      settings,
    };
  }
  /**
   * Who may answer a request of this caller, and so reads it. null: no share of the caller covers the call. Whoever
   * signs a check may see nothing here, so `everyone` stands for them.
   */
  function readers(
    caller: MemberId,
    requirements: readonly PolicyRequirement[],
    now: number,
    gains?: readonly MemberId[],
    /** The share that they would make. */
    gives?: PolicyGrant,
    /** Somebody whom no share names for all of it (`asIf`). */
    instead?: Instead,
    cannotVerify?: boolean,
    /** `PolicyCall.approversProve` */
    approversProve?: VerificationRow,
    /** `PolicyCall.requestedGrants` */
    grants?: readonly PolicyGrant[],
  ) {
    const rule = instead ? asIf("", { caller, instead, needs: requirements }, now) : policy;
    if (!rule) return null;
    const decision = probed(
      caller,
      requirements,
      now,
      gains,
      gives,
      rule,
      cannotVerify,
      approversProve,
      grants,
    );
    if (decision.verdict === "refuse")
      return decision.reason === "missing" || decision.reason === "no-page" ? null : [];
    return whoReads(decision, caller);
  }
  /**
   * Whether a change of a share stays within what this caller holds under conditions: `gives` has to keep each of them,
   * also a proof. What the call itself asks for does not count, because it can run on another share of theirs.
   */
  const staysWithin = (caller: MemberId, gives: PolicyGrant, now: number) =>
    policy.holds(caller, gives, now, () => false);
  /**
   * Whether a share asks for less later than what asks its approvers now. `own`: than the share of the caller, where
   * somebody else decides in the place of its approvers.
   */
  function asksLess(
    caller: MemberId,
    needs: readonly PolicyRequirement[],
    now: number,
    gains: readonly MemberId[] | undefined,
    gives: PolicyGrant,
    own = false,
  ) {
    const decision = probed(
      caller,
      needs,
      now,
      gains,
      own ? undefined : gives,
      policy,
      undefined,
      undefined,
      undefined,
      // Nobody whom the share names has to hold it: that is why somebody else decides.
      own || undefined,
    );
    if (decision.verdict === "refuse") return false;
    const next = normalizeWireRequirements(gives);
    // Whether each of them exists is checked with the change itself.
    const leaves = (id: MemberId) => [...(graph.leavesOf.get(id) ?? [])];
    const keeps = (row: RequestRow, later: WireRequirement) =>
      row.kind === "approval" && later.kind === "approval"
        ? // Somebody of a group instead of the group is no less.
          (row.self || !later.self) && leaves(later.memberId).every((id) => leaves(row.memberId).includes(id))
        : preservesRequirements({ requirements: [row] }, { requirements: [later] });
    return !distinctAssignment(decision.rows.map((row) => next.filter((later) => keeps(row, later))));
  }
  /** Whether the caller has to verify for it too. Only a login of a person can. */
  function verifies(caller: MemberId, requirements: readonly PolicyRequirement[], now: number) {
    const decision = probed(caller, requirements, now);
    return decision.verdict !== "refuse" && decision.rows.some(({ kind }) => kind === "verification");
  }
  function probed(
    caller: MemberId,
    requirements: readonly PolicyRequirement[],
    now: number,
    gains?: readonly MemberId[],
    gives?: PolicyGrant,
    rule: Pick<typeof policy, "evaluate"> = policy,
    cannotVerify?: boolean,
    approversProve?: VerificationRow,
    grants?: readonly PolicyGrant[],
    named?: true,
  ) {
    const probe: Locator = {
      id: "",
      op: requirements[0]?.op ?? "",
      origin: {
        installation: "",
        caller,
        principal: actor(caller)?.principal ?? "",
        identity: "",
        argsHash: "",
        reference: { kind: "exact", binding: "" },
      },
    };
    const no = () => false;
    const call = {
      caller,
      requirements,
      gains,
      cannotVerify,
      approversProve,
      ...(named ? { named } : {}),
      ...(gives ? { requestedWire: gives, approversGive: true } : {}),
      ...(grants ? { requestedGrants: grants, approversGive: true } : {}),
      verified: no,
      answerVerified: no,
      // A request has its own say (`plan`). Without any provider there is nobody to wait for.
      signedCheck: (row: SignedCheckRow) =>
        trusted(row, probe).length ? ("pending" as const) : ("unavailable" as const),
    };
    return rule.evaluate(call, now);
  }
  /** The logins that can say yes to all of it alone, if it asks only this one Member. The caller may have to verify. */
  function givers(
    caller: MemberId,
    needs: readonly PolicyRequirement[],
    instead: Instead,
    now: number,
    cannotVerify?: boolean,
  ) {
    const rule = asIf("", { caller, instead, needs }, now);
    const found = rule && probed(caller, needs, now, undefined, undefined, rule, cannotVerify);
    if (!found || found.verdict === "refuse") return [];
    if (found.rows.filter(({ kind }) => kind !== "verification").length !== 1) return [];
    return found.eligible.get(instead.who) ?? [];
  }
  // Operation rendering and authorization must see the same snapshot. Keep the
  // review graph private so a stripped Wire can never authorize an operation.
  const scope = {
    cards: graph.cards,
    rooms: graph.rooms,
    checkK105: policy.checkK105,
    readers,
    givers,
  };
  return { actor, origin, plan, readers, owners, givers, staysWithin, asksLess, verifies, scope };
}
export type Plan = Extract<NonNullable<ReturnType<ReturnType<typeof index>["plan"]>>, { decision: Decision }>;
export function reservations(plan: Plan, review: Review) {
  const answers = new Map<MemberId, MemberId>();
  for (const row of review.rows) {
    const rule = plan.rows.get(row.id);
    if (rule?.kind === "approval" && row.answer?.action === "approve")
      answers.set(rule.memberId, row.answer.leaf as MemberId);
  }
  return answers;
}
