// With combined approvals only a person can answer a request, on its page. A share whose approver holds no person would
// ask nobody then, so kitshn does not turn them on while there is one.
import {
  callerLeaves,
  canUsePasskey,
  coversGrant,
  distinctAssignment,
  EVERYONE_MEMBER_ID,
  getLeaf,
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
  const review = reviewGraph(graph);
  const groups = new Map<MemberId, readonly MemberId[]>();
  /** The logins of an approver, looked up once: a kitshn can have many shares that ask the same people. */
  const inside = (approver: MemberId) => {
    let found = groups.get(approver);
    if (!found) {
      const leaves = leavesOf(graph, approver);
      found = logins.filter((id) => [...callerLeaves(graph, id)].some((each) => leaves.has(each)));
      groups.set(approver, found);
    }
    return found;
  };
  const persons = new Set(people);
  return [...review.wires.values()].filter((wire) => {
    if (!isActive(wire, now)) return false;
    const rows = combinedRequirements(graph, wire.id) ?? normalizeWireRequirements(wire);
    const approvals = rows.filter((row) => row.kind === "approval");
    if (approvals.length === 0) return false;
    const named = approvals.map(({ memberId }) => graph.leavesOf.get(memberId) ?? new Set<MemberId>());
    if (named.some((leaves) => !people.some((id) => leaves.has(id) || leaves.has(EVERYONE_MEMBER_ID))))
      return true;
    // Without an agent among the approvers, the same people can answer as before.
    if (approvals.every(({ memberId }) => inside(memberId).every((id) => persons.has(id)))) return false;
    const known = new Map<MemberId, boolean>();
    /** Whether this login holds all that the share gives, with no yes of somebody else. Else its own yes gives nothing. */
    const holds = (id: MemberId): boolean => {
      const before = known.get(id);
      if (before !== undefined) return before;
      const passkey = canUsePasskey(getLeaf(graph, id).verifier);
      const alone = coversGrant(review, id, { ...wire, endsAt: now }, now, (held) =>
        (combinedRequirements(graph, held.source.wireId) ?? normalizeWireRequirements(held)).every(
          (row) => row.kind === "verification" && passkey,
        ),
      );
      known.set(id, alone);
      return alone;
    };
    /** Several approvals need a different person each, and nobody approves for themselves where the share says so. */
    const canAll = (caller: MemberId, onlyPeople: boolean, able: (id: MemberId) => boolean) =>
      distinctAssignment(
        approvals.map(({ memberId, self }) =>
          inside(memberId)
            .filter(
              (id) =>
                (!onlyPeople || persons.has(id)) && isApprover(graph, id, memberId, caller, self) && able(id),
            )
            .map((id) => principalOf(graph, id).id),
        ),
      );
    const anybody = () => true;
    const leaves = leavesOf(graph, wire.who);
    // Everyone stands for each login.
    return (leaves.has(EVERYONE_MEMBER_ID) ? logins : [...leaves]).some((caller) =>
      [anybody, holds].some((able) => !canAll(caller, true, able) && canAll(caller, false, able)),
    );
  });
}
