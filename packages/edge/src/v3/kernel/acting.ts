// Through which view of kitshn the call that runs now acts, across its awaits (`access/through-view`). The checks inside
// a handler ask only about the person, so without this a view could reach by an operation what it may not reach itself,
// such as a key behind `stores.env`. Every check outside of the gate therefore uses this `evaluateRule`.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type Ask,
  type CallRequest,
  type Graph,
  type MemberId,
  type Refuse,
  type Run,
  evaluateRule as evaluateOne,
  viewHalf,
} from "@kitshn/core";

/** Who acts, and through which view. */
export interface Through {
  readonly memberId: MemberId;
  readonly passkey: boolean;
  readonly view?: MemberId | undefined;
}
export type ThroughView = Through & { readonly view: MemberId };
interface Acting extends ThroughView {
  /** The person has a right that the view does not have, and something of this call looked for it. */
  lacks: boolean;
}

const acting = new AsyncLocalStorage<Acting | null>();
/** The view of the call that runs now, or null for the act of a person. */
export const actingView = (): Readonly<Acting> | null => acting.getStore() ?? null;
/** Runs `work` as this caller. A call that kitshn makes inside another one for somebody else starts anew. */
export const actAs = <T>({ memberId, passkey, view }: Through, work: () => T): T =>
  acting.run(view === undefined ? null : { memberId, passkey, view, lacks: false }, work);

/** No page waits in the kernel, so a share that asks the person at the page gives nothing yet. */
export const NO_YES = { id: "none", change: "none", yes: null } as const;

/** The one rule. For the person of a call through a view, it is the smaller of the two. */
export function evaluateRule(graph: Graph, request: CallRequest, now: number): Run | Ask | Refuse {
  const own = evaluateOne(graph, request, now);
  const through = acting.getStore() ?? null;
  if (through === null || own.verdict === "refuse" || request.caller !== through.memberId) return own;
  const { requirements, passkey } = request;
  const call = { caller: request.caller, passkey, requirements, view: through.view, page: NO_YES };
  const its = viewHalf(graph, call, now) ?? evaluateOne(graph, { ...request, caller: through.view }, now);
  if (its.verdict === "run") return own;
  if (own.verdict === "run") through.lacks = true;
  return its;
}
