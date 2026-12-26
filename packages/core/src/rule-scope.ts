import { effectiveAudience, type Audience, type Grant } from "./audience.ts";
import { mayHoldDuty } from "./guest.ts";
import {
  EVERYONE_MEMBER_ID,
  asTarget,
  atLeast,
  callerLeaves,
  getLeaf,
  leavesOf,
  opPatternCovers,
  targetKey,
  type Graph,
  type LeafMember,
  type Level,
  type Member,
  type MemberId,
  principalOf,
} from "./model.ts";
import type { CallRequest, Requirement } from "./rule.ts";

const isLeaf = (member: Member): member is LeafMember => member.kind === "leaf";

/** `op: null` is the full level, which only an `ops: null` Wire covers: `ops: ["*"]` covers every op, not the level. */
const opsCover = (ops: readonly string[] | null, op: string | null) =>
  op === null ? ops === null : ops === null || ops.some((pattern) => opPatternCovers(pattern, op));

export const coversScope = (grant: Pick<Grant, "level" | "ops">, level: Level, op: string | null) =>
  atLeast(grant.level, level) && opsCover(grant.ops, op);

export const covers = (grant: Grant, requirement: Requirement, passkey: boolean) =>
  coversScope(grant, requirement.level, requirement.op) && (!grant.needsPasskey || passkey);

/** Defer proof only for structural delegation or when individual verification rows enforce it. */
export function ruleScope(
  graph: Graph,
  requirements: readonly Requirement[],
  now: number,
  passkey: boolean | "defer",
) {
  if (!requirements.length) throw new Error("A call needs at least one requirement");
  const cache = new Map<string, Audience>();
  const grants = requirements.map((need) => {
    const key = targetKey(need);
    const audience = cache.get(key) ?? effectiveAudience(graph, asTarget(need), now);
    cache.set(key, audience);
    return audience.grants.filter((grant) => covers(grant, need, passkey === "defer" || passkey));
  });
  function candidates(leaf: MemberId) {
    const leaves = callerLeaves(graph, leaf);
    return grants.map((list) => list.filter((grant) => leaves.has(grant.leafId)));
  }
  return {
    candidates,
    canRun: (leaf: MemberId, immediate: (grant: Grant) => boolean) =>
      candidates(leaf).every((list) => list.some(immediate)),
  };
}

/**
 * Whom this call can ask, for each of its requirements: the approvers of the shares that let this caller ask with the
 * proof that they have, and whether one of those shares lets them approve it themselves. null: they need no approval.
 */
export const askable = (
  graph: Graph,
  { caller, passkey, requirements }: CallRequest,
  now: number,
): readonly (ReadonlyMap<MemberId, boolean> | null)[] =>
  ruleScope(graph, requirements, now, passkey)
    .candidates(caller)
    .map((mine) => {
      const approvers = new Map<MemberId, boolean>();
      for (const { asks, self } of mine) {
        if (asks === null) return null;
        approvers.set(asks, approvers.get(asks) === true || self !== false);
      }
      return approvers;
    });

/**
 * Whether `leaf` may give the approval of `approval`. For a request of their own, a person may only if `self` says so,
 * and from a login of theirs, never from a token. A guest can only confirm a request of their own (`access/guest`).
 * Nobody approves what gives them more (`gains`), and no login approves what the one who brought it here asks: they may
 * hold it themselves.
 */
export function isApprover(
  graph: Graph,
  leaf: MemberId,
  approval: MemberId,
  caller: MemberId,
  self: boolean,
  gains: readonly MemberId[] = [],
) {
  const member = getLeaf(graph, leaf);
  const principal = (id: MemberId) => principalOf(graph, id).id;
  const own = principal(leaf) === principal(caller);
  if (gains.some((id) => graph.members.has(id) && principal(id) === principal(leaf))) return false;
  const { broughtBy } = member;
  if (broughtBy !== undefined && graph.members.has(broughtBy) && principal(broughtBy) === principal(caller))
    return false;
  if (own ? !self || member.verifier !== "person" : !mayHoldDuty(member)) return false;
  const members = leavesOf(graph, approval);
  return [...callerLeaves(graph, leaf)].some((id) => members.has(id));
}

/** Whether the choice `self` of this approver can matter for the people who get the share. */
export function mayAskThemselves(graph: Graph, who: MemberId, approver: MemberId) {
  // `everyone` stands for each login.
  const loginsOf = (id: MemberId) => {
    const leaves = leavesOf(graph, id);
    return leaves.has(EVERYONE_MEMBER_ID)
      ? [...graph.members.values()].filter(isLeaf)
      : [...leaves].map((leaf) => getLeaf(graph, leaf));
  };
  const asking = new Set(loginsOf(who).map(({ id }) => principalOf(graph, id).id));
  return loginsOf(approver).some(
    ({ id, verifier }) => verifier === "person" && asking.has(principalOf(graph, id).id),
  );
}
