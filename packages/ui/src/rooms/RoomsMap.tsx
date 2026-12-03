// The Rooms map: a dots canvas with pan, zoom and Fit, top-level Rooms, the flush Private room, Folder windows,
// drag and drop on the logical grid, the Who drawer and the Access Matrix. On a phone it snaps to one room.
import {
  cardTarget,
  roomTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type Room,
  type RoomId,
  type Target,
} from "@kitshn/core/client";
import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Icon, retiltIcons } from "../primitives/Icons.tsx";
import { Menu, MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import type { Activity } from "./activity.ts";
import { AccessMatrix, memberIcon, tierCounts } from "./AccessMatrix.tsx";
import { newWireCall, publicCall } from "./apply.ts";
import { useArrivals } from "./arrivals.ts";
import {
  commitSlots,
  parseDrop,
  resolveCardDrop,
  resolveSlotDrop,
  roomDrop,
  type DropGrid,
  type DropIntent,
  type SlotIntent,
} from "./drop.ts";
import { FolderWindow } from "./FolderWindow.tsx";
import { MoveTo } from "./MoveTo.tsx";
import {
  CELL_H,
  CELL_W,
  GAP,
  HEAD,
  MAX_COLS,
  MIN_COLS,
  MOBILE_BREAKPOINT,
  PAD,
  cellOrigin,
  computePushLayout,
  fitView,
  gridHeight,
  gridWidth,
  mobileSnapView,
  snapSpan,
  spanPx,
  toSpan,
  zoomAt,
  type Cell,
  type Edge,
  type GridRect,
  type Layout,
  type Span,
  type View,
  type WindowPlace,
} from "./grid.ts";
import {
  DEFAULT_WINDOW,
  EVERYONE_LABEL,
  PRIVATE_ROOM_ID,
  cardDeleteBlock,
  everyoneRefusal,
  foldersOf,
  publicReach,
  sameWho,
  directWires,
  isLit,
  layoutRooms,
  memberReach,
  packRoom,
  roomInHighlight,
  searchReach,
  sumWires,
  type GridItem,
  type Highlight,
  type RoomBox,
  type WhoPick,
} from "./model.ts";
import { FolderFace, FolderTile, RoomCard, TileFace } from "./RoomCard.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { cardFace } from "./face.ts";
import type { RoomsSnapshot } from "./source.ts";
import { moveCard, type useRooms } from "./store.ts";
import { WhoDrawer } from "./WhoDrawer.tsx";

type Point = { readonly x: number; readonly y: number };
interface Press {
  readonly start: Point;
  readonly pointer: Point;
  readonly moved: boolean;
}
type SizePreview = { readonly slot: GridRect; readonly pushed: ReadonlyMap<string, Cell> };
type FolderItem = Extract<GridItem, { kind: "folder" }>;

type DragKind =
  | { readonly kind: "pan"; readonly origin: View }
  | {
      readonly kind: "card";
      readonly card: Card;
      readonly span: Span;
      readonly tilt: number;
      readonly sum: boolean;
      readonly intent: DropIntent | null;
    }
  | {
      readonly kind: "folder";
      readonly folder: FolderItem;
      readonly tilt: number;
      /** A Folder lands only in a slot of a top-level Room: Folders hold no Folders. */
      readonly intent: SlotIntent | null;
    }
  | { readonly kind: "who"; readonly who: WhoPick; readonly over: string | null }
  | {
      readonly kind: "room";
      readonly roomId: RoomId;
      readonly origin: Point;
      readonly tilt: number;
      /** ⌘ or Ctrl is held: a drop on another top-level Room nests this Room in it as a Folder. */
      readonly nest: boolean;
      /** The other top-level Room under the pointer. */
      readonly over: RoomId | null;
    }
  | { readonly kind: "room-size"; readonly roomId: RoomId; readonly cols: number }
  | {
      readonly kind: "card-size";
      readonly card: Card;
      readonly roomId: RoomId;
      readonly rect: GridRect;
      readonly preview: SizePreview | null;
    }
  | { readonly kind: "window" | "window-size"; readonly roomId: RoomId; readonly origin: WindowPlace };
type Drag = Press & DragKind;

/** The drag ghost of a card or a Folder. */
interface Ghost {
  readonly span: Span;
  readonly tilt: number;
  /** The room that the drop lands in, or the room that the tile leaves while no drop shows. */
  readonly roomId: RoomId;
  readonly isPublic: boolean;
  readonly tone: "sum" | "group" | null;
  readonly folder: boolean;
  readonly face: ReactNode;
  readonly text: string;
}

/** Pixels a press must travel before it counts as a drag. */
const SLOP = 5;
/** A horizontal swipe longer than this steps to the next room on a phone. */
const SWIPE = 52;
/** The length of the one-shot `landed`, `bloomed` and `born` keyframes in rooms.css. */
const LAND_MS = 340;
const BLOOM_MS = 440;
const MATRIX_W = 376;
/** The widest drag ghost card, in screen pixels. */
const GHOST_MAX_W = 220;
/** The accent of each top-level room, in turn. Private has none: it stays flush. */
const ROOM_COLORS = ["--info", "--green", "--violet", "--pink", "--warning", "--coral"] as const;
const STEP_X = CELL_W + GAP;
const STEP_Y = CELL_H + GAP;
const MAX_WINDOW = 6;
/** On a phone the snapped room title sits at the top: the Who button moves into the pager. */
const PHONE_TOP = 10;
/** A room tilts this much of a card's tilt while it moves: it is much bigger. */
const ROOM_TILT = 0.3;
/** A touch press that stays this long on a card opens its menu instead of a drag. */
const LONG_PRESS_MS = 500;

const PHONE = `(max-width: ${MOBILE_BREAKPOINT}px)`;
const subscribePhone = (onChange: () => void) => {
  const query = window.matchMedia(PHONE);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const usePhone = () => useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches);

/** The topmost `data-drop` (or card) under the pointer that `accept` takes. */
function dropAt(point: Point, accept: (value: string) => boolean): string | null {
  for (const element of document.elementsFromPoint(point.x, point.y)) {
    if (!(element instanceof HTMLElement)) continue;
    const value = element.dataset.drop ?? (element.dataset.card ? `card|${element.dataset.card}` : undefined);
    if (value !== undefined && accept(value)) return value;
  }
  return null;
}
const isRoomDrop = (value: string) => value.startsWith("room|");
/** The room or Folder window under the pointer. */
function roomAt(point: Point): RoomId | null {
  const value = dropAt(point, isRoomDrop);
  if (value === null) return null;
  const spot = parseDrop(value);
  return spot.kind === "room" ? spot.roomId : null;
}

/** The blue bar in the gap at the card edge that a drop pushes aside. */
function edgeBar({ rect, zone }: { readonly rect: GridRect; readonly zone: Edge }): CSSProperties {
  const { x, y } = cellOrigin(rect);
  const w = spanPx(rect.w, CELL_W);
  const h = spanPx(rect.h, CELL_H);
  const bar = 5;
  const mid = (GAP - bar) / 2;
  switch (zone) {
    case "left":
      return { left: x - GAP + mid, top: y + 4, width: bar, height: h - 8 };
    case "right":
      return { left: x + w + mid, top: y + 4, width: bar, height: h - 8 };
    case "top":
      return { left: x + 4, top: y - GAP + mid, width: w - 8, height: bar };
    case "bottom":
      return { left: x + 4, top: y + h + mid, width: w - 8, height: bar };
  }
}

const clampInt = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(value)));
/** The ghost tilt eases toward the horizontal pointer speed. */
const nextTilt = (tilt: number, velocity: number) =>
  tilt * 0.65 + Math.max(-6.5, Math.min(6.5, velocity * 0.42 - 1.4)) * 0.35;

