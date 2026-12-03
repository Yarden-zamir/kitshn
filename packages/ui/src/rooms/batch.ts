// A selection of cards and what it can do at once: the direct Wires it shares, a new Room made from it (Extract, and
// Promote Wires → Room), a Folder, and the shared direct Wires of a Room that can move up onto it (Hoist). The plans
// are pure; the runs send one op each and stop at the first refusal, which the store shows as the map notice.
import {
  cardTarget,
  effectiveWires,
  isActive,
  roomTarget,
  type Card,
  type CardId,
  type Graph,
  type Room,
  type RoomId,
  type Target,
  type Wire,
} from "@kitshn/core/client";
import { wireSetInput } from "./apply.ts";
import { CELL_H, CELL_W, HEAD, cellOrigin, spanPx } from "./grid.ts";
import { PRIVATE_ROOM_ID, cardsInside, directWires, type GridItem, type RoomBox } from "./model.ts";
import type { Call } from "./source.ts";
import { moveCards, type RoomsStore } from "./store.ts";

export type WireFields = Omit<Wire, "id" | "targetKind" | "targetId">;

const fieldsOf = ({ who, level, ops, needsPasskey, asks, endsAt }: Wire): WireFields => ({
  who,
  level,
  ops,
  needsPasskey,
  asks,
  endsAt,
});

/** One grant that several cards hold as equal direct Wires: same Member, level, ops, Asks, passkey and end. */
export interface SharedWire {
  readonly fields: WireFields;
  /** The direct Wire of each card that holds it. */
  readonly wires: readonly Wire[];
}

/** The active direct Wires on `targets`, grouped by equal fields. */
function groupWires(graph: Graph, targets: readonly Target[], now: number): SharedWire[] {
  const groups = new Map<string, { fields: WireFields; wires: Wire[] }>();
  for (const target of targets)
    for (const wire of directWires(graph, target)) {
      if (!isActive(wire, now)) continue;
      const fields = fieldsOf(wire);
      const key = JSON.stringify(fields);
      const group = groups.get(key);
      if (group) group.wires.push(wire);
      else groups.set(key, { fields, wires: [wire] });
    }
  return [...groups.values()];
}

/** The active direct Wires that every one of `cardIds` holds. Moving one of them onto a Room changes no access. */
export function sharedWires(graph: Graph, cardIds: readonly CardId[], now: number): SharedWire[] {
  const ids = new Set(cardIds);
  if (ids.size === 0) return [];
  return groupWires(graph, [...ids].map(cardTarget), now).filter(
    (group) => new Set(group.wires.map((wire) => wire.targetId)).size === ids.size,
  );
}

/** A grant that 2 or more cards inside a Room hold as direct Wires, and how many cards the Room reaches. */
export interface Hoist extends SharedWire {
  /** Every card inside the Room: all of them get the Wire once it sits on the Room. */
  readonly reach: number;
}

/** The direct Wires that 2 or more cards inside `roomId` share, for Hoist to Room. Private holds no Wires. */
export function hoistable(graph: Graph, roomId: RoomId, now: number): Hoist[] {
  if (roomId === PRIVATE_ROOM_ID) return [];
  const cards = cardsInside(graph, roomId);
  return groupWires(
    graph,
    cards.map((card) => cardTarget(card.id)),
    now,
  )
    .filter((group) => new Set(group.wires.map((wire) => wire.targetId)).size >= 2)
    .map((group) => ({ ...group, reach: cards.length }));
}

/** What a new Room made from `cardIds` changes, for the preview before it runs. */
export interface RoomPlan {
  readonly cards: readonly Card[];
  /** The shared direct Wires that move onto the new Room. */
  readonly grants: readonly SharedWire[];
  /** The direct Wires that only some of the cards hold: they stay on their cards. */
  readonly kept: number;
  /** The Rooms that the cards leave, with the active Wires that stop reaching them. */
  readonly leaves: readonly { readonly room: Room; readonly wires: readonly Wire[] }[];
}

export function roomPlan(graph: Graph, cardIds: readonly CardId[], now: number): RoomPlan {
  const cards = cardIds.flatMap((id) => graph.cards.get(id) ?? []);
  const grants = sharedWires(graph, cardIds, now);
  const moved = grants.reduce((sum, group) => sum + group.wires.length, 0);
  const all = cards.reduce(
    (sum, card) => sum + directWires(graph, cardTarget(card.id)).filter((wire) => isActive(wire, now)).length,
    0,
  );
  const rooms = [...new Set(cards.map((card) => card.roomId))].flatMap((id) => graph.rooms.get(id) ?? []);
  const leaves = rooms
    .map((room) => ({
      room,
      wires: effectiveWires(graph, roomTarget(room.id)).filter((wire) => isActive(wire, now)),
    }))
    .filter((leave) => leave.wires.length > 0);
  return { cards, grants, kept: all - moved, leaves };
}

/** The top-level Room that holds every one of `cards` directly, or null. A Folder lands only there. */
export function commonRoom(graph: Graph, cards: readonly Card[]): Room | null {
  const ids = new Set(cards.map((card) => card.roomId));
  const [only] = ids;
  const room = ids.size === 1 && only !== undefined ? graph.rooms.get(only) : undefined;
  return room && room.parentRoomId === null ? room : null;
}

