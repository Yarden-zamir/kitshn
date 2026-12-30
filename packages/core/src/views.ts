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

/** Where the Screen that kitshn makes keeps its tiles: the place from before there was a Screen. */
export const FIRST_TILES = "map";

/** What somebody set on a Screen (`ScreenConfig`). */
export interface ScreenSettings {
  /** The `ui_layout` scope of its tiles. Only kitshn writes another one than its card. */
  readonly tiles: string;
  /** The views that it offers, by the `id` of their entry: `map`, `list` or a card. null: all that are there. */
  readonly views: readonly string[] | null;
  /** The view that opens first. null: each device has its own first one. */
  readonly first: string | null;
  /** A device that chose no Screen shows this one. */
  readonly start: boolean;
}
/** The settings of a Screen, or null for any other card. */
export const screenOf = (card: Pick<Card, "id" | "capabilities">): ScreenSettings | null => {
  const config = capabilityConfig(card, "screen");
  if (config === null) return null;
  const { tiles, views, first, start } = config;
  return {
    tiles: typeof tiles === "string" && tiles !== "" ? tiles : card.id,
    views: Array.isArray(views) ? views.filter((each) => typeof each === "string") : null,
    first: typeof first === "string" ? first : null,
    start: start === true,
  };
};
export const screenTiles = (card: Pick<Card, "id" | "capabilities">): string | null =>
  screenOf(card)?.tiles ?? null;

/** The Screen of a device that chose none: one that says so, or else any. Of several, always the same one. */
export function startScreen<T extends Pick<Card, "id" | "capabilities">>(cards: Iterable<T>): T | undefined {
  const [first] = [...cards]
    .filter((card) => screenOf(card) !== null)
    .sort((a, b) => Number(screenOf(b)!.start) - Number(screenOf(a)!.start) || (a.id < b.id ? -1 : 1));
  return first;
}
/** The Screen that a need of a view without a place is about. */
export const startScreenId = (cards: Iterable<Card>): CardId | null => startScreen(cards)?.id ?? null;
