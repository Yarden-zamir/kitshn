// The view model of the Rooms map: the core graph laid out on the logical grid. Permissions come only from
// `card.roomId`, `room.parentRoomId` and Wires; the layout places things and nothing else.
import {
  isView,
  sentAsks,
  EVERYONE_MEMBER_ID,
  EVERY_OP,
  KITSHN_ROOM_ID,
  atLeast,
  PRIVATE_ROOM_ID,
  cardTarget,
  effectiveAudience,
  grantsOn,
  everyoneViews,
  effectiveWires,
  higherLevel,
  isActive,
  isGuest,
  targetKey,
  leavesOf,
  roomTarget,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type Member,
  type MemberId,
  isSelfReportedSet,
  KERNEL_SETS,
  isRestrictedVerifier,
  type OpInput,
  type Room,
  type RoomId,
  type Target,
  type Wire,
  cardLook,
  daemonGrants,
  type PauseMode,
} from "@kitshn/core/client";
import { cardFace } from "./face.ts";
import {
  DEFAULT_COLS,
  HEAD,
  MAX_COLS,
  MIN_COLS,
  MIN_ZOOM,
  ROOM_GAP,
  fitZoom,
  packGrid,
  roomHeight,
  roomWidth,
  roomsCollide,
  toSpan,
  type Box,
  type GridRect,
  type Layout,
  type Span,
} from "./grid.ts";

export { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, PRIVATE_ROOM_ID };

/**
 * The Rooms and Folders that the map shows and that a card or Folder can move to. The top Room is none of them: it
 * holds only Wires, which show as "via kitshn" chips in the Access Matrix.
 */
export const mapRooms = (graph: Graph): Room[] =>
  [...graph.rooms.values()].filter((room) => room.id !== KITSHN_ROOM_ID);

export const onTopRoom = (target: Target) =>
  target.targetKind === "room" && target.targetId === KITSHN_ROOM_ID;

/**
 * The Wires on `target` and on the Rooms above it, without those of the top Room. A move between Rooms never changes
 * the Wires of the top Room, so what a card leaves behind or takes along is only these.
 */
export const wiresBelowTop = (graph: Graph, target: Target): Wire[] =>
  effectiveWires(graph, target).filter((wire) => !onTopRoom(wire));

/** The tag of an ops-scoped Wire chip: `every op` for `*`, the entry itself when there is one, else the count. */
export const opsLabel = (ops: readonly string[]) => {
  if (ops.includes(EVERY_OP)) return "every op";
  const [only] = ops;
  return ops.length === 1 && only !== undefined ? only : `${ops.length} ops`;
};

const COMPACT_KINDS = new Set(["file", "page", "folder"]);

const defaultSpan = (card: Card): Span =>
  cardLook(card) === "place" || (!COMPACT_KINDS.has(cardLook(card)) && cardFace(card).address !== null)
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

/**
 * Bloom: a card shows in full color once anyone can reach it through a Wire, of `everyone` too. The Wires of the top
 * Room do not count: they reach every card, so with them no card would stay dim.
 */
export function isLit(graph: Graph, cardId: CardId, now: number): boolean {
  for (const grant of effectiveAudience(graph, cardTarget(cardId), now).grants)
    if (!onTopRoom(grant.source.on)) return true;
  return false;
}

/** The Rooms and Folders that `everyone` views at `now`: every card inside them is public. */
export function publicRoomIds(graph: Graph, now: number): ReadonlySet<RoomId> {
  const open = new Set<RoomId>();
  for (const id of graph.rooms.keys())
    if (everyoneViews(effectiveAudience(graph, roomTarget(id), now))) open.add(id);
  return open;
}

/**
 * The LAN door of each card that has one (`LAN · Everyone`): its machine has `ingress: "lan"`, everyone views it and
 * its workload names a `lanPort`, so the daemon serves it on that port of the LAN (`daemonGrants`, section 2.6).
 */
