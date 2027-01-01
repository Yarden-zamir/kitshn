// Through which view of kitshn the call that runs now acts, across its awaits (`access/through-view`). The checks inside
// a handler ask only about the person, so without this a view could reach by an operation what it may not reach itself,
// such as a key behind `stores.env`. Every check outside of the gate therefore uses this `evaluateRule`.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type Ask,
  type CallRequest,
  type RuleGraph,
  type MemberId,
  type PageOfCall,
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
type Page = Omit<PageOfCall, "person" | "passkey">;
interface Acting extends Through {
  /** The person has a right that the view does not have, and something of this call looked for it. */
  lacks: boolean;
  /** The person at the page said yes to this call, so what asks them lets all of it through (`page-yes.ts`). */
  said: boolean;
}

const acting = new AsyncLocalStorage<Acting | null>();
/** The view of the call that runs now, or null for the act of a person. */
export function actingView(): (ThroughView & Pick<Acting, "lacks">) | null {
  const now = acting.getStore();
  return now?.view === undefined ? null : (now as Acting & ThroughView);
}
/** Runs `work` as this caller. A call that kitshn makes inside another one for somebody else starts anew. */
export const actAs = <T>({ memberId, passkey, view }: Through, work: () => T): T =>
  acting.run({ memberId, passkey, view, lacks: false, said: false }, work);

/** Nobody said yes at a page. */
export const NO_YES: Page = { id: "none", change: "none", yes: null };
/** The person at the page said yes to exactly this call. */
export const SAID_YES: Page = { id: "page", change: "call", yes: { id: "page", change: "call" } };
/** The page of the call that runs now, for the rule. */
export const actingPage = (): Page => (acting.getStore()?.said ? SAID_YES : NO_YES);
export const saidYesNow = (): boolean => acting.getStore()?.said === true;
/** What `work` does if the person says yes, to find out what their question says. It keeps nothing. */
export function asIfSaid<T>(work: () => T): T {
  const now = acting.getStore();
  if (!now) return work();
  const before = now.said;
  now.said = true;
  try {
    return work();
  } finally {
    now.said = before;
  }
}
/** From here on the call has the yes. */
export function sayYes(): void {
  const now = acting.getStore();
  if (now) now.said = true;
}

/** The one rule. For the person of a call through a view, it is the smaller of the two. */
export function evaluateRule(graph: RuleGraph, request: CallRequest, now: number): Run | Ask | Refuse {
  const through = acting.getStore() ?? null;
  if (through === null || request.caller !== through.memberId) return evaluateOne(graph, request, now);
  const { view, said } = through;
  const { requirements, passkey } = request;
  const page = { ...SAID_YES, person: request.caller, passkey };
  const own = evaluateOne(graph, said ? { page, ...request } : request, now);
  if (view === undefined || own.verdict === "refuse") return own;
  const call = { caller: request.caller, passkey, requirements, view, page: actingPage() };
  const its = viewHalf(graph, call, now) ?? evaluateOne(graph, { ...request, caller: view }, now);
  if (its.verdict === "run") return own;
  if (own.verdict === "run") through.lacks = true;
  return its;
}
