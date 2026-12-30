// `access/view` (docs/internals/access.md): the views that kitshn brings, and the Screen that holds the tiles. Both are
// data in the map like any other. Only what makes them reads the names here, and no check does.
import { capabilityConfig } from "./card.ts";
import {
  isView,
  KITSHN_ROOM_ID,
  roomTarget,
  viewOfCard,
  type Card,
  type CardId,
  type Member,
  type MemberId,
  type Wire,
} from "./model.ts";

/** The views that kitshn makes a Member and a Wire for, once. A view of a card gets an ID that says nothing. */
export const MADE_VIEWS = [
  { id: "view:map" as MemberId, externalId: "kitshn:map", name: "View: Map" },
  { id: "view:list" as MemberId, externalId: "kitshn:list", name: "View: List" },
] as const;
/** The Member of a view of kitshn, by its entry in the switch. */
export const viewMemberId = (entry: string) => `view:${entry}` as MemberId;

/** What a view of kitshn starts with. One Wire that an owner sees, changes and takes away like any other. */
export const firstViewWire = (who: MemberId) =>
  ({
    ...roomTarget(KITSHN_ROOM_ID),
    who,
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  }) as const satisfies Omit<Wire, "id">;

/** Whether this Member is a view that a card brings, and whether `sees` holds for that card. */
export const isHiddenView = (member: Member, sees: (cardId: CardId) => boolean): boolean => {
  if (!isView(member) || !member.externalId.startsWith(viewOfCard("" as CardId))) return false;
  return !sees(member.externalId.slice(viewOfCard("" as CardId).length) as CardId);
};
/** What stands for a view of a card that the reader does not see. */
export const HIDDEN_VIEW = "A view that you do not see";

/**
 * The Screen that a need of a view without a place is about. Known limit: with several Screens it is the first one. The
 * setting of a Screen that says which one opens takes over here.
 */
export const screenOf = (cards: Iterable<Card>): CardId | null => {
  const screens = [...cards].filter((card) => screenTiles(card) !== null);
  const first = screens.find((card) => screenTiles(card) === FIRST_TILES);
  return (first ?? screens.toSorted((a, b) => (a.id < b.id ? -1 : 1))[0])?.id ?? null;
};

/** Where the tiles of a Screen are kept. The first Screen took over the place from before there was one. */
export const FIRST_TILES = "map";
export const screenTiles = (card: Card): string | null => {
  const tiles = capabilityConfig(card, "screen")?.["tiles"];
  return typeof tiles === "string" && tiles !== "" ? tiles : null;
};
