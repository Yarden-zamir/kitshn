// A selection of cards and what it can do at once: the direct Wires it shares, a new Room made from it (Extract, and
// Promote Wires → Room), a Folder, and the shared direct Wires of a Room that can move up onto it (Hoist). The plans
// are pure; the runs send one op each and stop at the first refusal, which the store shows as the map notice.
import {
  buildGraph,
  cardTarget,
  lookRequest,
  effectiveWires,
  isActive,
  roomTarget,
  type Card,
  type CardId,
  type Graph,
  type Organization,
  type Room,
  type RoomId,
  type Target,
  type Wire,
  type WireId,
} from "@kitshn/core/client";
import { applyCall, localRefusal, publicCalls, wireSetInput } from "./apply.ts";
import { CELL_H, CELL_W, HEAD, cellOrigin, spanPx } from "./grid.ts";
import { diffWidens, tierDiff, type Gate, type GateOptions, type TierDiff } from "./impact.ts";
import {
  PRIVATE_ROOM_ID,
  cardsInside,
  isConnectedApp,
  directWires,
  wiresBelowTop,
  type GridItem,
  type RoomBox,
} from "./model.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import type { RoomsStore } from "./store.ts";
import { movesOf, organize, organizeGate, organizedGraph } from "./organize.ts";
import { plural } from "../lib/format.ts";

export type WireFields = Omit<Wire, "id" | "targetKind" | "targetId">;

const fieldsOf = ({ who, level, ops, needsPasskey, asks, endsAt }: Wire): WireFields => ({
  who,
  level,
  ops,
  needsPasskey,
  asks,
  endsAt,
});

/**
 * The key of the grant that a Wire gives, whatever target it sits on. Equal Wires share it, and it stays the same
 * when the Worker gives an optimistic Wire its real id.
 */
export const grantKey = (wire: Wire) => JSON.stringify(fieldsOf(wire));

/** One grant that several cards hold as equal direct Wires: same Member, level, ops, Asks, passkey and end. */
export interface SharedWire {
  readonly fields: WireFields;
  /** The direct Wire of each card that holds it. */
  readonly wires: readonly Wire[];
}

/** The active direct Wires on `targets`, grouped by equal fields. */
function groupWires(
  graph: Graph,
  targets: readonly Target[],
  now: number,
  /** To take them away. A look inside goes into no Room. */
  revokes = false,
): SharedWire[] {
  const groups = new Map<string, { fields: WireFields; wires: Wire[] }>();
  for (const target of targets)
    for (const wire of directWires(graph, target)) {
      if (!revokes && lookRequest(wire.id) !== null) continue;
      if (!isActive(wire, now)) continue;
      const fields = fieldsOf(wire);
      const key = JSON.stringify(fields);
      const group = groups.get(key);
      if (group) group.wires.push(wire);
      else groups.set(key, { fields, wires: [wire] });
    }
  return [...groups.values()];
}

/** The active direct Wires that every one of `cardIds` holds. Includes managed Wires for bulk revoke. */
export function sharedWires(graph: Graph, cardIds: readonly CardId[], now: number): SharedWire[] {
  const ids = new Set(cardIds);
  if (ids.size === 0) return [];
  return groupWires(graph, [...ids].map(cardTarget), now, true).filter(
    (group) => new Set(group.wires.map((wire) => wire.targetId)).size === ids.size,
  );
}

const canPromote = (graph: Graph, fields: WireFields) => !isConnectedApp(graph.members.get(fields.who));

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
    .filter(
      (group) =>
        canPromote(graph, group.fields) && new Set(group.wires.map((wire) => wire.targetId)).size >= 2,
    )
    .map((group) => ({ ...group, reach: cards.length }));
}

/**
 * Active direct Wires that every card inside `roomId` holds (at least 2 cards). Hoisting one of these moves the Wire
 * to the Room without changing which cards have access.
 */
export function fullRoomHoists(graph: Graph, roomId: RoomId, now: number): Hoist[] {
  return hoistable(graph, roomId, now).filter(
    (each) => each.reach >= 2 && new Set(each.wires.map((wire) => wire.targetId)).size === each.reach,
  );
}

