import { canBeApprovers, isApprover, ruleScope } from "./rule-scope.ts";
import { buildGraph } from "./build.ts";
import { checkK105 } from "./k105.ts";
import {
  targetKey,
  EVERYONE_MEMBER_ID,
  callerLeaves,
  isView,
  type Graph,
  canUsePasskey,
  getLeaf,
  leavesOf,
  principalOf,
  type GraphInput,
  type MemberId,
  type Target,
  type Wire,
  type WireId,
} from "./model.ts";
import { coversGrant, type Requirement } from "./rule.ts";
import {
  distinctAssignment,
  requirementKey,
  normalizeWireRequirements,
  ordinaryConditions,
  preservesRequirements,
  supportsVerification,
  unionRequirements,
  type SignedCheckRow,
  type VerificationMethod,
  type VerificationRow,
  type WireConditions,
  type RequestRow,
  type WireRequirement,
} from "./wire-requirements.ts";

export type PolicyGrant = Target & Pick<Wire, "level" | "ops" | "endsAt"> & WireConditions;
export type PolicyWire = PolicyGrant & Pick<Wire, "who" | "id">;
export interface VerificationSettings {
  readonly defaultAgeMs: number;
  /** Enabled, enrolled and trusted for this leaf on the current route. */
  readonly methods: (leaf: MemberId) => readonly VerificationMethod[];
  /** The proof of the person at the page counts for a view. No request waits for one, so only the rule for a call says so. */
  readonly views?: true;
}
export interface PolicyCall {
  readonly caller: MemberId;
  /** Who asks, where that is not the caller: the person who uses a view. */
  readonly asker?: MemberId | undefined;
  readonly requirements: readonly Requirement[];
  /** Who gets more by it, so nobody of them approves it. */
  readonly gains?: readonly MemberId[] | undefined;
  /** Whom the shares name, also where nobody of them holds what they would approve. The answer checks that. */
  readonly named?: true;
  readonly requestedWire?: PolicyGrant;
  /** What else it gives, by the same rule: each share of an app that somebody connects. */
  readonly requestedGrants?: readonly PolicyGrant[] | undefined;
  /** The approvers give `requestedWire`, so each of them holds all of it. Else the caller gives it, and holds it too. */
  readonly approversGive?: boolean | undefined;
  /** The caller goes on alone, with a passkey of the last ten minutes. A share that this does not open does not count. */
  readonly alone?: boolean | undefined;
  /** The caller has no login that can verify, so a share that needs it counts only where no other one does. */
  readonly cannotVerify?: boolean | undefined;
  /** Extra Wires issued for a timed or permanent answer after the operation permits it. */
  readonly answerGrants?: readonly PolicyGrant[];
  /** Only server-validated evidence for this exact operation and effects. */
  readonly verified: (leaf: MemberId, row: VerificationRow, method: VerificationMethod) => boolean;
  /** Each approver verifies for this call, whatever their own share asks of them. So only a person approves it. */
  readonly approversProve?: VerificationRow | undefined;
  /** Only these logins verify by `approversProve`. */
  readonly provers?: readonly MemberId[] | undefined;
  /** Separate proof context even when the same person answers from a stronger session. */
  readonly answerVerified: PolicyCall["verified"];
  readonly signedCheck: (row: SignedCheckRow) => "ready" | "pending" | "unavailable";
  /** Exact Wire ids in requirement order, bound by the request's review key. */
  readonly frozen?: readonly WireId[];
  /** Recheck this leaf with answerVerified without reserving another approval. */
  readonly denier?: MemberId;
  /** Approval Member to actual answering leaf. Use only authenticated, effect-bound answers. */
  readonly answers?: ReadonlyMap<MemberId, MemberId>;
}
export interface WirePath {
  readonly wireId: WireId;
  readonly rows: readonly RequestRow[];
  readonly pending: readonly RequestRow[];
}
export type PolicyDecision =
  | {
      readonly verdict: "refuse";
      /** `no-page`: a share of the caller covers it, and asks the person at a page. */
      readonly reason: "missing" | "no-page" | "grant-above-caller" | "infeasible" | "search-limit";
    }
  | {
      readonly verdict: "run" | "pending";
      readonly selected: readonly WirePath[];
      readonly alternatives: readonly (readonly WirePath[])[];
      readonly rows: readonly RequestRow[];
      readonly pending: readonly RequestRow[];
      readonly eligible: ReadonlyMap<MemberId, readonly MemberId[]>;
      readonly deniers: ReadonlyMap<MemberId, readonly MemberId[]>;
      readonly singleApproval: boolean;
    };

/** Build one immutable policy snapshot per graph/trust change. The internal scope index has
 * no representation for signed checks. Never expose it to legacy graph consumers. */
