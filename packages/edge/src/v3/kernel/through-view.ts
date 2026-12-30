// What somebody does through a view of kitshn, such as the Map (`access/view`). The page of kitshn names the view of each
// call (`VIEW_HEADER`), never the view itself. A call without one is the act of the person, as in a panel of kitshn, on
// the command line or by MCP. The name only takes away: the person needs the same shares as without it.
import {
  evaluateRule,
  isView,
  refusalSentence,
  viewHalf,
  viewRefusal,
  type Ask,
  type Graph,
  type MemberId,
  type Requirement,
  type WireGrant,
} from "@kitshn/core";
import { NO_YES, type Through } from "./acting.ts";
import { moreThanHeld } from "./gives.ts";
import { OpFailure, refused } from "./op.ts";
import { publicName } from "./shown-members.ts";

export interface ViewNeeds {
  readonly requirements: readonly Requirement[];
  /** The share that the call makes. */
  readonly grant?: WireGrant | undefined;
}

/**
 * For a call that no gate looks at, because its handler checks the person itself or an earlier approval covers it.
 * `requirements`: what the operation says that it needs. One that says nothing has nothing to compare, so no view runs it.
 * `approved`: people said yes to this call through this view already.
 */
export function checkUngated(
  graph: Graph,
  through: Through,
  op: string,
  requirements: readonly Requirement[],
  now: number,
  approved = false,
): void {
  if (through.view === undefined) return;
  if (requirements.length === 0) throw refused({ reason: "view-not-compared", op });
  if (checkView(graph, through, { requirements }, now) !== null && !approved)
    throw refused({ reason: "view-asks-too", view: publicName(graph, through.view) });
}

/**
 * Whether the view of this call may do it. Throws why not, in words that name the view. Else whom its share asks, or null
 * where it asks nobody.
 */
export function checkView(
  graph: Graph,
  { memberId, passkey, view }: Through,
  { requirements, grant }: ViewNeeds,
  now: number,
): Ask["pending"] | null {
  if (view === undefined) return null;
  const call = { caller: memberId, passkey, requirements, view, page: NO_YES, grant };
  const its = viewHalf(graph, call, now);
  if (its === null) throw refused({ reason: "view-gone" });
  if (its.verdict === "run") return null;
  if (its.verdict === "ask" && !its.atPage) return its.pending;
  const passkeyHelps = !passkey && viewHalf(graph, { ...call, passkey: true }, now)?.verdict !== "refuse";
  // A share with several approvals is not in this graph, so only an outright yes says that the person may.
  const { verdict } = evaluateRule(graph, { caller: memberId, passkey: true, requirements }, now);
  throw no(graph, view, verdict === "run" ? "view" : "both", passkeyHelps && its.verdict === "refuse");
}

/** Why the view may not do this one thing, for a route that is no operation. No request can ask somebody for it. */
export function viewRefuses(
  graph: Graph,
  through: Through,
  need: Requirement,
  now: number,
): OpFailure | null {
  try {
    const asks = checkView(graph, through, { requirements: [need] }, now);
    return asks && no(graph, through.view!, "view", false);
  } catch (cause) {
    if (cause instanceof OpFailure) return cause;
    throw cause;
  }
}

const no = (graph: Graph, view: MemberId, lacks: "view" | "both", passkeyHelps: boolean) =>
  new OpFailure(
    passkeyHelps ? "passkey" : "refused",
    refusalSentence(viewRefusal({ lacks, passkeyHelps }, publicName(graph, view))),
  );

/** The view gives nobody more than it holds either, whoever approved the change (`gives.ts`). */
export function viewGivesNoMore(before: Graph, after: Graph, { passkey, view }: Through, now: number): void {
  if (view === undefined) return;
  const gives = (proved: boolean) =>
    moreThanHeld(before, after, [{ memberId: view, passkey: proved }], false, now).length > 0;
  if (gives(passkey)) throw no(before, view, "view", !passkey && !gives(true));
}

/**
 * Whether the view through which somebody asked still lets them, for an open request. Whoever answers it can take hours,
 * and the call looks once more when it runs. `asked`: the share of the view asks this Member, so it has to do so still.
 */
export function viewStillMay(
  graph: Graph,
  { memberId, view }: Pick<Through, "memberId" | "view">,
  needs: ViewNeeds,
  now: number,
  asked?: MemberId,
): boolean {
  if (view === undefined) return true;
  if (!isView(graph.members.get(view))) return false;
  // Whether they prove a passkey counts when the call runs.
  const call = { caller: memberId, passkey: true, view, page: NO_YES, ...needs };
  const its = viewHalf(graph, call, now);
  if (asked === undefined) return its?.verdict === "run";
  return (
    its?.verdict === "ask" && !its.atPage && its.pending.every(({ approvers }) => approvers.includes(asked))
  );
}