export function lanDoors(graph: Graph, now: number, pauseMode: PauseMode): ReadonlyMap<CardId, number> {
  const doors = new Map<CardId, number>();
  for (const card of graph.cards.values()) {
    if (card.capabilities.workload?.config["lanPort"] === undefined) continue;
    const port = daemonGrants(graph, card.id, now, pauseMode).lanPort;
    if (port !== undefined) doors.set(card.id, port);
  }
  return doors;
}

/**
 * The target keys (`card:<id>` or `room:<id>` for a Folder) where a direct Wire makes the target public (`everyone`
 * views it at `now`) when its enclosing Room would not. Computed in one pass over Rooms first so cards inside an
 * already-public Room need no per-card audience check.
 */
export function directPublicTargetKeys(
  graph: Graph,
  now: number,
  publicRooms: ReadonlySet<RoomId> = publicRoomIds(graph, now),
): ReadonlySet<string> {
  const direct = new Set<string>();
  for (const card of graph.cards.values()) {
    if (publicRooms.has(card.roomId)) continue;
    if (everyoneViews(effectiveAudience(graph, cardTarget(card.id), now)))
      direct.add(targetKey(cardTarget(card.id)));
  }
  for (const room of graph.rooms.values()) {
    if (room.parentRoomId === null || publicRooms.has(room.parentRoomId)) continue;
    if (publicRooms.has(room.id)) direct.add(targetKey(roomTarget(room.id)));
  }
  return direct;
}

