// Some calls are for a person to decide, whatever Wires the caller holds (`personPasskey` of an op).
import {
  checkK105,
  covers,
  effectiveAudience,
  type evaluateRule,
  getLeaf,
  leavesOf,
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