export function buildWirePolicy(
  input: Omit<GraphInput, "wires"> & { readonly wires: readonly PolicyWire[] },
  settings: VerificationSettings,
) {
  if (!Number.isSafeInteger(settings.defaultAgeMs) || settings.defaultAgeMs < 0)
    throw new Error("Invalid default verification age");
  const conditions = new Map<WireId, WireRequirement[]>();
  const wires = input.wires.map((wire) => {
    const rows = normalizeWireRequirements(wire);
    conditions.set(wire.id, rows);
    const { requirements: _, ...scope } = wire;
    return { ...scope, asks: null, needsPasskey: rows.some((row) => row.kind === "verification") };
  });
  return policyOn(buildGraph({ ...input, wires }), conditions, settings);
}

/** The one rule on a graph that is there already. `conditions` has each Wire of the graph. */
export function policyOn(
  graph: Graph,
  conditions: {
    get(id: WireId): readonly WireRequirement[] | undefined;
    values(): Iterable<readonly WireRequirement[]>;
  },
  settings: VerificationSettings,
) {
  for (const rows of conditions.values())
    for (const row of rows) {
      if (row.kind === "approval" && !graph.members.has(row.memberId))
        throw new Error("Unknown approval Member");
    }
  /** In the order of their IDs, as `canBeApprovers` has them. */
  const approvers = [...graph.members.values()]
    .filter((member) => member.kind === "leaf")
    .map((member) => member.id)
    .sort();
  const capable = (leaf: MemberId, row: VerificationRow) =>
    canUsePasskey(getLeaf(graph, leaf).verifier) || (settings.views === true && isView(getLeaf(graph, leaf)))
      ? settings.methods(leaf).filter((method) => supportsVerification(row, method, settings.defaultAgeMs))
      : [];
  const verifiedBy = (leaf: MemberId, row: VerificationRow, proof: PolicyCall["verified"]) =>
    capable(leaf, row).some((method) => proof(leaf, row, method));
  /** What a request of each Wire waits for, in one order. A map answers thousands of calls, so each Wire is read once. */
  const waitsFor = new Map<WireId, readonly RequestRow[]>();
  const rowsOf = (id: WireId) => {
    const known =
      waitsFor.get(id) ?? unionRequirements(conditions.get(id)!.filter((row) => row.kind !== "page"));
    waitsFor.set(id, known);
    return known;
  };
  /** The rows of one share are in order already. */
  const union = (lists: readonly (readonly RequestRow[])[]) =>
    lists.length === 1 ? lists[0]! : unionRequirements(lists.flat());
  const asksPage = (id: WireId) => conditions.get(id)!.some((row) => row.kind === "page");
  const viable = (leaf: MemberId, id: WireId, proof: PolicyCall["verified"] = () => true) =>
    conditions.get(id)!.every((row) => row.kind === "verification" && verifiedBy(leaf, row, proof));

  function holds(holder: MemberId, grant: PolicyGrant, now: number, verified: PolicyCall["verified"]) {
    return coversGrant(graph, holder, grant, now, (held) =>
      preservesRequirements({ requirements: conditions.get(held.source.wireId)! }, grant, (row) =>
        verifiedBy(holder, row, verified),
      ),
    );
  }

  function evaluate(call: PolicyCall, now: number): PolicyDecision {
    if (!call.cannotVerify) return choose(call, now);
    const found = choose(call, now);
    return found.verdict === "refuse" ? choose({ ...call, cannotVerify: false }, now) : found;
  }
  function choose(call: PolicyCall, now: number): PolicyDecision {
    const { caller, requirements, answers = new Map<MemberId, MemberId>(), frozen, requestedWire } = call;
    if (
      !requirements.length ||
      !callerLeaves(graph, caller).size ||
      (frozen && frozen.length !== requirements.length)
    )
      return { verdict: "refuse", reason: "missing" };
    if (answers.size && !frozen) return { verdict: "refuse", reason: "infeasible" };
    // Verification is checked against each row and its own proof context below.
    const scope = ruleScope(graph, requirements, now, "defer");
    const paths = (ids: Set<WireId>) => {
      const choices: WirePath[] = [];
      for (const wireId of ids) {
        // The person at the page says yes there, and no page waits with a request (`PageOfCall`).
        if (asksPage(wireId)) continue;
        const rows = rowsOf(wireId);
        if (call.alone && ordinaryConditions({ requirements: rows }, settings.defaultAgeMs)?.asks !== null)
          continue;
        const pending: RequestRow[] = [];
        let available = true;
        for (const row of rows) {
          if (row.kind === "verification") {
            const methods = capable(caller, row);
            if (!methods.length || call.cannotVerify) available = false;
            if (!methods.some((method) => call.verified(caller, row, method))) pending.push(row);
          } else if (row.kind === "signed-check") {
            const state = call.signedCheck(row);
            if (state === "unavailable") available = false;
            if (state !== "ready") pending.push(row);
          } else if (!answers.has(row.memberId)) pending.push(row);
        }
        if (available) choices.push({ wireId, rows, pending });
      }
      if (call.named) return choices;
      const targets = [...ids].map((id) => targetKey(graph.wires.get(id)!));
      const near = ({ wireId }: WirePath) => targets.indexOf(targetKey(graph.wires.get(wireId)!));
      return choices.sort(
        (a, b) =>
          a.pending.length - b.pending.length ||
          a.rows.length - b.rows.length ||
          // The nearest share comes first, as for a share that asks one person.
          near(a) - near(b) ||
          (a.wireId < b.wireId ? -1 : a.wireId > b.wireId ? 1 : 0),
      );
    };
    const canGrant = (leaf: MemberId, verified: PolicyCall["verified"]) =>
      (!requestedWire || holds(leaf, requestedWire, now, verified)) &&
      (call.requestedGrants ?? []).every((grant) => holds(leaf, grant, now, verified));
    const reservedLeaves = new Set(answers.values());
    /** What each login holds of each need, and whether that counts now. null: they cannot give what the call gives. */
    const held = new Map<
      MemberId,
      { readonly lists: ReturnType<typeof scope.candidates>; readonly counts: boolean[] } | null
    >();
    /** `needs`: the positions of the needs that this login would approve. */
    function canAnswer(leaf: MemberId, needs: readonly number[]) {
      if (call.named) return true;
      // A potential approver may still step up. Recorded answers require actual current proof.
      const proof = reservedLeaves.has(leaf) || call.denier === leaf ? call.answerVerified : () => true;
      // Whoever says no has to prove nothing for it.
      const yes = call.denier === leaf ? () => true : proof;
      const proves = call.provers?.includes(leaf) ?? true;
      if (call.approversProve && proves && !verifiedBy(leaf, call.approversProve, yes)) return false;
      if (!held.has(leaf)) {
        const gives =
          canGrant(leaf, proof) && (call.answerGrants ?? []).every((grant) => holds(leaf, grant, now, proof));
        held.set(leaf, gives ? { lists: scope.candidates(leaf), counts: [] } : null);
      }
      const found = held.get(leaf);
      // A proof is asked for only where they approve, so a need of somebody else is never looked at.
      return (
        !!found &&
        needs.every(
          (need) =>
            (found.counts[need] ??= found.lists[need]!.some(({ source }) =>
              viable(leaf, source.wireId, proof),
            )),
        )
      );
    }
    const principal = (leaf: MemberId) => principalOf(graph, leaf).id;
    const asker = call.asker ?? caller;
    const callerPrincipal = principal(asker);
    const independent = (leaf: MemberId) => principal(leaf) !== callerPrincipal;
    /** `first`: the position of the need of the first path. */
    function decide(selected: WirePath[], partial = false, first = 0) {
      const rows = union(selected.map((path) => path.rows));
      const approvals = rows.filter((row) => row.kind === "approval");
      const singleApproval = rows.length === 1 && approvals.length === 1;
      if (!partial && call.answerGrants?.length && (!singleApproval || answers.size !== 1)) return null;
      if (!partial && [...answers.keys()].some((id) => !approvals.some((row) => row.memberId === id)))
        return null;
      const options = approvals.map(({ memberId, self }) => {
        // They approve what the shares that name them cover. What the caller or another approver brings is not theirs.
        const needs = selected.flatMap(({ rows }, i) =>
          rows.some((row) => row.kind === "approval" && row.memberId === memberId) ? [first + i] : [],
        );
        const members = call.named
          ? [...leavesOf(graph, memberId)]
          : answers.has(memberId)
            ? [answers.get(memberId)!]
            : canBeApprovers(graph, memberId, approvers);
        return members.filter(
          (leaf) =>
            (call.named || leaf !== EVERYONE_MEMBER_ID) &&
            isApprover(graph, leaf, memberId, asker, self, call.gains) &&
            canAnswer(leaf, needs),
        );
      });
      const choices = options.map((list) => [...new Set(list.map(principal))]);
      if (!distinctAssignment(choices)) return null;
      if (partial) return true;
      const pending = union(selected.map((path) => path.pending));
      const eligible = new Map<MemberId, MemberId[]>();
      const deniers = new Map<MemberId, MemberId[]>();
      approvals.forEach(({ memberId }, i) => {
        if (answers.has(memberId)) return;
        // A denial ends the request without reserving an approval.
        deniers.set(memberId, options[i]!.filter(independent));
        eligible.set(
          memberId,
          options[i]!.filter((leaf) =>
            distinctAssignment(choices.map((list, j) => (i === j ? [principal(leaf)] : list))),
          ),
        );
      });
      return {
        verdict: pending.length ? ("pending" as const) : ("run" as const),
        rows,
        pending,
        eligible,
        deniers,
        selected,
        alternatives,
        singleApproval,
      };
    }

    const mine = scope.candidates(caller).map((list) => new Set(list.map((grant) => grant.source.wireId)));
    const alternatives: WirePath[][] = mine.map(paths);
    const candidates = alternatives.map((choices, i) =>
      frozen ? choices.filter((path) => path.wireId === frozen[i]) : choices,
    );
    if (candidates.some((list) => !list.length)) {
      const none = mine.filter((_, i) => !candidates[i]!.length);
      return {
        verdict: "refuse",
        reason: none.every((ids) => [...ids].some(asksPage)) ? "no-page" : "missing",
      };
    }
    // Prune impossible assignments before expanding unrelated later targets. An open request keeps its own shares.
    for (const [need, list] of frozen ? [] : alternatives.entries()) {
      for (let i = list.length - 1; i >= 0; i--) if (!decide([list[i]!], true, need)) list.splice(i, 1);
    }
    const selected: WirePath[] = [];
    const indices = candidates.map(() => 0);
    let insufficientGrant = false;
    let best: Exclude<PolicyDecision, { verdict: "refuse" }> | undefined;
    const fewest = Math.max(...candidates.map((list) => Math.min(...list.map(({ rows }) => rows.length))));
    let fallback: PolicyDecision | undefined;
    let visits = 0;
    while (true) {
      const depth = selected.length;
      const path = candidates[depth]![indices[depth]!];
      if (!path) {
        if (!depth) break;
        indices[depth] = 0;
        selected.pop();
        continue;
      }
      if (++visits > 4096) return best ?? fallback ?? { verdict: "refuse", reason: "search-limit" };
      indices[depth] = indices[depth]! + 1;
      const prefix = [...selected, path];
      // More shares only add people, so nothing that starts like this can ask fewer than the best one.
      if (best && unionRequirements(prefix.flatMap(({ rows }) => rows)).length >= best.rows.length) continue;
      if (prefix.length < candidates.length) {
        if (decide(prefix, true)) selected.push(path);
        continue;
      }
      const decision = decide(prefix);
      if (!decision || decision === true) continue;
      const selectedKeys = new Set(decision.rows.map(requirementKey));
      const covered: PolicyCall["verified"] = (_, row) => selectedKeys.has(requirementKey(row));
      // Only an approver gives in place of the caller.
      const given = call.approversGive === true && decision.rows.some(({ kind }) => kind === "approval");
      if (given || canGrant(caller, covered)) {
        // One person who can give everything is enough, also where the first shares would ask two.
        if (!best || decision.rows.length < best.rows.length) best = decision;
        if (best.rows.length <= fewest) return best;
        continue;
      }
      insufficientGrant = true;
      // A separate holding Wire may need verification even when wire.set itself is direct.
      // Only suggest proofs that together cover the full requested grant.
      if (!fallback && !call.answerGrants?.length) {
        const extra = new Map<string, VerificationRow>();
        const possible = canGrant(caller, (leaf, row, method) => {
          if (!covered(leaf, row, method)) extra.set(requirementKey(row), row);
          return true;
        });
        if (!possible) continue;
        // Snapshot entries since reinserting into a live iterator revisits the same key.
        const snapshot = Array.from(extra);
        for (const [key, row] of snapshot) {
          extra.delete(key);
          if (!canGrant(caller, (leaf, r, m) => covered(leaf, r, m) || extra.has(requirementKey(r))))
            extra.set(key, row);
        }
        const missing = [...extra.values()].filter((row) => !verifiedBy(caller, row, call.verified));
        fallback = {
          ...decision,
          verdict: missing.length ? "pending" : decision.verdict,
          singleApproval: false,
          rows: unionRequirements([...decision.rows, ...extra.values()]),
          pending: unionRequirements([...decision.pending, ...missing]),
        };
        if (!missing.length) return fallback;
      }
    }
    return (
      best ??
      fallback ?? { verdict: "refuse", reason: insufficientGrant ? "grant-above-caller" : "infeasible" }
    );
  }
  /** Whether a share asks the person at the page for this, and nothing else is missing. */
  const pageAsks = (caller: MemberId, need: Requirement, now: number, verified: PolicyCall["verified"]) =>
    ruleScope(graph, [need], now, "defer")
      .candidates(caller)[0]!
      .some(
        ({ source }) =>
          asksPage(source.wireId) &&
          conditions
            .get(source.wireId)!
            .every(
              (row) =>
                row.kind === "page" || (row.kind === "verification" && verifiedBy(caller, row, verified)),
            ),
      );
  return { evaluate, holds, pageAsks, checkK105: (now: number) => checkK105(graph, now, viable) };
}
