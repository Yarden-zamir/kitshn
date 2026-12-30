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
  screenOf,
  type ScreenSettings,
  startScreen,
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
import { cardTitle, loadGraph, readingGraph } from "./graph.ts";
import { placeName } from "./quiet-ways.ts";

export const ARRANGE = "screen.arrange" satisfies RouteOpName;

/**
 * Whether this Member places the shared tiles of a Screen, with no approval. A share that needs a passkey counts too. The
 * page that shows the tiles and the write of them both ask here, so a page never keeps back what kitshn would take.
 */
export function arranges(sql: SqlStorage, viewer: MemberId, screen: CardId, now: number): boolean {
  const graph = readingGraph(sql, loadGraph(sql));
  const need = { ...cardTarget(screen), level: "control", op: ARRANGE } as const;
  const leaves = callerLeaves(graph, viewer);
  return grantsOn(graph, cardTarget(screen), now).some(
    (grant) => leaves.has(grant.leafId) && grant.asks === null && covers(grant, need, true),
  );
}

export interface ScreenView extends ScreenSettings {
  readonly id: CardId;
  /** null: this viewer does not see its card. */
  readonly name: string | null;
  /** This viewer places them. */
  readonly arranges: boolean;
}
/**
 * The Screens that this viewer can show, the one that they start with first. Everybody has that one, because a page needs
 * tiles, and its ID says nothing. Of the others nobody hears who does not see their cards.
 */
export function screensOf(
  sql: SqlStorage,
  graph: Graph,
  viewer: MemberId,
  now: number,
  sees: (cardId: CardId) => boolean,
): readonly ScreenView[] {
  const start = startScreen(graph.cards.values());
  const others = [...graph.cards.values()].filter(
    (card) => card !== start && screenTiles(card) !== null && sees(card.id),
  );
  /** A view of a card that they do not see is not there for them. */
  const hidden = (id: string) => graph.cards.has(id as CardId) && !sees(id as CardId);
  return [...(start ? [start] : []), ...others].map((card) => {
    const settings = screenOf(card)!;
    const seen = sees(card.id);
    return {
      id: card.id,
      name: seen ? cardTitle(card) : null,
      ...settings,
      views: settings.views?.filter((id) => !hidden(id)) ?? null,
      first: settings.first !== null && hidden(settings.first) ? null : settings.first,
      arranges: arranges(sql, viewer, card.id, now),
    };
  });
}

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
