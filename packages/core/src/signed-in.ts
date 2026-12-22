// `access/signed-in` (docs/internals/access.md): a Wire to `Anyone who signs in` gives each login that Access proved a
// level on one Site on Cloudflare, with or without a Member. The set holds nobody, so such a Wire gives nothing by the
// ordinary rule, and only the places that ask `signedInLevel` read it. Pure and free of `effect`.
import { line } from "./ask.ts";
import { isActive } from "./audience.ts";
import { KERNEL_SETS } from "./auto-sets.ts";
import { workloadDriver } from "./card.ts";
import {
  PLACE_EDGE_ID,
  cardTarget,
  effectiveWires,
  higherLevel,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type Wire,
} from "./model.ts";
import { quotaOf } from "./usage.ts";

/** The level that each verified login holds on a Site on Cloudflare, from its Wires to `Anyone who signs in`. */
export function signedInLevel(graph: Graph, cardId: CardId, now: number): Level | null {
  if (!isEdgeSite(graph.cards.get(cardId))) return null;
  let best: Level | null = null;
  for (const wire of effectiveWires(graph, cardTarget(cardId)))
    if (
      wire.who === KERNEL_SETS.signedIn.id &&
      isActive(wire, now) &&
      signedInWireProblem(graph, wire) === null
    )
      best = best === null ? wire.level : higherLevel(best, wire.level);
  return best;
}

/** Whether a card is a Site that the Worker serves, the only kind of card that knows a login with no Member. */
const isEdgeSite = (card: Card | undefined): boolean =>
  card !== undefined && workloadDriver(card) === "site" && (card.placeId ?? PLACE_EDGE_ID) === PLACE_EDGE_ID;

/**
 * `access/signed-in`: why a grant that names `Anyone who signs in` is refused, whatever it targets. null for a good one
 * and for any other grant. The Worker knows nothing of such a login but its email, so it can ask it for no more.
 */
export function signedInGrantProblem(
  grant: Pick<Wire, "level" | "ops" | "asks" | "needsPasskey"> & { readonly who: MemberId | null },
): string | null {
  const { id, name } = KERNEL_SETS.signedIn;
  if (grant.asks === id) return `${name} cannot approve requests.`;
  if (grant.who !== id) return null;
  return grant.level === "control" || grant.ops !== null || grant.asks !== null || grant.needsPasskey
    ? `${name} takes full view or full use, with no passkey and no approver.`
    : null;
}

/** Whether a Wire to `Anyone who signs in` may be on this target. */
export const takesSignedIn = (
  graph: Pick<Graph, "cards">,
  target: Pick<Wire, "targetKind" | "targetId">,
): boolean => target.targetKind === "card" && isEdgeSite(graph.cards.get(target.targetId as CardId));

/** `signedInGrantProblem`, and that such a Wire is on a Site on Cloudflare. Each way to make a Wire asks this. */
export function signedInWireProblem(
  graph: Pick<Graph, "cards">,
  wire: Omit<Wire, "id" | "endsAt">,
): string | null {
  const problem = signedInGrantProblem(wire);
  if (problem !== null || wire.who !== KERNEL_SETS.signedIn.id) return problem;
  return takesSignedIn(graph, wire) ? null : SIGNED_IN_TARGET_MESSAGE;
}
export const SIGNED_IN_TARGET_MESSAGE = `${KERNEL_SETS.signedIn.name} can hold a Wire on a Site on Cloudflare only.`;

/** The seats of the Cloudflare account that such a login may take. The rest stay for the people of this kitshn. */
export const SIGNED_IN_SEATS = 40;

/** Whether one more unknown login may take a seat. Nobody knows the count: no, because a full account locks people out. */
export const signedInOpen = (seats: number | null): boolean => seats !== null && seats < SIGNED_IN_SEATS;

/** What an approver reads about such a Wire, in place of the members of a set. */
export const SIGNED_IN_LINE = line.open(
  `Anyone who proves an email address can sign in and receives this access. Each new person takes one of the ${quotaOf("accessSeats").limit} sign-in seats of your Cloudflare account. New sign-ins stop at ${SIGNED_IN_SEATS}.`,
);
