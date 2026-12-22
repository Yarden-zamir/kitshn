// Some calls are for a person to decide, whatever Wires the caller holds: an agent with `control` may ask, and a person
// says yes. The rule stays the one rule; this only takes a Run back for a caller that is not that person.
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

/** `login`: a signed-in person. `passkey`: a person who proves a passkey for this call. */
export type PersonProof = "login" | "passkey";
type Verdict = ReturnType<typeof evaluateRule>;

const isPerson = (graph: Graph, memberId: MemberId) => {
  const member = graph.members.get(memberId);
  return member?.kind === "leaf" && member.verifier === "person";
};

/** Whether this caller may make the decision itself. `passkey`: it may, once it confirms with one. */
export const personProblem = (
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  proof: PersonProof,
): "person" | "passkey" | null =>
  !isPerson(graph, caller.memberId) ? "person" : proof === "passkey" && !caller.passkey ? "passkey" : null;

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

/**
 * The verdict for a call that needs a person. An agent that would run it asks instead, and a person without the passkey
 * confirms with it first. Any other verdict stays.
 */
export function personVerdict<Rule extends Verdict>(
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  proof: PersonProof,
  requirements: readonly Requirement[],
  verdict: Rule,
  now: number,
): Rule | Extract<Verdict, { verdict: "ask" }> | { readonly verdict: "passkey" } {
  if (verdict.verdict !== "run") return verdict;
  const problem = personProblem(graph, caller, proof);
  if (problem === null) return verdict;
  if (problem === "passkey") return { verdict: "passkey" };
  return {
    verdict: "ask",
    pending: requirements.map((requirement) => ({
      requirement,
      approvers: peopleWhoHold(graph, requirement, now),
    })),
  };
}
