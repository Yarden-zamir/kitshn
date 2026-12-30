// With combined approvals only a person can answer a request, on its page. A share whose approver holds no person would
// ask nobody then, so kitshn does not turn them on while there is one.
import {
  distinctAssignment,
  EVERYONE_MEMBER_ID,
  type Graph,
  isActive,
  isApprover,
  leavesOf,
  mayHoldDuty,
  type MemberId,
  normalizeWireRequirements,
  principalOf,
  type Wire,
} from "@kitshn/core";
import { combinedRequirements, reviewGraph } from "./graph.ts";
import { isPerson } from "./person-gate.ts";

/** The shares that ask for an approval which no person can give, for one of those who have the share. */
export function sharesWithoutPerson(graph: Graph, now: number): Wire[] {
  const logins = [...graph.members.values()].flatMap((member) =>
    member.kind === "leaf" && member.id !== EVERYONE_MEMBER_ID && mayHoldDuty(member) ? [member.id] : [],
  );
  const people = logins.filter((id) => isPerson(graph, id));
  return [...reviewGraph(graph).wires.values()].filter((wire) => {
    if (!isActive(wire, now)) return false;
    const rows = combinedRequirements(graph, wire.id) ?? normalizeWireRequirements(wire);
    const approvals = rows.filter((row) => row.kind === "approval");
    if (approvals.length === 0) return false;
    const named = approvals.map(({ memberId }) => graph.leavesOf.get(memberId) ?? new Set<MemberId>());
    if (named.some((leaves) => !people.some((id) => leaves.has(id) || leaves.has(EVERYONE_MEMBER_ID))))
      return true;
    /** Several approvals need a different person each, and nobody approves for themselves where the share says so. */
    const canAll = (approvers: readonly MemberId[], caller: MemberId) =>
      distinctAssignment(
        approvals.map(({ memberId, self }) =>
          approvers
            .filter((id) => isApprover(graph, id, memberId, caller, self))
            .map((id) => principalOf(graph, id).id),
        ),
      );
    return [...leavesOf(graph, wire.who)].some(
      (caller) => caller !== EVERYONE_MEMBER_ID && !canAll(people, caller) && canAll(logins, caller),
    );
  });
}
