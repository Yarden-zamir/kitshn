import { effectiveAudience } from "./audience.ts";
import { buildGraph } from "./build.ts";
import { checkK105 } from "./k105.ts";
import {
  EVERYONE_MEMBER_ID,
  callerLeaves,
  getLeaf,
  principalOf,
  type GraphInput,
  type MemberId,
  type Target,
  type Wire,
  type WireId,
} from "./model.ts";
import { covers, coversGrant, type Requirement } from "./rule.ts";
import {
  distinctAssignment,
  requirementKey,
  normalizeWireRequirements,
  preservesRequirements,
  supportsVerification,
  unionRequirements,
  type SignedCheckRow,
  type VerificationMethod,
  type VerificationRow,
  type WireConditions,
  type WireRequirement,
} from "./wire-requirements.ts";

export type PolicyGrant = Target & Pick<Wire, "level" | "ops" | "endsAt"> & WireConditions;
export type PolicyWire = PolicyGrant & Pick<Wire, "who" | "id">;
export interface VerificationSettings {
  readonly defaultAgeMs: number;
  /** Enabled, enrolled and trusted for this leaf on the current route. */
  readonly methods: (leaf: MemberId) => readonly VerificationMethod[];
}
export interface PolicyCall {
  readonly caller: MemberId;
  readonly requirements: readonly Requirement[];
  readonly floors?: readonly VerificationRow[];
  readonly requestedWire?: PolicyGrant;
  /** Extra Wires issued for a timed or permanent answer after the operation permits it. */
  readonly answerGrants?: readonly PolicyGrant[];
  /** Only server-validated evidence for this exact operation and effects. */
  readonly verified: (leaf: MemberId, row: VerificationRow, method: VerificationMethod) => boolean;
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
  readonly rows: readonly WireRequirement[];
  readonly pending: readonly WireRequirement[];
}
export type PolicyDecision =
  | {
      readonly verdict: "refuse";
      readonly reason: "missing" | "grant-above-caller" | "infeasible" | "search-limit";
    }
  | {
      readonly verdict: "run" | "pending";
      readonly selected: readonly WirePath[];
      readonly alternatives: readonly (readonly WirePath[])[];
      readonly rows: readonly WireRequirement[];
      readonly pending: readonly WireRequirement[];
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
  const graph = buildGraph({ ...input, wires });
  for (const rows of conditions.values())
    for (const row of rows) {
      if (row.kind === "approval" && !graph.members.has(row.memberId))
        throw new Error("Unknown approval Member");
    }
  const capable = (leaf: MemberId, row: VerificationRow) =>
    getLeaf(graph, leaf).verifier === "person"
      ? settings.methods(leaf).filter((method) => supportsVerification(row, method, settings.defaultAgeMs))
      : [];
  const viable = (owner: MemberId, id: WireId) =>
    conditions.get(id)!.every((row) => row.kind === "verification" && capable(owner, row).length > 0);

  function holds(holder: MemberId, grant: PolicyGrant, now: number, verified: PolicyCall["verified"]) {
    return coversGrant(graph, holder, grant, now, (held) =>
      preservesRequirements({ requirements: conditions.get(held.source.wireId)! }, grant, (row) =>
        capable(holder, row).some((method) => verified(holder, row, method)),
      ),
    );
  }

  function evaluate(call: PolicyCall, now: number): PolicyDecision {
    const { caller, requirements, answers = new Map<MemberId, MemberId>(), frozen, requestedWire } = call;
    if (
      !requirements.length ||
      !callerLeaves(graph, caller).size ||
      (frozen && frozen.length !== requirements.length)
    )
      return { verdict: "refuse", reason: "missing" };
    if (answers.size && !frozen) return { verdict: "refuse", reason: "infeasible" };
    const floors = (call.floors ?? []).map((row) => {
      if (row.kind !== "verification") throw new Error("Invalid verification floor");
      return normalizeWireRequirements({ requirements: [row] })[0]!;
    });
    const audience = requirements.map((need) =>
      effectiveAudience(graph, need, now).grants.filter((grant) => covers(grant, need, true)),
    );
    const paths = (leaf: MemberId, index: number, immediate: boolean, verified = call.verified) => {
      const leaves = callerLeaves(graph, leaf);
      const choices: WirePath[] = [];
      const seen = new Set<WireId>();
      for (const grant of audience[index]!) {
        if (!leaves.has(grant.leafId)) continue;
        const wireId = grant.source.wireId;
        if (seen.has(wireId)) continue;
        seen.add(wireId);
        const rows = unionRequirements([...conditions.get(wireId)!, ...floors]);
        const pending: WireRequirement[] = [];
        let available = true;
        for (const row of rows) {
          if (row.kind === "verification") {
            const methods = capable(leaf, row);
            if (!methods.length) available = false;
            if (!methods.some((method) => verified(leaf, row, method))) pending.push(row);
          } else if (immediate) {
            available = false;
          } else if (row.kind === "signed-check") {
            const state = call.signedCheck(row);
            if (state === "unavailable") available = false;
            if (state !== "ready") pending.push(row);
          } else if (!answers.has(row.memberId)) pending.push(row);
        }
        if (available && (!immediate || !pending.length)) choices.push({ wireId, rows, pending });
      }
      return choices.sort(
        (a, b) =>
          a.pending.length - b.pending.length ||
          a.rows.length - b.rows.length ||
          (a.wireId < b.wireId ? -1 : a.wireId > b.wireId ? 1 : 0),
      );
    };
    const canGrant = (leaf: MemberId, verified: PolicyCall["verified"]) =>
      !requestedWire || holds(leaf, requestedWire, now, verified);
    const reservedLeaves = new Set(answers.values());
    const immediate = new Map<MemberId, boolean>();
    function canAnswer(leaf: MemberId) {
      // A potential approver may still step up. Recorded answers require actual current proof.
      const proof = reservedLeaves.has(leaf) || call.denier === leaf ? call.answerVerified : () => true;
      if (!immediate.has(leaf))
        immediate.set(
          leaf,
          canGrant(leaf, proof) &&
            (call.answerGrants ?? []).every((grant) => holds(leaf, grant, now, proof)) &&
            requirements.every((_, i) => paths(leaf, i, true, proof).length > 0),
        );
      return immediate.get(leaf)!;
    }
    const principal = (leaf: MemberId) => principalOf(graph, leaf).id;
    function decide(selected: WirePath[], partial = false) {
      const rows = unionRequirements(selected.flatMap((path) => path.rows));
      const pending = unionRequirements(selected.flatMap((path) => path.pending));
      const approvals = rows.filter((row) => row.kind === "approval");
      const singleApproval = rows.length === 1 && approvals.length === 1;
      if (!partial && call.answerGrants?.length && (!singleApproval || answers.size !== 1)) return null;
      if (!partial && [...answers.keys()].some((id) => !approvals.some((row) => row.memberId === id)))
        return null;
      const options = approvals.map(({ memberId }) => {
        const reserved = answers.get(memberId);
        const members = graph.leavesOf.get(memberId)!;
        return [...graph.members.values()]
          .filter(
            (member) =>
              member.kind === "leaf" &&
              member.id !== EVERYONE_MEMBER_ID &&
              (!answers.has(memberId) || member.id === reserved) &&
              [...callerLeaves(graph, member.id)].some((id) => members.has(id)) &&
              (principal(member.id) !== principal(caller) ||
                (approvals.length === 1 && member.verifier === "person")) &&
              canAnswer(member.id),
          )
          .map((member) => member.id)
          .sort();
      });
      const choices = options.map((list) => [...new Set(list.map(principal))]);
      if (!distinctAssignment(choices)) return null;
      if (partial) return true;
      const eligible = new Map<MemberId, MemberId[]>();
      const deniers = new Map<MemberId, MemberId[]>();
      approvals.forEach(({ memberId }, i) => {
        if (answers.has(memberId)) return;
        // A denial ends the request without reserving an approval.
        deniers.set(
          memberId,
          options[i]!.filter((leaf) => principal(leaf) !== principal(caller)),
        );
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

    const alternatives: WirePath[][] = requirements.map((_, i) => paths(caller, i, false));
    const candidates = alternatives.map((choices, i) =>
      frozen ? choices.filter((path) => path.wireId === frozen[i]) : choices,
    );
    if (candidates.some((list) => !list.length)) return { verdict: "refuse", reason: "missing" };
    // Prune impossible assignments before expanding unrelated later targets.
    for (const list of alternatives) {
      for (let i = list.length - 1; i >= 0; i--) if (!decide([list[i]!], true)) list.splice(i, 1);
    }
    const selected: WirePath[] = [];
    const indices = candidates.map(() => 0);
    let insufficientGrant = false;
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
      if (++visits > 4096) return fallback ?? { verdict: "refuse", reason: "search-limit" };
      indices[depth] = indices[depth]! + 1;
      const prefix = [...selected, path];
      if (prefix.length < candidates.length) {
        if (decide(prefix, true)) selected.push(path);
        continue;
      }
      const decision = decide(prefix);
      if (!decision || decision === true) continue;
      const selectedKeys = new Set(decision.rows.map(requirementKey));
      const covered: PolicyCall["verified"] = (_, row) => selectedKeys.has(requirementKey(row));
      if (canGrant(caller, covered)) return decision;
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
        const missing = [...extra.values()].filter(
          (row) => !capable(caller, row).some((m) => call.verified(caller, row, m)),
        );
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
    return fallback ?? { verdict: "refuse", reason: insufficientGrant ? "grant-above-caller" : "infeasible" };
  }
  return { evaluate, holds, checkK105: (now: number) => checkK105(graph, now, viable) };
}