const freezeRooms = (layout: Layout, boxes: readonly RoomBox[]): Layout => ({
  ...layout,
  rooms: Object.fromEntries(boxes.map((box) => [box.room.id, { x: box.x, y: box.y, cols: box.cols }])),
});

export interface RoomsMapProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly layout: Layout;
  readonly onLayout: (update: (current: Layout) => Layout) => void;
  readonly search: string;
  /** One card that a panel points at, such as the target of a History entry. It wins over the search. */
  readonly spotlight?: CardId | null;
  readonly now: number;
  readonly store: Pick<ReturnType<typeof useRooms>, "run" | "runCall" | "setNotice">;
  /** The job or upload that runs on each card. */
  readonly activity: ReadonlyMap<CardId, Activity>;
  readonly onOpenCard: (cardId: CardId) => void;
  /** Opens the Member editor: null for a new Member. */
  readonly onEditMember: (memberId: MemberId | null) => void;
  /** Files dropped on a Room or Folder window. */
  readonly onDropFiles: (roomId: RoomId, files: readonly File[]) => void;
  readonly ref?: Ref<RoomsMapHandle>;
}

/** What the command palette asks of the map. */
export interface RoomsMapHandle {
  readonly fit: () => void;
  /** Shows a Room; a Folder opens in its parent. */
  readonly focusRoom: (roomId: RoomId) => void;
  /** Highlights where a Member reaches, as a click in the Who drawer does. */
  readonly highlight: (memberId: MemberId) => void;
}

const hasFiles = (event: ReactDragEvent) => event.dataTransfer.types.includes("Files");