/** Every lit card id in `graph` at `now`, computed in one pass so callers do not repeat `isLit` per card. */
export function litCardIds(graph: Graph, now: number): ReadonlySet<CardId> {
  const lit = new Set<CardId>();
  for (const id of graph.cards.keys()) if (isLit(graph, id, now)) lit.add(id);
  return lit;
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

interface PackedRoom {
  readonly cols: number;
  readonly rows: number;
  readonly items: readonly GridItem[];
  readonly cardCount: number;
}

/**
 * Memoizes `packRoom` by `(graph, layout.slots, room.id, cols)` so room moves, window drags and display edits
 * keep every `items` and `rect` reference intact and `memo(RoomCard)` skips re-rendering untouched tiles.
 */
const packCache = new WeakMap<Graph, WeakMap<Layout["slots"], Map<string, PackedRoom>>>();

/** Packs the cards and Folder tiles of one room from `slots` alone, cached by `(graph, slots, room.id, cols)`. */
export function packRoomSlots(
  graph: Graph,
  room: Room,
  slots: Layout["slots"],
  cols: number | null,
): PackedRoom {
  let bySlots = packCache.get(graph);
  if (!bySlots) {
    bySlots = new WeakMap();
    packCache.set(graph, bySlots);
  }
  let byRoom = bySlots.get(slots);
  if (!byRoom) {
    byRoom = new Map();
    bySlots.set(slots, byRoom);
  }
  const cacheKey = `${room.id}\0${cols ?? ""}`;
  const cached = byRoom.get(cacheKey);
  if (cached) return cached;

  const cards = cardsIn(graph, room.id).sort(byTitle);
  const folders = room.parentRoomId === null ? foldersOf(graph, room.id).sort(byName) : [];
  const minCols = room.parentRoomId === null ? MIN_COLS : 1;
  const width = Math.max(minCols, Math.min(MAX_COLS, cols ?? defaultCols(cards.length + folders.length)));
  const packed = packGrid(
    [
      ...folders.map((folder) => {
        const id = targetKey(roomTarget(folder.id));
        return { id, saved: slots[id], span: { w: 1, h: 1 } as const };
      }),
      ...cards.map((card) => {
        const id = targetKey(cardTarget(card.id));
        return { id, saved: slots[id], span: defaultSpan(card) };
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
  const result: PackedRoom = { cols: width, rows: packed.rows, items, cardCount: cards.length + nested };
  byRoom.set(cacheKey, result);
  if (cols === null) byRoom.set(`${room.id}\0${width}`, result);
  return result;
}

/** Packs the cards and Folder tiles of one room. */
export function packRoom(graph: Graph, room: Room, layout: Layout, cols: number | null): PackedRoom {
  return packRoomSlots(graph, room, layout.slots, cols);
}

/** The top-level Rooms in map order: Private first, then by name. */
/** The order of top-level Rooms on the canvas: Private first, then by name. */
const topOrder = (a: Room, b: Room) =>
  Number(b.id === PRIVATE_ROOM_ID) - Number(a.id === PRIVATE_ROOM_ID) || byName(a, b);

export const topRooms = (graph: Graph): Room[] =>
  mapRooms(graph)
    .filter((room) => room.parentRoomId === null)
    .sort(topOrder);

/** Every Room with its Folders after it, in the order that each view and each list of Rooms has. */
export const orderedRooms = (graph: Graph): Room[] =>
  topRooms(graph).flatMap((room) => [room, ...foldersOf(graph, room.id).sort(byName)]);

/** The accent of each top-level Room, in turn. Private has none: it stays flush. */
export const ROOM_COLORS = ["--info", "--green", "--violet", "--pink", "--warning", "--coral"] as const;

const colorCache = new WeakMap<Graph, ReadonlyMap<RoomId, string>>();

/**
 * The accent of every Room as a CSS value: a top-level Room takes the next color in map order, a Folder takes the
 * color of its Room, Private takes none. The map and every Room chip read it, so a Room has one color everywhere.
 */
export function roomColors(graph: Graph): ReadonlyMap<RoomId, string> {
  const cached = colorCache.get(graph);
  if (cached) return cached;
  const colors = new Map<RoomId, string>();
  topRooms(graph)
    .filter((room) => room.id !== PRIVATE_ROOM_ID)
    .forEach((room, index) => colors.set(room.id, `var(${ROOM_COLORS[index % ROOM_COLORS.length]})`));
  for (const room of mapRooms(graph)) {
    const parent = room.parentRoomId === null ? undefined : colors.get(room.parentRoomId);
    if (parent !== undefined) colors.set(room.id, parent);
  }
  colorCache.set(graph, colors);
  return colors;
}

/** The width of the automatic room flow when nothing chose one (`flowWidth`), in world units. */
const FLOW_WIDTH = 1400;
/** The widths that `flowWidth` tries: the largest is wider than a large screen at `MIN_ZOOM`. */
const FLOW_STEP = 40;
const FLOW_MAX = 8000;

/**
 * The ghost cards of pending moves into one top-level Room. `count`: ghosts that wait in new rows below the grid.
 * `bottom`: the lowest row edge of a ghost that waits in its dropped slot.
 */
export interface GhostNeed {
  readonly count: number;
  readonly bottom: number;
}

/** The rows that a Room of `rows` and `cols` adds for its ghosts: a dropped slot inside the grid adds none. */
export const extraGhostRows = (need: GhostNeed | undefined, rows: number, cols: number) => {
  if (need === undefined) return 0;
  const start = Math.max(rows, need.bottom);
  return Math.max(0, start + Math.ceil(need.count / Math.max(1, cols)) - rows);
};

type SizedRoom = Omit<RoomBox, "x" | "y">;
interface Size {
  readonly width: number;
  readonly height: number;
}

function sizeRooms(
  graph: Graph,
  roomsLayout: Layout["rooms"],
  slots: Layout["slots"],
  ghosts?: ReadonlyMap<RoomId, GhostNeed>,
  pendingRooms: readonly Room[] = [],
): SizedRoom[] {
  const rooms =
    pendingRooms.length === 0 ? topRooms(graph) : [...topRooms(graph), ...pendingRooms].sort(topOrder);
  return rooms.map((room) => {
    const packed = packRoomSlots(graph, room, slots, roomsLayout[room.id]?.cols ?? null);
    const ghostRows = extraGhostRows(ghosts?.get(room.id), packed.rows, packed.cols);
    return {
      room,
      isPrivate: room.id === PRIVATE_ROOM_ID,
      ...packed,
      width: roomWidth(packed.cols),
      height: roomHeight(packed.rows + ghostRows),
    };
  });
}

/** The saved places stay. The other Rooms flow below them in a band `width` wide. */
function placeRooms(sized: readonly SizedRoom[], saved: Layout["rooms"], width: number): RoomBox[] {
  const fixed = sized.flatMap((box) => {
    const place = saved[box.room.id];
    return place ? [{ ...box, x: place.x, y: place.y }] : [];
  });
  const origin = {
    x: fixed.length === 0 ? 0 : Math.min(...fixed.map((box) => box.x)),
    y: Math.max(HEAD, ...fixed.map((box) => box.y + box.height + ROOM_GAP)),
  };
  const flowed = flow(
    sized.filter((box) => !saved[box.room.id]),
    width,
    origin,
  );
  const byId = new Map([...fixed, ...flowed].map((box) => [box.room.id, box]));
  return settle(sized.map((box) => byId.get(box.room.id)!));
}

/**
 * Places boxes in order, each at the highest free spot of a band `width` wide (the leftmost one on a tie), so a short
 * Room leaves no gap beside a tall one.
 */
function flow<T extends Size>(
  boxes: readonly T[],
  width: number,
  origin: Omit<Box, keyof Size>,
): (T & Box)[] {
  /** The lower edge of what is placed: from the `x` of a step to the next one, everything below `y` is free. */
  let edge = [{ x: 0, y: 0 }];
  return boxes.map((box) => {
    const span = box.width + ROOM_GAP;
    const topAt = (x: number) =>
      Math.max(
        ...edge
          .filter((step, i) => step.x < x + span && (edge[i + 1]?.x ?? Infinity) > x)
          .map((step) => step.y),
      );
    const spot = edge
      .filter((step) => step.x === 0 || step.x + box.width <= width)
      .map(({ x }) => ({ x, y: topAt(x) }))
      .reduce((best, next) => (next.y < best.y ? next : best));
    const right = spot.x + span;
    const after = edge.findLast((step) => step.x <= right)!;
    edge = [
      ...edge.filter((step) => step.x < spot.x),
      { x: spot.x, y: spot.y + box.height + ROOM_GAP },
      { x: right, y: after.y },
      ...edge.filter((step) => step.x > right),
    ];
    return { ...box, x: origin.x + spot.x, y: origin.y + spot.y };
  });
}

/**
 * The flow width that shows the whole map at the largest zoom on `screen`. When even that zoom is below `MIN_ZOOM` (a
 * phone), the widest map that fits across the screen, so only a vertical pan is left.
 */
function bestWidth(sized: readonly SizedRoom[], saved: Layout["rooms"], screen: Size): number {
  let best = { width: FLOW_WIDTH, zoom: 0 };
  let across = FLOW_STEP;
  for (let width = FLOW_STEP; width <= FLOW_MAX; width += FLOW_STEP) {
    const boxes = placeRooms(sized, saved, width);
    const zoom = fitZoom(boxes, screen.width, screen.height);
    if (zoom > best.zoom) best = { width, zoom };
    if (fitZoom(boxes, screen.width, Infinity) >= MIN_ZOOM) across = width;
  }
  return best.zoom < MIN_ZOOM ? across : best.width;
}

/** The width for the flow of `layoutRoomsFrom` that gives the largest Fit on `screen`. */
export const flowWidth = (graph: Graph, layout: Layout, screen: Size): number =>
  bestWidth(sizeRooms(graph, layout.rooms, layout.slots), layout.rooms, screen);

/** Every top-level room on the canvas from `roomsLayout` and `slots` alone, ignoring window and display edits. */
export function layoutRoomsFrom(
  graph: Graph,
  roomsLayout: Layout["rooms"],
  slots: Layout["slots"],
  /** The ghost cards that each top-level room shows (pending moves): its frame grows for them. */
  ghosts?: ReadonlyMap<RoomId, GhostNeed>,
  /**
   * Top-level Rooms that a change of this tab makes and the Worker has not answered yet: each takes the place that the
   * new Room will take, so it lands where its ghost waited.
   */
  pendingRooms: readonly Room[] = [],
  /** How wide the Rooms with no saved place flow (`flowWidth`). */
  width = FLOW_WIDTH,
): RoomBox[] {
  return placeRooms(sizeRooms(graph, roomsLayout, slots, ghosts, pendingRooms), roomsLayout, width);
}

/**
 * Places every Room as if nobody had placed any, for the largest Fit on `screen`. Each Room keeps its columns, and the
 * saved window of a Folder moves along with its Room.
 */
export function arrangeRooms(graph: Graph, layout: Layout, screen: Size): Layout {
  const sized = sizeRooms(graph, layout.rooms, layout.slots);
  const boxes = placeRooms(sized, {}, bestWidth(sized, {}, screen));
  const before = new Map(placeRooms(sized, layout.rooms, FLOW_WIDTH).map((box) => [box.room.id, box]));
  const moved = new Map(
    boxes.map(({ room, x, y }) => [
      room.id,
      { x: x - before.get(room.id)!.x, y: y - before.get(room.id)!.y },
    ]),
  );
  return {
    ...layout,
    rooms: Object.fromEntries(boxes.map(({ room, x, y, cols }) => [room.id, { x, y, cols }])),
    windows: Object.fromEntries(
      Object.entries(layout.windows).map(([id, place]) => {
        const by = moved.get(graph.rooms.get(id as RoomId)?.parentRoomId as RoomId);
        return [id, by ? { ...place, x: place.x + by.x, y: place.y + by.y } : place];
      }),
    ),
  };
}

/** Every top-level room on the canvas. Private comes first; rooms with no saved place flow below the placed ones. */
export function layoutRooms(graph: Graph, layout: Layout): RoomBox[] {
  return layoutRoomsFrom(graph, layout.rooms, layout.slots);
}

/** A room that grew pushes the rooms below it down, so rooms never overlap. The shown place is not saved. */
function settle(boxes: readonly RoomBox[]): RoomBox[] {
  const done: RoomBox[] = [];
  for (const box of [...boxes].sort((a, b) => a.y - b.y || a.x - b.x)) {
    let y = box.y;
    for (let hit = done.find((other) => roomsCollide({ ...box, y }, other)); hit;) {
      y = hit.y + hit.height + ROOM_GAP;
      hit = done.find((other) => roomsCollide({ ...box, y }, other));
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

/** Whether `memberId` holds `everyone`: it is `everyone`, or a set that holds it, so it opens what it gets to anyone. */
export const holdsEveryone = (graph: Graph, memberId: MemberId) =>
  graph.members.has(memberId) && leavesOf(graph, memberId).has(EVERYONE_MEMBER_ID);

/**
 * Whether a grant to `memberId` of `level` on `target` needs a danger warning: it gives anyone on the internet more
 * than `view`, or a hold on the top Room, which every Room and card inherits.
 */
export const opensToAnyone = (graph: Graph, memberId: MemberId, level: Level, target: Target) =>
  holdsEveryone(graph, memberId) && (atLeast(level, "use") || onTopRoom(target));

export const isConnectedApp = (member: Member | undefined) =>
  member?.kind === "leaf" && member.verifier === "oauth";

/** Only its issue gives a proxy token its Wire. Place sets are machine selectors. */
export const canAssignMember = (member: Member) =>
  !(member.kind === "leaf" && isRestrictedVerifier(member.verifier)) && !isSelfReportedSet(member);

/** Whom a group may hold: a guest, a view and `Anyone who signs in` join none. */
export const canJoin = (member: Member) =>
  canAssignMember(member) && !isGuest(member) && !isView(member) && member.id !== KERNEL_SETS.signedIn.id;

/** Who may approve: whoever may join a group, but no app. */
export const canApprove = (member: Member) => canJoin(member) && !isConnectedApp(member);

/** What everybody holds counts for each Member too, and for no view. */
export const audienceLeaves = (graph: Graph, memberId: MemberId) => {
  const leaves = new Set(leavesOf(graph, memberId));
  return isView(graph.members.get(memberId)) ? leaves : leaves.add(EVERYONE_MEMBER_ID);
};

/** Where a Member reaches, by its leaves, read from the audience engine. */
export function memberReach(graph: Graph, memberId: MemberId, now: number): Highlight {
  const leaves = audienceLeaves(graph, memberId);
  const best = (target: Target) => {
    let level: Level | null = null;
    for (const grant of grantsOn(graph, target, now))
      if (leaves.has(grant.leafId)) level = level === null ? grant.level : higherLevel(level, grant.level);
    return level;
  };
  const cards = new Map<CardId, Level>();
  for (const card of graph.cards.values()) {
    const level = best(cardTarget(card.id));
    if (level !== null) cards.set(card.id, level);
  }
  const rooms = new Set<RoomId>();
  for (const room of mapRooms(graph)) if (best(roomTarget(room.id)) !== null) rooms.add(room.id);
  const member = graph.members.get(memberId);
  return { label: member?.name ?? memberId, cards, rooms };
}

/** The top-level Rooms that a highlight touches: the count on the highlight pill of the map. */
export const reachedRooms = (graph: Graph, highlight: Highlight): number => {
  const rooms = new Set<RoomId>();
  const top = (id: RoomId) => graph.rooms.get(id)?.parentRoomId ?? id;
  for (const id of highlight.rooms) rooms.add(top(id));
  for (const id of highlight.cards.keys()) {
    const card = graph.cards.get(id);
    if (card) rooms.add(top(card.roomId));
  }
  return rooms.size;
};

/** The Rooms and Folders whose name holds `query`, all their cards, and the cards whose title, kind or address holds it. */
export function searchReach(graph: Graph, query: string): Highlight {
  const needle = query.trim().toLowerCase();
  const cards = new Map<CardId, null>();
  /** The Rooms and Folders that the name finds: each shows all its cards. */
  const named = new Set<RoomId>();
  for (const room of mapRooms(graph)) if (room.name.toLowerCase().includes(needle)) named.add(room.id);
  for (const card of graph.cards.values()) {
    const face = cardFace(card);
    const parent = graph.rooms.get(card.roomId)?.parentRoomId;
    if (named.has(card.roomId) || (parent != null && named.has(parent))) {
      cards.set(card.id, null);
      continue;
    }
    if ([face.title, cardLook(card), face.address ?? ""].some((part) => part.toLowerCase().includes(needle)))
      cards.set(card.id, null);
  }
  return { label: query, cards, rooms: named };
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
  for (const wire of [...wiresBelowTop(graph, roomTarget(a)), ...wiresBelowTop(graph, roomTarget(b))]) {
    if (!isActive(wire, now)) continue;
    const { who, level, ops, needsPasskey, asks, endsAt } = wire;
    const fields = { who, level, ops, needsPasskey, asks: sentAsks(asks), endsAt };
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
  if ([...graph.cards.values()].some((each) => each.placeId === card.id))
    return { disabled: true, hint: "It runs cards. Move or delete them first." };
  return { disabled: false };
}

/** The short mark of each tier. */
export const LEVEL_MARK: Record<Level, string> = { control: "CTRL", use: "USE", view: "VIEW" };

/**
 * How many top-level Rooms each Member reaches at `now`, as `memberReach` counts them, computed in a single
 * O(cards + rooms) pass over `grantsOn` instead of calling `memberReach` once per Member.
 */
export function memberRoomCounts(graph: Graph, now: number): ReadonlyMap<MemberId, number> {
  const top = (id: RoomId) => graph.rooms.get(id)?.parentRoomId ?? id;
  const leafRooms = new Map<MemberId, Set<RoomId>>();
  const record = (target: Target, topRoomId: RoomId) => {
    for (const grant of grantsOn(graph, target, now)) {
      let set = leafRooms.get(grant.leafId);
      if (set === undefined) {
        set = new Set<RoomId>();
        leafRooms.set(grant.leafId, set);
      }
      set.add(topRoomId);
    }
  };
  for (const room of mapRooms(graph)) record(roomTarget(room.id), top(room.id));
  for (const card of graph.cards.values()) record(cardTarget(card.id), top(card.roomId));

  const members = new Map<MemberId, number>();
  for (const member of graph.members.values()) {
    const union = new Set<RoomId>();
    for (const leaf of audienceLeaves(graph, member.id)) {
      const rooms = leafRooms.get(leaf);
      if (rooms) for (const roomId of rooms) union.add(roomId);
    }
    members.set(member.id, union.size);
  }
  return members;
}
