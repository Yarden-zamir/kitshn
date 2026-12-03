// The view model of the Rooms map: the core graph laid out on the logical grid. Permissions come only from
// `card.roomId`, `room.parentRoomId` and Wires; the layout places things and nothing else.
import {
  ADMIN_KIND,
  PRIVATE_ROOM_ID,
  cardTarget,
  effectiveAudience,
  effectiveWires,
  higherLevel,
  inheritanceChain,
  isActive,
  isPublic,
  leavesOf,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type OpInput,
  type Room,
  type RoomId,
  type Target,
  type Wire,
} from "@kitshn/core/client";
import { cardFace } from "./face.ts";
import {
  DEFAULT_COLS,
  HEAD,
  MAX_COLS,
  MIN_COLS,
  ROOM_GAP,
  packGrid,
  roomHeight,
  roomWidth,
  toSpan,
  type Box,
  type GridRect,
  type Layout,
  type Span,
} from "./grid.ts";

export { PRIVATE_ROOM_ID };

const COMPACT_KINDS = new Set(["file", "page", "folder"]);

const defaultSpan = (card: Card): Span =>
  card.kind === "place" || (!COMPACT_KINDS.has(card.kind) && cardFace(card).address !== null)
    ? { w: 2, h: 1 }
    : { w: 1, h: 1 };

/** The footprint of a card's tile from the layout: its saved slot, else the default of its kind. A card in a closed
 * Folder has no tile on any grid, so this is its real size. */
export const savedSpan = (layout: Layout, card: Card): Span => {
  const slot = layout.slots[targetKey(cardTarget(card.id))];
  return slot ? toSpan(slot.w, slot.h) : defaultSpan(card);
};

export const directWires = (graph: Graph, target: Target): readonly Wire[] =>
  graph.wiresOn.get(targetKey(target)) ?? [];

export const foldersOf = (graph: Graph, roomId: RoomId): Room[] =>
  [...graph.rooms.values()].filter((room) => room.parentRoomId === roomId);

export const cardsIn = (graph: Graph, roomId: RoomId): Card[] =>
  [...graph.cards.values()].filter((card) => card.roomId === roomId);

/** The cards of a Room and of its Folders: every card that inherits the Wires of the Room. */
export const cardsInside = (graph: Graph, roomId: RoomId): Card[] => [
  ...cardsIn(graph, roomId),
  ...foldersOf(graph, roomId).flatMap((folder) => cardsIn(graph, folder.id)),
];

/** Bloom: a card shows in full color once anyone can reach it, through a Wire or `public`. */
export function isLit(graph: Graph, cardId: CardId, now: number): boolean {
  const audience = effectiveAudience(graph, cardTarget(cardId), now);
  return audience.publicView || audience.grants.length > 0;
}

export type GridItem =
  | { readonly kind: "card"; readonly rect: GridRect; readonly card: Card }
  | {
      readonly kind: "folder";
      readonly rect: GridRect;
      readonly room: Room;
      readonly cards: readonly Card[];
    };

export interface RoomBox extends Box {
  readonly room: Room;
  readonly isPrivate: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly items: readonly GridItem[];
  readonly cardCount: number;
}

const byName = (a: { readonly name: string }, b: { readonly name: string }) => a.name.localeCompare(b.name);
const byTitle = (a: Card, b: Card) => cardFace(a).title.localeCompare(cardFace(b).title);

function defaultCols(itemCount: number) {
  if (itemCount === 0) return MIN_COLS;
  return itemCount >= 10 ? 6 : DEFAULT_COLS;
}

/** Packs the cards and Folder tiles of one room. */
export function packRoom(graph: Graph, room: Room, layout: Layout, cols: number | null) {
  const cards = cardsIn(graph, room.id).sort(byTitle);
  const folders = room.parentRoomId === null ? foldersOf(graph, room.id).sort(byName) : [];
  const width = Math.max(MIN_COLS, Math.min(MAX_COLS, cols ?? defaultCols(cards.length + folders.length)));
  const packed = packGrid(
    [
      ...folders.map((folder) => {
        const id = targetKey(roomTarget(folder.id));
        return { id, saved: layout.slots[id], span: { w: 1, h: 1 } as const };
      }),
      ...cards.map((card) => {
        const id = targetKey(cardTarget(card.id));
        return { id, saved: layout.slots[id], span: defaultSpan(card) };
      }),
    ],
    width,
  );
  const rect = new Map(packed.rects.map((each) => [each.id, each]));
  const at = (id: string) => {
    const found = rect.get(id);
    if (!found) throw new Error(`packRoom: ${id} has no slot`);
    return found;
  };
  const items: GridItem[] = [
    ...folders.map((folder): GridItem => ({
      kind: "folder",
      rect: at(targetKey(roomTarget(folder.id))),
      room: folder,
      cards: cardsIn(graph, folder.id).sort(byTitle),
    })),
    ...cards.map((card): GridItem => ({ kind: "card", rect: at(targetKey(cardTarget(card.id))), card })),
  ];
  const nested = folders.reduce((sum, folder) => sum + cardsIn(graph, folder.id).length, 0);
  return { cols: width, rows: packed.rows, items, cardCount: cards.length + nested };
}

