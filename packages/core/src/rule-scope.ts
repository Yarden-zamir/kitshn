import { effectiveAudience, type Audience, type Grant } from "./audience.ts";
import { mayHoldDuty } from "./guest.ts";
import {
  asTarget,
  atLeast,
  callerLeaves,
  getLeaf,
  leavesOf,
  opPatternCovers,
  targetKey,
  type Graph,
  type Level,
  type MemberId,
} from "./model.ts";
import type { Requirement } from "./rule.ts";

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

/** Whether `leaf` answers for the approver `approval`. A guest can only confirm a request of their own (`access/guest`). */
export function isApprover(graph: Graph, leaf: MemberId, approval: MemberId, caller: MemberId) {
  if (leaf !== caller && !mayHoldDuty(getLeaf(graph, leaf))) return false;
  const members = leavesOf(graph, approval);
  return [...callerLeaves(graph, leaf)].some((id) => members.has(id));
}