export function RoomsMap(props: RoomsMapProps) {
  const { graph, layout, now, store } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ x: 40, y: 40, s: 1 });
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const justDragged = useRef(false);
  const fitted = useRef(false);
  const [selected, setSelected] = useState<CardId | null>(null);
  const [openFolder, setOpenFolder] = useState<RoomId | null>(null);
  /** The target of the floating Access Matrix: a Room, a Folder, or a card from its menu. */
  const [matrix, setMatrix] = useState<Target | null>(null);
  const [cardMenu, setCardMenu] = useState<{ readonly cardId: CardId; readonly anchor: MenuAnchor } | null>(
    null,
  );
  const [moving, setMoving] = useState<CardId | null>(null);
  const [fileOver, setFileOver] = useState<RoomId | null>(null);
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [whoOpen, setWhoOpen] = useState(false);
  const [who, setWho] = useState<WhoPick | null>(null);
  const [renaming, setRenaming] = useState<{ readonly roomId: RoomId; readonly value: string } | null>(null);
  /** The `targetKey` of the card or Folder tile that just landed. */
  const [landed, setLanded] = useState<string | null>(null);
  const [landedRoom, setLandedRoom] = useState<RoomId | null>(null);
  const [snap, setSnap] = useState(0);
  /** On a phone: "All" shows every room, free to pan, instead of one snapped room. */
  const [overview, setOverview] = useState(false);
  const phone = usePhone();
  const snapped = phone && !overview;
  /** Where a press outside the open Folder window started: a click there (no drag) closes the window. */
  const outsidePress = useRef<Point | null>(null);

  const setDrag = (next: Drag | null) => {
    dragRef.current = next;
    setDragState(next);
  };

  const boxes = layoutRooms(graph, layout);
  /** The accent of each top-level room in turn. Private takes none: its lit cards bloom in the app accent. */
  const accents = new Map(
    boxes
      .filter((box) => !box.isPrivate)
      .map((box, index) => [box.room.id, `var(${ROOM_COLORS[index % ROOM_COLORS.length]})`]),
  );
  /** The `--rc` style of a room, a Folder (its parent's accent) or a card's room. */
  const accentStyle = (roomId: RoomId): CSSProperties =>
    ({ "--rc": accents.get(graph.rooms.get(roomId)?.parentRoomId ?? roomId) }) as CSSProperties;
  const bornRooms = useArrivals(
    boxes.map((box) => box.room.id),
    LAND_MS,
  );
  const bloomed = useArrivals(
    [...graph.cards.keys()].filter((id) => isLit(graph, id, now)),
    BLOOM_MS,
  );
  const highlight: Highlight | null =
    who?.kind === "everyone"
      ? publicReach(graph)
      : who?.kind === "member" && graph.members.has(who.memberId)
        ? memberReach(graph, who.memberId, now)
        : props.spotlight != null && graph.cards.has(props.spotlight)
          ? { label: props.spotlight, cards: new Map([[props.spotlight, null]]), rooms: new Set<RoomId>() }
          : props.search.trim() !== ""
            ? searchReach(graph, props.search)
            : null;

  const folder = openFolder === null ? undefined : graph.rooms.get(openFolder);
  const folderParent = folder ? boxes.find((box) => box.room.id === folder.parentRoomId) : undefined;
  const windowPlace: WindowPlace | null =
    folder && folderParent
      ? (layout.windows[folder.id] ?? {
          // A new window floats over its parent room, a little below the room head.
          x: folderParent.x + PAD * 3,
          y: folderParent.y + HEAD + PAD * 4,
          ...DEFAULT_WINDOW,
        })
      : null;
  const folderPack = folder && windowPlace ? packRoom(graph, folder, layout, windowPlace.cols) : null;

  const grids = new Map<RoomId, DropGrid>(boxes.map((box) => [box.room.id, box]));
  if (folder && folderPack)
    grids.set(folder.id, { room: folder, cols: folderPack.cols, items: folderPack.items });

  // --- view ------------------------------------------------------------------------------------------------

  const fit = () => {
    const element = viewport.current;
    if (element) setView(fitView(boxes, element.clientWidth, element.clientHeight));
  };
  const focusRoom = (box: RoomBox) => {
    const element = viewport.current;
    if (element) setView(fitView([box], element.clientWidth, element.clientHeight, 56));
  };
  const zoomBy = (factor: number) => {
    const element = viewport.current;
    if (element)
      setView((current) => zoomAt(current, factor, element.clientWidth / 2, element.clientHeight / 2));
  };

  useLayoutEffect(() => {
    if (fitted.current || boxes.length === 0 || phone) return;
    fitted.current = true;
    fit();
  });

  const snapBox = boxes[Math.min(snap, boxes.length - 1)];
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!snapped || !snapBox || !element) return;
    setView(mobileSnapView(snapBox, element.clientWidth, PHONE_TOP));
  }, [snapped, snapBox?.room.id, snapBox?.x, snapBox?.y, snapBox?.width]);
  const snapTo = (index: number) => {
    setSnap(index);
    setOverview(false);
  };
  const step = (delta: number) =>
    snapTo((Math.min(snap, boxes.length - 1) + delta + boxes.length) % boxes.length);
  const showAll = () => {
    if (overview) {
      setOverview(false);
      return;
    }
    setOverview(true);
    fit();
  };

  // Icons tilt away from the page center: a pan, a zoom, a drag or a drop moves them, so they tilt again.
  useEffect(() => retiltIcons());

  /** The matrix room toggle: a Room tab or tier count opens the matrix of that Room, or closes it. */
  const matrixRoomId = matrix?.targetKind === "room" ? matrix.targetId : null;
  const toggleMatrix = (roomId: RoomId) => setMatrix(matrixRoomId === roomId ? null : roomTarget(roomId));

  useImperativeHandle(props.ref, () => ({
    fit,
    focusRoom(roomId) {
      const room = graph.rooms.get(roomId);
      if (!room) return;
      const top = room.parentRoomId ?? room.id;
      const index = boxes.findIndex((box) => box.room.id === top);
      const box = boxes[index];
      if (!box) return;
      if (phone) snapTo(index);
      else focusRoom(box);
      if (room.parentRoomId !== null) setOpenFolder(room.id);
    },
    highlight: (memberId) => setWho({ kind: "member", memberId }),
  }));

  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (phone) return;
    event.preventDefault();
    const rect = viewport.current?.getBoundingClientRect();
    if (!rect) return;
    if (event.ctrlKey || event.metaKey)
      setView((current) =>
        zoomAt(current, Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top),
      );
    else setView((current) => ({ ...current, x: current.x - event.deltaX, y: current.y - event.deltaY }));
  });
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  // --- ops -------------------------------------------------------------------------------------------------

  const land = (target: Target) => {
    const key = targetKey(target);
    setLanded(key);
    setTimeout(() => setLanded((current) => (current === key ? null : current)), LAND_MS);
  };
  const landRoom = (roomId: RoomId) => {
    setLandedRoom(roomId);
    setTimeout(() => setLandedRoom((current) => (current === roomId ? null : current)), LAND_MS);
  };

  const roomName = (roomId: RoomId) => graph.rooms.get(roomId)?.name ?? roomId;
  const canSum = (from: RoomId, to: RoomId) =>
    from !== to && from !== PRIVATE_ROOM_ID && to !== PRIVATE_ROOM_ID;

  /** Moves a card; a Folder that it leaves empty goes, and its window closes. */
  const move = async (card: Card, toRoomId: RoomId) => {
    const { ok, dismantled } = await moveCard(store, graph, card, toRoomId);
    if (dismantled !== null) setOpenFolder((id) => (id === dismantled ? null : id));
    return ok;
  };

  /** ⌘+Drag = Sum: a new independent Room with `wires(A) ∪ wires(B)`, then the card moves into it. */
  const sum = async (card: Card, to: RoomId) => {
    const from = card.roomId;
    const wires = sumWires(graph, from, to, Date.now());
    const name = `${roomName(from)} + ${roomName(to)}`.slice(0, 80);
    const isPublic = Boolean(graph.rooms.get(from)?.public || graph.rooms.get(to)?.public);
    const created = await store.run("room.create", { name, parentRoomId: null, public: isPublic });
    if (!created.ok) return;
    const roomId = created.data.roomId;
    for (const wire of wires) {
      const set = await store.run("wire.set", {
        ...wire,
        wireId: null,
        targetKind: "room",
        targetId: roomId,
      });
      if (!set.ok) return;
    }
    if (await move(card, roomId))
      store.setNotice(`Made ${name} with ${wires.length} Wires and moved ${cardFace(card).title} in.`);
  };

  const makeFolder = async (card: Card, intent: Extract<DropIntent, { kind: "folder-new" }>) => {
    const created = await store.run("room.create", {
      name: "New folder",
      parentRoomId: intent.roomId,
      public: false,
    });
    if (!created.ok) return;
    const folderId = created.data.roomId;
    const { col, row } = intent.slot;
    props.onLayout((current) => ({
      ...current,
      slots: { ...current.slots, [targetKey(roomTarget(folderId))]: { col, row, w: 1, h: 1 } },
    }));
    for (const each of [intent.target, card]) if (!(await move(each, folderId))) return;
    setOpenFolder(folderId);
  };

  /** Saves the room that a slot drop lands in. */
  const commitSlot = (intent: SlotIntent) => {
    const grid = grids.get(intent.roomId);
    if (!grid) throw new Error(`commitSlot: no grid for ${intent.roomId}`);
    props.onLayout((current) => commitSlots(current, grid.items, intent));
  };

  const dropCard = (card: Card, intent: DropIntent, summing: boolean) => {
    land(cardTarget(card.id));
    if ("roomId" in intent && intent.roomId !== card.roomId) landRoom(intent.roomId);
    switch (intent.kind) {
      case "slot": {
        commitSlot(intent);
        if (intent.roomId === card.roomId) return;
        if (summing && canSum(card.roomId, intent.roomId)) void sum(card, intent.roomId);
        else void move(card, intent.roomId);
        return;
      }
      case "folder-new":
        void makeFolder(card, intent);
        return;
      case "into-folder":
        if (card.roomId !== intent.folder.id) void move(card, intent.folder.id);
    }
  };

  /** A Folder drop: a new slot in its Room, or a slot in another top-level Room that it moves into. */
  const dropFolder = (folder: Room, intent: SlotIntent) => {
    land(roomTarget(folder.id));
    commitSlot(intent);
    if (intent.roomId === folder.parentRoomId) return;
    landRoom(intent.roomId);
    void store.run("room.move", { roomId: folder.id, toParentRoomId: intent.roomId });
  };

  /** A drop of a Who chip: a Wire for a Member, or `public: true` for Everyone (VIEW only, never on Private). */
  const wireWho = (who: WhoPick, value: string) => {
    const spot = parseDrop(value);
    const at = (target: Target, level: Level) => {
      if (who.kind === "member") {
        void store.runCall(newWireCall(target, who.memberId, level));
        return;
      }
      const refusal = everyoneRefusal(target, level);
      if (refusal !== null) store.setNotice(refusal);
      else void store.runCall(publicCall(target, true));
    };
    switch (spot.kind) {
      case "room":
        // Everyone on Private gets its own refusal from `everyoneRefusal`.
        if (who.kind === "member" && spot.roomId === PRIVATE_ROOM_ID)
          store.setNotice("The Private room holds no Wires. Drop on a card instead.");
        else at(roomTarget(spot.roomId), "view");
        return;
      case "card":
        at(cardTarget(spot.cardId), "view");
        return;
      case "tier":
        at(spot.target, spot.level);
    }
  };

  // --- drag ------------------------------------------------------------------------------------------------

  const cancelLongPress = () => {
    if (longPress.current !== null) clearTimeout(longPress.current);
    longPress.current = null;
  };
  useEffect(() => cancelLongPress, []);

  const press = (event: ReactPointerEvent<HTMLElement>, kind: DragKind) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const start = { x: event.clientX, y: event.clientY };
    setDrag({ ...kind, start, pointer: start, moved: false });
    cancelLongPress();
    if (kind.kind !== "card" || event.pointerType !== "touch") return;
    // Touch long-press: a press that stays put opens the card menu instead of a drag.
    const cardId = kind.card.id;
    longPress.current = setTimeout(() => {
      longPress.current = null;
      if (dragRef.current?.moved) return;
      setDrag(null);
      setCardMenu({ cardId, anchor: start });
    }, LONG_PRESS_MS);
  };

  /** The top-level Room under the pointer, also below an open Folder window: a Folder lands only there. */
  const topRoomAt = (point: Point, except: RoomId | null = null): RoomId | null => {
    const value = dropAt(point, (each) => {
      if (!isRoomDrop(each)) return false;
      const spot = parseDrop(each);
      return (
        spot.kind === "room" && spot.roomId !== except && graph.rooms.get(spot.roomId)?.parentRoomId === null
      );
    });
    if (value === null) return null;
    const spot = parseDrop(value);
    return spot.kind === "room" ? spot.roomId : null;
  };

  /** The Room that a ⌘+drag of a Room would nest it in now. */
  const nestTarget = (current: Drag | null): RoomId | null =>
    current?.kind === "room" && current.moved && current.nest ? current.over : null;
  /** Why a Room cannot nest in `target` as a Folder, or null when it can. Folders hold no Folders (depth 1). */
  const nestRefusal = (roomId: RoomId, target: RoomId): string | null => {
    if (roomId === PRIVATE_ROOM_ID || target === PRIVATE_ROOM_ID)
      return "The Private room neither nests nor holds a Room.";
    if (foldersOf(graph, roomId).length > 0) return `${roomName(roomId)} has folders, so it cannot nest.`;
    return null;
  };

  const gridPoint = (roomId: RoomId, point: Point) => {
    const element = viewport.current?.querySelector(`[data-grid="${CSS.escape(roomId)}"]`);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { lx: (point.x - rect.left) / view.s, ly: (point.y - rect.top) / view.s };
  };

  const onMove = useEffectEvent((event: PointerEvent) => {
    const current = dragRef.current;
    if (!current) return;
    const pointer = { x: event.clientX, y: event.clientY };
    const sx = pointer.x - current.start.x;
    const sy = pointer.y - current.start.y;
    if (!current.moved && Math.hypot(sx, sy) < SLOP) return;
    cancelLongPress();
    const dx = sx / view.s;
    const dy = sy / view.s;
    const moved = { pointer, moved: true } as const;
    // The first move of a room freezes every room in place, so the automatic flow cannot reshuffle them.
    if (!current.moved && (current.kind === "room" || current.kind === "room-size"))
      props.onLayout((layout) => freezeRooms(layout, boxes));
    switch (current.kind) {
      case "pan":
        setView({
          ...current.origin,
          x: snapped ? current.origin.x : current.origin.x + sx,
          y: current.origin.y + sy,
        });
        setDrag({ ...current, ...moved });
        return;
      case "room":
        setDrag({
          ...current,
          ...moved,
          tilt: nextTilt(current.tilt, event.movementX),
          nest: event.metaKey || event.ctrlKey,
          over: topRoomAt(pointer, current.roomId),
        });
        props.onLayout((layout) => ({
          ...layout,
          rooms: {
            ...layout.rooms,
            [current.roomId]: {
              cols: layout.rooms[current.roomId]?.cols ?? MIN_COLS,
              x: current.origin.x + dx,
              y: current.origin.y + dy,
            },
          },
        }));
        return;
      case "room-size":
        props.onLayout((layout) => {
          const place = layout.rooms[current.roomId];
          if (!place) return layout;
          const cols = clampInt(current.cols + dx / STEP_X, MIN_COLS, MAX_COLS);
          return { ...layout, rooms: { ...layout.rooms, [current.roomId]: { ...place, cols } } };
        });
        break;
      case "window":
      case "window-size": {
        const { origin } = current;
        const next =
          current.kind === "window"
            ? { ...origin, x: origin.x + dx, y: origin.y + dy }
            : {
                ...origin,
                cols: clampInt(origin.cols + dx / STEP_X, 1, MAX_WINDOW),
                rows: clampInt(origin.rows + dy / STEP_Y, 1, MAX_WINDOW),
              };
        props.onLayout((layout) => ({ ...layout, windows: { ...layout.windows, [current.roomId]: next } }));
        break;
      }
      case "card-size": {
        const grid = grids.get(current.roomId);
        if (!grid) return;
        const span = snapSpan(dx, dy, toSpan(current.rect.w, current.rect.h), grid.cols);
        const push = computePushLayout(
          grid.items.map((item) => item.rect),
          grid.cols,
          { ...current.rect, ...span },
        );
        setDrag({ ...current, ...moved, preview: push });
        return;
      }
      case "card": {
        const roomId = roomAt(pointer);
        const grid = roomId === null ? undefined : grids.get(roomId);
        const at = roomId === null ? null : gridPoint(roomId, pointer);
        const intent = grid && at ? resolveCardDrop(grid, current.card, current.span, at.lx, at.ly) : null;
        const tilt = nextTilt(current.tilt, event.movementX);
        setDrag({ ...current, ...moved, intent, tilt, sum: event.metaKey || event.ctrlKey });
        return;
      }
      case "folder": {
        const { room, rect } = current.folder;
        const roomId = topRoomAt(pointer);
        const grid = roomId === null ? undefined : grids.get(roomId);
        const at = roomId === null ? null : gridPoint(roomId, pointer);
        const key = targetKey(roomTarget(room.id));
        const intent = grid && at ? resolveSlotDrop(grid, key, toSpan(rect.w, rect.h), at.lx, at.ly) : null;
        setDrag({ ...current, ...moved, intent, tilt: nextTilt(current.tilt, event.movementX) });
        return;
      }
      case "who":
        setDrag({ ...current, ...moved, over: dropAt(pointer, () => true) });
        return;
    }
    setDrag({ ...current, ...moved });
  });

  const onUp = useEffectEvent(() => {
    cancelLongPress();
    const current = dragRef.current;
    setDrag(null);
    if (!current) return;
    // A room drag ends on its tab, which then fires a click that must not toggle the Access Matrix.
    justDragged.current = current.moved && current.kind === "room";
    if (!current.moved) {
      if (current.kind === "card") setSelected((id) => (id === current.card.id ? null : current.card.id));
      if (current.kind === "folder") {
        const folderId = current.folder.room.id;
        setOpenFolder((id) => (id === folderId ? null : folderId));
      }
      if (current.kind === "who") setWho((picked) => (sameWho(picked, current.who) ? null : current.who));
      return;
    }
    switch (current.kind) {
      case "pan": {
        const sx = current.pointer.x - current.start.x;
        if (snapped && Math.abs(sx) > SWIPE && Math.abs(sx) > Math.abs(current.pointer.y - current.start.y))
          step(sx < 0 ? 1 : -1);
        return;
      }
      case "card":
        if (current.intent) dropCard(current.card, current.intent, current.sum);
        return;
      case "folder":
        if (current.intent) dropFolder(current.folder.room, current.intent);
        return;
      case "room": {
        const target = nestTarget(current);
        if (target !== null && nestRefusal(current.roomId, target) === null) {
          landRoom(target);
          void store.run("room.move", { roomId: current.roomId, toParentRoomId: target });
        } else landRoom(current.roomId);
        return;
      }
      case "window":
        landRoom(current.roomId);
        return;
      case "who":
        if (current.over) wireWho(current.who, current.over);
        return;
      case "card-size": {
        const grid = grids.get(current.roomId);
        const preview = current.preview;
        if (grid && preview) props.onLayout((layout) => commitSlots(layout, grid.items, preview));
        return;
      }
      default:
        return;
    }
  });

  /** ⌘ or Ctrl, pressed or let go mid-drag, flips Sum (a card) or nest (a Room) at once, with no pointer move. */
  const onModifier = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Meta" && event.key !== "Control") return;
    const current = dragRef.current;
    const held = event.metaKey || event.ctrlKey;
    if (current?.kind === "card" && current.sum !== held) setDrag({ ...current, sum: held });
    if (current?.kind === "room" && current.nest !== held) setDrag({ ...current, nest: held });
  });

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const up = () => onUp();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", onModifier);
    window.addEventListener("keyup", onModifier);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", onModifier);
      window.removeEventListener("keyup", onModifier);
    };
  }, [dragging]);

  // A click anywhere outside the open Folder window closes it. Capture phase: tiles and rooms stop propagation.
  // Panels, menus and the Access Matrix stay out, since they act on what the window holds.
  const onOutsideDown = useEffectEvent((event: PointerEvent) => {
    const outside =
      openFolder !== null &&
      event.target instanceof Element &&
      event.target.closest(".window, [data-folder], [role='dialog'], [role='menu'], .matrix") === null;
    outsidePress.current = outside ? { x: event.clientX, y: event.clientY } : null;
  });
  const onOutsideClick = useEffectEvent((event: MouseEvent) => {
    const start = outsidePress.current;
    outsidePress.current = null;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) < SLOP) setOpenFolder(null);
  });
  useEffect(() => {
    window.addEventListener("pointerdown", onOutsideDown, true);
    window.addEventListener("click", onOutsideClick, true);
    return () => {
      window.removeEventListener("pointerdown", onOutsideDown, true);
      window.removeEventListener("click", onOutsideClick, true);
    };
  }, []);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || renaming || moving !== null) return;
    if (matrix !== null) setMatrix(null);
    else if (openFolder !== null) setOpenFolder(null);
    else if (who !== null) setWho(null);
    else setSelected(null);
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // --- render ----------------------------------------------------------------------------------------------

  /** The slot that a moved card or Folder would land in now. */
  const dropSlot: SlotIntent | null =
    (drag?.kind === "card" || drag?.kind === "folder") && drag.moved && drag.intent?.kind === "slot"
      ? drag.intent
      : null;
  const previewIn = (roomId: RoomId): SizePreview | null => {
    if (dropSlot?.roomId === roomId) return dropSlot;
    if (drag?.kind === "card-size" && drag.roomId === roomId) return drag.preview;
    return null;
  };

  const renderItem = (item: GridItem, roomId: RoomId, preview: SizePreview | null) => {
    const pushedTo = preview?.pushed.get(item.rect.id);
    if (item.kind === "folder") {
      const inFolder = (id: CardId) => highlight?.cards.has(id) ?? false;
      return (
        <FolderTile
          key={item.rect.id}
          room={item.room}
          cards={item.cards}
          rect={item.rect}
          pushedTo={pushedTo}
          dim={
            highlight !== null &&
            !highlight.rooms.has(item.room.id) &&
            !item.cards.some((c) => inFolder(c.id))
          }
          reach={undefined}
          target={
            drag?.kind === "card" &&
            drag.intent?.kind === "into-folder" &&
            drag.intent.folder.id === item.room.id
          }
          directWires={directWires(graph, roomTarget(item.room.id)).length}
          open={openFolder === item.room.id}
          lifted={drag?.kind === "folder" && drag.moved && drag.folder.room.id === item.room.id}
          landed={landed === item.rect.id}
          onPointerDown={(event) => press(event, { kind: "folder", folder: item, tilt: -2, intent: null })}
          onOpen={() => setOpenFolder(openFolder === item.room.id ? null : item.room.id)}
        />
      );
    }
    const { card } = item;
    const sized =
      drag?.kind === "card-size" && drag.card.id === card.id && drag.preview ? drag.preview.slot : null;
    return (
      <RoomCard
        key={item.rect.id}
        card={card}
        rect={sized ?? item.rect}
        pushedTo={sized ? undefined : pushedTo}
        dim={highlight !== null && !highlight.cards.has(card.id)}
        reach={highlight?.cards.get(card.id)}
        target={
          drag?.kind === "card" && drag.intent?.kind === "folder-new" && drag.intent.target.id === card.id
        }
        directWires={directWires(graph, cardTarget(card.id)).length}
        lit={isLit(graph, card.id, now)}
        bloomed={bloomed.has(card.id)}
        selected={selected === card.id}
        lifted={drag?.kind === "card" && drag.moved && drag.card.id === card.id}
        landed={landed === item.rect.id}
        activity={props.activity.get(card.id)}
        onMenu={(anchor) => setCardMenu({ cardId: card.id, anchor })}
        onPointerDown={(event) =>
          press(event, {
            kind: "card",
            card,
            span: toSpan(item.rect.w, item.rect.h),
            tilt: -2,
            sum: false,
            intent: null,
          })
        }
        onResizeStart={(event) =>
          press(event, { kind: "card-size", card, roomId, rect: item.rect, preview: null })
        }
        onOpen={() => props.onOpenCard(card.id)}
      />
    );
  };

  const slotGhost = (preview: SizePreview | null) => {
    if (!preview || dropSlot === null) return null;
    const { x, y } = cellOrigin(preview.slot);
    const { edge } = dropSlot;
    return (
      <>
        <div
          className="slot-ghost"
          style={{
            left: x,
            top: y,
            width: spanPx(preview.slot.w, CELL_W),
            height: spanPx(preview.slot.h, CELL_H),
          }}
        />
        {edge && <div key={`${edge.rect.id}-${edge.zone}`} className="edge-bar" style={edgeBar(edge)} />}
      </>
    );
  };

  const overRoom = (roomId: RoomId) =>
    (drag?.kind === "card" &&
      drag.moved &&
      drag.intent !== null &&
      "roomId" in drag.intent &&
      drag.intent.roomId === roomId) ||
    (drag?.kind === "folder" && drag.moved && drag.intent?.roomId === roomId) ||
    (drag?.kind === "who" && drag.over === roomDrop(roomId));
  const summing = (roomId: RoomId) =>
    drag?.kind === "card" &&
    drag.sum &&
    drag.intent?.kind === "slot" &&
    drag.intent.roomId === roomId &&
    canSum(drag.card.roomId, roomId);

  const startRename = (roomId: RoomId) => setRenaming({ roomId, value: roomName(roomId) });
  const deleteRoom = async (room: Room) => {
    const deleted = await store.run("room.delete", { roomId: room.id });
    if (deleted.ok) store.setNotice(`Deleted ${room.name}. Undo brings it back.`);
  };
  const deleteCard = async (card: Card) => {
    const deleted = await store.run("card.delete", { cardId: card.id });
    if (deleted.ok) store.setNotice(`Deleted ${cardFace(card).title}. Undo brings it back.`);
  };

  const commitRename = () => {
    if (!renaming) return;
    const name = renaming.value.trim().slice(0, 80);
    setRenaming(null);
    if (name !== "" && name !== roomName(renaming.roomId))
      void store.run("room.rename", { roomId: renaming.roomId, name });
  };

  /** The Room box (or Folder window) that holds the matrix target, for its place on the canvas. */
  const matrixRoomOf = (target: Target): RoomId | undefined =>
    target.targetKind === "room" ? target.targetId : graph.cards.get(target.targetId)?.roomId;
  const matrixHome = matrix === null ? undefined : matrixRoomOf(matrix);
  const matrixValid =
    matrix !== null &&
    (matrix.targetKind === "room" ? graph.rooms.has(matrix.targetId) : graph.cards.has(matrix.targetId));
  const matrixStyle = (): CSSProperties => {
    const element = viewport.current;
    if (matrixHome === undefined || !element) return {};
    const box = boxes.find((each) => each.room.id === matrixHome);
    // A Folder: its open window, else its parent Room.
    const parent = boxes.find((each) => each.room.id === graph.rooms.get(matrixHome)?.parentRoomId);
    const anchor = box
      ? { x: box.x + box.width, y: box.y - HEAD }
      : windowPlace && folder?.id === matrixHome
        ? { x: windowPlace.x + PAD * 2 + gridWidth(windowPlace.cols), y: windowPlace.y }
        : parent
          ? { x: parent.x + parent.width, y: parent.y - HEAD }
          : { x: 0, y: 0 };
    const left = Math.max(8, Math.min(element.clientWidth - MATRIX_W - 8, view.x + anchor.x * view.s + 10));
    const top = Math.max(8, Math.min(element.clientHeight - 120, view.y + anchor.y * view.s));
    return phone ? {} : { left, top };
  };
  const dropTier = (target: Target): Level | null => {
    if (drag?.kind !== "who" || drag.over === null) return null;
    const spot = parseDrop(drag.over);
    return spot.kind === "tier" && targetKey(spot.target) === targetKey(target) ? spot.level : null;
  };

  const copyAddress = (address: string) => {
    const url = addressUrl(address);
    if (!navigator.clipboard) {
      store.setNotice("This browser gives no clipboard to the page.");
      return;
    }
    navigator.clipboard.writeText(url).then(
      () => store.setNotice(`Copied ${url}.`),
      (error: unknown) => store.setNotice(`Could not copy ${url}: ${String(error)}`),
    );
  };
  const cardItems = (card: Card): MenuItem[] => {
    const address = cardFace(card).address;
    return [
      { id: "open", label: "Open", onSelect: () => props.onOpenCard(card.id) },
      { id: "access", label: "Access Matrix", onSelect: () => setMatrix(cardTarget(card.id)) },
      { id: "move", label: "Move to…", onSelect: () => setMoving(card.id) },
      {
        id: "public",
        label: card.public ? "Turn public off" : "Make public",
        onSelect: () => void store.run("card.set_public", { cardId: card.id, public: !card.public }),
      },
      {
        id: "copy",
        label: "Copy address",
        disabled: address === null,
        onSelect: () => {
          if (address !== null) copyAddress(address);
        },
      },
      {
        id: "delete",
        label: "Delete card",
        danger: true,
        ...cardDeleteBlock(graph, card),
        onSelect: () => void deleteCard(card),
      },
    ];
  };
  const menuCard = cardMenu === null ? undefined : graph.cards.get(cardMenu.cardId);
  const movingCard = moving === null ? undefined : graph.cards.get(moving);

  /** What a card drop does, in words, for the pill under the drag ghost. */
  const ghostText = (card: Card, intent: DropIntent | null, summing: boolean) => {
    const title = cardFace(card).title;
    if (intent === null) return `${title}: drop on a Room`;
    switch (intent.kind) {
      case "folder-new":
        return `Group with ${cardFace(intent.target).title} in a new folder`;
      case "into-folder":
        return `Into folder ${intent.folder.name}`;
      case "slot":
        if (summing) return `⌘ Sum Wires of ${roomName(card.roomId)} and ${roomName(intent.roomId)}`;
        if (intent.roomId === card.roomId) return intent.edge ? "Push aside" : `Move ${title}`;
        return intent.roomId === PRIVATE_ROOM_ID ? "Make private" : `Move to ${roomName(intent.roomId)}`;
    }
  };

  /** What a Folder drop does, in words, for the pill under the drag ghost. */
  const folderGhostText = (folder: Room, intent: SlotIntent | null) => {
    if (intent === null) return `${folder.name}: drop on a Room`;
    if (intent.roomId === folder.parentRoomId) return `Reorder in ${roomName(intent.roomId)}`;
    return intent.roomId === PRIVATE_ROOM_ID ? "Move to Private" : `Move into ${roomName(intent.roomId)}`;
  };

  /** The lifted card or Folder under the pointer, tilted by its speed, with a pill that says what the drop does. */
  const ghost = ((): Ghost | null => {
    if (drag?.kind === "card" && drag.moved) {
      const { card, intent, span } = drag;
      const sums = intent?.kind === "slot" && drag.sum && canSum(card.roomId, intent.roomId);
      return {
        span,
        tilt: drag.tilt,
        roomId: intent && "roomId" in intent ? intent.roomId : card.roomId,
        isPublic: card.public,
        tone: sums ? "sum" : intent?.kind === "folder-new" ? "group" : null,
        folder: false,
        face: <TileFace card={card} w={span.w} h={span.h} activity={undefined} />,
        text: ghostText(card, intent, sums),
      };
    }
    if (drag?.kind === "folder" && drag.moved) {
      const { room, cards, rect } = drag.folder;
      const parent = room.parentRoomId;
      if (parent === null) throw new Error(`ghost: Folder ${room.id} has no parent Room`);
      return {
        span: toSpan(rect.w, rect.h),
        tilt: drag.tilt,
        roomId: drag.intent?.roomId ?? parent,
        isPublic: room.public,
        tone: null,
        folder: true,
        face: <FolderFace room={room} cards={cards} w={rect.w} />,
        text: folderGhostText(room, drag.intent),
      };
    }
    return null;
  })();

  const nestingTarget = nestTarget(drag);
  const nestingText =
    drag?.kind === "room" && nestingTarget !== null
      ? (nestRefusal(drag.roomId, nestingTarget) ?? `Nest as folder in ${roomName(nestingTarget)}`)
      : null;
  /** The Room that a ⌘+drag of a Room nests in on release. */
  const nesting =
    drag?.kind === "room" && nestingTarget !== null && nestRefusal(drag.roomId, nestingTarget) === null
      ? nestingTarget
      : null;

  return (
    <div
      ref={viewport}
      className={cx("map dots", dragging && "dragging", snapped && "snapped")}
      aria-label="Rooms map"
      role="application"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const target = event.target as Element;
        if (target.closest("[data-card], [data-folder], button, input, a, .knob, .matrix, .who")) return;
        const start = { x: event.clientX, y: event.clientY };
        setDrag({ kind: "pan", origin: view, start, pointer: start, moved: false });
      }}
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        const roomId = roomAt({ x: event.clientX, y: event.clientY });
        // Only a Room takes files: the drop elsewhere is not allowed, so the browser shows that.
        if (roomId !== null) event.preventDefault();
        setFileOver(roomId);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileOver(null);
      }}
      onDrop={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setFileOver(null);
        const roomId = roomAt({ x: event.clientX, y: event.clientY });
        const files = [...event.dataTransfer.files];
        if (roomId !== null && files.length > 0) props.onDropFiles(roomId, files);
      }}
      onDoubleClick={(event) => {
        const target = event.target as Element;
        if (target.closest("[data-card], [data-folder], button, input, .matrix, .who, .window")) return;
        const roomElement = target.closest<HTMLElement>("[data-drop^='room|']");
        const index = roomElement
          ? boxes.findIndex((each) => roomDrop(each.room.id) === roomElement.dataset.drop)
          : -1;
        const box = boxes[index];
        if (box && phone) snapTo(index);
        else if (box) focusRoom(box);
        else fit();
      }}
    >
      <div className="world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}>
        {boxes.map((box) => {
          const preview = previewIn(box.room.id);
          const lit = highlight !== null && roomInHighlight(highlight, box);
          const direct = directWires(graph, roomTarget(box.room.id));
          const isRenaming = renaming?.roomId === box.room.id;
          const items: MenuItem[] = [
            ...(box.isPrivate
              ? []
              : [{ id: "access", label: "Access", onSelect: () => setMatrix(roomTarget(box.room.id)) }]),
            { id: "rename", label: "Rename", onSelect: () => startRename(box.room.id) },
            { id: "focus", label: "Focus", onSelect: () => focusRoom(box) },
            {
              id: "folder",
              label: "New folder",
              onSelect: () =>
                void store.run("room.create", {
                  name: "New folder",
                  parentRoomId: box.room.id,
                  public: false,
                }),
            },
            {
              id: "delete",
              label: "Delete room",
              danger: true,
              disabled: box.isPrivate || box.items.length > 0,
              hint: box.isPrivate ? "The Private room stays." : "Move its cards and folders out first.",
              onSelect: () => void deleteRoom(box.room),
            },
          ];
          return (
            <section
              key={box.room.id}
              className={cx(
                "room",
                box.isPrivate && "private",
                bornRooms.has(box.room.id) && "born",
                landedRoom === box.room.id && drag?.kind !== "room" && "landed",
                overRoom(box.room.id) && "over",
                summing(box.room.id) && "sum",
                highlight !== null && (lit ? "lit" : "dim"),
                matrixRoomId === box.room.id && "selected",
                fileOver === box.room.id && "over",
                drag?.kind === "room" && drag.roomId === box.room.id && "moving",
                nesting === box.room.id && "over-combine",
              )}
              style={
                {
                  left: box.x,
                  top: box.y,
                  width: box.width,
                  height: box.height,
                  ...accentStyle(box.room.id),
                  ...(drag?.kind === "room" &&
                    drag.roomId === box.room.id && { "--tilt": `${(drag.tilt * ROOM_TILT).toFixed(2)}deg` }),
                } as CSSProperties
              }
              data-drop={roomDrop(box.room.id)}
              aria-label={`Room ${box.room.name}`}
            >
              <header className="room-head">
                {isRenaming ? (
                  <input
                    className="field room-rename"
                    aria-label={`Rename ${box.room.name}`}
                    value={renaming.value}
                    maxLength={80}
                    autoFocus
                    onChange={(event) => setRenaming({ roomId: box.room.id, value: event.target.value })}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitRename();
                      if (event.key === "Escape") setRenaming(null);
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="room-tab"
                    aria-expanded={box.isPrivate ? undefined : matrixRoomId === box.room.id}
                    onPointerDown={(event) =>
                      press(event, {
                        kind: "room",
                        roomId: box.room.id,
                        origin: { x: box.x, y: box.y },
                        tilt: 0,
                        nest: false,
                        over: null,
                      })
                    }
                    onClick={() => {
                      if (justDragged.current) {
                        justDragged.current = false;
                        return;
                      }
                      if (!box.isPrivate) toggleMatrix(box.room.id);
                    }}
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      startRename(box.room.id);
                    }}
                  >
                    <span className="clip">{box.room.name}</span>
                    <span className="count">{box.cardCount}</span>
                    {box.isPrivate && <span className="room-note">· 0 Wires</span>}
                  </button>
                )}
                <div className="room-actions">
                  {!box.isPrivate && (
                    <Button
                      size="sm"
                      pressed={matrixRoomId === box.room.id}
                      onClick={() => toggleMatrix(box.room.id)}
                    >
                      {tierCounts(direct, box.room.public)}
                    </Button>
                  )}
                  <Button size="sm" icon aria-label={`Focus ${box.room.name}`} onClick={() => focusRoom(box)}>
                    <Icon name="search" />
                  </Button>
                  <Menu label={`Room ${box.room.name} actions`} items={items} />
                </div>
              </header>
              <div
                className="room-grid"
                data-grid={box.room.id}
                style={{
                  top: HEAD + PAD,
                  left: PAD,
                  width: gridWidth(box.cols),
                  height: gridHeight(box.rows),
                }}
              >
                {box.items.length === 0 && (
                  <p className="room-empty">
                    {box.isPrivate ? "Drop here to make a card private" : "Drop cards here"}
                  </p>
                )}
                {box.items.map((item) => renderItem(item, box.room.id, preview))}
                {slotGhost(preview)}
              </div>
              <span
                className="knob room-knob"
                aria-hidden="true"
                onPointerDown={(event) =>
                  press(event, { kind: "room-size", roomId: box.room.id, cols: box.cols })
                }
              />
            </section>
          );
        })}

        {folder && folderParent && windowPlace && folderPack && (
          <FolderWindow
            folder={folder}
            accent={accentStyle(folder.id)}
            parentName={folderParent.room.name}
            place={windowPlace}
            rows={folderPack.rows}
            cardCount={folderPack.cardCount}
            directWires={directWires(graph, roomTarget(folder.id)).length}
            over={overRoom(folder.id) || fileOver === folder.id}
            moving={(drag?.kind === "window" || drag?.kind === "window-size") && drag.roomId === folder.id}
            landed={landedRoom === folder.id}
            dim={
              highlight !== null &&
              !folderPack.items.some((item) => item.kind === "card" && highlight.cards.has(item.card.id))
            }
            onHeadDown={(event) => press(event, { kind: "window", roomId: folder.id, origin: windowPlace })}
            onResizeStart={(event) =>
              press(event, { kind: "window-size", roomId: folder.id, origin: windowPlace })
            }
            onAccess={() => setMatrix(roomTarget(folder.id))}
            onTurnIntoRoom={() => {
              setOpenFolder(null);
              void store.run("room.turn_into_room", { roomId: folder.id });
            }}
            onClose={() => setOpenFolder(null)}
          >
            {folderPack.items.map((item) => renderItem(item, folder.id, previewIn(folder.id)))}
            {slotGhost(previewIn(folder.id))}
          </FolderWindow>
        )}
      </div>

      <div className="who-dock">
        <WhoDrawer
          graph={graph}
          open={whoOpen}
          active={who}
          reach={(pick) =>
            pick.kind === "everyone" ? publicReach(graph) : memberReach(graph, pick.memberId, now)
          }
          onToggle={() => setWhoOpen(!whoOpen)}
          onHighlight={setWho}
          onEdit={props.onEditMember}
          onPress={(pick, event) => press(event, { kind: "who", who: pick, over: null })}
        />
      </div>

      {matrix !== null && matrixValid && (
        <AccessMatrix
          key={targetKey(matrix)}
          graph={graph}
          snapshot={props.snapshot}
          target={matrix}
          now={now}
          runCall={store.runCall}
          dropTier={dropTier(matrix)}
          highlight={who}
          dragEveryone={drag?.kind === "who" && drag.moved && drag.who.kind === "everyone"}
          onClose={() => setMatrix(null)}
          style={matrixStyle()}
        />
      )}

      {!snapped && (
        <div className="map-tools" role="group" aria-label="Zoom">
          <span className="zoom mono">{Math.round(view.s * 100)}%</span>
          <Button size="sm" icon aria-label="Zoom out" onClick={() => zoomBy(1 / 1.2)}>
            −
          </Button>
          <Button size="sm" icon aria-label="Zoom in" onClick={() => zoomBy(1.2)}>
            +
          </Button>
          <Button size="sm" onClick={fit}>
            Fit
          </Button>
        </div>
      )}

      {phone && snapBox && (
        <nav className="pager" aria-label="Rooms">
          <Button icon aria-label="Previous room" onClick={() => step(-1)}>
            ‹
          </Button>
          <span className="pager-title">
            <strong className="clip">{snapBox.room.name}</strong>
            <span className="count">
              {Math.min(snap, boxes.length - 1) + 1} / {boxes.length}
            </span>
          </span>
          <Button icon aria-label="Next room" onClick={() => step(1)}>
            ›
          </Button>
          <Button size="sm" icon aria-label="Who" pressed={whoOpen} onClick={() => setWhoOpen(!whoOpen)}>
            <Icon name="people" />
          </Button>
          <Button size="sm" variant="primary" pressed={overview} onClick={showAll}>
            All
          </Button>
        </nav>
      )}

      {ghost && drag && (
        <div
          className={cx(
            "ghost",
            // The live bloom: grayscale over Private (which clears direct Wires), full color over a Room.
            ghost.roomId === PRIVATE_ROOM_ID && !ghost.isPublic && "priv",
            ghost.tone,
          )}
          style={{ left: drag.pointer.x, top: drag.pointer.y, ...accentStyle(ghost.roomId) }}
          aria-hidden="true"
        >
          <div
            className={cx("tile ghost-card", ghost.folder && "folder", `s${ghost.span.w}x${ghost.span.h}`)}
            style={
              {
                width: spanPx(ghost.span.w, CELL_W),
                height: spanPx(ghost.span.h, CELL_H),
                "--tilt": `${ghost.tilt.toFixed(1)}deg`,
                "--fit": Math.min(1, GHOST_MAX_W / spanPx(ghost.span.w, CELL_W)),
              } as CSSProperties
            }
          >
            {ghost.face}
          </div>
          <span className="ghost-pill">{ghost.text}</span>
        </div>
      )}
      {nestingText !== null && drag && (
        <div
          className={cx("ghost", nesting === null && "blocked")}
          style={{ left: drag.pointer.x, top: drag.pointer.y }}
          aria-hidden="true"
        >
          <span className="ghost-pill">{nestingText}</span>
        </div>
      )}
      {drag?.kind === "who" && drag.moved && (
        <div className="ghost" style={{ left: drag.pointer.x, top: drag.pointer.y }} aria-hidden="true">
          {(() => {
            if (drag.who.kind === "everyone")
              return (
                <span className="ghost-pill">
                  <Icon name="globe" />
                  {`${EVERYONE_LABEL}: drop on a Room, card or VIEW tier`}
                </span>
              );
            const member = graph.members.get(drag.who.memberId);
            return (
              <span className="ghost-pill">
                {member && <Icon name={memberIcon(member)} />}
                {member ? `${member.name}: drop on a Room, card or tier` : drag.who.memberId}
              </span>
            );
          })()}
        </div>
      )}
      {cardMenu && menuCard && (
        <MenuPopover
          label={`${cardFace(menuCard).title} actions`}
          items={cardItems(menuCard)}
          anchor={cardMenu.anchor}
          onClose={(refocus) => {
            setCardMenu(null);
            if (refocus)
              viewport.current
                ?.querySelector<HTMLElement>(`[data-card="${CSS.escape(menuCard.id)}"]`)
                ?.focus();
          }}
        />
      )}
      {movingCard && (
        <Dialog open onClose={() => setMoving(null)} heading={`Move ${cardFace(movingCard).title} to…`}>
          <MoveTo
            graph={graph}
            card={movingCard}
            onMove={(toRoomId) => {
              setMoving(null);
              land(cardTarget(movingCard.id));
              void move(movingCard, toRoomId);
            }}
          />
        </Dialog>
      )}
    </div>
  );
}
