// A view for the tests that stands beside the Map and the List, with the same shares as the Map.
import { viewMemberId, type CardId, type MemberId, type RoomId, type ViewAsk } from "@kitshn/core/client";
import type { RoomsSnapshot, RoomsSource } from "../rooms/source.ts";

export const withView = (snapshot: RoomsSnapshot, id: string): RoomsSnapshot => ({
  ...snapshot,
  views: {
    ...snapshot.views,
    [viewMemberId(id)]: { ...snapshot.views![viewMemberId("map")]!, name: `View: ${id}` },
  },
});
/** The source of a kitshn that has this view. */
export const sourceWithView = (source: RoomsSource, id: string): RoomsSource => {
  const { load } = source;
  return Object.assign(source, { load: async () => withView(await load(), id) });
};
/** What a call of the Map brings besides its input. */
export const BY_MAP = { view: viewMemberId("map") };

export const [DOCS, NOTES, MINECRAFT, RIFFLE] = ["docs", "notes-page", "minecraft", "riffle"] as CardId[] as [
  CardId,
  CardId,
  CardId,
  CardId,
];
export const [GAMES, SITES, PREVIEWS] = ["games", "sites", "previews"] as RoomId[] as [
  RoomId,
  RoomId,
  RoomId,
];
const of = { cardId: DOCS };

/** One of each request, on things that the owner of the demo may change. */
export const REQUESTS: { readonly [Request in ViewAsk["ask"]]: Extract<ViewAsk, { ask: Request }> } = {
  knows: { ask: "knows", things: ["fit"] },
  select: { ask: "select", cardIds: [DOCS] },
  lens: { ask: "lens", lens: { id: "clean" } },
  highlight: { ask: "highlight", memberId: null },
  "open-card": { ask: "open-card", cardId: DOCS },
  "open-member": { ask: "open-member", memberId: null },
  "open-history": { ask: "open-history", of },
  "open-icons": { ask: "open-icons", cardId: DOCS },
  "what-to-do": { ask: "what-to-do", cardId: DOCS },
  visit: { ask: "visit", cardId: DOCS },
  "open-request": { ask: "open-request", askId: "gone" as never },
  menu: { ask: "menu", of, at: { x: 1, y: 1 } },
  share: { ask: "share", of },
  "edit-name": { ask: "edit-name", of },
  "choose-room": { ask: "choose-room", cardIds: [DOCS] },
  new: { ask: "new", what: "card", roomId: null },
  search: { ask: "search", text: "x" },
  "place-tiles": { ask: "place-tiles", tiles: { rooms: { games: { x: 1, y: 2, cols: 3 } } } },
  "read-pages": { ask: "read-pages", cardIds: [DOCS] },
  "show-previews": {
    ask: "show-previews",
    previews: [{ cardId: DOCS, at: { x: 0, y: 0, width: 160, height: 90 } }],
  },
  "run-action": { ask: "run-action", cardId: RIFFLE },
  "move-cards": { ask: "move-cards", cardIds: [NOTES], roomId: SITES },
  "move-room": { ask: "move-room", roomId: PREVIEWS, toRoomId: GAMES },
  "turn-into-room": { ask: "turn-into-room", folderId: PREVIEWS },
  "rename-card": { ask: "rename-card", cardId: DOCS, name: "Other" },
  "rename-room": { ask: "rename-room", roomId: GAMES, name: "Other" },
  "new-folder": { ask: "new-folder", roomId: GAMES },
  "make-folder": { ask: "make-folder", cardIds: [DOCS, NOTES], roomId: SITES },
  "make-room": { ask: "make-room", cardId: MINECRAFT, wiresOf: SITES },
  "delete-card": { ask: "delete-card", cardId: MINECRAFT },
  "delete-room": { ask: "delete-room", roomId: GAMES },
  "give-access": { ask: "give-access", of, memberId: "dana" as MemberId, level: "view" },
  call: { ask: "call", op: "place.stats", input: { cardId: "homelab" } },
};
