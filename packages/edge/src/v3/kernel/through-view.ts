// What somebody does through a view of kitshn, such as the Map (`access/view`). The page of kitshn names the view of each
// call (`VIEW_HEADER`), never the view itself. A call without one is the act of the person, as in a panel of kitshn, on
// the command line or by MCP. The name only takes away: the person needs the same shares as without it.
import {
  canonicalJson,
  evaluateRule,
  isView,
  refusalSentence,
  viewHalf,
  viewRefusal,
  type Ask,
  type CardId,
  cardTarget,
  type Graph,
  type MemberId,
  type Refuse,
  type Requirement,
  type WireGrant,
} from "@kitshn/core";
import { operationSet } from "@kitshn/core/client";
import { actingPage, NO_YES, SAID_YES, saidYesNow, type Through } from "./acting.ts";
import { ALL_OF_KITSHN, giftsNeed, holdsKitshn, moreThanHeld } from "./gives.ts";
import { OpFailure, refused } from "./op.ts";
import { viewName } from "./shown-members.ts";

export interface ViewNeeds {
  readonly requirements: readonly Requirement[];
  /** The share that the call makes. */
  readonly grant?: WireGrant | undefined;
}

/** What its `state` answers for a view (`useCut`). */
export const IN_ITS_STATE = operationSet("state.read", "state.access");
/** An operation that says nothing of what it needs, so no view runs it. */
export const noNeeds = (op: string) =>
  refused({ reason: IN_ITS_STATE.has(op) ? "view-has-state" : "view-not-compared", op });

/**
 * For a call that no gate looks at, because its handler checks the person itself or an earlier approval covers it.
 * `requirements`: what the operation says that it needs. One that says nothing has nothing to compare, so no view runs it.
 * `needsNobody`: people said yes to this call through this view already, or it only looks, so no page asks before it.
 */
export function checkUngated(
  graph: Graph,
  through: Through,
  op: string,
  requirements: readonly Requirement[],
  now: number,
  needsNobody?: "approved" | "only looks",
): void {
  if (through.view === undefined) return;
  if (requirements.length === 0) throw noNeeds(op);
  const asks = checkView(graph, through, { requirements }, now);
  if (asks === null || needsNobody === "approved" || (needsNobody && asks.pending.length === 0)) return;
  const view = viewName(graph, through.view, through.memberId);
  throw refused(
    asks.atPage ? { reason: "view-asks-on-page", view, for: "yes" } : { reason: "view-asks-too", view },
  );
}

/**
 * What the shares of the view still ask for after the yes at the page. The rule adds whom the person needs for it, and their
 * own shares ask those already. null: nothing.
 */
function beyondPerson(
  graph: Graph,
  { memberId, passkey }: Through,
  requirements: readonly Requirement[],
  its: Ask,
  now: number,
): Ask | null {
  const page = { ...SAID_YES, person: memberId, passkey };
  const own = evaluateRule(graph, { caller: memberId, passkey, requirements, page }, now);
  const theirs = new Set(own.verdict === "ask" ? own.pending.map((each) => canonicalJson(each)) : []);
  const pending = its.pending.filter((each) => !theirs.has(canonicalJson(each)));
  return pending.length === 0 ? null : { ...its, pending };
}

/** It would ask this person, and their yes counts only for what they may do themselves. So the view lacks nothing. */
const onlyPerson = (its: Refuse) =>
  its.reason === "missing" && its.missing.every(({ atPage }) => atPage === "cannot");
/** Whether the view would ask its person for this, and only they lack the right to it as they are here now. */
export function waitsForPerson(
  graph: Graph,
  { memberId, passkey, view }: Through,
  { requirements, grant }: ViewNeeds,
  now: number,
): boolean {
  if (view === undefined) return false;
  const its = viewHalf(
    graph,
    { caller: memberId, passkey, requirements, view, page: actingPage(), grant },
    now,
  );
  return its?.verdict === "refuse" && onlyPerson(its);
}

/**
 * Whether the view of this call may do it. Throws why not, in words that name the view. Else whom its share asks, or null
 * where it asks nobody. A yes that the person at the page gave to this call counts (`acting.ts`).
 */
export function checkView(
  graph: Graph,
  { memberId, passkey, view }: Through,
  { requirements, grant }: ViewNeeds,
  now: number,
): Ask | null {
  if (view === undefined) return null;
  const call = { caller: memberId, passkey, requirements, view, page: actingPage(), grant };
  const its = viewHalf(graph, call, now);
  if (its === null) throw refused({ reason: "view-gone" });
  if (its.verdict === "run") return null;
  if (its.verdict === "ask")
    return saidYesNow() ? beyondPerson(graph, { memberId, passkey }, requirements, its, now) : its;
  const passkeyHelps = !passkey && viewHalf(graph, { ...call, passkey: true }, now)?.verdict !== "refuse";
  // A share with several approvals is not in this graph, so only an outright yes says that the person may.
  const { verdict } = evaluateRule(graph, { caller: memberId, passkey: true, requirements }, now);
  const holds = onlyPerson(its);
  throw no(
    graph,
    { view, memberId },
    holds ? "person" : verdict === "run" ? "view" : "both",
    passkeyHelps ? requirements : null,
  );
}

