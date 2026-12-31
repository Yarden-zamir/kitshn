import { grantsOn, type Grant } from "./audience.ts";
import { mayHoldDuty } from "./guest.ts";
import {
  AT_PAGE,
  EVERYONE_MEMBER_ID,
  asTarget,
  atLeast,
  callerLeaves,
  getLeaf,
  leavesOf,
  opPatternCovers,
  isView,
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
  const cache = new Map<string, readonly Grant[]>();
  const grants = requirements.map((need) => {
    const key = targetKey(need);
    const all = cache.get(key) ?? grantsOn(graph, asTarget(need), now);
    cache.set(key, all);
    return all.filter((grant) => covers(grant, need, passkey === "defer" || passkey));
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

/** Whom a call can ask for one of its requirements. */
export interface Askable {
  /** The Members, and whether one of the shares that name them lets the caller approve it themselves. */
  readonly approvers: ReadonlyMap<MemberId, boolean>;
  /** One of the shares asks the person at the page. */
  readonly atPage: boolean;
}
/**
 * Whom this call can ask, for each of its requirements, through the shares that let this caller ask with the proof that
 * they have. null: they need no approval.
 */
export const askable = (
  graph: Graph,
  { caller, passkey, requirements }: CallRequest,
  now: number,
): readonly (Askable | null)[] =>
  ruleScope(graph, requirements, now, passkey)
    .candidates(caller)
    .map((mine) => {
      const approvers = new Map<MemberId, boolean>();
      let atPage = false;
      for (const { asks, self } of mine) {
        if (asks === null) return null;
        if (asks === AT_PAGE) atPage = true;
        else approvers.set(asks, approvers.get(asks) === true || self !== false);
      }
      return { approvers, atPage };
    });

/** In `gains`: this login alone does not count, and another login of the same person still does. */
export const loginAlone = (id: MemberId) => `login:${id}` as MemberId;

/**
 * Whether `leaf` may give the approval of `approval`. For a request of their own, a person may only if `self` says so,
 * and from a login of theirs, never from a token. A guest can only confirm a request of their own (`access/guest`).
 * Nobody approves what gives them more (`gains`).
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
  if (gains.includes(loginAlone(leaf))) return false;
  if (gains.some((id) => graph.members.has(id) && principal(id) === principal(leaf))) return false;
  if (own ? !self || member.verifier !== "person" : !mayHoldDuty(member)) return false;
  const members = leavesOf(graph, approval);
  return [...callerLeaves(graph, leaf)].some((id) => members.has(id));
}

/**
 * Whom to ask `isApprover` about, in the order of `all`, which has every login in the order of their IDs. They cannot
 * disagree: its last line refuses every login where neither it nor Everyone is in the same `leavesOf(approval)`.
 */
export function canBeApprovers(
  graph: Graph,
  approval: MemberId,
  all: readonly MemberId[],
): readonly MemberId[] {
  const members = leavesOf(graph, approval);
  return members.has(EVERYONE_MEMBER_ID) ? all : [...members].sort();
}

/** Whether the choice `self` of this approver can matter for the people who get the share. */
export function mayAskThemselves(graph: Graph, who: MemberId, approver: MemberId) {
  // `everyone` stands for each login, and so does a view: whoever uses it is the one who asks.
  const loginsOf = (id: MemberId) => {
    const leaves = leavesOf(graph, id);
    return leaves.has(EVERYONE_MEMBER_ID) || isView(graph.members.get(id))
      ? [...graph.members.values()].filter(isLeaf)
      : [...leaves].map((leaf) => getLeaf(graph, leaf));
  };
  const asking = new Set(loginsOf(who).map(({ id }) => principalOf(graph, id).id));
  return loginsOf(approver).some(
    ({ id, verifier }) => verifier === "person" && asking.has(principalOf(graph, id).id),
  );
}
