// The Screens (`access/view`): cards that hold the tiles of the Map and the List. Who may place them is a Wire on the
// card, by the name `screen.arrange`.
import {
  canonicalJson,
  callerLeaves,
  cardTarget,
  covers,
  grantsOn,
  line,
  patchSeen,
  FIRST_TILES,
  screenTiles,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type Target,
  targetKey,
} from "@kitshn/core";
import type { PageQuestion, Requirement, RouteOpName, ViewTilesPatch } from "@kitshn/core";
import { digest } from "../identity/session.ts";
import { cardTitle } from "./graph.ts";
import { placeName } from "./quiet-ways.ts";

export const ARRANGE = "screen.arrange" satisfies RouteOpName;

/** Whether this Member places the shared tiles of a Screen, with no approval. A share that needs a passkey counts too. */
export function arranges(graph: Graph, viewer: MemberId, screen: CardId, now: number): boolean {
  const need = { ...cardTarget(screen), level: "control", op: ARRANGE } as const;
  const leaves = callerLeaves(graph, viewer);
  return grantsOn(graph, cardTarget(screen), now).some(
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

/** The question before a view places tiles for everybody. Its person sees each of them (`patchSeen`). */
export function movesTiles(graph: Graph, screen: Card, tiles: ViewTilesPatch, need: Requirement) {
  const all = new Map<string, Target>();
  patchSeen(tiles, (target) => {
    all.set(targetKey(target), target);
    return true;
  });
  const names = [...all.values()].map((target) => placeName(graph, target));
  const text = `Places ${names.length} ${names.length === 1 ? "tile" : "tiles"} on ${cardTitle(screen)}`;
  const decision: PageQuestion["decision"] = {
    headline: null,
    lines: [
      line.change(`Moves or resizes ${names.join(", ")}`),
      line.detail("Everybody who uses this Screen sees them there."),
    ],
    undo: "call",
    access: "none",
  };
  return {
    op: ARRANGE,
    text,
    decision,
    hash: digest(canonicalJson([screen.id, tiles] as never)),
    requirements: [need],
  };
}