/** One active direct Wire on selected card(s) that can be hoisted onto their parent Room or Folder. */
export interface HoistOption {
  readonly key: string;
  readonly fields: WireFields;
  /** How many of the selected cards directly hold this Wire. */
  readonly selectedCount: number;
  /** True when every selected card directly holds this Wire. */
  readonly allSelected: boolean;
  /** True when the parent Room or Folder already holds an active direct Wire with equal fields. */
  readonly alreadyOnRoom: boolean;
  /** Every active direct copy of this Wire on cards inside the parent Room (all removed on hoist). */
  readonly wires: readonly Wire[];
  /** The cards in the parent Room that gain this Wire by the hoist (none if the Room already holds it). */
  readonly reached: readonly Card[];
}

export type HoistToParentPlan =
  | { readonly kind: "none" }
  | { readonly kind: "mixed" }
  | { readonly kind: "private" }
  | {
      readonly kind: "ready";
      readonly room: Room;
      readonly selectedCardCount: number;
      readonly items: readonly HoistOption[];
    };

/** Plans hoisting active direct Wires of `cardIds` up onto their common parent Room or Folder. */
export function hoistToParentPlan(graph: Graph, cardIds: readonly CardId[], now: number): HoistToParentPlan {
  const cards = cardIds.flatMap((id) => graph.cards.get(id) ?? []);
  if (cards.length === 0) return { kind: "none" };
  const roomIds = new Set(cards.map((card) => card.roomId));
  if (roomIds.size > 1) return { kind: "mixed" };
  const [roomId] = roomIds;
  if (roomId === undefined) return { kind: "none" };
  if (roomId === PRIVATE_ROOM_ID) return { kind: "private" };
  const room = graph.rooms.get(roomId);
  if (room === undefined) return { kind: "none" };

  const selectedGroups = groupWires(
    graph,
    cards.map((card) => cardTarget(card.id)),
    now,
  );
  const allInRoom = cardsInside(graph, room.id);
  const roomGroups = new Map(
    groupWires(
      graph,
      allInRoom.map((card) => cardTarget(card.id)),
      now,
    ).map((group) => [JSON.stringify(group.fields), group]),
  );
  // Check effective (direct + inherited) active Wires on the parent so hoisting to a Folder whose parent Room already
  // holds the exact Wire cleans up card copies without adding a redundant Wire on the Folder.
  const roomEffectiveKeys = new Set(
    effectiveWires(graph, roomTarget(room.id))
      .filter((wire) => isActive(wire, now))
      .map((wire) => JSON.stringify(fieldsOf(wire))),
  );
  // Check each card's active effective Wires so cards inside a child Folder that already holds the Wire are not counted
  // as newly reached.
  const cardEffectiveKeys = new Map(
    allInRoom.map((card) => [
      card.id,
      new Set(
        effectiveWires(graph, cardTarget(card.id))
          .filter((wire) => isActive(wire, now))
          .map((wire) => JSON.stringify(fieldsOf(wire))),
      ),
    ]),
  );

  const items: HoistOption[] = selectedGroups
    .filter((group) => canPromote(graph, group.fields))
    .map((group) => {
      const key = JSON.stringify(group.fields);
      const selectedCount = new Set(group.wires.map((wire) => wire.targetId)).size;
      const roomCopies = roomGroups.get(key)?.wires ?? group.wires;
      const alreadyOnRoom = roomEffectiveKeys.has(key);
      const reached = alreadyOnRoom
        ? []
        : allInRoom.filter((card) => !(cardEffectiveKeys.get(card.id)?.has(key) ?? false));
      return {
        key,
        fields: group.fields,
        selectedCount,
        allSelected: selectedCount === cards.length,
        alreadyOnRoom,
        wires: roomCopies,
        reached,
      };
    })
    .sort((a, b) => Number(b.allSelected) - Number(a.allSelected) || b.selectedCount - a.selectedCount);

  return {
    kind: "ready",
    room,
    selectedCardCount: cards.length,
    items,
  };
}

/** What a new Room made from `cardIds` changes, for the preview before it runs. */
export interface RoomPlan {
  readonly cards: readonly Card[];
  /** The shared direct Wires that move onto the new Room. */
  readonly grants: readonly SharedWire[];
  /** Managed Wires and unshared direct Wires: they stay on their cards. */
  readonly kept: number;
  /** The Rooms that the cards leave, with the active Wires that stop reaching them. */
  readonly leaves: readonly { readonly room: Room; readonly wires: readonly Wire[] }[];
}