/** Shelf width of the automatic room flow, in world units. */
const SHELF = 1400;

/** Every top-level room on the canvas. Private comes first; rooms with no saved place flow in shelves. */
export function layoutRooms(graph: Graph, layout: Layout): RoomBox[] {
  const rooms = [...graph.rooms.values()]
    .filter((room) => room.parentRoomId === null)
    .sort((a, b) => Number(b.id === PRIVATE_ROOM_ID) - Number(a.id === PRIVATE_ROOM_ID) || byName(a, b));
  const sized = rooms.map((room) => {
    const saved = layout.rooms[room.id];
    const packed = packRoom(graph, room, layout, saved?.cols ?? null);
    return { room, saved, ...packed, width: roomWidth(packed.cols), height: roomHeight(packed.rows) };
  });
  const savedBottom = sized.reduce(
    (max, box) => (box.saved ? Math.max(max, box.saved.y + box.height + ROOM_GAP) : max),
    0,
  );
  let x = 0;
  let y = Math.max(HEAD, savedBottom);
  let shelfHeight = 0;
  const placed = sized.map(({ room, saved, ...box }): RoomBox => {
    let place = saved;
    if (!place) {
      if (x > 0 && x + box.width > SHELF) {
        x = 0;
        y += shelfHeight + ROOM_GAP;
        shelfHeight = 0;
      }
      place = { x, y, cols: box.cols };
      x += box.width + ROOM_GAP;
      shelfHeight = Math.max(shelfHeight, box.height);
    }
    return { room, isPrivate: room.id === PRIVATE_ROOM_ID, ...box, x: place.x, y: place.y };
  });
  return settle(placed);
}

const collide = (a: Box, b: Box) =>
  a.x < b.x + b.width + ROOM_GAP &&
  b.x < a.x + a.width + ROOM_GAP &&
  a.y < b.y + b.height + ROOM_GAP &&
  b.y < a.y + a.height + ROOM_GAP;

/** A room that grew pushes the rooms below it down, so rooms never overlap. The shown place is not saved. */
function settle(boxes: readonly RoomBox[]): RoomBox[] {
  const done: RoomBox[] = [];
  for (const box of [...boxes].sort((a, b) => a.y - b.y || a.x - b.x)) {
    let y = box.y;
    for (let hit = done.find((other) => collide({ ...box, y }, other)); hit;) {
      y = hit.y + hit.height + ROOM_GAP;
      hit = done.find((other) => collide({ ...box, y }, other));
    }
    done.push(y === box.y ? box : { ...box, y });
  }
  return boxes.map((box) => done.find((each) => each.room.id === box.room.id) ?? box);
}

export const DEFAULT_WINDOW = { cols: 3, rows: 2 } as const;

/** What a highlight lights up: cards (with the level that reaches them, if any) and rooms. */
export interface Highlight {
  readonly label: string;
  readonly cards: ReadonlyMap<CardId, Level | null>;
  readonly rooms: ReadonlySet<RoomId>;
}

/** Where a Member reaches, by its leaves, read from the one audience engine. `public` is not a Member. */
export function memberReach(graph: Graph, memberId: MemberId, now: number): Highlight {
  const leaves = leavesOf(graph, memberId);
  const best = (target: Target) => {
    let level: Level | null = null;
    for (const grant of effectiveAudience(graph, target, now).grants)
      if (leaves.has(grant.leafId)) level = level === null ? grant.level : higherLevel(level, grant.level);
    return level;
  };
  const cards = new Map<CardId, Level>();
  for (const card of graph.cards.values()) {
    const level = best(cardTarget(card.id));
    if (level !== null) cards.set(card.id, level);
  }
  const rooms = new Set<RoomId>();
  for (const room of graph.rooms.values()) if (best(roomTarget(room.id)) !== null) rooms.add(room.id);
  const member = graph.members.get(memberId);
  return { label: member?.name ?? memberId, cards, rooms };
}

/** The cards whose title, kind or address holds `query`. */
export function searchReach(graph: Graph, query: string): Highlight {
  const needle = query.trim().toLowerCase();
  const cards = new Map<CardId, null>();
  for (const card of graph.cards.values()) {
    const face = cardFace(card);
    if ([face.title, card.kind, face.address ?? ""].some((part) => part.toLowerCase().includes(needle)))
      cards.set(card.id, null);
  }
  return { label: query, cards, rooms: new Set() };
}