/**
 * Why the view may not read this card, for a route that is no operation. No request can ask somebody for it. A share that
 * asks the person at the page lets it read, as it lets it read the map: a question comes before a change.
 */
export function viewReadRefusal(
  graph: Graph,
  through: Through,
  cardId: CardId,
  now: number,
): OpFailure | null {
  try {
    const need = { ...cardTarget(cardId), level: "view", op: "state.read" } as const;
    const asks = checkView(graph, through, { requirements: [need] }, now);
    return asks && asks.pending.length > 0
      ? no(graph, { view: through.view!, memberId: through.memberId }, "view", null)
      : null;
  } catch (cause) {
    if (cause instanceof OpFailure) return cause;
    throw cause;
  }
}

/**
 * Whether the view holds this too, for what a call does at a level above the one that it needs, such as the rule of a
 * row. Nobody is asked for it here: only a yes counts that the call has, of the person at the page or of `asked`.
 */
export function viewHolds(
  graph: Graph,
  through: Through,
  requirements: readonly Requirement[],
  now: number,
  { asked, looks }: { readonly asked?: MemberId | undefined; readonly looks: boolean },
): boolean {
  try {
    const asks = checkView(graph, through, { requirements }, now);
    if (asks === null) return true;
    if (asks.atPage && !looks) return false;
    return asks.pending.every(({ approvers }) => asked !== undefined && approvers.includes(asked));
  } catch (cause) {
    if (cause instanceof OpFailure) return false;
    throw cause;
  }
}

const no = (
  graph: Graph,
  { view, memberId: reader }: { readonly view: MemberId; readonly memberId: MemberId },
  lacks: "person" | "view" | "both",
  /** What a passkey would open. null: none helps. */
  passkey: readonly Requirement[] | null,
) =>
  new OpFailure(
    passkey ? "passkey" : "refused",
    refusalSentence(viewRefusal({ lacks, passkeyHelps: passkey !== null }, viewName(graph, view, reader))),
    passkey ?? undefined,
  );

/** The same for easier conditions (`holdsKitshn`). */
export function viewHoldsKitshn(graph: Graph, { memberId, passkey, view }: Through, now: number): void {
  if (view === undefined) return;
  const holds = (proved: boolean) =>
    holdsKitshn(graph, [{ memberId: view, passkey: proved, said: saidYesNow() }], now);
  if (!holds(passkey))
    throw no(graph, { view, memberId }, "view", !passkey && holds(true) ? [ALL_OF_KITSHN] : null);
}
/** The view gives nobody more than it holds either, whoever approved the change (`gives.ts`). */
export function viewGivesNoMore(
  before: Graph,
  after: Graph,
  { memberId, passkey, view }: Through,
  now: number,
  /** The person at the page confirms it, or is asked right after this. */
  said = saidYesNow(),
): void {
  if (view === undefined) return;
  const gives = (proved: boolean) =>
    moreThanHeld(before, after, [{ memberId: view, passkey: proved, said }], false, now);
  const gifts = gives(passkey);
  if (gifts.length > 0)
    throw no(
      before,
      { view, memberId },
      "view",
      !passkey && gives(true).length === 0 ? giftsNeed(gifts) : null,
    );
}

/**
 * Whether the view through which somebody asked still lets them, for an open request. Whoever answers it can take hours,
 * and the call looks once more when it runs. `asked`: the share of the view asks this Member, so it has to do so still.
 * `said`: the person confirmed it at their page when they asked.
 */
export function viewStillMay(
  graph: Graph,
  { memberId, view }: Pick<Through, "memberId" | "view">,
  needs: ViewNeeds,
  now: number,
  {
    asked,
    said = false,
  }: { readonly asked?: MemberId | undefined; readonly said?: boolean | undefined } = {},
): boolean {
  if (view === undefined) return true;
  if (!isView(graph.members.get(view))) return false;
  // Whether they prove a passkey counts when the call runs.
  const call = { caller: memberId, passkey: true, view, page: said ? SAID_YES : NO_YES, ...needs };
  const half = viewHalf(graph, call, now);
  if (half?.verdict !== "ask") return half?.verdict === "run" && asked === undefined;
  if (half.atPage) return false;
  const through = { memberId, passkey: true };
  const its = said ? beyondPerson(graph, through, needs.requirements, half, now) : half;
  if (asked === undefined) return its === null;
  return its?.pending.every(({ approvers }) => approvers.includes(asked)) === true;
}
