// Some calls are for a person to decide, whatever Wires the caller holds (`personPasskey` of an op).
import {
  canUsePasskey,
  checkK105,
  covers,
  effectiveAudience,
  effectiveWires,
  evaluateAnswer,
  type evaluateRule,
  EVERYONE_MEMBER_ID,
  getLeaf,
  isStandardVerifier,
  isActive,
  KITSHN_ROOM_ID,
  leavesOf,
  roomTarget,
  type AnswerRequest,
  type Graph,
  type MemberId,
  type Requirement,
} from "@kitshn/core";

export const isPerson = (graph: Graph, id: string) => {
  const member = graph.members.get(id as MemberId);
  return member?.kind === "leaf" && member.verifier === "person";
};

/**
 * The Members that hold the requirement outright and have a person in them. A request names one of them, and only its
 * people can answer: so a Member with an owner comes first, and then the one with the most people.
 */
function peopleWhoHold(graph: Graph, requirement: Requirement, now: number): MemberId[] {
  const holders = new Set(
    effectiveAudience(graph, requirement, now)
      .grants.filter(
        (grant) => grant.asks === null && isPerson(graph, grant.leafId) && covers(grant, requirement, true),
      )
      .map((grant) => grant.source.who),
  );
  const top = checkK105(graph, now);
  const owners = new Set(top.ok ? top.owners : []);
  const rank = (id: MemberId) => {
    const people = [...leavesOf(graph, id)].filter((leaf) => getLeaf(graph, leaf).verifier === "person");
    return people.length + (people.some((leaf) => owners.has(leaf)) ? graph.members.size : 0);
  };
  return [...holders].sort((a, b) => rank(b) - rank(a) || (a < b ? -1 : 1));
}

/** The Ask of an agent whose Wires cover the call, for a call that a person decides. */
export const askPerson = (
  graph: Graph,
  requirements: readonly Requirement[],
  now: number,
): Extract<ReturnType<typeof evaluateRule>, { verdict: "ask" }> => ({
  verdict: "ask",
  pending: requirements.map((requirement) => ({
    requirement,
    approvers: peopleWhoHold(graph, requirement, now),
  })),
});

/** The Ask of a call that gives more than its caller holds: one owner, who holds everything for good. */
export const askOwner = (
  graph: Graph,
  requirements: readonly Requirement[],
  now: number,
): ReturnType<typeof askPerson> => {
  const top = { ...roomTarget(KITSHN_ROOM_ID), level: "control", op: null } as const;
  const owners = checkK105(graph, now);
  const approvers = peopleWhoHold(graph, top, now).filter(
    (id) => owners.ok && owners.owners.some((owner) => leavesOf(graph, id).has(owner)),
  );
  return { verdict: "ask", pending: requirements.map((requirement) => ({ requirement, approvers })) };
};

/** The leaves that may answer for a Member. Everyone stands for each login. */
export function loginsOf(graph: Graph, approverId: MemberId): MemberId[] {
  const leaves = leavesOf(graph, approverId);
  const asked = leaves.has(EVERYONE_MEMBER_ID) ? graph.members.keys() : leaves;
  return [...asked].filter((id) => {
    const member = graph.members.get(id);
    return member?.kind === "leaf" && id !== EVERYONE_MEMBER_ID && isStandardVerifier(member.verifier);
  });
}

/**
 * Whether one of these leaves can say yes to one of these calls at this moment, by the rule that judges the answer. A
 * leaf that may use a passkey counts as if it did, because the answer can still ask for it.
 */
export const canAnswer = (
  graph: Graph,
  leaves: Iterable<MemberId>,
  ask: Omit<AnswerRequest["ask"], "requirements">,
  calls: readonly (readonly Requirement[])[],
  now: number,
): boolean =>
  [...leaves].some((approver) => {
    const passkey = canUsePasskey(getLeaf(graph, approver).verifier);
    return calls.some(
      (requirements) =>
        evaluateAnswer(graph, { approver, passkey, ask: { ...ask, requirements }, grant: null }, now)
          .verdict === "run",
    );
  });

/** The Members with a `control` Wire on the top Room that asks nobody. A permanent one comes first. */
export const mapHolders = (graph: Graph, now: number): MemberId[] => [
  ...new Set(
    effectiveWires(graph, roomTarget(KITSHN_ROOM_ID))
      .filter((wire) => isActive(wire, now) && wire.level === "control" && wire.asks === null)
      .toSorted((a, b) => Number(a.endsAt !== null) - Number(b.endsAt !== null) || (a.id < b.id ? -1 : 1))
      .map((wire) => wire.who),
  ),
];
