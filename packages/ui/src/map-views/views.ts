// Which views of the Rooms there are for this person on this device: those of kitshn, and those of cards that they added.
import {
  isRecord,
  viewMemberId,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type ViewEntry,
} from "@kitshn/core/client";
import { useEffect, useMemo } from "react";
import { foundView, useUiPrefs } from "../lib/prefs.ts";
import type { RoomsSnapshot, ScreenShown } from "../rooms/source.ts";
import { cardViewOf } from "./card-view.ts";
import { iconOf } from "./state.ts";

const NONE: readonly string[] = [];

/** One entry of the switch, with the Member whose shares say what the view may do. */
export interface RoomView extends ViewEntry {
  readonly member: MemberId;
  /** false: a Screen offers it only where somebody says so. */
  readonly everywhere?: false;
}

const own = (id: string, name: string, symbol: string): RoomView => ({
  id,
  name,
  icon: { symbol, tint: null, text: null, image: null },
  member: viewMemberId(id),
});
export const MAP_VIEW = own("map", "Map", "fit");
export const LIST_VIEW = own("list", "List", "list");

/** A view in the middle of a sentence. A card gives its view any name. */
export const theView = ({ id, name }: Pick<ViewEntry, "id" | "name">) =>
  id === MAP_VIEW.id || id === LIST_VIEW.id ? `the ${name}` : name;

/** The Member of the view of this card, or null: the card brings none, or an older kitshn runs here. */
export const memberOfCardView = ({ views }: Pick<RoomsSnapshot, "views">, cardId: CardId): MemberId | null =>
  (Object.entries(views ?? {}).find(([, says]) => isRecord(says) && says.cardId === cardId)?.[0] as
    MemberId | undefined) ?? null;

export function cardRoomView(card: Card, snapshot: Pick<RoomsSnapshot, "views">): RoomView | null {
  const view = cardViewOf(card);
  const member = memberOfCardView(snapshot, card.id);
  return view && member && { id: card.id, name: view.name, icon: iconOf(card), member, everywhere: false };
}

/** Every view that a card brings and this person sees, for the settings of a Screen. */
export const cardRoomViews = (graph: Graph, snapshot: RoomsSnapshot): readonly RoomView[] =>
  [...graph.cards.values()].flatMap((card) => cardRoomView(card, snapshot) ?? []);

/**
 * The Map, the List, and then the views of cards: those that this person added, in their order, and those that this Screen
 * offers to everybody (`viewsOf`).
 */
export function useRoomViews(
  graph: Graph | null,
  snapshot: RoomsSnapshot | null,
  screen: Pick<ScreenShown, "views" | "first"> | null,
): readonly RoomView[] {
  const offered = screen === null ? NONE : [...(screen.views ?? []), ...(screen.first ? [screen.first] : [])];
  const offers = offered.join(" ");
  const { cardViews, wantedViews } = useUiPrefs();
  useEffect(() => {
    if (graph === null) return;
    for (const wanted of wantedViews) {
      const card = [...graph.cards.values()].find(
        (each) => each.roomId === wanted.roomId && cardViewOf(each)?.name === wanted.name,
      );
      if (card) foundView(wanted, card.id);
    }
  }, [wantedViews, graph]);
  return useMemo(() => {
    const added = [...new Set([...cardViews, ...offers.split(" ")])].flatMap((id) => {
      const card = graph?.cards.get(id as CardId);
      return (card && snapshot && cardRoomView(card, snapshot)) ?? [];
    });
    return [MAP_VIEW, LIST_VIEW, ...added];
  }, [cardViews, offers, graph, snapshot]);
}