/** A card grid on the canvas: its top-left corner in world units, its items, and the top-level Room that holds it. */
export interface PlacedGrid {
  readonly x: number;
  readonly y: number;
  readonly items: readonly GridItem[];
  readonly roomId: RoomId;
}
export interface WorldRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const touches = (a: WorldRect, b: WorldRect) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * The top-level Rooms that a marquee selects: it touches the Room head, the band where the title tab straddles the top
 * border. A marquee that holds the whole Room touches its head too.
 */
export function roomsInRect(boxes: readonly RoomBox[], rect: WorldRect): RoomId[] {
  return boxes.flatMap((box) => {
    const head = { left: box.x, top: box.y - HEAD, right: box.x + box.width, bottom: box.y + HEAD };
    return touches(head, rect) ? [box.room.id] : [];
  });
}

/** The card tiles that a marquee touches, on the logical grid (never DOM boxes, as every hit test of the map). */
export function cardsInRect(grids: readonly PlacedGrid[], rect: WorldRect): CardId[] {
  return grids.flatMap((grid) =>
    grid.items.flatMap((item) => {
      if (item.kind !== "card") return [];
      const { x, y } = cellOrigin(item.rect);
      const left = grid.x + x;
      const top = grid.y + y;
      const tile = {
        left,
        top,
        right: left + spanPx(item.rect.w, CELL_W),
        bottom: top + spanPx(item.rect.h, CELL_H),
      };
      return touches(tile, rect) ? [item.card.id] : [];
    }),
  );
}

// --- runs ------------------------------------------------------------------------------------------------------

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Grants `fields` on each card as a new direct Wire. */
export async function grantAll(store: RoomsStore, cardIds: readonly CardId[], fields: WireFields) {
  for (const cardId of cardIds) {
    const set = await store.run("wire.set", wireSetInput(cardTarget(cardId), null, fields));
    if (!set.ok) return false;
  }
  store.setNotice(`Granted the Wire on ${plural(cardIds.length, "card")}.`);
  return true;
}

/** Revokes every Wire of a shared grant. */
export async function revokeAll(store: RoomsStore, wires: readonly Wire[]) {
  for (const wire of wires) {
    const deleted = await store.run("wire.delete", { wireId: wire.id });
    if (!deleted.ok) return false;
  }
  return true;
}

/**
 * Extract: a new top-level Room, then every card moves in. With `withWires` (Promote Wires → Room) the shared direct
 * Wires go onto the Room first and their per-card copies go last, so no card loses a grant on the way.
 */
export async function extractToRoom(
  store: RoomsStore,
  graph: Graph,
  plan: RoomPlan,
  name: string,
  withWires: boolean,
): Promise<RoomId | null> {
  const created = await store.run("room.create", { name, parentRoomId: null, public: false });
  if (!created.ok) return null;
  const roomId = created.data.roomId;
  const grants = withWires ? plan.grants : [];
  for (const { fields } of grants) {
    const set = await store.run("wire.set", wireSetInput(roomTarget(roomId), null, fields));
    if (!set.ok) return roomId;
  }
  const moved = await moveCards(store, graph, plan.cards, roomId);
  if (!moved.ok) return roomId;
  if (
    !(await revokeAll(
      store,
      grants.flatMap((group) => group.wires),
    ))
  )
    return roomId;
  store.setNotice(
    `Made ${name} with ${plural(plan.cards.length, "card")}` +
      (grants.length > 0 ? ` and ${plural(grants.length, "Wire")} on the Room.` : "."),
  );
  return roomId;
}

/**
 * Hoist, in order: the shared Wire goes onto the Room (unless the Room has it already), then its per-card copies go,
 * so no card loses the grant on the way.
 */
export function hoistCalls(graph: Graph, roomId: RoomId, hoist: SharedWire): Call[] {
  const key = JSON.stringify(hoist.fields);
  const onRoom = directWires(graph, roomTarget(roomId)).some(
    (wire) => JSON.stringify(fieldsOf(wire)) === key,
  );
  return [
    ...(onRoom
      ? []
      : [{ name: "wire.set", input: wireSetInput(roomTarget(roomId), null, hoist.fields) } as const]),
    ...hoist.wires.map((wire) => ({ name: "wire.delete", input: { wireId: wire.id } }) as const),
  ];
}

/** Group into Folder: a new Folder in the Room that holds every card, then the cards move in. */
export async function groupIntoFolder(
  store: RoomsStore,
  graph: Graph,
  cards: readonly Card[],
  name: string,
): Promise<RoomId | null> {
  const room = commonRoom(graph, cards);
  if (room === null) throw new Error("groupIntoFolder: the cards are not in one top-level Room");
  const created = await store.run("room.create", { name, parentRoomId: room.id, public: false });
  if (!created.ok) return null;
  const folderId = created.data.roomId;
  if ((await moveCards(store, graph, cards, folderId)).ok)
    store.setNotice(`Grouped ${plural(cards.length, "card")} into ${name}.`);
  return folderId;
}

/** Turns `public` on or off for each card that is not so yet. */
export async function setPublicAll(store: RoomsStore, cards: readonly Card[], on: boolean) {
  for (const card of cards) {
    if (card.public === on) continue;
    const set = await store.run("card.set_public", { cardId: card.id, public: on });
    if (!set.ok) return false;
  }
  return true;
}