export function roomPlan(graph: Graph, cardIds: readonly CardId[], now: number): RoomPlan {
  const cards = cardIds.flatMap((id) => graph.cards.get(id) ?? []);
  const grants = sharedWires(graph, cardIds, now).filter((group) => canPromote(graph, group.fields));
  const moved = grants.reduce((sum, group) => sum + group.wires.length, 0);
  const all = cards.reduce(
    (sum, card) => sum + directWires(graph, cardTarget(card.id)).filter((wire) => isActive(wire, now)).length,
    0,
  );
  const rooms = [...new Set(cards.map((card) => card.roomId))].flatMap((id) => graph.rooms.get(id) ?? []);
  const leaves = rooms
    .map((room) => ({
      room,
      wires: wiresBelowTop(graph, roomTarget(room.id)).filter((wire) => isActive(wire, now)),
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
  /** The grid of the open Folder window, which floats over the Rooms: the window never hides its own tiles. */
  readonly onTop?: boolean;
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
 * Whether `shape` shows in the marquee `rect`: it touches the marquee somewhere outside `cover`, the open Folder window
 * that floats over the Rooms. A part under the window is out of sight, so it never counts.
 */
function seenIn(shape: WorldRect, rect: WorldRect, cover: WorldRect | null): boolean {
  if (!touches(shape, rect)) return false;
  if (cover === null) return true;
  const left = Math.max(shape.left, rect.left);
  const top = Math.max(shape.top, rect.top);
  const right = Math.min(shape.right, rect.right);
  const bottom = Math.min(shape.bottom, rect.bottom);
  return left < cover.left || right > cover.right || top < cover.top || bottom > cover.bottom;
}

/**
 * The top-level Rooms that a marquee selects: it touches the Room head, the band where the title tab straddles the top
 * border. A marquee that holds the whole Room touches its head too. `cover`: the open Folder window over the Rooms.
 */
export function roomsInRect(
  boxes: readonly RoomBox[],
  rect: WorldRect,
  cover: WorldRect | null = null,
): RoomId[] {
  return boxes.flatMap((box) => {
    const head = { left: box.x, top: box.y - HEAD, right: box.x + box.width, bottom: box.y + HEAD };
    return seenIn(head, rect, cover) ? [box.room.id] : [];
  });
}

/**
 * The card tiles that a marquee touches, on the logical grid (never DOM boxes, as every hit test of the map).
 * `cover`: the open Folder window, which hides the tiles of the Rooms under it but not its own (`PlacedGrid.onTop`).
 */
export function cardsInRect(
  grids: readonly PlacedGrid[],
  rect: WorldRect,
  cover: WorldRect | null = null,
): CardId[] {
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
      return seenIn(tile, rect, grid.onTop === true ? null : cover) ? [item.card.id] : [];
    }),
  );
}

// --- runs ------------------------------------------------------------------------------------------------------

/** Grants `fields` on each card as a new direct Wire: one pending access change on every card until the last lands. */
export function grantAll(store: RoomsStore, graph: Graph, cardIds: readonly CardId[], fields: WireFields) {
  if (isConnectedApp(graph.members.get(fields.who))) return Promise.resolve(false);
  const steps = cardIds.map(
    (cardId) => ({ kind: "access", target: cardTarget(cardId), who: fields.who }) as const,
  );
  return store.trackAction(steps, async (tracked) => {
    for (const cardId of cardIds) {
      const set = await tracked.run("wire.set", wireSetInput(cardTarget(cardId), null, fields));
      if (!set.ok) return false;
    }
    tracked.setNotice(`Granted the Wire on ${plural(cardIds.length, "card")}.`);
    return true;
  });
}

const targetOf = (wire: Wire): Target =>
  wire.targetKind === "room" ? roomTarget(wire.targetId as RoomId) : cardTarget(wire.targetId as CardId);

/** Revokes every Wire of a shared grant: one pending access change on every target until the last lands. */
export function revokeAll(store: RoomsStore, wires: readonly Wire[]) {
  const steps = wires.map((wire) => ({ kind: "access", target: targetOf(wire), who: wire.who }) as const);
  return store.trackAction(steps, async (tracked) => {
    for (const wire of wires) {
      const deleted = await tracked.run("wire.delete", { wireId: wire.id });
      if (!deleted.ok) return false;
    }
    return true;
  });
}

/** The Wires that a new Room starts with: the shared direct Wires of its cards, then the taken ones, once each. */
function newRoomWires(grants: readonly SharedWire[], taken: readonly WireFields[]): WireFields[] {
  const byKey = new Map<string, WireFields>();
  for (const fields of [...grants.map((group) => group.fields), ...taken])
    byKey.set(JSON.stringify(fields), fields);
  return [...byKey.values()];
}

export function extraction(
  plan: RoomPlan,
  name: string,
  withWires: boolean,
  taken: readonly WireFields[] = [],
): Organization {
  const grants = withWires ? plan.grants : [];
  return {
    name,
    parentRoomId: null,
    cards: movesOf(plan.cards),
    wires: newRoomWires(grants, taken),
    promoteWireIds: grants.flatMap((group) => group.wires.map((wire) => wire.id)),
  };
}

/**
 * Hoist, in order: the shared Wire goes onto the Room (unless the Room has it already), then its per-card copies go,
 * so no card loses the grant on the way.
 */
export function hoistCalls(graph: Graph, roomId: RoomId, hoist: SharedWire): Call[] {
  if (!canPromote(graph, hoist.fields)) return [];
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

/**
 * Builds one ordered batch for hoisting several selected Wires onto `roomId`: all Room grants first, then every
 * redundant card copy removed so no card loses access mid-batch.
 */
export function hoistOptionsCalls(
  graph: Graph,
  roomId: RoomId,
  options: readonly HoistOption[],
  now: number,
): Call[] {
  const roomEffectiveKeys = new Set(
    effectiveWires(graph, roomTarget(roomId))
      .filter((wire) => isActive(wire, now))
      .map((wire) => JSON.stringify(fieldsOf(wire))),
  );
  const sets: Call[] = [];
  const seenKeys = new Set<string>();
  const seenWireIds = new Set<string>();
  const deletes: Call[] = [];
  for (const option of options) {
    if (!canPromote(graph, option.fields)) continue;
    if (!roomEffectiveKeys.has(option.key) && !seenKeys.has(option.key)) {
      seenKeys.add(option.key);
      sets.push({ name: "wire.set", input: wireSetInput(roomTarget(roomId), null, option.fields) });
    }
    for (const wire of option.wires) {
      if (seenWireIds.has(wire.id)) continue;
      seenWireIds.add(wire.id);
      deletes.push({ name: "wire.delete", input: { wireId: wire.id } });
    }
  }
  return [...sets, ...deletes];
}

/** Hoists the chosen Wires onto `room` in one batch after checking local refusals. */
export async function hoistToParent(
  store: RoomsStore,
  snapshot: RoomsSnapshot,
  graph: Graph,
  room: Room,
  options: readonly HoistOption[],
  now: number,
): Promise<boolean> {
  const calls = hoistOptionsCalls(graph, room.id, options, now);
  if (calls.length === 0) return false;
  for (const call of calls) {
    const refusal = localRefusal(snapshot, call, now);
    if (refusal !== null) {
      store.setNotice(refusal);
      return false;
    }
  }
  const results = await store.runBatch(calls);
  if (results.length === calls.length && results.every((result) => result.ok)) {
    store.setNotice(`Hoisted ${plural(options.length, "Wire")} onto ${room.name}.`);
    return true;
  }
  return false;
}

export async function groupIntoFolder(
  store: RoomsStore,
  snapshot: RoomsSnapshot,
  graph: Graph,
  cards: readonly Card[],
  name: string,
  now: number,
  options?: GateOptions,
): Promise<RoomId | null> {
  const room = commonRoom(graph, cards);
  if (room === null) throw new Error("groupIntoFolder: the cards are not in one top-level Room");
  const input = { name, parentRoomId: room.id, cards: movesOf(cards), wires: [], promoteWireIds: [] };
  return organize(store, input, { gate: organizeGate(graph, snapshot, input, now, options) });
}

/** "Make public" or "Turn public off" (`publicCalls`) on each card, in one batch. */
export async function setPublicAll(store: RoomsStore, graph: Graph, cards: readonly Card[], on: boolean) {
  const calls = cards.flatMap((card) => publicCalls(graph, cardTarget(card.id), on));
  return (await store.runBatch(calls)).every((result) => result.ok);
}

// --- one card: what Hoist and New Room do, for the preview in its Access Matrix -----------------------------------

/** `snapshot` after `calls`, as the optimistic UI applies them. `ids` names what each call creates. */
function graphAfter(snapshot: RoomsSnapshot, calls: readonly Call[], idOf: (index: number) => string): Graph {
  return buildGraph(calls.reduce((next, call, index) => applyCall(next, call, idOf(index)), snapshot).graph);
}

/** Hoisting direct Wires of one card onto its Room or Folder. */
export interface CardHoist {
  readonly room: Room;
  readonly items: readonly HoistOption[];
  readonly calls: readonly Call[];
  /** The matrix of the card after the hoist. */
  readonly diff: TierDiff;
  /** The other cards in the Room that gain a hoisted Wire. */
  readonly widened: readonly Card[];
  /** The hoisted Wires that give control of the Room itself, which a Wire on the card did not. */
  readonly controls: readonly HoistOption[];
  /** The hoist gives someone more than they hold: it runs on a second click. */
  readonly widens: boolean;
}

/**
 * What hoisting does for `card`: every active direct Wire, or only the grants of `keys` (`grantKey`). null: the card
 * holds none that can go up (no active direct Wire, or it sits in Private).
 */
export function cardHoist(
  snapshot: RoomsSnapshot,
  graph: Graph,
  card: Card,
  keys: ReadonlySet<string> | null,
  now: number,
): CardHoist | null {
  const plan = hoistToParentPlan(graph, [card.id], now);
  if (plan.kind !== "ready") return null;
  const items = plan.items.filter((item) => keys === null || keys.has(item.key));
  if (items.length === 0) return null;
  const calls = hoistOptionsCalls(graph, plan.room.id, items, now);
  const after = graphAfter(snapshot, calls, (index) => `preview-wire-${index}`);
  const diff = tierDiff(graph, after, [card], now);
  const widened = [...new Set(items.flatMap((item) => item.reached))];
  const controls = items.filter((item) => !item.alreadyOnRoom && item.fields.level === "control");
  return {
    room: plan.room,
    items,
    calls,
    diff,
    widened,
    controls,
    widens: widened.length > 0 || controls.length > 0 || diffWidens(diff),
  };
}

/** The id of the Room that a New Room preview or gate makes. The Worker picks the real one. */
export const PREVIEW_ROOM = "preview:new-room" as RoomId;

/** A new Room made from one card. */
export interface CardRoom {
  readonly plan: RoomPlan;
  /** The active Wires that reach the card through its Room today: they stop unless the new Room takes a copy. */
  readonly takeable: readonly Wire[];
  /** The copies that the new Room takes. */
  readonly taken: readonly WireFields[];
  /** The new Room as the preview shows it. */
  readonly room: Room;
  readonly input: Organization;
  /** The matrix of the card after the new Room. */
  readonly diff: TierDiff;
}

/** What New Room does for `card`: its direct Wires go onto the Room, and so do copies of the Wires in `takenIds`. */
export function cardRoom(
  snapshot: RoomsSnapshot,
  graph: Graph,
  card: Card,
  name: string,
  takenIds: ReadonlySet<WireId>,
  now: number,
): CardRoom {
  const plan = roomPlan(graph, [card.id], now);
  const takeable = wiresBelowTop(graph, cardTarget(card.id)).filter(
    (wire) => wire.targetKind === "room" && canPromote(graph, wire) && isActive(wire, now),
  );
  const taken = takeable.filter((wire) => takenIds.has(wire.id)).map(fieldsOf);
  const room: Room = { id: PREVIEW_ROOM, parentRoomId: null, name };
  const input = extraction(plan, name, true, taken);
  const after = buildGraph(
    organizedGraph(snapshot.graph, { ...input, folders: [], remove: input.promoteWireIds }, room.id),
  );
  return { plan, takeable, taken, room, input, diff: tierDiff(graph, after, [card], now) };
}

export const cardRoomGate = (
  snapshot: RoomsSnapshot,
  graph: Graph,
  made: CardRoom,
  now: number,
  options?: GateOptions,
): Gate => organizeGate(graph, snapshot, made.input, now, options);
