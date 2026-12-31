// `access/view` (docs/internals/access.md): what somebody does through a view of kitshn, such as the Map, is the smaller
// of two: what they may do, and what the Wires of the view allow. `evaluateRule` runs once for each, and both must say
// yes. There is no second rule for views.
import { canonicalJson } from "./ask.ts";
import { AT_PAGE, asTarget, isView, type Graph, type MemberId } from "./model.ts";
import {
  evaluateRule,
  holdsGrant,
  isOwnPage,
  type Ask,
  type CallRequest,
  type PageOfCall,
  type Refuse,
  provesPasskey,
  saidYes,
  type Requirement,
  type Run,
  type WireGrant,
} from "./rule.ts";
import type { Refusal } from "./refusal.ts";

/** A call of a person through a view. It always runs on their own page. */
export interface ViewCall extends Omit<CallRequest, "page"> {
  /** The Member of the view. Its id comes from the page, so it can be anything. */
  readonly view: MemberId;
  readonly page: Omit<PageOfCall, "person" | "passkey">;
  /** The Wire that the call makes. Neither of the two passes on more than it holds. */
  readonly grant?: WireGrant | undefined;
}
export interface ViewRefuse {
  readonly verdict: "refuse";
  readonly lacks: "person" | "view" | "both";
  /** The refusal of the person, the same as without a view. null: they may do it. */
  readonly person: Refuse | null;
  /**
   * What the view lacks, in the words of the call alone. It names no Wire and nobody who could help, because the person
   * may not see them.
   */
  readonly view: readonly Requirement[];
  /** The same call with a passkey session of the person would not refuse, whichever of the two needs it. */
  readonly passkeyHelps: boolean;
}

/** What a view may do here, whoever is at the page: one half of `evaluateViewRule`. null: there is no such view. */
export function viewHalf(graph: Graph, call: ViewCall, now: number): Run | Ask | Refuse | null {
  if (!isView(graph.members.get(call.view))) return null;
  // The passkey of its person counts for its Wires.
  return halfOf(graph, call, { caller: call.view, passkey: call.passkey }, now);
}

function halfOf(
  graph: Graph,
  call: ViewCall,
  one: Pick<CallRequest, "caller" | "passkey">,
  now: number,
): Run | Ask | Refuse {
  const { page: at, grant, ...request } = call;
  const page: PageOfCall = { ...at, person: request.caller, passkey: request.passkey };
  const rule = evaluateRule(graph, { ...request, ...one, page }, now);
  return grant && rule.verdict !== "refuse" ? giving(graph, one, grant, page, rule, now) : rule;
}

export function evaluateViewRule(graph: Graph, call: ViewCall, now: number): Run | Ask | ViewRefuse {
  const ownNeeds = call.requirements.filter((need) => !isOwnPage(need));
  const theirs: Run | Ask | Refuse =
    ownNeeds.length === 0 && call.requirements.length > 0
      ? { verdict: "run" }
      : halfOf(graph, { ...call, requirements: ownNeeds }, call, now);
  // A view that went meanwhile, or that never was one, may do nothing.
  const its = viewHalf(graph, call, now);
  if (theirs.verdict !== "refuse" && its && its.verdict !== "refuse") return both(theirs, its);
  const person = theirs.verdict === "refuse" ? theirs : null;
  const lacking = its === null ? call.requirements : its.verdict === "refuse" ? missingOf(its, call) : [];
  return {
    verdict: "refuse",
    lacks: person === null ? "view" : lacking.length > 0 ? "both" : "person",
    person,
    view: lacking,
    passkeyHelps:
      !call.passkey && evaluateViewRule(graph, { ...call, passkey: true }, now).verdict !== "refuse",
  };
}

/** What both ask for. Each keeps its own approvers, so the yes of the person at the page takes the place of no other. */
function both(...verdicts: readonly (Run | Ask)[]): Run | Ask {
  const asks = verdicts.filter((each) => each.verdict === "ask");
  if (asks.length === 0) return { verdict: "run" };
  const atPage = unique(asks.flatMap((ask) => ask.atPage ?? []));
  return {
    verdict: "ask",
    pending: unique(asks.flatMap((ask) => ask.pending)),
    ...(atPage.length > 0 ? { atPage } : {}),
  };
}

const afterYesAtPage = (grant: WireGrant): WireGrant =>
  grant.requirements === undefined
    ? { ...grant, asks: AT_PAGE }
    : { ...grant, requirements: [...grant.requirements, { kind: "page" }] };

/** The same verdict for a call that also makes a Wire: `caller` holds all of it, at once or after a yes at the page. */
function giving(
  graph: Graph,
  one: Pick<CallRequest, "caller" | "passkey">,
  grant: WireGrant,
  page: PageOfCall,
  rule: Run | Ask,
  now: number,
): Run | Ask | Refuse {
  const { caller } = one;
  const passkey = provesPasskey(graph, { ...one, page });
  if (holdsGrant(graph, caller, passkey, grant, now)) return rule;
  // What they hold only through a Wire that asks at the page, they pass on with that yes.
  if (!holdsGrant(graph, caller, passkey, afterYesAtPage(grant), now))
    return { verdict: "refuse", reason: "grant-above-caller" };
  if (saidYes(page)) return rule;
  const needs = (grant.ops ?? [null]).map((op) => ({ ...asTarget(grant), level: grant.level, op }));
  return both(rule, { verdict: "ask", pending: [], atPage: needs });
}

/** Where the view asks this person and they may not do it themselves, the view lacks nothing. */
function missingOf(refuse: Refuse, call: ViewCall): readonly Requirement[] {
  if (refuse.reason !== "missing") return call.requirements;
  return refuse.missing.filter(({ atPage }) => atPage !== "cannot").map(({ requirement }) => requirement);
}

const unique = <T>(items: readonly T[]): T[] => [
  ...new Map(items.map((item) => [canonicalJson(item), item])).values(),
];

/**
 * Which of the two lacks the right. It names the view, which is in front of the person, and neither what the call is about
 * nor a Wire: they may not see those.
 */
export const viewRefusal = (
  { lacks, passkeyHelps }: Pick<ViewRefuse, "lacks" | "passkeyHelps">,
  view: string,
): Refusal => ({
  reason: passkeyHelps
    ? "view-with-passkey"
    : ({ person: "only-view-can", view: "view-cannot", both: "neither-can" } as const)[lacks],
  view,
});