/** Whether a room box takes part in a highlight: it is reached itself, or holds a reached card. */
export const roomInHighlight = (highlight: Highlight, box: RoomBox) =>
  highlight.rooms.has(box.room.id) ||
  box.items.some((item) =>
    item.kind === "card"
      ? highlight.cards.has(item.card.id)
      : highlight.rooms.has(item.room.id) || item.cards.some((card) => highlight.cards.has(card.id)),
  );

/** The rollup of a room: the direct Wires on its cards and Folders, which the room Wires do not show. */
export function rollup(graph: Graph, roomId: RoomId) {
  const targets: Target[] = [
    ...foldersOf(graph, roomId).map((folder) => roomTarget(folder.id)),
    ...cardsInside(graph, roomId).map((card) => cardTarget(card.id)),
  ];
  const counts = targets.map((target) => directWires(graph, target).length).filter((count) => count > 0);
  return { wires: counts.reduce((sum, count) => sum + count, 0), targets: counts.length };
}

type WireFields = Omit<
  Extract<OpInput<"wire.set">, { targetKind: "room" }>,
  "wireId" | "targetKind" | "targetId"
>;

/** ⌘+Drag = Sum: the active Wires that rooms `a` and `b` grant, once each. */
export function sumWires(graph: Graph, a: RoomId, b: RoomId, now: number): WireFields[] {
  const out = new Map<string, WireFields>();
  for (const wire of [...effectiveWires(graph, roomTarget(a)), ...effectiveWires(graph, roomTarget(b))]) {
    if (!isActive(wire, now)) continue;
    const { who, level, ops, needsPasskey, asks, endsAt } = wire;
    const fields = { who, level, ops, needsPasskey, asks, endsAt };
    out.set(JSON.stringify(fields), fields);
  }
  return [...out.values()];
}

/** The Folders that moving `cards` to `toRoomId` leaves with no card. Folders hold no Folders. */
export function emptiedFolders(graph: Graph, cards: readonly Card[], toRoomId: RoomId): Room[] {
  const moving = new Set(cards.map((card) => card.id));
  const sources = new Set(cards.map((card) => card.roomId));
  return [...sources].flatMap((roomId) => {
    const from = graph.rooms.get(roomId);
    if (!from || from.parentRoomId === null || from.id === toRoomId) return [];
    return cardsIn(graph, from.id).every((each) => moving.has(each.id)) ? [from] : [];
  });
}

/** Whether `card.delete` would refuse `card`, with the reason, as the Worker checks it (store keys aside). */
export function cardDeleteBlock(
  graph: Graph,
  card: Card,
): { readonly disabled: boolean; readonly hint?: string } {
  if (card.kind === ADMIN_KIND) return { disabled: true, hint: "The admin card stays." };
  if ([...graph.cards.values()].some((each) => each.placeId === card.id))
    return { disabled: true, hint: "It runs cards. Move or delete them first." };
  return { disabled: false };
}

/** Who the Who drawer picks: a Member, or Everyone. Everyone is `public: true` on a Room or card, not a Member. */
export type WhoPick =
  { readonly kind: "member"; readonly memberId: MemberId } | { readonly kind: "everyone" };

export const EVERYONE: WhoPick = { kind: "everyone" };
export const EVERYONE_LABEL = "Everyone";
/** Everyone holds one tier only: `public` grants view and nothing else. */
export const EVERYONE_LEVEL: Level = "view";

export const sameWho = (a: WhoPick | null, b: WhoPick | null): boolean =>
  a?.kind === "everyone"
    ? b?.kind === "everyone"
    : a !== null && b?.kind === "member" && a.memberId === b.memberId;

/** Where Everyone reaches: every public card, and every Room or Folder that is public itself or through its parent. */
export function publicReach(graph: Graph): Highlight {
  const cards = new Map<CardId, Level>();
  for (const card of graph.cards.values())
    if (isPublic(graph, cardTarget(card.id))) cards.set(card.id, EVERYONE_LEVEL);
  const rooms = new Set<RoomId>();
  for (const room of graph.rooms.values()) if (isPublic(graph, roomTarget(room.id))) rooms.add(room.id);
  return { label: EVERYONE_LABEL, cards, rooms };
}

/** The Room above `target` that makes it public, or null when `target` is not public through a Room. */
export function publicVia(graph: Graph, target: Target): Room | null {
  for (const link of inheritanceChain(graph, target).slice(1)) {
    const room = link.targetKind === "room" ? graph.rooms.get(link.targetId) : undefined;
    if (room?.public) return room;
  }
  return null;
}

/** Why Everyone cannot go on `target` at `level`, or null when it can. */
export function everyoneRefusal(target: Target, level: Level): string | null {
  if (target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID)
    return "The Private room stays private.";
  if (level !== EVERYONE_LEVEL) return "Everyone can only view. Drop it on VIEW.";
  return null;
}
