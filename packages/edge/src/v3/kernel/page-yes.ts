// The question to the person at the page (`access/person-at-page`). The kernel says what a call would do and what the yes
// is bound to, kitshn's page draws it, and the same call comes back with the yes. Nothing is stored: a yes names all that
// its reader saw, so a change of the call, the share, the view or the map makes another question.
import {
  asTarget,
  canonicalJson,
  effectiveWires,
  type Graph,
  inheritanceChain,
  isActive,
  type MemberId,
  type PageOfCall,
  type Requirement,
  targetKey,
  YES_LIVES_MS,
} from "@kitshn/core";
import { digest } from "../identity/session.ts";

/** The page that sent a call, and the yes that came with it. */
export interface CallPage {
  readonly id: string;
  readonly yes: string | null;
  /** The request ID of the call. The yes is for this one, so the same yes never runs it twice (`commands.ts`). */
  readonly request: string;
}

/** The page of this call for the rule, before anybody said yes. */
export const unanswered = ({ id }: Pick<CallPage, "id">): Omit<PageOfCall, "person" | "passkey"> => ({
  id,
  change: "unanswered",
  yes: null,
});
/** A yes to this call. */
export const answered = (id: string): Omit<PageOfCall, "person" | "passkey"> => ({
  id,
  change: "yes",
  yes: { id, change: "yes" },
});

/** What somebody reads and what the call is, as one value. */
export interface Bound {
  readonly op: string;
  /** Its input, by the binding of an approval. */
  readonly hash: string;
  readonly caller: MemberId;
  readonly view: MemberId | null;
  readonly page: CallPage;
  /** All that the question says. */
  readonly says: string;
  readonly requirements: readonly Requirement[];
}

/**
 * Who asks, where the call acts, and every share there with its terms, so also who else gets what the call makes. A yes ends
 * when one of them changes.
 */
const standsOn = (graph: Graph, { caller, view, requirements }: Bound, now: number) => [
  [caller, ...(view === null ? [] : [view])].map((id) => graph.members.get(id) ?? null),
  requirements.map((need) => [
    inheritanceChain(graph, asTarget(need)).map(targetKey),
    effectiveWires(graph, need)
      .filter((wire) => isActive(wire, now))
      .map((wire) => canonicalJson(wire))
      .toSorted(),
  ]),
];

const nameOf = (graph: Graph, { page, ...bound }: Bound, at: number, now: number) =>
  `${at.toString(36)}.${digest(
    canonicalJson([at, page.id, page.request, bound, standsOn(graph, { page, ...bound }, now)] as never),
  )}`;
/** The name of a new question. */
export const questionOf = (graph: Graph, bound: Bound, now: number) => nameOf(graph, bound, now, now);

/** Whether the yes of this call answers exactly this, and not too late. */
export function saidYesTo(graph: Graph, bound: Bound, now: number): boolean {
  const { yes } = bound.page;
  if (yes === null) return false;
  const at = Number.parseInt(yes, 36);
  return at <= now && now - at < YES_LIVES_MS && yes === nameOf(graph, bound, at, now);
}
