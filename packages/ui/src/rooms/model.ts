// The view model of the Rooms map: the core graph laid out on the logical grid. Permissions come only from
// `card.roomId`, `room.parentRoomId` and Wires; the layout places things and nothing else.
import {
  cardTarget,
  effectiveAudience,
  effectiveWires,
  higherLevel,
  isActive,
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
import { DOT_STATES, type DotState } from "../primitives/Dot.tsx";
import {
  DEFAULT_COLS,
  HEAD,
  MAX_COLS,
  MIN_COLS,
  ROOM_GAP,
  packGrid,
  roomHeight,
  roomWidth,
  type Box,
  type GridRect,
  type Layout,
  type Span,
} from "./grid.ts";

/**
 * The id of the flush Private room. The core rule (packages/core/src/rule.ts) and the kernel schema use the
 * same literal but the core does not export it. Revisit when `@kitshn/core/client` exports it.
 */
export const PRIVATE_ROOM_ID = "private" as RoomId;

export interface CardFace {
  readonly title: string;
  readonly icon: string;
  readonly status: DotState;
  readonly address: string | null;
}

/** Fallback icons for the built-in card kinds. A plugin card names its own icon in its body. */
const KIND_ICONS: Partial<Record<string, string>> = {
  admin: "👑",
  place: "🖥",
  "compose-app": "🐳",
  "cf-app": "☁",
  file: "📄",
  site: "🌐",
  "secret-store": "🔐",
  "value-store": "🗃",
  "local-port": "🔌",
  port: "🎮",
  repo: "📦",
  t3code: "🤖",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);

/** Plugin capability 1 (title, icon, status) read from the opaque card body, with safe fallbacks. */
export function cardFace(card: Card): CardFace {
  const body = isRecord(card.body) ? card.body : {};
  return {
    title: text(body.title) ?? card.id,
    icon: text(body.icon) ?? KIND_ICONS[card.kind] ?? "◻",
    status: DOT_STATES.find((state) => state === body.status) ?? "unknown",
    address: text(body.address),
  };
}

const defaultSpan = (card: Card): Span =>
  card.kind === "place" || cardFace(card).address !== null ? { w: 2, h: 1 } : { w: 1, h: 1 };

export const directWires = (graph: Graph, target: Target): readonly Wire[] =>
  graph.wiresOn.get(targetKey(target)) ?? [];

export const foldersOf = (graph: Graph, roomId: RoomId): Room[] =>
  [...graph.rooms.values()].filter((room) => room.parentRoomId === roomId);

export const cardsIn = (graph: Graph, roomId: RoomId): Card[] =>
  [...graph.cards.values()].filter((card) => card.roomId === roomId);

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
  const folders = foldersOf(graph, roomId);
  const targets: Target[] = [
    ...folders.map((folder) => roomTarget(folder.id)),
    ...[roomId, ...folders.map((folder) => folder.id)].flatMap((id) =>
      cardsIn(graph, id).map((card) => cardTarget(card.id)),
    ),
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
