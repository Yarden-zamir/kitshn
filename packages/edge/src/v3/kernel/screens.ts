// The Screens (`access/view`): cards that hold the tiles of the Map and the List. Who may place them is a Wire on the
// card, by the name `screen.arrange`.
import {
  callerLeaves,
  cardTarget,
  covers,
  effectiveAudience,
  FIRST_TILES,
  screenTiles,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import type { RouteOpName } from "@kitshn/core";

export const ARRANGE = "screen.arrange" satisfies RouteOpName;

/** Whether this Member places the shared tiles of a Screen, with no approval. A share that needs a passkey counts too. */
export function arranges(graph: Graph, viewer: MemberId, screen: CardId, now: number): boolean {
  const need = { ...cardTarget(screen), level: "control", op: ARRANGE } as const;
  const leaves = callerLeaves(graph, viewer);
  return effectiveAudience(graph, cardTarget(screen), now).grants.some(
    (grant) => leaves.has(grant.leafId) && grant.asks === null && covers(grant, need, true),
  );
}

export interface ScreenView {
  readonly id: CardId;
  /** The key of its tiles in `uiLayout`. */
  readonly tiles: string;
  /** This viewer places them for everybody. Else what they move stays in their own tab. */
  readonly arranges: boolean;
}
/** Every Screen, the first one first. Its ID says nothing, so a viewer who does not see the card may read it. */
export const screensOf = (graph: Graph, viewer: MemberId, now: number): readonly ScreenView[] =>
  [...graph.cards.values()]
    .flatMap((card) => {
      const tiles = screenTiles(card);
      return tiles === null ? [] : [{ id: card.id, tiles, arranges: arranges(graph, viewer, card.id, now) }];
    })
    .sort(
      (a, b) => Number(b.tiles === FIRST_TILES) - Number(a.tiles === FIRST_TILES) || (a.id < b.id ? -1 : 1),
    );
