// The Rooms map: a dots canvas with pan, zoom and Fit, top-level Rooms, the flush Private room, Folder windows,
// drag and drop on the logical grid, selection (click, Shift or ⌘ and a click, a marquee, a touch long-press), the Who
// highlight pill, the canvas lenses and the Access Matrix. On a phone it opens on one room; one finger pans, two
// fingers zoom, and the pager jumps.
import {
  cardTarget,
  roomTarget,
  targetKey,
  type AskId,
  type Card,
  type CardId,
  type Graph,
  type KernelCall,
  type Level,
  type MemberId,
  type Room,
  type RoomId,
  type Target,
  isMachineCard,
  leftOnMachine,
  workloadDriver,
} from "@kitshn/core/client";
import type { MovingRequest } from "../ask/use-identity.ts";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { useLater } from "../lib/hooks.ts";
import { readUiPrefs, useUiPrefs, writeUiPrefs } from "../lib/prefs.ts";
import { Button } from "../primitives/Button.tsx";
import { cx } from "../primitives/cx.ts";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon, retiltIcons, scheduleRetilt } from "../primitives/Icons.tsx";
import { Menu, MenuPopover, type MenuAnchor, type MenuItem } from "../primitives/Menu.tsx";
import { Segmented } from "../primitives/Segmented.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import type { Activity } from "./activity.ts";
import { AccessMatrix, tierCounts } from "./AccessMatrix.tsx";
import { kernelCall, newWireCall } from "./apply.ts";
import { resultNotice } from "../lib/plugin-op.ts";
import { appKindOf, mayRemoveWithCard, type AppOpsSource } from "./app-ops.ts";
import { AppDeleteDialog } from "./AppOps.tsx";
import type { AppEnvCheck } from "@kitshn/edge/store-env";
import { bindingsOf, canCheckEnv, type StoresSource } from "../viewers/stores.ts";
import {
  BASE_LENS_IDS,
  baseLens,
  cardEnd,
  edgeAnchors,
  endCard,
  escapeLens,
  lensFilterSet,
  liveLens,
  needsEnvChecks,
  prepareLens,
  readLens,
  writeLens,
  type BaseLens,
  type EdgeEnd,
  type TileLens,
} from "./lenses.ts";
import { LensMenu } from "./LensMenu.tsx";
import { LensOverlay, useFocusLens, useHoverEnd } from "./LensOverlay.tsx";
import { useArrivals } from "./arrivals.ts";
import { cardsInRect, fullRoomHoists, roomsInRect, type PlacedGrid, type WorldRect } from "./batch.ts";
import {
  commitGroupSlots,
  cardDrop,
  commitSlots,
  parseDrop,
  planGroupSlots,
  rebaseSlot,
  resolveCardDrop,
  resolveSlotDrop,
  roomDrop,
  type DropGrid,
  type DropIntent,
  type Lifted,
  type SlotIntent,
} from "./drop.ts";
import { useNameClick } from "./quick-rename.ts";
import { FolderWindow, winHeadHeight } from "./FolderWindow.tsx";
import { carriesDrop, takeDataTransfer, type TakenDrop } from "./drop/take.ts";
import { lodStep, lodText, lodWords, phoneOverviewBelow, resolveLiveZoom } from "./lod.ts";
import { VIEW_TOP, firstView, readMapPlace, restoredView, saveMapPlace } from "./map-place.ts";
import {
  aimFromRect,
  createBodyDriver,
  type Aim,
  type BodyConfig,
  type BodyDriver,
  type Pose,
} from "./physics.ts";
import { MoveTo } from "./MoveTo.tsx";
import { RoomChip } from "./EntityText.tsx";
import { ImpactBar, type ImpactPreview } from "./Impact.tsx";
import { MoveHeadline, cardsSubject, memberIcon } from "./MatrixDiff.tsx";
import { gateOptionsOf, folderMoveDiff, kernelGate, moveDiff, moveGate } from "./impact.ts";
import { GATE_GLYPH, gateSentence } from "./ActionGate.tsx";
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
  clampView,
  clampZoom,
  computePushLayout,
  fitView,
  gridHeight,
  gridWidth,
  mobileSnapView,
  roomHeight,
  snapGridStep,
  snapRoomCoord,
  snapRoomPosition,
  snapSpan,
  spanPx,
  toSpan,
  zoomAt,
  type Cell,
  type Edge,
  type GridRect,
  type Layout,
  type SnapObstacle,
  type Span,
  type TileKind,
  type View,
  type WindowPlace,
} from "./grid.ts";
import {
  DEFAULT_WINDOW,
  PRIVATE_ROOM_ID,
  cardDeleteBlock,
  foldersOf,
  directPublicTargetKeys,
  lanDoors,
  directWires,
  arrangeRooms,
  flowWidth,
  layoutRoomsFrom,
  litCardIds,
  memberReach,
  publicRoomIds,
  roomColors,
  packRoomSlots,
  reachedRooms,
  roomInHighlight,
  savedSpan,
  searchReach,
  sumWires,
  type GhostNeed,
  type GridItem,
  type Highlight,
  type RoomBox,
} from "./model.ts";
import { FOLDER_SIZE_PRESETS, displayOf, resizeTile, sizeKey, tileSpan } from "./display.ts";
import { FolderFace, FolderTile, GhostTile, RoomCard } from "./RoomCard.tsx";
import { addressUrl } from "../viewers/AddressPill.tsx";
import { cardFace, cardTitle } from "./face.ts";
import { checksAddress } from "./site-face.ts";
import { movesOf, organize, organizeGate } from "./organize.ts";
import type { Call, RoomsSnapshot } from "./source.ts";
import { moveCards, undoable, type MoveOptions, type useRooms } from "./store.ts";
import type { NewShare } from "./WireEditor.tsx";
import {
  accessPending,
  markText,
  markWords,
  pendingMarks,
  type PendingAction,
  type PendingMark,
} from "./pending-actions.ts";
import { PendingActionLayer, flowLinks, pendingActionPlan } from "./PendingActions.tsx";
import {
  FlightMoveLayer,
  PendingMoveDialog,
  PendingMoveLayer,
  answerMove as answerMoveAsk,
  placeMoves,
} from "./PendingMoves.tsx";
import {
  flightMoves,
  ghostCounts,
  pendingMoves,
  subjectName,
  type FlightMove,
  type PendingMove,
  requestedMoves,
} from "./pending-moves.ts";
import type { AskAnswer, AskView } from "../ask/model.ts";
import { alertsOf, healthOf } from "./health.ts";
import type { AskSource } from "../ask/source.ts";
import { useHold } from "../lib/reload.ts";

type Point = { readonly x: number; readonly y: number };
interface Press {
  readonly start: Point;
  readonly pointer: Point;
  readonly moved: boolean;
  /** Pixels the press must travel before it counts as a drag: more for a finger than for a mouse. */
  readonly slop: number;
}
type SizePreview = { readonly slot: GridRect; readonly pushed: ReadonlyMap<string, Cell> };
/** What a room shows while a drop or a resize previews in it. */
interface RoomPreview {
  readonly pushed: ReadonlyMap<string, Cell>;
  /** The slots that the dragged tiles land in. A selection labels each slot with the title of its card. */
  readonly ghosts: readonly { readonly rect: GridRect; readonly label: string | null }[];
  readonly edge: SlotIntent["edge"];
  /** The rows that the preview fills, so the room grows to show every slot. */
  readonly rows: number;
}
type FolderItem = Extract<GridItem, { kind: "folder" }>;

type DragKind =
  | { readonly kind: "pan"; readonly origin: View; readonly touch: boolean }
  | {
      readonly kind: "pinch";
      readonly origin: View;
      /** The finger spread and midpoint (viewport pixels) when the second finger landed. */
      readonly dist: number;
      readonly mid: Point;
    }
  | {
      readonly kind: "marquee";
      /** The selection before the marquee: Shift, ⌘ or Ctrl toggles the boxed Rooms and cards against it. */
      readonly base: ReadonlySet<CardId>;
      readonly baseRooms: ReadonlySet<RoomId>;
      readonly additive: boolean;
      /** The selection that a release makes now. */
      readonly hits: ReadonlySet<CardId>;
      readonly rooms: ReadonlySet<RoomId>;
      /** The top-left corner of the viewport on the page, for the marquee box. */
      readonly frame: Point;
    }
  | {
      readonly kind: "card";
      readonly card: Card;
      readonly span: Span;
      /** Where the pressed tile was on screen: the ghost lifts off from there. Null when it had no box. */
      readonly from: Aim | null;
      readonly sum: boolean;
      readonly intent: DropIntent | null;
      /** Shift, ⌘ or Ctrl was held: a click toggles the card in the selection and opens nothing. */
      readonly toggle: boolean;
      /** The other selected cards, which move with this one. */
      readonly group: readonly Card[];
    }
  | {
      readonly kind: "folder";
      readonly folder: FolderItem;
      readonly from: Aim | null;
      /** A Folder lands only in a slot of a top-level Room: Folders hold no Folders. */
      readonly intent: SlotIntent | null;
    }
  | {
      readonly kind: "who";
      readonly who: MemberId;
      readonly over: string | null;
      /** The pressed row or handle rect: staying inside it acts as a cancel zone so sloppy clicks never wire. */
      readonly originRect: {
        readonly left: number;
        readonly right: number;
        readonly top: number;
        readonly bottom: number;
      } | null;
    }
  | {
      readonly kind: "room";
      readonly roomId: RoomId;
      readonly origin: Point;
      /** ⌘ or Ctrl is held: a drop on another top-level Room nests this Room in it as a Folder. Never for a group. */
      readonly nest: boolean;
      /** The other top-level Room under the pointer. */
      readonly over: RoomId | null;
      /** Shift, ⌘ or Ctrl was held: a click toggles the Room in the selection and leaves the Access Matrix. */
      readonly toggle: boolean;
      /** The other selected Rooms and their places at the press: they move with this one. */
      readonly group: readonly { readonly roomId: RoomId; readonly origin: Point }[];
    }
  | { readonly kind: "room-size"; readonly roomId: RoomId; readonly cols: number }
  | {
      /** A corner resize of a card or Folder tile: `rect.id` is its slot key. */
      readonly kind: "tile-size";
      readonly tile: TileKind;
      readonly roomId: RoomId;
      readonly rect: GridRect;
      readonly preview: SizePreview | null;
    }
  | { readonly kind: "window" | "window-size"; readonly roomId: RoomId; readonly origin: WindowPlace };
type Drag = Press & DragKind;

/** The drag ghost of a card or a Folder. */
interface Ghost {
  readonly span: Span;
  /** The room that the drop lands in, or the room that the tile leaves while no drop shows. */
  readonly roomId: RoomId;
  readonly tone: "sum" | "group" | null;
  /** The tile under the pointer, on top of the stack. */
  readonly lead: ReactNode;
  /** The other cards that the drop moves, tucked behind the lead in a rough hand-held stack, nearest first. */
  readonly behind: readonly Card[];
  readonly text: string;
}

/** Pixels a press must travel before it counts as a drag. */
const SLOP = 5;
const TOUCH_SLOP = 8;
/** The length of the one-shot `landed`, `bloomed` and `born` keyframes in rooms.css. */
const LAND_MS = 340;
const BLOOM_MS = 440;
const MATRIX_W = 460;
/** The widest drag ghost card, in screen pixels. */
const GHOST_MAX_W = 220;
/** The cards of a selection drag that show behind the lead card. The `.behind-<n>` offsets in rooms.css match. */
const GHOST_BEHIND = 3;
const STEP_X = CELL_W + GAP;
const STEP_Y = CELL_H + GAP;
const MAX_WINDOW = 6;
/**
 * A lifted card or Folder. Its grip trails the pointer by about 20ms, it glides from its slot to rest right of and
 * above the pointer (so the drop slot under the pointer stays in view, like `.ghost` in rooms.css) in about 170ms,
 * its scale pops past its lifted size once, and its tilt swings with its speed and wobbles once as it levels out.
 */
const LIFT_BODY: BodyConfig = {
  follow: { stiffness: 8000, damping: 179, precision: 0.05, velocityPrecision: 2 },
  glide: { stiffness: 900, damping: 51, precision: 0.05, velocityPrecision: 2 },
  scale: { stiffness: 700, damping: 34, precision: 0.0005, velocityPrecision: 0.01 },
  tilt: { stiffness: 700, damping: 29, precision: 0.02, velocityPrecision: 0.5 },
  offset: { x: 14, y: -10 },
  restAngle: -2,
  maxAngle: 9,
  tiltSpeed: 1200,
};
/** A moving Room: only its tilt shows, from the pointer speed. A Room is much bigger than a card: it tilts less. */
const ROOM_BODY: BodyConfig = {
  ...LIFT_BODY,
  follow: { stiffness: 1600, damping: 80, precision: 0.05, velocityPrecision: 2 },
  offset: { x: 0, y: 0 },
  restAngle: 0,
  maxAngle: 2.7,
};
/** The green globe and Wire count of a Room that `everyone` views. */
const PUBLIC_ROOM_TIP = "Includes Everyone: every card in this Room is public.";
/**
 * A finger that stays this long on a card or Folder tile lifts it: a move after that drags the tile, and a release on
 * a card enters selection mode (its menu is on `⋯`). A finger that moves sooner pans the map instead.
 */
const TOUCH_DRAG_HOLD_MS = 280;
/**
 * How long after a touch long-press its `contextmenu` still opens nothing: Android fires it for the same press, at
 * about its own long-press timeout, and its menu would cover the selection that the press started.
 */
const LONG_PRESS_MENU_MS = 800;
/** The one transition of a jump (Fit, a room focus, the zoom buttons). Matches `.world.glide` in rooms.css. */
const GLIDE_MS = 320;
/** How long `.world` keeps its compositor layer after a pan pause vs. a scale change (zoom drops fast for crisp text). */
const PAN_LAYER_MS = 1000;
const ZOOM_LAYER_MS = 140;
/** Touch momentum: the speed (px per ms) that starts and ends a coast, its decay per 16 ms, and how recent the last
 *  move must be for a release to coast. */
const COAST_START = 0.25;
const COAST_STOP = 0.02;
const COAST_DECAY = 0.94;
const COAST_RECENT_MS = 80;
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const MODES = [
  { value: "select", label: "Select" },
  { value: "hand", label: "Hand" },
] as const;
type Mode = (typeof MODES)[number]["value"];
const NO_CARDS: ReadonlySet<CardId> = new Set();
const NO_ENDS: ReadonlySet<EdgeEnd> = new Set();
const NO_CHECKS: ReadonlyMap<CardId, AppEnvCheck> = new Map();
const NO_MOVES: readonly PendingMove[] = [];
const NO_REQUESTS: readonly MovingRequest[] = [];
const NO_ROOMS: ReadonlySet<RoomId> = new Set();

/** `set` with `id` added, or removed when it is there. */
const toggled = <T,>(set: ReadonlySet<T>, id: T): ReadonlySet<T> => {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
};
/** Space pans only when no text field has the key, and never takes Space from a button it would press. */
const takesSpace = (target: EventTarget | null) =>
  target instanceof Element &&
  target.closest("input, textarea, button, a, [contenteditable='true']") !== null;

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
    const value =
      element.dataset.drop ?? (element.dataset.card ? cardDrop(element.dataset.card as CardId) : undefined);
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

/** The Folder tile, Folder window or Room under the pointer, for a drop from outside the page. */
function outsideDropAt(point: Point): RoomId | null {
  for (const element of document.elementsFromPoint(point.x, point.y)) {
    if (!(element instanceof HTMLElement)) continue;
    if (element.dataset.folder) return element.dataset.folder as RoomId;
    const value = element.dataset.drop;
    if (value === undefined || !isRoomDrop(value)) continue;
    const spot = parseDrop(value);
    if (spot.kind === "room") return spot.roomId;
  }
  return null;
}

/** A drag from outside the page over the map (files, a folder, links or text), as its pill shows it. */
interface OutsideDrag {
  /** The Room or Folder that takes the drop; null when none does. */
  readonly roomId: RoomId | null;
  readonly text: string;
  /** The drop makes nothing (a pause, no Room, no right to add cards): the pill says why, and a drop says it again. */
  readonly blocked: boolean;
  /** Where the pill starts; later moves of the same verdict move it through its ref, with no render. */
  readonly at: Point;
}

const PAUSED_DROP = "kitshn is paused: resume it to drop";
const sameOutside = (a: OutsideDrag | null, b: OutsideDrag) =>
  a !== null && a.roomId === b.roomId && a.text === b.text && a.blocked === b.blocked;

/** The rows that a room needs to show its tiles at the cells that a preview pushes them to, and every slot. */
function previewRows(
  items: readonly GridItem[],
  pushed: ReadonlyMap<string, Cell>,
  slots: readonly GridRect[],
) {
  const rects = [...items.map(({ rect }) => ({ ...rect, ...pushed.get(rect.id) })), ...slots];
  return rects.reduce((max, rect) => Math.max(max, rect.row + rect.h), 1);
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

/** The marquee rectangle, in pixels of the viewport, positioned via `transform` for compositor-only updates. */
function marqueeStyle(drag: Press & { readonly frame: Point }): CSSProperties {
  const left = Math.min(drag.start.x, drag.pointer.x) - drag.frame.x;
  const top = Math.min(drag.start.y, drag.pointer.y) - drag.frame.y;
  return {
    transform: `translate(${left}px, ${top}px)`,
    width: Math.abs(drag.pointer.x - drag.start.x),
    height: Math.abs(drag.pointer.y - drag.start.y),
  };
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function samePushed(a: ReadonlyMap<string, Cell>, b: ReadonlyMap<string, Cell>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, cell] of a) {
    const other = b.get(key);
    if (!other || other.col !== cell.col || other.row !== cell.row) return false;
  }
  return true;
}

function sameSlot(a: GridRect, b: GridRect): boolean {
  return a.id === b.id && a.col === b.col && a.row === b.row && a.w === b.w && a.h === b.h;
}

function sameIntent(a: DropIntent | null, b: DropIntent | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.kind !== b.kind) return false;
  if (a.kind === "into-folder" && b.kind === "into-folder") return a.folder.id === b.folder.id;
  if (a.kind === "folder-new" && b.kind === "folder-new")
    return a.roomId === b.roomId && a.target.id === b.target.id && sameSlot(a.slot, b.slot);
  if (a.kind === "slot" && b.kind === "slot")
    return (
      a.roomId === b.roomId &&
      sameSlot(a.slot, b.slot) &&
      (a.edge === b.edge ||
        (a.edge !== null &&
          b.edge !== null &&
          a.edge.zone === b.edge.zone &&
          sameSlot(a.edge.rect, b.edge.rect))) &&
      samePushed(a.pushed, b.pushed)
    );
  return false;
}

function sameSizePreview(a: SizePreview | null, b: SizePreview | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return sameSlot(a.slot, b.slot) && samePushed(a.pushed, b.pushed);
}

interface CachedRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

const clampInt = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(value)));
/** The scale of a ghost tile: a wide tile shrinks to `GHOST_MAX_W`. */
const ghostFit = (span: Span) => Math.min(1, GHOST_MAX_W / spanPx(span.w, CELL_W));
/** The pointer that holds the ghost of a tile of `span`, which is lifted a little above its fitted size. */
const liftAim = (pointer: Point, span: Span): Aim => ({ ...pointer, scale: ghostFit(span) * 1.05 });

/**
 * The size of the map in this window before it renders: the window without the topbar and the page margins. A tab that
 * opens in the background can report a window of 0 × 0; the screen stands in for it.
 */
const mapSize = () => ({
  width: (window.innerWidth || window.screen.availWidth) - 16,
  height: (window.innerHeight || window.screen.availHeight) - 85,
});

const freezeRooms = (layout: Layout, boxes: readonly RoomBox[]): Layout => ({
  ...layout,
  rooms: Object.fromEntries(boxes.map((box) => [box.room.id, { x: box.x, y: box.y, cols: box.cols }])),
});

export interface Arranged {
  readonly before: Layout;
  readonly rooms: Layout["rooms"];
}

export interface RoomsMapProps {
  readonly graph: Graph;
  readonly snapshot: RoomsSnapshot;
  readonly layout: Layout;
  readonly onLayout: (update: (current: Layout) => Layout) => void;
  readonly search: string;
  /** Focusing the Room from a card link must not launch app frames as the map zooms in. */
  readonly passiveLink?: boolean;
  /** One card that a panel points at, such as the target of a History entry. It wins over the search. */
  readonly spotlight?: CardId | null;
  readonly now: number;
  readonly store: { readonly access?: ReturnType<typeof useRooms>["access"] } & Pick<
    ReturnType<typeof useRooms>,
    "run" | "runCall" | "runBatch" | "setNotice" | "siteMeta" | "trackAction"
  >;
  /**
   * The changes of this tab under way (`useRooms().actions`): a move draws as a pending move, a new card, Folder or
   * Room as a ghost, and a delete, rename or access change as a mark on its tile, until it ends.
   */
  readonly actions?: readonly PendingAction[];
  /** The job or upload that runs on each card. */
  readonly activity: ReadonlyMap<CardId, Activity>;
  /** The selected cards: a click selects one and opens it, Shift, ⌘ or Ctrl and a click or a marquee select several. */
  readonly selection: ReadonlySet<CardId>;
  readonly onSelect: (cards: ReadonlySet<CardId>) => void;
  /** A click on a card (no drag, no modifier) or Enter: select it alone and open its panel. */
  readonly onOpenCard: (cardId: CardId) => void;
  readonly onChangeIcon?: (cardId: CardId) => void;
  /** The app cards whose app this tab removed: their delete needs no warning. */
  readonly removedApps: ReadonlySet<CardId>;
  readonly onAppRemoved: (cardId: CardId) => void;
  /** Removes the app of a card before the card goes. */
  readonly apps: AppOpsSource;
  /**
   * Files, a folder, links or text from outside the page. An explicit drop picks its Room or Folder.
   * The open canvas only takes drops for Private. Pause and the card creation gate apply to both.
   */
  readonly onDrop: (roomId: RoomId, taken: TakenDrop) => void;
  /** The pending Asks that the viewer answers: a move among them draws on the map. */
  readonly asksToAnswer?: readonly AskView[];
  /** The pending Asks that the viewer made: a move among them draws on the map, and the viewer can cancel it. */
  readonly myAsks?: readonly AskView[];
  /** The same moves among the requests of combined approvals. A tap opens one in the Inbox. */
  readonly requested?:
    | {
        readonly mine: readonly MovingRequest[];
        readonly toAnswer: readonly MovingRequest[];
        readonly open: (id: AskId) => void;
      }
    | undefined;
  /** Answers an Ask from the map. Without it, the move dialog offers no Approve or Deny. */
  readonly askSource?: AskSource;
  /** An Ask was answered or cancelled from the map: re-read the Asks. */
  readonly onAsksChanged?: () => void;
  /** Opens the New Room dialog, for the canvas menu. */
  readonly onNewRoom?: () => void;
  /** Arrange moved every Room: the layout before it, for its Undo, and the new places. */
  readonly onArranged?: (arranged: Arranged) => void;
  /** One passive read for store connectors and env badges. */
  readonly checkMany?: StoresSource["checkMany"];
  /** Opens the History on one card or Room ("View history" in their menus). */
  readonly onOpenHistory?: (init: { readonly cardId?: CardId; readonly roomId?: RoomId }) => void;
  /** Hears each change of the highlighted Member, so the Who panel shows its lens. */
  readonly onHighlightChange?: (who: MemberId | null) => void;
  /** Opens the Who panel on a Member: the highlight pill, the canvas menu and Member chips of the matrix. */
  readonly onInspectMember?: (memberId: MemberId | null) => void;
  /** Opens the New Member wizard from the Wire editor of the Access Matrix, with its target and level. */
  readonly onNewMember?: (share: NewShare) => void;
  readonly ref?: Ref<RoomsMapHandle>;
  /** The topbar slot of the lens menu (its Eye button); the map renders the menu there through a portal. */
  readonly lensHost?: HTMLElement | null;
}

const NO_ASKS: readonly AskView[] = [];
const NO_ACTIONS: readonly PendingAction[] = [];

/** What the command palette asks of the map. */
export interface RoomsMapHandle {
  readonly fit: () => void;
  /** Lays every Room out again for this screen. */
  readonly arrange: () => void;
  /** Shows a Room; a Folder opens in its parent. */
  readonly focusRoom: (roomId: RoomId) => void;
  /** Highlights where a Member reaches. null clears it. */
  readonly highlight: (memberId: MemberId | null) => void;
  /** Switches the canvas lens (lenses.ts), as the lens menu of the topbar does. */
  readonly setLens: (lens: BaseLens) => void;
  /**
   * A pointer press on a Member outside the map (a row of the Who panel). Past the drag slop it becomes a drag that
   * wires the Member onto the Room, card or Access Matrix tier under the release. A release before the slop does
   * nothing here, so the click of the row still selects it.
   */
  readonly startMemberDrag: (memberId: MemberId, event: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * The lens of this tab, and the lens that a Who pick left: clearing the Member goes back to it, so a pick in the Who
 * panel from another lens is a round trip.
 */
interface LensSlot {
  readonly lens: BaseLens;
  readonly beforeWho: BaseLens | null;
}

/** Keys of the lens shortcuts are ignored while one of these has the focus. */
const KEEPS_KEYS = "input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']";

export function RoomsMap(props: RoomsMapProps) {
  const {
    graph,
    snapshot,
    layout,
    onLayout,
    search,
    spotlight,
    now,
    store,
    actions: actionsGiven,
    activity,
    selection,
    onSelect,
    onOpenCard,
    onChangeIcon,
    removedApps,
    onDrop,
    asksToAnswer: asksGiven,
    myAsks: myAsksGiven,
    requested,
    askSource,
    onAsksChanged,
    onNewRoom,
    onArranged,
    checkMany,
    onOpenHistory,
    onHighlightChange,
    onInspectMember,
    onNewMember,
    ref,
    lensHost,
  } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLSpanElement>(null);
  const reviewDrop = useRef<((target: Target, call: ReturnType<typeof newWireCall>) => void) | null>(null);
  const matrixElRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const ghostStackRef = useRef<HTMLDivElement>(null);
  const roomPillRef = useRef<HTMLDivElement>(null);
  const whoGhostRef = useRef<HTMLDivElement>(null);
  const marqueeRef = useRef<HTMLDivElement>(null);
  const roomElsRef = useRef(new Map<RoomId, HTMLElement>());
  /** Camera state lives in a ref so pan, wheel, pinch and coast update the world transform with zero React renders. */
  const viewRef = useRef<View>({ x: 40, y: 40, s: 1 });
  const lastZoomPctRef = useRef<number | null>(null);
  const viewportRectRef = useRef<CachedRect | null>(null);
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promoteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const matrixAnchorRef = useRef<Point | null>(null);
  const phoneRef = useRef(false);
  const boxesRef = useRef<readonly RoomBox[]>([]);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  /** Whether React `drag` state is currently non-null, so pan/pinch and un-moved clicks skip `setDragState(null)`. */
  const dragInStateRef = useRef(false);
  /** The lifted card or Folder: a spring body that animation frames write to the ghost, with no React render. */
  const liftRef = useRef<BodyDriver | null>(null);
  /** A moving Room and its group tilt by the pointer speed and level out when the pointer stops. */
  const roomTiltRef = useRef<BodyDriver | null>(null);
  useEffect(() => {
    const lift = createBodyDriver(LIFT_BODY, (pose: Pose) => {
      ghostRef.current?.style.setProperty(
        "transform",
        `translate3d(${pose.x.toFixed(2)}px, ${pose.y.toFixed(2)}px, 0)`,
      );
      ghostStackRef.current?.style.setProperty(
        "transform",
        `rotate(${pose.angle.toFixed(2)}deg) scale(${pose.scale.toFixed(4)})`,
      );
    });
    const roomTilt = createBodyDriver(ROOM_BODY, (pose: Pose) => {
      const current = dragRef.current;
      if (current?.kind !== "room") return;
      const tilt = `${pose.angle.toFixed(2)}deg`;
      roomElsRef.current.get(current.roomId)?.style.setProperty("--tilt", tilt);
      for (const each of current.group)
        roomElsRef.current.get(each.roomId)?.style.setProperty("--tilt", tilt);
    });
    liftRef.current = lift;
    roomTiltRef.current = roomTilt;
    return () => {
      lift.stop();
      roomTilt.stop();
    };
  }, []);
  const listenersActiveRef = useRef(false);
  const justDragged = useRef(false);
  const fitted = useRef(false);
  /** Where the viewer left the map. A card link opens its Room instead, with nothing over it. */
  const [left] = useState(readMapPlace);
  const [openFolder, setOpenFolder] = useState<RoomId | null>(props.passiveLink ? null : left.folder);
  /** The target of the floating Access Matrix: a Room, a Folder, or a card from its menu. */
  /** Share in a menu always starts at the list of who has access, and not in an editor that was left open. */
  const [shareTurn, setShareTurn] = useState(0);
  const [matrix, setMatrix] = useState<Target | null>(props.passiveLink ? null : left.matrix);
  const [cardMenu, setCardMenu] = useState<{ readonly cardId: CardId; readonly anchor: MenuAnchor } | null>(
    null,
  );
  /** The right-click menu of a Room, a Folder or the empty canvas, with its items as they were at the click. */
  const [mapMenu, setMapMenu] = useState<{
    readonly label: string;
    readonly items: readonly MenuItem[];
    readonly anchor: MenuAnchor;
  } | null>(null);
  const [moving, setMoving] = useState<CardId | null>(null);
  /** The app card whose delete waits for the warning dialog. */
  const [deleting, setDeleting] = useState<CardId | null>(null);
  const [outsideDrag, setOutsideDrag] = useState<OutsideDrag | null>(null);
  const outsidePillRef = useRef<HTMLDivElement>(null);
  /** The `dragenter`s minus the `dragleave`s of an outside drag, so moving over the children of a Room never clears it. */
  const outsideDepth = useRef(0);
  /** A native drag started inside the page (a link or an image of a tile): no drop from outside. */
  const insideDrag = useRef(false);
  useEffect(() => {
    const start = () => (insideDrag.current = true);
    const end = () => {
      insideDrag.current = false;
      outsideDepth.current = 0;
      setOutsideDrag(null);
    };
    const onPointerDown = () => (insideDrag.current = false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") end();
    };
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", end);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", end);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  /** Moves the pill of an outside drag to `point`, kept inside the viewport horizontally and vertically. */
  const placeOutsidePill = (point: Point) => {
    const pill = outsidePillRef.current;
    if (pill === null) return;
    // 24: the 14px offset of `.ghost` from the pointer and a 10px gutter.
    const x = Math.max(0, Math.min(point.x, window.innerWidth - pill.offsetWidth - 24));
    const y = Math.max(0, Math.min(point.y, window.innerHeight - pill.offsetHeight - 24));
    pill.style.translate = `${x}px ${y}px`;
  };
  useLayoutEffect(() => {
    if (outsideDrag !== null) placeOutsidePill(outsideDrag.at);
  }, [outsideDrag]);
  /** The Room or Folder that an outside drop frames, while the drop can make cards there. */
  const dropRoom = outsideDrag !== null && !outsideDrag.blocked ? outsideDrag.roomId : null;
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the last touch hold lifted a tile (`performance.now()`), so Android's `contextmenu` of that press opens nothing. */
  const longPressAt = useRef(Number.NEGATIVE_INFINITY);
  /**
   * A finger press on a card or Folder tile (`press`). Until `TOUCH_DRAG_HOLD_MS` passes it is not armed, and a move
   * pans the map. Once armed, the tile carries `data-armed` (rooms.css) and a move drags it.
   */
  const touchHold = useRef<{ readonly tile: HTMLElement; readonly armed: boolean } | null>(null);
  /**
   * Puts back the Rooms and Folder windows that a Room or window drag moved or resized, for a cancel (Escape, a lost
   * button, `pointercancel`). Set on the first move of such a drag; a drop that ends it clears it.
   */
  const undoDragLayout = useRef<(() => void) | null>(null);
  const [lensSlot, setLensSlot] = useState<LensSlot>(() => ({ lens: readLens(), beforeWho: null }));
  const lens = useMemo(() => liveLens(lensSlot.lens, graph), [lensSlot.lens, graph]);
  useEffect(() => writeLens(lensSlot.lens), [lensSlot.lens]);
  const setLens = useCallback((next: BaseLens) => setLensSlot({ lens: next, beforeWho: null }), []);
  /** The Member of the Access lens is the Who highlight: the Who panel, its pill and the lens menu set one state. */
  const who = lens.id === "access" ? lens.memberId : null;
  const setWho = useCallback(
    (next: MemberId | null | ((current: MemberId | null) => MemberId | null)) =>
      setLensSlot((slot) => {
        const current = slot.lens.id === "access" ? slot.lens.memberId : null;
        const value = typeof next === "function" ? next(current) : next;
        if (value !== null)
          return {
            lens: { id: "access", memberId: value },
            beforeWho: slot.lens.id === "access" ? slot.beforeWho : slot.lens,
          };
        if (slot.lens.id !== "access") return slot;
        return { lens: slot.beforeWho ?? { id: "access", memberId: null }, beforeWho: null };
      }),
    [],
  );
  useEffect(() => onHighlightChange?.(who), [who]);
  const nameClick = useNameClick();
  const [renaming, setRenaming] = useState<{
    readonly target: Target;
    readonly original: string;
    readonly value: string;
    readonly inline: boolean;
  } | null>(null);
  useHold(renaming !== null);
  /** The `targetKey` of the card or Folder tile that just landed. */
  const [landed, setLanded] = useState<string | null>(null);
  const [landedRooms, setLandedRooms] = useState<ReadonlySet<RoomId>>(NO_ROOMS);
  const later = useLater();
  /** The selected top-level Rooms: a marquee over a Room head, or Shift, ⌘ or Ctrl and a click on a Room tab. */
  const [pickedRooms, setSelectedRooms] = useState<ReadonlySet<RoomId>>(NO_ROOMS);
  /** The selected Rooms that still exist: a Room deleted over the socket leaves the selection. */
  const selectedRooms: ReadonlySet<RoomId> = [...pickedRooms].every((id) => graph.rooms.has(id))
    ? pickedRooms
    : new Set([...pickedRooms].filter((id) => graph.rooms.has(id)));
  /** The room that the phone pager names: the last room that a jump showed. */
  const [jump, setJump] = useState(0);
  const jumpBoxRef = useRef<RoomBox | undefined>(undefined);
  /** Select: a left drag on empty canvas draws a marquee. Hand: it pans, for a mouse with one button. */
  const [mode, setMode] = useState<Mode>(() => readUiPrefs().defaultPanMode);
  const uiPrefs = useUiPrefs();
  const snapRoomsRef = useRef(uiPrefs.snapRoomsToGrid);
  const liveAboveRef = useRef(uiPrefs.livePreviewsAbove);
  const overviewBelowRef = useRef(0);
  const lodRef = useRef("");
  const liveZoomRef = useRef(false);
  const [liveZoom, setLiveZoom] = useState(false);
  /** Space is held: a left drag pans from anywhere. */
  const [space, setSpace] = useState(false);
  /** Touch selection mode, entered by a long-press: each tap toggles a card in this draft until Done or Cancel. */
  const [picking, setPicking] = useState<ReadonlySet<CardId> | null>(null);
  /** The fingers on the map, by pointer id, for a pinch. */
  const touches = useRef(new Map<number, Point>());
  const glideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const coastFrame = useRef<number | null>(null);
  /** The pan speed of the last moves, in px per ms, and when the last move came. */
  const velocity = useRef({ x: 0, y: 0, at: 0 });
  const phone = usePhone();
  /** Where a press outside the open Folder window started: a click there (no drag) closes the window. */
  const outsidePress = useRef<Point | null>(null);

  const commitDragState = (next: Drag | null) => {
    dragRef.current = next;
    if (next === null) {
      liftRef.current?.stop();
      roomTiltRef.current?.stop();
      if (dragInStateRef.current) {
        dragInStateRef.current = false;
        setDragState(null);
      }
      return;
    }
    dragInStateRef.current = true;
    setDragState(next);
  };

  const asksToAnswer = asksGiven ?? NO_ASKS;
  const myAsks = myAsksGiven ?? NO_ASKS;
  /** The Pending overlay (a switch of the lens menu, or `⇧P`) hides the moves on the map; the Inbox keeps them. */
  const { pendingOnMap, envAlerts } = uiPrefs;
  const overlays = useMemo(() => ({ pendingMoves: pendingOnMap, envAlerts }), [pendingOnMap, envAlerts]);
  const everyPending = useMemo(
    () => [
      ...pendingMoves(graph, asksToAnswer, myAsks, now),
      ...requestedMoves(graph, requested?.toAnswer ?? NO_REQUESTS, requested?.mine ?? NO_REQUESTS, now),
    ],
    [graph, asksToAnswer, myAsks, now, requested?.mine, requested?.toAnswer],
  );
  const moves = pendingOnMap ? everyPending : NO_MOVES;
  const actions = actionsGiven ?? NO_ACTIONS;
  // The changes under way show even with the pending moves hidden: they end by themselves in a moment.
  const flying = useMemo(() => flightMoves(graph, actions), [graph, actions]);
  const allMoves = useMemo(() => [...moves, ...flying], [moves, flying]);
  const actionPlan = useMemo(() => pendingActionPlan(graph, actions), [graph, actions]);
  // A string key, so the clock tick that rebuilds `moves` does not lay the rooms out again.
  const ghostKey = JSON.stringify([...ghostCounts([...allMoves, ...actionPlan.arrivals])]);
  const ghostRoomsKey = JSON.stringify(actionPlan.rooms.map((ghost) => ghost.room));
  /** The Rooms that nobody placed. The width of their flow holds until this list changes, so a new card moves no column. */
  const unplaced = [...graph.rooms.values()]
    .filter((room) => room.parentRoomId === null && !layout.rooms[room.id])
    .map((room) => room.id)
    .join("\0");
  const chooseFlow = () => ({ unplaced, width: flowWidth(graph, layout, mapSize()) });
  const [flow, setFlow] = useState(chooseFlow);
  if (flow.unplaced !== unplaced) setFlow(chooseFlow());
  /** Every top-level box, the ghosts of new Rooms included: a ghost takes the place that its Room will take. */
  const laidOut = useMemo(
    () =>
      layoutRoomsFrom(
        graph,
        layout.rooms,
        layout.slots,
        new Map(JSON.parse(ghostKey) as [RoomId, GhostNeed][]),
        JSON.parse(ghostRoomsKey) as Room[],
        flow.width,
      ),
    [graph, layout.rooms, layout.slots, ghostKey, ghostRoomsKey, flow.width],
  );
  const boxes = useMemo(() => laidOut.filter((box) => graph.rooms.has(box.room.id)), [laidOut, graph]);
  const pendingPlan = useMemo(() => {
    const { places, arrivals, extraRows } = placeMoves(graph, boxes, allMoves, actionPlan.arrivals);
    const ghostRooms = actionPlan.rooms.flatMap((ghost) => {
      const box = laidOut.find((each) => each.room.id === ghost.room.id);
      return box ? [{ ghost, box }] : [];
    });
    return {
      extraRows,
      asks: places.flatMap((place) => ("ask" in place.move ? [{ ...place, move: place.move }] : [])),
      flights: places.flatMap((place) => ("flight" in place.move ? [{ ...place, move: place.move }] : [])),
      arrivals: actionPlan.arrivals.flatMap((ghost) => {
        const box = arrivals.get(ghost.key);
        return box ? [{ ghost, box }] : [];
      }),
      ghostRooms,
      links: flowLinks(graph, [...boxes, ...ghostRooms.map(({ box }) => box)], actionPlan.flows, arrivals),
    };
  }, [graph, boxes, laidOut, allMoves, actionPlan]);
  /** The mark of each card, Folder and Room that a change under way touches in place (a delete, a rename, access). */
  const marks = useMemo(() => {
    const byTarget = pendingMarks(actions, (cardId) => cardTitle(graph, cardId));
    for (const [key, mark] of actionPlan.created) byTarget.set(key, mark);
    return byTarget;
  }, [actions, graph, actionPlan]);
  /** The pending move of each card and Folder that waits to leave. The first Ask wins when two move the same one. */
  const pendingFrom = useMemo(() => {
    const byTarget = new Map<string, PendingMove | FlightMove>();
    for (const move of allMoves) {
      const { subject } = move;
      const key = targetKey(
        subject.kind === "card" ? cardTarget(subject.card.id) : roomTarget(subject.room.id),
      );
      if (!byTarget.has(key)) byTarget.set(key, move);
    }
    return byTarget;
  }, [allMoves]);
  /** The Ask of the pending move whose dialog is open. */
  const [openMoveId, setOpenMoveId] = useState<AskView["id"] | null>(null);
  const showMove = (id: AskView["id"]) =>
    moves.some((move) => move.ask.id === id && move.view === null) ? requested?.open(id) : setOpenMoveId(id);
  const openMove = moves.find((move) => move.ask.id === openMoveId);
  /** The accent of each Room (model.ts). Private takes none: its lit cards bloom in the app accent. */
  const accents = roomColors(graph);
  /** The `--rc` style of a room, a Folder (its parent's accent) or a card's room. */
  const accentStyle = (roomId: RoomId): CSSProperties => ({ "--rc": accents.get(roomId) }) as CSSProperties;
  const boxRoomIds = useMemo(() => boxes.map((box) => box.room.id), [boxes]);
  const bornRooms = useArrivals(boxRoomIds, LAND_MS);
  const litCards = useMemo(() => litCardIds(graph, now), [graph, now]);
  const litIds = useMemo(() => [...litCards], [litCards]);
  const publicRooms = useMemo(() => publicRoomIds(graph, now), [graph, now]);
  const directPublic = useMemo(
    () => directPublicTargetKeys(graph, now, publicRooms),
    [graph, now, publicRooms],
  );
  const lanPorts = useMemo(
    () => lanDoors(graph, now, props.snapshot.pauseMode),
    [graph, now, props.snapshot.pauseMode],
  );
  const bloomed = useArrivals(litIds, BLOOM_MS);
  /** A spotlight wins over the search, and both win over the lens. */
  const override = useMemo<Highlight | null>(
    () =>
      spotlight != null && graph.cards.has(spotlight)
        ? {
            label: cardTitle(graph, spotlight),
            cards: new Map([[spotlight, null]]),
            rooms: new Set<RoomId>(),
          }
        : search.trim() !== ""
          ? searchReach(graph, search)
          : null,
    [graph, spotlight, search],
  );
  // The server revision covers stored recipes, value edits and the viewer's grants on the sources.
  // Partial snapshots and the demo can also change the app set or bindings locally.
  const checkable = useMemo(() => {
    const recipes = snapshot.recipeCards && new Set(snapshot.recipeCards);
    return [...graph.cards.values()]
      .filter(
        (card) =>
          (!recipes || recipes.has(card.id)) &&
          appKindOf(card) !== null &&
          canCheckEnv(graph, snapshot.viewer, card.id, now),
      )
      .map((card) => card.id)
      .sort()
      .join("\0");
  }, [graph, snapshot.viewer, now, snapshot.recipeCards]);
  const checkKey = useMemo(
    () =>
      JSON.stringify([
        snapshot.viewer,
        snapshot.storesRevision,
        checkable,
        checkable ? checkable.split("\0").map((id) => bindingsOf(graph.cards.get(id as CardId)!)) : [],
      ]),
    [snapshot.viewer, snapshot.storesRevision, checkable, graph],
  );
  const [result, setResult] = useState<{ viewer: MemberId; answers: readonly AppEnvCheck[] } | null>(null);
  // Keep the last badges during refresh, but never across viewers or for a card that lost access.
  const checks = useMemo(() => {
    if (!result || result.viewer !== snapshot.viewer || !checkable) return NO_CHECKS;
    const allowed = new Set(checkable.split("\0"));
    return new Map(
      result.answers
        .filter((answer) => allowed.has(answer.cardId))
        .map((answer) => [answer.cardId as CardId, answer]),
    );
  }, [result, snapshot.viewer, checkable]);
  const { recipeNeeds, cardHealth, placements } = snapshot;
  const prepared = useMemo(
    () =>
      prepareLens({
        graph,
        now,
        lens,
        overlays,
        override,
        recipeNeeds,
        cardHealth,
        placements,
        checks,
        activity,
      }),
    [graph, now, lens, overlays, override, recipeNeeds, cardHealth, placements, checks, activity],
  );
  /** What a hover changes the lens on: the ends of its edges and the cards they light, or the machines of Placement. */
  const hoverable = useMemo<ReadonlySet<EdgeEnd>>(() => {
    if (lens.id === "access") return NO_ENDS;
    if (lens.id === "placement")
      return new Set([...graph.cards.values()].filter(isMachineCard).map((card) => cardEnd(card.id)));
    const ends = new Set(prepared.edges.flatMap((edge) => [edge.from, edge.to, ...edge.cards.map(cardEnd)]));
    // A Folder whose card has an edge: the edge ends on its tile, so pointing at the tile focuses it.
    for (const [folder, cards] of prepared.folderCards)
      if (cards.some((cardId) => ends.has(cardEnd(cardId)))) ends.add(folder);
    return ends;
  }, [lens.id, graph, prepared]);
  const hover = useHoverEnd(hoverable);
  const focus = hover ?? (selection.size === 1 ? cardEnd([...selection][0]!) : null);
  const focusCard = focus === null ? null : endCard(focus);
  const resolved = useFocusLens(prepared, focus);
  const highlight = resolved.highlight;
  const tileOf = (cardId: CardId): TileLens | undefined => resolved.tiles.get(cardId);
  /** A Folder dims when the highlight misses it and all its cards, or when the lens dims every card in it. */
  const folderDim = (folderId: RoomId, cards: readonly Card[]) =>
    highlight !== null
      ? !highlight.rooms.has(folderId) && !cards.some((card) => highlight.cards.has(card.id))
      : cards.length > 0 && cards.every((card) => tileOf(card.id)?.tone === "dim");
  /** A filtered Placement lens dims a top-level Room that holds no matching card, as it dims a Folder. */
  const placementMiss = (box: RoomBox) =>
    lens.id === "placement" &&
    lensFilterSet(lens) &&
    !box.items.some((item) =>
      (item.kind === "card" ? [item.card] : item.cards).some((card) => tileOf(card.id)?.tone === "hit"),
    );

  const wantChecks = needsEnvChecks(
    lens,
    overlays,
    focusCard === null ? undefined : graph.cards.get(focusCard),
  );
  // An ended hover can still populate this round. Retire it only when its inputs change or the map closes.
  const round = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      round.current?.abort();
      round.current = null;
    },
    [checkKey, checkMany],
  );
  useEffect(() => {
    if (!wantChecks || !checkMany || !checkable || round.current) return;
    const start = () => {
      if (document.visibilityState === "hidden") {
        document.addEventListener("visibilitychange", start, { once: true });
        return;
      }
      const controller = new AbortController();
      round.current = controller;
      void checkMany(checkable.split("\0") as CardId[], controller.signal).then(
        (answers) => {
          if (!controller.signal.aborted) setResult({ viewer: snapshot.viewer, answers });
        },
        () => {
          if (!controller.signal.aborted) {
            round.current = null;
            setResult(null);
          }
        },
      );
    };
    const timer = setTimeout(start, 100);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", start);
    };
  }, [checkKey, checkMany, checkable, wantChecks, snapshot.viewer]);
  const envCount =
    checks.size === 0 ? null : [...checks.values()].filter((each) => each.blocksDeploy.length > 0).length;
  const hasApps = useMemo(() => [...graph.cards.values()].some((card) => appKindOf(card) !== null), [graph]);
  /** The highlighted Member, which the highlight pill names with the top-level Rooms it reaches. */
  const activeMember = who === null ? undefined : graph.members.get(who);
  // From the Member's own reach, not `highlight`: a search that takes over the highlight leaves the pill count alone.
  const whoRooms = useMemo(
    () => (activeMember ? reachedRooms(graph, memberReach(graph, activeMember.id, now)) : 0),
    [graph, activeMember, now],
  );

  const folder = openFolder === null ? undefined : graph.rooms.get(openFolder);
  const folderParent = folder ? boxes.find((box) => box.room.id === folder.parentRoomId) : undefined;
  const windowPlace = useMemo<WindowPlace | null>(
    () =>
      folder && folderParent
        ? (layout.windows[folder.id] ?? {
            // A new window floats over its parent room, a little below the room head.
            x: folderParent.x + PAD * 3,
            y: folderParent.y + HEAD + PAD * 4,
            ...DEFAULT_WINDOW,
          })
        : null,
    [folder, folderParent, layout.windows],
  );
  const folderCols = windowPlace?.cols ?? null;
  const folderPack = useMemo(
    () => (folder && folderCols !== null ? packRoomSlots(graph, folder, layout.slots, folderCols) : null),
    [graph, folder, layout.slots, folderCols],
  );

  const anchors = useMemo(
    () =>
      edgeAnchors(
        boxes,
        folder && windowPlace && folderPack
          ? { roomId: folder.id, place: windowPlace, items: folderPack.items }
          : null,
      ),
    [boxes, folder, windowPlace, folderPack],
  );

  const grids = useMemo(() => {
    const map = new Map<RoomId, DropGrid>(boxes.map((box) => [box.room.id, box]));
    if (folder && folderPack)
      map.set(folder.id, { room: folder, cols: folderPack.cols, items: folderPack.items });
    return map;
  }, [boxes, folder, folderPack]);
  /** The grids of the last render, for a drop that lands after other drops changed its room (`rebaseSlot`). */
  const gridsRef = useRef(grids);
  useLayoutEffect(() => {
    gridsRef.current = grids;
  }, [grids]);

  const matrixValid =
    matrix !== null &&
    (matrix.targetKind === "room" ? graph.rooms.has(matrix.targetId) : graph.cards.has(matrix.targetId));
  const matrixKey = matrix !== null && matrixValid ? targetKey(matrix) : null;
  /** The Room box (or Folder window) that holds the matrix target, for its place on the canvas. */
  const matrixHome: RoomId | undefined =
    matrix === null
      ? undefined
      : matrix.targetKind === "room"
        ? matrix.targetId
        : graph.cards.get(matrix.targetId)?.roomId;
  const matrixAnchor = useMemo<Point | null>(() => {
    if (matrixHome === undefined) return null;
    const box = boxes.find((each) => each.room.id === matrixHome);
    if (box) return { x: box.x + box.width, y: box.y - HEAD };
    // A Folder: its open window, else its parent Room.
    if (windowPlace && folder?.id === matrixHome)
      return { x: windowPlace.x + PAD * 2 + gridWidth(windowPlace.cols), y: windowPlace.y };
    const parent = boxes.find((each) => each.room.id === graph.rooms.get(matrixHome)?.parentRoomId);
    return parent ? { x: parent.x + parent.width, y: parent.y - HEAD } : { x: 0, y: 0 };
  }, [matrixHome, boxes, graph, windowPlace, folder]);

  // --- view ------------------------------------------------------------------------------------------------

  const measureViewport = useCallback((): CachedRect | null => {
    const element = viewport.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    const measured: CachedRect = {
      left: rect.left,
      top: rect.top,
      width: rect.width || element.clientWidth,
      height: rect.height || element.clientHeight,
    };
    viewportRectRef.current = measured.width > 0 && measured.height > 0 ? measured : null;
    return measured;
  }, []);

  /** Cached viewport box: avoids forced synchronous layouts on every wheel, pan and pointermove event. */
  const getViewportRect = useCallback((): CachedRect | null => {
    const cached = viewportRectRef.current;
    if (cached !== null) return cached;
    return measureViewport();
  }, [measureViewport]);

  const promoteWorld = useCallback((ms: number) => {
    worldRef.current?.classList.add("promoted");
    if (promoteTimer.current !== null) clearTimeout(promoteTimer.current);
    promoteTimer.current = setTimeout(() => {
      promoteTimer.current = null;
      worldRef.current?.classList.remove("promoted");
    }, ms);
  }, []);

  const syncMatrixDom = useCallback(
    (next: View) => {
      const el = matrixElRef.current;
      if (!el) return;
      const anchor = matrixAnchorRef.current;
      const rect = getViewportRect();
      if (phoneRef.current || anchor === null || !rect) {
        el.style.left = "";
        el.style.top = "";
        el.style.maxHeight = "";
        return;
      }
      const left = Math.max(8, Math.min(rect.width - MATRIX_W - 8, next.x + anchor.x * next.s + 10));
      const top = Math.max(8, Math.min(Math.max(8, rect.height - 720), next.y + anchor.y * next.s));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      el.style.maxHeight = `${rect.height - top - 8}px`;
    },
    [getViewportRect],
  );

  const bindMatrix = useCallback(
    (element: HTMLDivElement | null) => {
      matrixElRef.current = element;
      if (element) syncMatrixDom(viewRef.current);
    },
    [syncMatrixDom],
  );

  /** The zoom below which names are lines now. */
  const overviewZoom = useCallback(() => {
    const [below, box, rect] = [overviewBelowRef.current, jumpBoxRef.current, viewportRectRef.current];
    return phoneRef.current && box && rect
      ? phoneOverviewBelow(below, mobileSnapView(box, rect.width).s)
      : below;
  }, []);

  /**
   * Sizes the text, drops the parts of the tiles and turns names into lines for the zoom (lod.ts). This restyles every
   * tile, so a wheel or pinch zoom does it once, when it ends and the map repaints sharp anyway.
   */
  const syncLod = useCallback(() => {
    const step = lodStep(viewRef.current.s);
    const below = overviewZoom();
    const overview = viewRef.current.s < below;
    const key = `${step} ${overview && below}`;
    if (key === lodRef.current || !viewport.current || !worldRef.current) return;
    lodRef.current = key;
    viewport.current.dataset.lod = lodWords(step);
    viewport.current.toggleAttribute("data-overview", overview);
    // A line needs no room of its own, so in Overview mode a tile keeps the layout of the threshold and only scales.
    const tileStep = overview ? Math.min(step, lodStep(below)) : step;
    viewport.current.dataset.tileLod = lodWords(tileStep);
    worldRef.current.style.setProperty("--tile-text", lodText(tileStep));
    worldRef.current.style.setProperty("--text-min", lodText(step));
  }, [overviewZoom]);

  const syncViewDom = useCallback(
    (next: View) => {
      if (worldRef.current) {
        // Whole CSS px translation avoids Chrome repainting every Room when live iframes sit inside `.world`.
        worldRef.current.style.transform = `translate(${Math.round(next.x)}px, ${Math.round(next.y)}px) scale(${next.s})`;
      }
      const pct = Math.round(next.s * 100);
      if (zoomRef.current && lastZoomPctRef.current !== pct) {
        lastZoomPctRef.current = pct;
        zoomRef.current.textContent = `${pct}%`;
      }
      if (wheelTimer.current === null && dragRef.current?.kind !== "pinch") syncLod();
      if (viewport.current) {
        if (snapRoomsRef.current) {
          const step = snapGridStep(next.s);
          const pos = (origin: number) => (((Math.round(origin) - step / 2) % step) + step) % step;
          // Write non-inherited background properties directly so pan/zoom never invalidates `.world` subtree styles.
          // Glides snap the grid immediately to the destination view to avoid per-frame background-size repaints.
          viewport.current.style.backgroundSize = `${step}px ${step}px`;
          viewport.current.style.backgroundPosition = `${pos(next.x)}px ${pos(next.y)}px`;
        } else if (viewport.current.style.backgroundSize !== "") {
          viewport.current.style.backgroundSize = "";
          viewport.current.style.backgroundPosition = "";
        }
      }
      // Live previews never mount in Overview mode.
      const liveAbove = Math.max(liveAboveRef.current, overviewZoom());
      const live = resolveLiveZoom(next.s, liveAbove, liveZoomRef.current);
      if (live !== liveZoomRef.current) {
        liveZoomRef.current = live;
        setLiveZoom(live);
      }
      syncMatrixDom(next);
    },
    [syncMatrixDom, syncLod, overviewZoom],
  );

  const applyView = useCallback(
    (next: View) => {
      viewRef.current = next;
      syncViewDom(next);
    },
    [syncViewDom],
  );

  /** The first view, once the map has a size and a Room: where the viewer left it, else that of a first visit. */
  const openView = useCallback(() => {
    const rect = measureViewport();
    const rooms = boxesRef.current;
    if (fitted.current || rooms.length === 0 || !rect || rect.width <= 0 || rect.height <= 0) return;
    fitted.current = true;
    const restored = restoredView(left.view, rooms, rect);
    applyView(restored ?? firstView(rooms, rect, phoneRef.current));
    if (restored) setJump(rooms.findIndex((box) => box.room.id === left.view?.room));
  }, [measureViewport, applyView, left]);

  const savePlace = useEffectEvent(() => {
    const rect = viewportRectRef.current;
    if (!fitted.current || !rect) return;
    saveMapPlace(viewRef.current, boxesRef.current, rect, { folder: openFolder, matrix });
  });
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") savePlace();
    };
    const onLeave = () => savePlace();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onLeave);
    return () => {
      savePlace();
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onLeave);
    };
  }, []);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const update = () => {
      measureViewport();
      openView();
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(element);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [measureViewport, openView]);

  const stopMotion = useCallback(() => {
    if (coastFrame.current !== null) cancelAnimationFrame(coastFrame.current);
    coastFrame.current = null;
    if (glideTimer.current !== null) clearTimeout(glideTimer.current);
    glideTimer.current = null;
    if (wheelTimer.current !== null) clearTimeout(wheelTimer.current);
    wheelTimer.current = null;
    if (promoteTimer.current !== null) clearTimeout(promoteTimer.current);
    promoteTimer.current = null;
    worldRef.current?.classList.remove("glide", "promoted");
    viewport.current?.classList.remove("pan-active", "wheeling");
    syncLod();
  }, [syncLod]);
  useEffect(() => stopMotion, [stopMotion]);
  /** A jump: the world moves to `next` in one transition. */
  const glideTo = (next: View) => {
    stopMotion();
    worldRef.current?.classList.add("glide");
    applyView(next);
    glideTimer.current = setTimeout(() => {
      glideTimer.current = null;
      worldRef.current?.classList.remove("glide");
      retiltIcons();
    }, GLIDE_MS);
  };
  /** A pan keeps part of the rooms on screen. */
  const bounded = (next: View) => {
    const rect = getViewportRect();
    return rect ? clampView(next, boxes, rect.width, rect.height) : next;
  };

  const fit = () => {
    const rect = measureViewport();
    if (rect) glideTo(fitView(boxes, rect.width, rect.height));
  };
  /** Lays every Room out for the largest Fit on this screen, also those that somebody placed, and shows the result. */
  const arrange = () => {
    const rect = measureViewport();
    if (!rect) return;
    const { rooms, windows } = arrangeRooms(graph, layout, rect);
    onLayout((current) => ({ ...current, rooms, windows }));
    glideTo(fitView(layoutRoomsFrom(graph, rooms, layout.slots), rect.width, rect.height));
    onArranged?.({ before: layout, rooms });
  };
  /** Shows one room: on a phone at full width with its title at the top, on a desktop whole. */
  const focusRoom = (box: RoomBox) => {
    const rect = measureViewport();
    if (!rect) return;
    glideTo(phone ? mobileSnapView(box, rect.width, VIEW_TOP) : fitView([box], rect.width, rect.height, 56));
    const index = boxes.findIndex((each) => each.room.id === box.room.id);
    if (index !== -1) setJump(index);
  };
  const zoomBy = (factor: number) => {
    const rect = measureViewport();
    if (rect) glideTo(zoomAt(viewRef.current, factor, rect.width / 2, rect.height / 2));
  };

  const jumpBox = boxes[Math.min(jump, boxes.length - 1)];
  useLayoutEffect(() => {
    boxesRef.current = boxes;
    jumpBoxRef.current = jumpBox;
    phoneRef.current = phone;
    matrixAnchorRef.current = matrixAnchor;
    snapRoomsRef.current = uiPrefs.snapRoomsToGrid;
    liveAboveRef.current = uiPrefs.livePreviewsAbove;
    overviewBelowRef.current = uiPrefs.overviewBelow;
    if (!fitted.current) openView();
    syncViewDom(viewRef.current);
  }, [
    boxes,
    jumpBox,
    phone,
    matrixAnchor,
    matrixKey,
    uiPrefs.livePreviewsAbove,
    uiPrefs.overviewBelow,
    uiPrefs.snapRoomsToGrid,
    openView,
    syncViewDom,
  ]);

  const step = (delta: number) => {
    const box = boxes[(Math.min(jump, boxes.length - 1) + delta + boxes.length) % boxes.length];
    if (box) focusRoom(box);
  };

  /** Touch momentum: after a flick the pan coasts on and slows to a stop. A finite run, never a loop. */
  const coast = () => {
    let { x: vx, y: vy } = velocity.current;
    if (Math.hypot(vx, vy) < COAST_START || window.matchMedia(REDUCED_MOTION).matches) {
      promoteWorld(PAN_LAYER_MS);
      scheduleRetilt();
      return;
    }
    viewport.current?.classList.add("pan-active");
    worldRef.current?.classList.add("promoted");
    let last = performance.now();
    const frame = (time: number) => {
      const dt = Math.min(48, time - last);
      last = time;
      const current = viewRef.current;
      applyView(bounded({ ...current, x: current.x + vx * dt, y: current.y + vy * dt }));
      const decay = COAST_DECAY ** (dt / 16);
      vx *= decay;
      vy *= decay;
      if (Math.hypot(vx, vy) < COAST_STOP) {
        coastFrame.current = null;
        viewport.current?.classList.remove("pan-active");
        promoteWorld(PAN_LAYER_MS);
        scheduleRetilt();
      } else {
        coastFrame.current = requestAnimationFrame(frame);
      }
    };
    coastFrame.current = requestAnimationFrame(frame);
  };

  // Icons tilt away from the page center when the layout settles; skip retilts while a drag is active (onUp schedules it).
  useEffect(() => {
    if (dragRef.current === null) retiltIcons();
  }, [boxes, openFolder, windowPlace]);

  /** The matrix room toggle: a Room tab or tier count opens the matrix of that Room, or closes it. */
  const matrixRoomId = matrix?.targetKind === "room" ? matrix.targetId : null;
  const toggleMatrix = (roomId: RoomId) => setMatrix(matrixRoomId === roomId ? null : roomTarget(roomId));

  // Two fingers on a trackpad pan; a pinch on it (a wheel with ctrlKey) zooms toward the pointer.
  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (
      !event.ctrlKey &&
      !event.metaKey &&
      event.target instanceof Element &&
      event.target.closest(".who-dock, .matrix") !== null
    )
      return;
    event.preventDefault();
    if (coastFrame.current !== null) {
      cancelAnimationFrame(coastFrame.current);
      coastFrame.current = null;
      viewport.current?.classList.remove("pan-active");
    }
    if (glideTimer.current !== null) {
      clearTimeout(glideTimer.current);
      glideTimer.current = null;
      worldRef.current?.classList.remove("glide");
    }
    const element = viewport.current;
    // Measure once at the start of a wheel burst so layout shifts (like the Pause banner) stay accurate with 0 per-frame layouts.
    const rect = wheelTimer.current === null ? measureViewport() : getViewportRect();
    if (!element || !rect) return;
    const zooming = event.ctrlKey || event.metaKey;
    const current = viewRef.current;
    if (wheelTimer.current !== null) clearTimeout(wheelTimer.current);
    wheelTimer.current = setTimeout(() => {
      wheelTimer.current = null;
      viewport.current?.classList.remove("wheeling");
      syncLod();
      retiltIcons();
    }, 140);
    applyView(
      zooming
        ? zoomAt(current, Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top)
        : { ...current, x: current.x - event.deltaX, y: current.y - event.deltaY },
    );
    element.classList.add("wheeling");
    promoteWorld(zooming ? ZOOM_LAYER_MS : PAN_LAYER_MS);
  });
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  // --- ops -------------------------------------------------------------------------------------------------
  const gateOpts = gateOptionsOf(snapshot);

  const land = (target: Target) => {
    const key = targetKey(target);
    setLanded(key);
    later(() => setLanded((current) => (current === key ? null : current)), LAND_MS);
  };
  const landRooms = (roomIds: readonly RoomId[]) => {
    const next: ReadonlySet<RoomId> = new Set(roomIds);
    setLandedRooms(next);
    later(() => setLandedRooms((current) => (current === next ? NO_ROOMS : current)), LAND_MS);
  };

  const roomName = (roomId: RoomId) => graph.rooms.get(roomId)?.name ?? roomId;
  const canSum = (from: RoomId, to: RoomId) =>
    from !== to && from !== PRIVATE_ROOM_ID && to !== PRIVATE_ROOM_ID;

  /**
   * Moves cards; a Folder that they leave empty goes, and its window closes. When the rule preview already says the
   * move needs a passkey, the store sends the first call through the passkey app, so it never shows `Moving…` first.
   */
  const moveAll = async (
    cards: readonly Card[],
    toRoomId: RoomId,
    intent?: string,
    options: Omit<MoveOptions, "intent"> = {},
  ) => {
    const { ok, dismantled } = await moveCards(store, graph, cards, toRoomId, { ...options, intent });
    if (dismantled.length > 0) setOpenFolder((id) => (id !== null && dismantled.includes(id) ? null : id));
    return ok;
  };

  /** ⌘+Drag creates an independent Room with the union of both Rooms' Wires. */
  const sum = (card: Card, to: RoomId) => {
    const now = Date.now();
    const input = {
      name: `${roomName(card.roomId)} + ${roomName(to)}`.slice(0, 80),
      parentRoomId: null,
      cards: movesOf([card]),
      wires: sumWires(graph, card.roomId, to, now),
      promoteWireIds: [],
    };
    return organize(store, input, { gate: organizeGate(graph, snapshot, input, now) });
  };

  /** Save the dropped slot and open the Folder only when the map shows the whole change. */
  const makeFolder = (cards: readonly Card[], intent: Extract<DropIntent, { kind: "folder-new" }>) => {
    const { col, row } = intent.slot;
    const slot = { col, row, w: 1, h: 1 } as const;
    const input = {
      name: "New folder",
      parentRoomId: intent.roomId,
      cards: movesOf([intent.target, ...cards]),
      wires: [],
      promoteWireIds: [],
    };
    return organize(store, input, {
      gate: organizeGate(graph, snapshot, input, Date.now()),
      slot,
      onCommit: (folderId) => {
        const slotKey = targetKey(roomTarget(folderId));
        onLayout((current) => ({ ...current, slots: { ...current.slots, [slotKey]: slot } }));
        setOpenFolder(folderId);
      },
    });
  };

  /** Says that the Room under a drop is gone: another tab deleted it while the drag ran. */
  const roomGone = (roomId: RoomId) => store.setNotice(`${roomName(roomId)} is gone, so nothing moved.`);

  /** Saves the room that a slot drop lands in. False when that Room is gone. */
  const commitSlot = (intent: SlotIntent): boolean => {
    const grid = grids.get(intent.roomId);
    if (!grid) {
      roomGone(intent.roomId);
      return false;
    }
    onLayout((current) => commitSlots(current, grid.items, intent));
    return true;
  };

  /**
   * Saves the room of a slot drop once its move landed, against the room as it shows then: other drops may have
   * changed it while the move waited for the Worker (`rebaseSlot`).
   */
  const landSlot = (intent: SlotIntent) => {
    const grid = gridsRef.current.get(intent.roomId);
    if (!grid) return;
    const landed = rebaseSlot(grid, intent);
    onLayout((current) => commitSlots(current, grid.items, landed));
  };

  const dropCard = (card: Card, intent: DropIntent, summing: boolean) => {
    land(cardTarget(card.id));
    if ("roomId" in intent && intent.roomId !== card.roomId) landRooms([intent.roomId]);
    switch (intent.kind) {
      case "slot": {
        // Sum leaves Room B as it is and makes Room C, so the drop slot in B must not save.
        if (summing && canSum(card.roomId, intent.roomId)) {
          if (!grids.has(intent.roomId)) {
            roomGone(intent.roomId);
            return;
          }
          void sum(card, intent.roomId);
          return;
        }
        if (!grids.has(intent.roomId)) {
          roomGone(intent.roomId);
          return;
        }
        if (intent.roomId === card.roomId) {
          commitSlot(intent);
          return;
        }
        // Save the destination slot as the move lands, in the same render as the snapshot, so the origin tile stays
        // put in flight and the card replaces its ghost in place. When the drop pushes an existing tile out of the
        // way, wait below the grid instead of covering that tile while in flight.
        void moveAll([card], intent.roomId, undefined, {
          click: true,
          slots: intent.pushed.size === 0 ? new Map([[card.id, intent.slot]]) : undefined,
          onLanded: () => landSlot(intent),
        });
        return;
      }
      case "folder-new":
        void makeFolder([card], intent);
        return;
      case "into-folder":
        if (card.roomId !== intent.folder.id)
          void moveAll([card], intent.folder.id, undefined, { click: true });
    }
  };

  /** The card tile of `card` on its grid now. */
  const rectOf = (card: Card) => {
    const item = grids
      .get(card.roomId)
      ?.items.find((each) => each.kind === "card" && each.card.id === card.id);
    return item?.rect;
  };
  const lifted = (card: Card): Lifted => ({ card, rect: rectOf(card) });

  /** A drop of a selection: the dragged card takes the drop, and the room saves with no two tiles on one cell. */
  const dropGroup = (card: Card, group: readonly Card[], intent: DropIntent) => {
    land(cardTarget(card.id));
    const all = [card, ...group];
    switch (intent.kind) {
      case "slot": {
        const grid = grids.get(intent.roomId);
        if (!grid) {
          roomGone(intent.roomId);
          return;
        }
        const leaving = all.filter((each) => each.roomId !== intent.roomId);
        const placed = lifted(card);
        const rest = group.map(lifted);
        if (leaving.length === 0) {
          onLayout((current) => commitGroupSlots(current, grid, intent, placed, rest));
          return;
        }
        landRooms([intent.roomId]);
        // Limit: only the lead card's ghost waits in its dropped slot (when free); the rest of the selection waits
        // below the grid. Revisit if group drops need every ghost in place.
        const carried = new Set(all.map((each) => targetKey(cardTarget(each.id))));
        void moveAll(leaving, intent.roomId, undefined, {
          click: true,
          slots:
            leaving.includes(card) && intent.pushed.size === 0
              ? new Map([[card.id, intent.slot]])
              : undefined,
          // Against the room as it shows when the moves land, not the room of the drop (`landSlot`).
          onLanded: () => {
            const landing = gridsRef.current.get(intent.roomId);
            if (!landing) return;
            const landed = rebaseSlot(landing, intent, carried);
            onLayout((current) => commitGroupSlots(current, landing, landed, placed, rest));
          },
        });
        return;
      }
      case "folder-new":
        void makeFolder(all, intent);
        return;
      case "into-folder":
        void moveAll(
          all.filter((each) => each.roomId !== intent.folder.id),
          intent.folder.id,
          undefined,
          { click: true },
        );
    }
  };

  /** A Folder drop: a new slot in its Room, or a slot in another top-level Room that it moves into. */
  const dropFolder = (folder: Room, intent: SlotIntent) => {
    land(roomTarget(folder.id));
    if (intent.roomId === folder.parentRoomId) {
      commitSlot(intent);
      return;
    }
    if (!grids.has(intent.roomId)) {
      roomGone(intent.roomId);
      return;
    }
    landRooms([intent.roomId]);
    // Like a card drop, the slot saves once `room.move` lands: a refused move, an Ask or a dismissed passkey leaves the
    // Folder in its Room and the target Room as it was.
    void store.runBatch(
      [{ name: "room.move", input: { roomId: folder.id, toParentRoomId: intent.roomId } }],
      {
        click: true,
        onCommit: ([moved]) => {
          if (moved?.ok === true) landSlot(intent);
        },
      },
    );
  };

  /** A drop of a Member from the Who panel: a full Wire for the Member, `everyone` too, never on the Private room. */
  const wireWho = (who: MemberId, value: string) => {
    const spot = parseDrop(value);
    const memberName = graph.members.get(who)?.name ?? who;
    const targetName = (target: Target) => {
      if (target.targetKind === "room") return graph.rooms.get(target.targetId)?.name ?? target.targetId;
      const card = graph.cards.get(target.targetId);
      return card ? cardFace(card).title : target.targetId;
    };
    const at = (target: Target, level: Level) =>
      void store.runCall(newWireCall(target, who, level), { click: true }).then((result) => {
        if (result.ok)
          store.setNotice(undoable(`${memberName} now has ${level} on ${targetName(target)}.`, [result]));
      });
    switch (spot.kind) {
      case "room":
        if (spot.roomId === PRIVATE_ROOM_ID)
          store.setNotice("The Private room holds no Wires. Drop on a card instead.");
        else at(roomTarget(spot.roomId), "view");
        return;
      case "card":
        at(cardTarget(spot.cardId), "view");
        return;
      case "tier":
        if (store.access) reviewDrop.current?.(spot.target, newWireCall(spot.target, who, spot.level));
        else at(spot.target, spot.level);
    }
  };

  // --- drag ------------------------------------------------------------------------------------------------

  const cancelLongPress = () => {
    if (longPress.current !== null) clearTimeout(longPress.current);
    longPress.current = null;
    touchHold.current?.tile.removeAttribute("data-armed");
    touchHold.current = null;
  };
  useEffect(() => cancelLongPress, []);

  /** Updates DOM positions and tilts for active drags directly via refs so pointer moves skip React renders. */
  const syncDragDom = useCallback((current: Drag | null) => {
    if (!current || !current.moved) return;
    // The frame loop moves the ghost; this places a ghost that just mounted, before its first paint.
    if (current.kind === "card" || current.kind === "folder") {
      liftRef.current?.flush();
      return;
    }
    if (current.kind === "room") {
      if (roomPillRef.current)
        roomPillRef.current.style.translate = `${current.pointer.x}px ${current.pointer.y}px`;
      return;
    }
    if (current.kind === "who") {
      if (whoGhostRef.current)
        whoGhostRef.current.style.translate = `${current.pointer.x}px ${current.pointer.y}px`;
      return;
    }
    if (current.kind === "marquee" && marqueeRef.current) {
      const left = Math.min(current.start.x, current.pointer.x) - current.frame.x;
      const top = Math.min(current.start.y, current.pointer.y) - current.frame.y;
      marqueeRef.current.style.transform = `translate(${left}px, ${top}px)`;
      marqueeRef.current.style.width = `${Math.abs(current.pointer.x - current.start.x)}px`;
      marqueeRef.current.style.height = `${Math.abs(current.pointer.y - current.start.y)}px`;
    }
  }, []);

  const clearRoomTilts = useCallback((current: Drag | null) => {
    if (current?.kind !== "room") return;
    roomElsRef.current.get(current.roomId)?.style.removeProperty("--tilt");
    for (const each of current.group) roomElsRef.current.get(each.roomId)?.style.removeProperty("--tilt");
  }, []);

  const dragHandlersRef = useRef({
    move: (_event: PointerEvent) => {},
    up: (_event: PointerEvent) => {},
    modifier: (_event: KeyboardEvent) => {},
    selectStart: (_event: Event) => {},
  });
  const stableDragListeners = useMemo(
    () => ({
      move: (event: PointerEvent) => dragHandlersRef.current.move(event),
      up: (event: PointerEvent) => dragHandlersRef.current.up(event),
      modifier: (event: KeyboardEvent) => dragHandlersRef.current.modifier(event),
      selectStart: (event: Event) => dragHandlersRef.current.selectStart(event),
    }),
    [],
  );

  const attachDragListeners = useCallback(() => {
    if (listenersActiveRef.current) return;
    listenersActiveRef.current = true;
    window.addEventListener("pointermove", stableDragListeners.move);
    window.addEventListener("pointerup", stableDragListeners.up);
    window.addEventListener("pointercancel", stableDragListeners.up);
    // Capture phase so Escape mid-drag cancels the drag before an OverlayPanel closes itself.
    window.addEventListener("keydown", stableDragListeners.modifier, true);
    window.addEventListener("keyup", stableDragListeners.modifier, true);
    window.addEventListener("selectstart", stableDragListeners.selectStart);
  }, [stableDragListeners]);

  const detachDragListeners = useCallback(() => {
    if (!listenersActiveRef.current) return;
    listenersActiveRef.current = false;
    window.removeEventListener("pointermove", stableDragListeners.move);
    window.removeEventListener("pointerup", stableDragListeners.up);
    window.removeEventListener("pointercancel", stableDragListeners.up);
    window.removeEventListener("keydown", stableDragListeners.modifier, true);
    window.removeEventListener("keyup", stableDragListeners.modifier, true);
    window.removeEventListener("selectstart", stableDragListeners.selectStart);
  }, [stableDragListeners]);

  /** Ends the drag with no drop: a Room or window that it moved or resized goes back to where it was. */
  const cancelDrag = useCallback(() => {
    cancelLongPress();
    detachDragListeners();
    viewport.current?.classList.remove("pan-active", "drag-active", "room-dragging");
    clearRoomTilts(dragRef.current);
    commitDragState(null);
    syncLod();
    undoDragLayout.current?.();
    undoDragLayout.current = null;
  }, [clearRoomTilts, commitDragState, detachDragListeners, syncLod]);

  /** Starts a drag in `dragRef` without forcing a React render on press; visual drag state commits only once moved. */
  const beginDrag = (next: Drag) => {
    measureViewport();
    undoDragLayout.current = null;
    dragRef.current = next;
    attachDragListeners();
  };

  const press = (event: ReactPointerEvent<HTMLElement>, kind: DragKind) => {
    if (event.button !== 0) return;
    // Keep pointerdown bubbling for Who rows so an open Menu's outside-click listener still closes it.
    if (kind.kind !== "who") event.stopPropagation();
    stopMotion();
    const start = { x: event.clientX, y: event.clientY };
    const touch = event.pointerType === "touch";
    beginDrag({ ...kind, start, pointer: start, moved: false, slop: touch ? TOUCH_SLOP : SLOP });
    cancelLongPress();
    if (!touch || (kind.kind !== "card" && kind.kind !== "folder")) return;
    // A finger on a tile pans the map until it holds still for `TOUCH_DRAG_HOLD_MS`: then the tile lifts for a drag,
    // and a release without a move selects the card (`onUp`). In selection mode a tile never lifts: a swipe pans.
    velocity.current = { x: 0, y: 0, at: event.timeStamp };
    const hold = { tile: event.currentTarget, armed: false };
    touchHold.current = hold;
    if (picking !== null) return;
    longPress.current = setTimeout(() => {
      longPress.current = null;
      if (touchHold.current !== hold || dragRef.current?.moved) return;
      touchHold.current = { ...hold, armed: true };
      hold.tile.setAttribute("data-armed", "");
      longPressAt.current = performance.now();
      navigator.vibrate?.(10);
    }, TOUCH_DRAG_HOLD_MS);
  };

  useImperativeHandle(ref, () => ({
    fit,
    arrange,
    focusRoom(roomId) {
      const room = graph.rooms.get(roomId);
      if (!room) return;
      const top = room.parentRoomId ?? room.id;
      const index = boxes.findIndex((box) => box.room.id === top);
      const box = boxes[index];
      if (!box) return;
      focusRoom(box);
      if (room.parentRoomId !== null) setOpenFolder(room.id);
    },
    highlight: (memberId) => setWho(memberId),
    setLens,
    startMemberDrag: (memberId, event) => {
      // Touch devices use the Who panel as a bottom sheet over the map, so skip drag-to-wire on touch.
      if (event.pointerType === "touch") return;
      const rect = event.currentTarget.getBoundingClientRect();
      const originRect =
        rect.width > 0 && rect.height > 0
          ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
          : null;
      press(event, { kind: "who", who: memberId, over: null, originRect });
    },
  }));

  /** The selection that tiles show: the marquee under way, the touch draft, or the selection. */
  const chosen: ReadonlySet<CardId> =
    drag?.kind === "marquee" && drag.moved ? drag.hits : (picking ?? selection);
  const chosenRooms: ReadonlySet<RoomId> =
    drag?.kind === "marquee" && drag.moved ? drag.rooms : selectedRooms;
  /** The top-level Room that holds `roomId`: itself, or the parent of a Folder. */
  const topRoomOf = (roomId: RoomId) => graph.rooms.get(roomId)?.parentRoomId ?? roomId;
  /** The cards outside `rooms`: a selected Room moves its cards whole, so they never also count as selected cards. */
  const outside = (cards: ReadonlySet<CardId>, rooms: ReadonlySet<RoomId>): ReadonlySet<CardId> => {
    if (rooms.size === 0) return cards;
    return new Set(
      [...cards].filter((id) => {
        const card = graph.cards.get(id);
        return card === undefined || !rooms.has(topRoomOf(card.roomId));
      }),
    );
  };
  const clearSelection = () => {
    if (selection.size > 0) onSelect(NO_CARDS);
    setSelectedRooms(NO_ROOMS);
  };
  const toggleRoom = (roomId: RoomId) => {
    const rooms = toggled(selectedRooms, roomId);
    setSelectedRooms(rooms);
    const cards = outside(selection, rooms);
    if (cards.size !== selection.size) onSelect(cards);
  };
  /** The other selected Rooms that move with `roomId`, when it is one of them. */
  const roomGroupOf = (roomId: RoomId) =>
    selectedRooms.has(roomId)
      ? boxes
          .filter((box) => box.room.id !== roomId && selectedRooms.has(box.room.id))
          .map((box) => ({ roomId: box.room.id, origin: { x: box.x, y: box.y } }))
      : [];
  /** The cards that move with `card`: the rest of the selection when `card` is in it. */
  const groupOf = (card: Card): Card[] =>
    chosen.has(card.id) && chosen.size > 1
      ? [...chosen].filter((id) => id !== card.id).flatMap((id) => graph.cards.get(id) ?? [])
      : [];
  /** A click on a card: toggle it in the touch draft, toggle it with a modifier, or select it alone and open it. */
  const clickCard = (card: Card, toggle: boolean) => {
    if (picking !== null) setPicking(toggled(picking, card.id));
    else if (toggle) {
      // A card picked inside a selected Room: the Room leaves the selection, so the card can count on its own.
      const top = topRoomOf(card.roomId);
      if (selectedRooms.has(top)) setSelectedRooms(toggled(selectedRooms, top));
      onSelect(toggled(selection, card.id));
    } else {
      setSelectedRooms(NO_ROOMS);
      onOpenCard(card.id);
    }
  };

  /** The card grids on the canvas, for the marquee hit test. */
  const placed = useMemo<PlacedGrid[]>(
    () => [
      ...boxes.map((box) => ({
        x: box.x + PAD,
        y: box.y + HEAD + PAD,
        items: box.items,
        roomId: box.room.id,
      })),
      ...(windowPlace && folderPack && folderParent
        ? [
            {
              x: windowPlace.x + PAD,
              y: windowPlace.y + winHeadHeight(windowPlace.cols) + PAD,
              items: folderPack.items,
              roomId: folderParent.room.id,
              onTop: true,
            },
          ]
        : []),
    ],
    [boxes, windowPlace, folderPack, folderParent],
  );
  /** The open Folder window on the canvas, in world units. `rows`: the rows that a drop preview grows it to. */
  const folderWindowRect = (rows = 0): WorldRect | null => {
    if (!folder || !windowPlace || !folderPack) return null;
    const height =
      winHeadHeight(windowPlace.cols) +
      PAD * 2 +
      gridHeight(Math.max(folderPack.rows, windowPlace.rows, rows));
    return {
      left: windowPlace.x,
      top: windowPlace.y,
      right: windowPlace.x + PAD * 2 + gridWidth(windowPlace.cols),
      bottom: windowPlace.y + height,
    };
  };
  const toWorld = (point: Point, rect: CachedRect) => ({
    x: (point.x - rect.left - viewRef.current.x) / viewRef.current.s,
    y: (point.y - rect.top - viewRef.current.y) / viewRef.current.s,
  });
  /** The Rooms and cards that a marquee selects. A card in a selected Room stays out: the Room moves it whole. */
  const marqueeHits = (current: Extract<Drag, { kind: "marquee" }>, pointer: Point) => {
    const rect = getViewportRect();
    if (!rect) return { hits: current.base, rooms: current.baseRooms };
    const a = toWorld(current.start, rect);
    const b = toWorld(pointer, rect);
    const box = {
      left: Math.min(a.x, b.x),
      top: Math.min(a.y, b.y),
      right: Math.max(a.x, b.x),
      bottom: Math.max(a.y, b.y),
    };
    // The open Folder window hides what lies under it, so a marquee never selects a card out of sight.
    const cover = folderWindowRect();
    const roomHits = roomsInRect(boxes, box, cover);
    const rooms = current.additive
      ? roomHits.reduce<ReadonlySet<RoomId>>(toggled, current.baseRooms)
      : new Set(roomHits);
    const cardHits = cardsInRect(
      placed.filter((grid) => !rooms.has(grid.roomId)),
      box,
      cover,
    );
    const cards = current.additive
      ? cardHits.reduce<ReadonlySet<CardId>>(toggled, current.base)
      : new Set(cardHits);
    return { hits: outside(cards, rooms), rooms };
  };

  /** Two fingers: the map zooms by their spread around their midpoint and pans with the midpoint. */
  const startPinch = () => {
    const [a, b] = [...touches.current.values()];
    const rect = measureViewport();
    if (!a || !b || !rect) return;
    cancelLongPress();
    stopMotion();
    undoDragLayout.current = null;
    clearRoomTilts(dragRef.current);
    viewport.current?.classList.remove("drag-active", "room-dragging");
    commitDragState(null);
    syncDragDom(null);
    const mid = { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
    const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    viewport.current?.classList.add("pan-active");
    worldRef.current?.classList.add("promoted");
    dragRef.current = {
      kind: "pinch",
      origin: viewRef.current,
      dist,
      mid,
      start: a,
      pointer: a,
      moved: true,
      slop: TOUCH_SLOP,
    };
    attachDragListeners();
  };
  const pinchTo = (current: Extract<Drag, { kind: "pinch" }>) => {
    const [a, b] = [...touches.current.values()];
    const rect = getViewportRect();
    if (!a || !b || !rect) return;
    viewport.current?.classList.add("pan-active");
    const { origin } = current;
    const mid = { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
    const s = clampZoom((origin.s * Math.hypot(a.x - b.x, a.y - b.y)) / current.dist);
    const wx = (current.mid.x - origin.x) / origin.s;
    const wy = (current.mid.y - origin.y) / origin.s;
    applyView({ s, x: mid.x - wx * s, y: mid.y - wy * s });
  };

  /** The slot that a moved card or Folder would land in now. */
  const dropSlot: SlotIntent | null =
    (drag?.kind === "card" || drag?.kind === "folder") && drag.moved && drag.intent?.kind === "slot"
      ? drag.intent
      : null;
  /** The slot preview of the active drop or tile resize, computed once per intent change (not per Room). */
  const activePreview = useMemo<{ readonly roomId: RoomId; readonly preview: RoomPreview } | null>(() => {
    if (dropSlot !== null) {
      const grid = grids.get(dropSlot.roomId);
      if (!grid) return null;
      let ghosts: readonly { readonly rect: GridRect; readonly label: string | null }[];
      if (drag?.kind === "card" && drag.group.length > 0) {
        const lead = drag.card;
        const group = drag.group;
        const titles = new Map(
          [lead, ...group].map((card) => [targetKey(cardTarget(card.id)), cardFace(card).title]),
        );
        const rectFor = (card: Card) => {
          const item = grids
            .get(card.roomId)
            ?.items.find((each) => each.kind === "card" && each.card.id === card.id);
          return { card, rect: item?.rect };
        };
        const { moving } = planGroupSlots(layout, grid, dropSlot, rectFor(lead), group.map(rectFor));
        ghosts = moving.map((rect) => ({ rect, label: titles.get(rect.id) ?? null }));
      } else {
        ghosts = [{ rect: dropSlot.slot, label: null }];
      }
      const rects = ghosts.map((ghost) => ghost.rect);
      return {
        roomId: dropSlot.roomId,
        preview: {
          pushed: dropSlot.pushed,
          ghosts,
          edge: dropSlot.edge,
          rows: previewRows(grid.items, dropSlot.pushed, rects),
        },
      };
    }
    if (drag?.kind === "tile-size" && drag.preview) {
      const grid = grids.get(drag.roomId);
      if (!grid) return null;
      const { slot, pushed } = drag.preview;
      return {
        roomId: drag.roomId,
        preview: { pushed, ghosts: [], edge: null, rows: previewRows(grid.items, pushed, [slot]) },
      };
    }
    return null;
  }, [dropSlot, drag, grids, layout]);

  /**
   * Pure geometry hit test against the open Folder window (on top) and top-level Rooms, using the cached viewport rect.
   * Falls back to DOM hit tests only when the viewport has no layout box (happy-dom unit tests mocking `elementsFromPoint`).
   */
  const hitRoomAt = (
    point: Point,
    topOnly: boolean,
    except: RoomId | null = null,
  ): { readonly roomId: RoomId; readonly lx: number; readonly ly: number } | null => {
    const rect = viewportRectRef.current;
    if (rect !== null && rect.width > 0 && rect.height > 0) {
      const world = toWorld(point, rect);
      const win =
        topOnly || !folder || folder.id === except
          ? null
          : folderWindowRect(activePreview?.roomId === folder.id ? activePreview.preview.rows : 0);
      if (
        folder &&
        win &&
        world.x >= win.left &&
        world.x <= win.right &&
        world.y >= win.top &&
        world.y <= win.bottom
      ) {
        return {
          roomId: folder.id,
          lx: world.x - (win.left + PAD),
          ly: world.y - (win.top + winHeadHeight(windowPlace!.cols) + PAD),
        };
      }
      for (const box of boxes) {
        if (box.room.id === except) continue;
        const boxPreviewRows = activePreview?.roomId === box.room.id ? activePreview.preview.rows : 0;
        const boxHeight = boxPreviewRows > box.rows ? roomHeight(boxPreviewRows) : box.height;
        if (
          world.x >= box.x &&
          world.x <= box.x + box.width &&
          world.y >= box.y - HEAD &&
          world.y <= box.y + boxHeight
        ) {
          return {
            roomId: box.room.id,
            lx: world.x - (box.x + PAD),
            ly: world.y - (box.y + HEAD + PAD),
          };
        }
      }
      return null;
    }
    const roomId = topOnly ? topRoomAt(point, except) : roomAt(point);
    if (roomId === null) return null;
    const at = gridPoint(roomId, point);
    return at === null ? null : { roomId, lx: at.lx, ly: at.ly };
  };

  /** The top-level Room under the pointer, also below an open Folder window: a Folder lands only there. */
  const topRoomAt = (point: Point, except: RoomId | null = null): RoomId | null => {
    const rect = viewportRectRef.current;
    if (rect !== null && rect.width > 0 && rect.height > 0) {
      return hitRoomAt(point, true, except)?.roomId ?? null;
    }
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
    return { lx: (point.x - rect.left) / viewRef.current.s, ly: (point.y - rect.top) / viewRef.current.s };
  };

  const onMove = useEffectEvent((event: PointerEvent) => {
    const pointer = { x: event.clientX, y: event.clientY };
    if (touches.current.has(event.pointerId)) touches.current.set(event.pointerId, pointer);
    let current = dragRef.current;
    if (!current) return;
    // A mouse button released outside the window drops `pointerup`; cancel cleanly on the next move.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      cancelDrag();
      return;
    }
    if (current.kind === "pinch") {
      pinchTo(current);
      return;
    }
    const sx = pointer.x - current.start.x;
    const sy = pointer.y - current.start.y;
    const inWhoOrigin =
      current.kind === "who" &&
      current.originRect !== null &&
      pointer.x >= current.originRect.left &&
      pointer.x <= current.originRect.right &&
      pointer.y >= current.originRect.top &&
      pointer.y <= current.originRect.bottom;
    if (!current.moved && (Math.hypot(sx, sy) < current.slop || inWhoOrigin)) return;
    const firstMove = !current.moved;
    const hold = touchHold.current;
    cancelLongPress();
    // A finger that leaves a tile before it lifts pans the map from where it pressed.
    if (firstMove && hold && !hold.armed && (current.kind === "card" || current.kind === "folder")) {
      const { start, slop } = current;
      current = {
        kind: "pan",
        origin: viewRef.current,
        touch: true,
        start,
        pointer: start,
        moved: false,
        slop,
      };
      dragRef.current = current;
    }
    const dx = sx / viewRef.current.s;
    const dy = sy / viewRef.current.s;
    const moved = { pointer, moved: true } as const;
    if (
      firstMove &&
      (current.kind === "room" ||
        current.kind === "room-size" ||
        current.kind === "window" ||
        current.kind === "window-size")
    ) {
      // Before the first change of the layout, so a cancel puts the Rooms and windows back as they were.
      const { rooms, windows } = layout;
      undoDragLayout.current = () => onLayout((currentLayout) => ({ ...currentLayout, rooms, windows }));
    }
    // The first move of a room freezes every room in place, so the automatic flow cannot reshuffle them.
    if (firstMove && (current.kind === "room" || current.kind === "room-size"))
      onLayout((currentLayout) => freezeRooms(currentLayout, boxes));
    if (firstMove && current.kind !== "pan") {
      viewport.current?.classList.add("drag-active");
      if (current.kind === "room" || current.kind === "window")
        viewport.current?.classList.add("room-dragging");
    }
    switch (current.kind) {
      case "pan": {
        const dt = event.timeStamp - velocity.current.at;
        if (dt > 0) {
          // A smoothed speed: the last moves count most, and a pause resets it.
          const k = dt > 100 ? 1 : 0.35;
          velocity.current = {
            x: velocity.current.x * (1 - k) + ((pointer.x - current.pointer.x) / dt) * k,
            y: velocity.current.y * (1 - k) + ((pointer.y - current.pointer.y) / dt) * k,
            at: event.timeStamp,
          };
        }
        viewport.current?.classList.add("pan-active");
        worldRef.current?.classList.add("promoted");
        applyView(bounded({ ...current.origin, x: current.origin.x + sx, y: current.origin.y + sy }));
        dragRef.current = { ...current, ...moved };
        return;
      }
      case "marquee": {
        const { hits, rooms } = marqueeHits(current, pointer);
        const next: Drag = { ...current, ...moved, hits, rooms };
        dragRef.current = next;
        syncDragDom(next);
        if (firstMove || !sameSet(current.hits, hits) || !sameSet(current.rooms, rooms))
          commitDragState(next);
        return;
      }
      case "room": {
        // A group of selected Rooms moves as one and never nests, so no Room lands inside another by accident.
        const solo = current.group.length === 0;
        const nest = solo && (event.metaKey || event.ctrlKey);
        const over = nest ? topRoomAt(pointer, current.roomId) : null;
        const next: Drag = { ...current, ...moved, nest, over };
        dragRef.current = next;
        syncDragDom(next);
        const aim = { ...pointer, scale: 1 };
        if (firstMove) roomTiltRef.current?.start(null, aim);
        else roomTiltRef.current?.aim(aim);
        if (firstMove || current.nest !== nest || current.over !== over) commitDragState(next);
        const all = [{ roomId: current.roomId, origin: current.origin }, ...current.group];
        const positions = new Map<RoomId, Point>();
        if (uiPrefs.snapRoomsToGrid) {
          const movingIds = new Set(all.map((each) => each.roomId));
          const boxById = new Map(boxes.map((box) => [box.room.id, box]));
          const obstacles: SnapObstacle[] = boxes
            .filter((box) => !movingIds.has(box.room.id))
            .map(({ x, y, width, height }) => ({ snapped: { x, y, width, height } }));
          const ordered = [...all].sort((a, b) => a.origin.y - b.origin.y || a.origin.x - b.origin.x);
          for (const { roomId, origin } of ordered) {
            const raw = { x: origin.x + dx, y: origin.y + dy };
            const box = boxById.get(roomId);
            const pos = box
              ? snapRoomPosition(raw, box, obstacles)
              : { x: snapRoomCoord(raw.x), y: snapRoomCoord(raw.y) };
            positions.set(roomId, pos);
            if (box)
              obstacles.push({
                snapped: { x: pos.x, y: pos.y, width: box.width, height: box.height },
                raw: { x: raw.x, y: raw.y, width: box.width, height: box.height },
              });
          }
        } else {
          for (const { roomId, origin } of all) positions.set(roomId, { x: origin.x + dx, y: origin.y + dy });
        }
        onLayout((currentLayout) => {
          let changed = false;
          const rooms = { ...currentLayout.rooms };
          for (const [roomId, pos] of positions) {
            const prev = rooms[roomId];
            if (prev !== undefined && prev.x === pos.x && prev.y === pos.y) continue;
            rooms[roomId] = { cols: prev?.cols ?? MIN_COLS, x: pos.x, y: pos.y };
            changed = true;
          }
          return changed ? { ...currentLayout, rooms } : currentLayout;
        });
        return;
      }
      case "room-size": {
        const nextCols = clampInt(current.cols + dx / STEP_X, MIN_COLS, MAX_COLS);
        const next: Drag = { ...current, ...moved };
        dragRef.current = next;
        if (firstMove) commitDragState(next);
        onLayout((currentLayout) => {
          const place = currentLayout.rooms[current.roomId];
          if (!place || place.cols === nextCols) return currentLayout;
          return {
            ...currentLayout,
            rooms: { ...currentLayout.rooms, [current.roomId]: { ...place, cols: nextCols } },
          };
        });
        return;
      }
      case "window":
      case "window-size": {
        const { origin } = current;
        const nextPlace =
          current.kind === "window"
            ? {
                ...origin,
                x: uiPrefs.snapRoomsToGrid ? snapRoomCoord(origin.x + dx) : origin.x + dx,
                y: uiPrefs.snapRoomsToGrid ? snapRoomCoord(origin.y + dy) : origin.y + dy,
              }
            : {
                ...origin,
                cols: clampInt(origin.cols + dx / STEP_X, 1, MAX_WINDOW),
                rows: clampInt(origin.rows + dy / STEP_Y, 1, MAX_WINDOW),
              };
        const nextDrag: Drag = { ...current, ...moved };
        dragRef.current = nextDrag;
        if (firstMove) commitDragState(nextDrag);
        onLayout((currentLayout) => {
          const prev = currentLayout.windows[current.roomId];
          if (
            prev !== undefined &&
            prev.x === nextPlace.x &&
            prev.y === nextPlace.y &&
            prev.cols === nextPlace.cols &&
            prev.rows === nextPlace.rows
          )
            return currentLayout;
          return { ...currentLayout, windows: { ...currentLayout.windows, [current.roomId]: nextPlace } };
        });
        return;
      }
      case "tile-size": {
        const grid = grids.get(current.roomId);
        if (!grid) return;
        const span = snapSpan(dx, dy, toSpan(current.rect.w, current.rect.h), grid.cols, current.tile);
        const push = computePushLayout(
          grid.items.map((item) => item.rect),
          grid.cols,
          { ...current.rect, ...span },
        );
        const next: Drag = { ...current, ...moved, preview: push };
        dragRef.current = next;
        if (firstMove || !sameSizePreview(current.preview, push)) commitDragState(next);
        return;
      }
      case "card": {
        const hit = hitRoomAt(pointer, false);
        const grid = hit === null ? undefined : grids.get(hit.roomId);
        const intent =
          grid && hit
            ? resolveCardDrop(grid, current.card, current.span, hit.lx, hit.ly, current.group)
            : null;
        const sum = event.metaKey || event.ctrlKey;
        const next: Drag = { ...current, ...moved, intent, sum };
        dragRef.current = next;
        if (firstMove) liftRef.current?.start(current.from, liftAim(pointer, current.span));
        else liftRef.current?.aim(liftAim(pointer, current.span));
        if (firstMove || current.sum !== sum || !sameIntent(current.intent, intent)) commitDragState(next);
        return;
      }
      case "folder": {
        const { room, rect } = current.folder;
        const hit = hitRoomAt(pointer, true);
        const grid = hit === null ? undefined : grids.get(hit.roomId);
        const key = targetKey(roomTarget(room.id));
        const intent =
          grid && hit ? resolveSlotDrop(grid, key, toSpan(rect.w, rect.h), hit.lx, hit.ly) : null;
        const next: Drag = { ...current, ...moved, intent };
        dragRef.current = next;
        const span = toSpan(rect.w, rect.h);
        if (firstMove) liftRef.current?.start(current.from, liftAim(pointer, span));
        else liftRef.current?.aim(liftAim(pointer, span));
        if (firstMove || !sameIntent(current.intent, intent)) commitDragState(next);
        return;
      }
      case "who": {
        // Returning onto the pressed row or onto an open overlay panel cancels the drop target.
        const top = document.elementsFromPoint(pointer.x, pointer.y)[0];
        const over =
          inWhoOrigin || top?.closest(".overlay")
            ? null
            : dropAt(pointer, (value) => !top?.closest(".matrix") || value.startsWith("tier|"));
        const next: Drag = { ...current, ...moved, over };
        dragRef.current = next;
        syncDragDom(next);
        if (firstMove || current.over !== over) commitDragState(next);
        return;
      }
    }
  });

  const onUp = useEffectEvent((event: PointerEvent) => {
    const cancelled = dragRef.current;
    // The browser took the pointer (a system gesture, a scroll): a drag drops nothing, and a press clicks nothing. A
    // pan or a pinch that already moves the map just ends where it is.
    if (
      event.type === "pointercancel" &&
      cancelled !== null &&
      !(cancelled.moved && (cancelled.kind === "pan" || cancelled.kind === "pinch"))
    ) {
      cancelDrag();
      return;
    }
    undoDragLayout.current = null;
    const armed = touchHold.current?.armed === true;
    cancelLongPress();
    detachDragListeners();
    viewport.current?.classList.remove("pan-active", "drag-active", "room-dragging");
    const current = dragRef.current;
    clearRoomTilts(current);
    commitDragState(null);
    if (!current) return;
    if (current.moved) nameClick.cancel();
    // A room drag or a toggle click ends on its tab, which then fires a click that must not toggle the Access Matrix.
    justDragged.current = current.kind === "room" && (current.moved || current.toggle);
    // A release outside the tab fires no click there, so the flag must not wait for one. The click of a release on
    // the tab comes in this same task, before the timer.
    if (justDragged.current)
      setTimeout(() => {
        justDragged.current = false;
      }, 0);
    if (!current.moved) {
      if (current.kind === "card") {
        // A finger that lifted the card and let go in place selects it: selection mode, where each tap toggles a card.
        if (armed) setPicking(new Set([current.card.id]));
        else if (picking !== null || current.toggle) clickCard(current.card, current.toggle);
        else nameClick.open(() => clickCard(current.card, false));
      }
      if (current.kind === "room" && current.toggle) toggleRoom(current.roomId);
      // A click on empty canvas clears the selection. The touch draft stays until Done or Cancel.
      if ((current.kind === "marquee" || current.kind === "pan") && event.button === 0 && picking === null)
        clearSelection();
      // A Folder that a finger lifted and let go in place stays closed.
      if (current.kind === "folder" && !armed) {
        const folderId = current.folder.room.id;
        nameClick.open(() => setOpenFolder((id) => (id === folderId ? null : folderId)));
      }
      return;
    }
    switch (current.kind) {
      case "pan":
        if (current.touch && event.timeStamp - velocity.current.at < COAST_RECENT_MS) coast();
        else {
          promoteWorld(PAN_LAYER_MS);
          scheduleRetilt();
        }
        return;
      case "pinch":
        syncLod();
        promoteWorld(ZOOM_LAYER_MS);
        scheduleRetilt();
        return;
      case "marquee":
        setSelectedRooms(current.rooms);
        onSelect(current.hits);
        return;
      case "card":
        if (current.intent === null) return;
        if (current.group.length > 0) dropGroup(current.card, current.group, current.intent);
        else dropCard(current.card, current.intent, current.sum);
        return;
      case "folder":
        if (current.intent) dropFolder(current.folder.room, current.intent);
        return;
      case "room": {
        const target = nestTarget(current);
        if (target !== null && nestRefusal(current.roomId, target) === null) {
          landRooms([target]);
          void store.runBatch(
            [{ name: "room.move", input: { roomId: current.roomId, toParentRoomId: target } }],
            {
              click: true,
            },
          );
        } else landRooms([current.roomId, ...current.group.map((each) => each.roomId)]);
        scheduleRetilt();
        return;
      }
      case "window":
        landRooms([current.roomId]);
        scheduleRetilt();
        return;
      case "room-size":
      case "window-size":
        scheduleRetilt();
        return;
      case "who":
        if (current.over) wireWho(current.who, current.over);
        return;
      case "tile-size": {
        const grid = grids.get(current.roomId);
        const preview = current.preview;
        if (grid && preview) onLayout((currentLayout) => commitSlots(currentLayout, grid.items, preview));
        return;
      }
      default:
        return;
    }
  });

  /** Escape cancels an active drag; ⌘ or Ctrl flips Sum (a card) or nest (a Room) mid-drag. */
  const onModifier = useEffectEvent((event: KeyboardEvent) => {
    const current = dragRef.current;
    if (!current || !current.moved) return;
    if (event.type === "keydown" && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelDrag();
      return;
    }
    if (event.key !== "Meta" && event.key !== "Control") return;
    const held = event.metaKey || event.ctrlKey;
    if (current.kind === "card" && current.sum !== held) commitDragState({ ...current, sum: held });
    if (current.kind === "room" && current.group.length === 0 && current.nest !== held) {
      const over = held ? topRoomAt(current.pointer, current.roomId) : null;
      commitDragState({ ...current, nest: held, over });
    }
  });

  useLayoutEffect(() => {
    dragHandlersRef.current = {
      move: onMove,
      up: onUp,
      modifier: onModifier,
      selectStart(event: Event) {
        if (dragRef.current !== null) event.preventDefault();
      },
    };
  });
  useLayoutEffect(() => {
    syncDragDom(dragRef.current);
  }, [drag, syncDragDom]);
  useEffect(() => detachDragListeners, [detachDragListeners]);

  // A click anywhere outside the open Folder window closes it. Capture phase: tiles and rooms stop propagation.
  // Panels, menus and the Access Matrix stay out, since they act on what the window holds.
  const onOutsideDown = useEffectEvent((event: PointerEvent) => {
    nameClick.down(event);
    const outside =
      openFolder !== null &&
      event.target instanceof Element &&
      event.target.closest(".window, [data-folder], dialog, [role='dialog'], [role='menu'], .matrix") ===
        null;
    outsidePress.current = outside ? { x: event.clientX, y: event.clientY } : null;
  });
  const onOutsideClick = useEffectEvent((event: MouseEvent) => {
    const start = outsidePress.current;
    outsidePress.current = null;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) < SLOP) setOpenFolder(null);
  });
  // A finger that lifts anywhere leaves the pinch count, also when no drag listens.
  const onFingerUp = (event: PointerEvent) => touches.current.delete(event.pointerId);
  useEffect(() => {
    window.addEventListener("pointerdown", onOutsideDown, true);
    window.addEventListener("click", onOutsideClick, true);
    window.addEventListener("pointerup", onFingerUp, true);
    window.addEventListener("pointercancel", onFingerUp, true);
    return () => {
      window.removeEventListener("pointerdown", onOutsideDown, true);
      window.removeEventListener("click", onOutsideClick, true);
      window.removeEventListener("pointerup", onFingerUp, true);
      window.removeEventListener("pointercancel", onFingerUp, true);
    };
  }, []);

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.type === "keydown") nameClick.cancel();
    if (event.code === "Space" && !takesSpace(event.target)) {
      event.preventDefault();
      setSpace(event.type === "keydown");
      return;
    }
    if (event.type !== "keydown" || renaming || moving !== null) return;
    const free =
      !event.defaultPrevented &&
      !(event.target instanceof Element && event.target.closest(KEEPS_KEYS) !== null) &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey;
    if (free) {
      // `1`–`4` pick a base lens; Shift+P and Shift+E switch the overlays.
      const index = event.shiftKey ? -1 : ["1", "2", "3", "4"].indexOf(event.key);
      const id = BASE_LENS_IDS[index];
      if (id !== undefined) {
        if (id !== lens.id) setLens(baseLens(id));
        return;
      }
      if (event.shiftKey && event.key.toLowerCase() === "p") {
        writeUiPrefs({ pendingOnMap: !pendingOnMap });
        return;
      }
      if (event.shiftKey && event.key.toLowerCase() === "e") {
        writeUiPrefs({ envAlerts: !envAlerts });
        return;
      }
    }
    if (event.key !== "Escape") return;
    if (matrix !== null) {
      if (matrixElRef.current?.getAttribute("aria-busy") !== "true") setMatrix(null);
    } else if (openFolder !== null) setOpenFolder(null);
    // Clearing a Who pick goes back to the lens before it, or to the Access overview when it was picked in Access.
    else if (who !== null) setWho(null);
    else if (picking !== null) setPicking(null);
    else if (selection.size > 0 || selectedRooms.size > 0) clearSelection();
    else if (free && lens.id !== "clean") setLens(escapeLens(lens));
  });
  useEffect(() => {
    const release = () => {
      nameClick.cancel();
      setSpace(false);
      if (dragRef.current !== null) cancelDrag();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("blur", release);
    };
  }, [cancelDrag]);

  // --- render ----------------------------------------------------------------------------------------------

  /** Rooms and Folders whose cards all share an active direct Wire, memoized per `(graph, now)` so drags do no scans. */
  const recommendedHoistCounts = useMemo(() => {
    const counts = new Map<RoomId, number>();
    for (const room of graph.rooms.values()) {
      const count = fullRoomHoists(graph, room.id, now).length;
      if (count > 0) counts.set(room.id, count);
    }
    return counts;
  }, [graph, now]);

  const previewIn = (roomId: RoomId): RoomPreview | null =>
    activePreview?.roomId === roomId ? activePreview.preview : null;
  const folderPreview = folder ? previewIn(folder.id) : null;

  /** Stable callbacks for memoized tile and drawer children; latest render closures stay in `tileActionsRef`. */
  const tileActionsRef = useRef({
    cardDown: (_card: Card, _rect: GridRect, _event: ReactPointerEvent<HTMLElement>) => {},
    tileResize: (
      _tile: TileKind,
      _roomId: RoomId,
      _rect: GridRect,
      _event: ReactPointerEvent<HTMLElement>,
    ) => {},
    folderDown: (_item: FolderItem, _event: ReactPointerEvent<HTMLElement>) => {},
    folderCardDown: (_card: Card, _event: ReactPointerEvent<HTMLElement>) => {},
  });
  useLayoutEffect(() => {
    tileActionsRef.current = {
      cardDown(card, rect, event) {
        const span = toSpan(rect.w, rect.h);
        press(event, {
          kind: "card",
          card,
          span,
          from: aimFromRect(event.currentTarget.getBoundingClientRect(), spanPx(span.w, CELL_W)),
          sum: false,
          intent: null,
          toggle: event.shiftKey || event.metaKey || event.ctrlKey,
          group: groupOf(card),
        });
      },
      tileResize(tile, roomId, rect, event) {
        press(event, { kind: "tile-size", tile, roomId, rect, preview: null });
      },
      folderDown(item, event) {
        const from = aimFromRect(event.currentTarget.getBoundingClientRect(), spanPx(item.rect.w, CELL_W));
        press(event, { kind: "folder", folder: item, from, intent: null });
      },
      folderCardDown(card, event) {
        const span = savedSpan(layout, card);
        tileActionsRef.current.cardDown(
          card,
          { id: targetKey(cardTarget(card.id)), col: 0, row: 0, w: span.w, h: span.h },
          event,
        );
      },
    };
  });
  const onCardPointerDown = useCallback(
    (card: Card, rect: GridRect, event: ReactPointerEvent<HTMLElement>) =>
      tileActionsRef.current.cardDown(card, rect, event),
    [],
  );
  const onCardResizeStart = useCallback(
    (roomId: RoomId, rect: GridRect, event: ReactPointerEvent<HTMLElement>) =>
      tileActionsRef.current.tileResize("card", roomId, rect, event),
    [],
  );
  const onFolderResizeStart = useCallback(
    (roomId: RoomId, rect: GridRect, event: ReactPointerEvent<HTMLElement>) =>
      tileActionsRef.current.tileResize("folder", roomId, rect, event),
    [],
  );
  /** A press on a card inside a Folder tile: a click opens the card, a drag carries it out like any card. */
  const onFolderCardPointerDown = useCallback(
    (card: Card, event: ReactPointerEvent<HTMLElement>) => tileActionsRef.current.folderCardDown(card, event),
    [],
  );
  const onCardMenu = useCallback((cardId: CardId, anchor: MenuAnchor) => setCardMenu({ cardId, anchor }), []);
  const onFolderPointerDown = useCallback(
    (item: FolderItem, event: ReactPointerEvent<HTMLElement>) =>
      tileActionsRef.current.folderDown(item, event),
    [],
  );
  const onFolderOpen = useCallback(
    (roomId: RoomId) => setOpenFolder((current) => (current === roomId ? null : roomId)),
    [],
  );
  const closeMatrix = useCallback(() => setMatrix(null), []);
  const focusRoomByIdRef = useRef((_roomId: RoomId) => {});
  const onOpenCardRef = useRef(onOpenCard);
  useLayoutEffect(() => {
    onOpenCardRef.current = onOpenCard;
    focusRoomByIdRef.current = (roomId: RoomId) => {
      const room = graph.rooms.get(roomId);
      if (!room) return;
      const top = room.parentRoomId ?? room.id;
      const box = boxes.find((each) => each.room.id === top);
      if (box) focusRoom(box);
      if (room.parentRoomId !== null) setOpenFolder(room.id);
    };
  });
  const matrixNav = useMemo(
    () => ({
      onOpenCard: (cardId: CardId) => onOpenCardRef.current(cardId),
      onFocusRoom: (roomId: RoomId) => focusRoomByIdRef.current(roomId),
      onHighlightMember: (memberId: MemberId) => setWho(memberId),
      ...(onInspectMember ? { onInspectMember } : {}),
    }),
    [onInspectMember],
  );

  const renderItem = (item: GridItem, roomId: RoomId, preview: RoomPreview | null) => {
    const pushedTo = preview?.pushed.get(item.rect.id);
    /** The footprint that a corner resize of this tile previews. */
    const sized =
      drag?.kind === "tile-size" && drag.rect.id === item.rect.id && drag.preview ? drag.preview.slot : null;
    if (item.kind === "folder") {
      return (
        <FolderTile
          key={item.rect.id}
          item={item}
          room={item.room}
          cards={item.cards}
          siteMeta={store.siteMeta}

          roomId={roomId}
          rect={sized ?? item.rect}
          pushedTo={sized ? undefined : pushedTo}
          dim={folderDim(item.room.id, item.cards)}
          reach={undefined}
          target={
            (drag?.kind === "card" &&
              drag.intent?.kind === "into-folder" &&
              drag.intent.folder.id === item.room.id) ||
            dropRoom === item.room.id
          }
          directWires={directWires(graph, roomTarget(item.room.id)).length}
          directPublic={directPublic.has(targetKey(roomTarget(item.room.id)))}
          open={openFolder === item.room.id}
          pendingMove={pendingFrom.get(item.rect.id)}
          pendingMark={marks.get(item.rect.id)}
          onOpenMove={showMove}
          lifted={drag?.kind === "folder" && drag.moved && drag.folder.room.id === item.room.id}
          landed={landed === item.rect.id}
          liftedCard={
            drag?.kind === "card" && drag.moved && drag.card.roomId === item.room.id ? drag.card.id : null
          }
          onPointerDown={onFolderPointerDown}
          onCardPointerDown={onFolderCardPointerDown}
          onResizeStart={onFolderResizeStart}
          onOpen={onFolderOpen}
        />
      );
    }
    const { card } = item;
    return (
      <RoomCard
        key={item.rect.id}
        card={card}
        roomId={roomId}
        rect={sized ?? item.rect}
        pushedTo={sized ? undefined : pushedTo}
        dim={tileOf(card.id)?.tone === "dim"}
        reach={tileOf(card.id)?.tier}
        lens={tileOf(card.id)}
        bloom={resolved.bloomedStores.has(card.id)}
        target={
          drag?.kind === "card" && drag.intent?.kind === "folder-new" && drag.intent.target.id === card.id
        }
        directWires={directWires(graph, cardTarget(card.id)).length}
        directPublic={directPublic.has(targetKey(cardTarget(card.id)))}
        lanPort={lanPorts.get(card.id)}
        lit={litCards.has(card.id)}
        bloomed={bloomed.has(card.id)}
        pendingMove={pendingFrom.get(item.rect.id)}
        pendingMark={marks.get(item.rect.id)}
        onOpenMove={showMove}
        selected={chosen.has(card.id)}
        lifted={
          drag?.kind === "card" &&
          drag.moved &&
          (drag.card.id === card.id || drag.group.some((each) => each.id === card.id))
        }
        landed={landed === item.rect.id}
        activity={activity.get(card.id)}
        health={healthOf(cardHealth, card.id)}
        alerts={alertsOf(snapshot.cardAlerts, card.id)}
        envBlocked={resolved.envTags.has(card.id)}
        onMenu={onCardMenu}
        display={displayOf(layout, card)}
        siteMeta={store.siteMeta}
        liveZoom={liveZoom && !props.passiveLink}
        onPointerDown={onCardPointerDown}
        onResizeStart={onCardResizeStart}
        onOpen={onOpenCard}
      />
    );
  };

  const slotGhost = (preview: RoomPreview | null) => {
    if (!preview) return null;
    const { edge } = preview;
    return (
      <>
        {preview.ghosts.map(({ rect, label }) => {
          const { x, y } = cellOrigin(rect);
          return (
            <div
              key={rect.id}
              className="slot-ghost"
              aria-hidden="true"
              style={{ left: x, top: y, width: spanPx(rect.w, CELL_W), height: spanPx(rect.h, CELL_H) }}
            >
              {label !== null && <span className="slot-ghost-label">{label}</span>}
            </div>
          );
        })}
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
    drag.group.length === 0 &&
    drag.sum &&
    drag.intent?.kind === "slot" &&
    drag.intent.roomId === roomId &&
    canSum(drag.card.roomId, roomId);

  const answerMove = async (move: PendingMove, input: AskAnswer) => {
    if (!askSource) return;
    store.setNotice(await answerMoveAsk(askSource, move, input));
    onAsksChanged?.();
  };
  const cancelMove = async (move: PendingMove) => {
    const result = await store.run("ask.cancel", { askId: move.ask.id });
    if (result.ok) store.setNotice(`Cancelled the move of ${subjectName(move.subject)}.`);
    onAsksChanged?.();
  };

  const currentName = (target: Target) => {
    if (target.targetKind === "card") {
      const card = graph.cards.get(target.targetId);
      return card && cardFace(card).title;
    }
    return graph.rooms.get(target.targetId)?.name;
  };
  const checkedRename = (target: Target, name: string): Call | null => {
    const call: Call =
      target.targetKind === "card"
        ? { name: "card.set_data", input: { cardId: target.targetId, name } }
        : { name: "room.rename", input: { roomId: target.targetId, name } };
    const gate = kernelGate(graph, snapshot.viewer, kernelCall(call), now, gateOpts);
    if (gate.kind !== "deny") return call;
    store.setNotice(gate.reason);
    return null;
  };
  const startRename = (target: Target, inline = false) => {
    if (target.targetKind === "room" && target.targetId === PRIVATE_ROOM_ID) return;
    const original = currentName(target);
    if (original === undefined || !checkedRename(target, original)) return;
    setRenaming({ target, original, value: original, inline });
  };
  const deleteRoom = async (room: Room) => {
    const deleted = await store.run("room.delete", { roomId: room.id });
    if (deleted.ok) store.setNotice(undoable(`Deleted ${room.name}.`, [deleted]));
  };
  /** `removed`: its app went just before, so nobody may think that nothing happened when the card stays. */
  const deleteCard = async (card: Card, removed = false) => {
    setDeleting(null);
    if (removed) props.onAppRemoved(card.id);
    const deleted = await store.run("card.delete", { cardId: card.id });
    const { title } = cardFace(card);
    if (deleted.ok)
      store.setNotice(
        undoable(
          removed
            ? `Removed the app and deleted ${title}. Undo brings back only the card.`
            : `Deleted ${title}.`,
          [deleted],
        ),
      );
    else if (removed)
      store.setNotice(`Removed the app of ${title}. The card is still there: ${resultNotice(deleted)}`);
  };

  const commitRename = () => {
    if (!renaming) return;
    const { target, original } = renaming;
    const name = renaming.value.trim();
    setRenaming(null);
    if (name === "" || name === original) return;
    if (currentName(target) !== original) {
      store.setNotice("The name changed or disappeared. Check the map and try again.");
      return;
    }
    const call = checkedRename(target, name);
    if (call) void store.runCall(call);
  };

  const dropTier = (target: Target): Level | null => {
    if (drag?.kind !== "who" || drag.over === null) return null;
    const spot = parseDrop(drag.over);
    return spot.kind === "tier" && targetKey(spot.target) === targetKey(target) ? spot.level : null;
  };

  const copy = (text: string) => {
    if (!navigator.clipboard) {
      store.setNotice("This browser gives no clipboard to the page.");
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => store.setNotice(`Copied ${text}.`),
      (error: unknown) => store.setNotice(`Could not copy ${text}: ${String(error)}`),
    );
  };
  /** A drag from outside the page directly over the map (not a portaled menu or dialog): no kitshn drag runs. */
  const fromOutside = (event: ReactDragEvent) =>
    !insideDrag.current &&
    dragRef.current === null &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target) &&
    carriesDrop([...event.dataTransfer.types]);
  const endOutside = () => {
    outsideDepth.current = 0;
    setOutsideDrag(null);
  };
  /** An open canvas drop never chooses a shared Room. Even Private can inherit Everyone from kitshn. */
  const outsideAt = (at: Point): OutsideDrag => {
    if (snapshot.pauseMode !== "off") return { roomId: null, text: PAUSED_DROP, blocked: true, at };
    const target = outsideDropAt(at);
    const roomId = target ?? PRIVATE_ROOM_ID;
    if (target === null && (!graph.rooms.has(roomId) || publicRooms.has(roomId))) {
      return {
        roomId: null,
        text: publicRooms.has(roomId)
          ? "Everyone can view Private. Drop directly on the Room you want"
          : "Private is unavailable. Drop directly on a Room you control",
        blocked: true,
        at,
      };
    }
    const gate = kernelGate(
      graph,
      snapshot.viewer,
      { op: "card.create", input: { name: "New card", roomId, placeId: null, capabilities: {} } },
      now,
      // A partial map can defer an explicit choice to the Worker. Require a visible grant for an implicit one.
      target === null ? undefined : gateOpts,
    );
    if (gate.kind === "deny")
      return {
        roomId,
        text:
          target === null
            ? `${gate.reason} Drop directly on a Room you control`
            : `${roomName(roomId)}: ${gate.reason}`,
        blocked: true,
        at,
      };
    if (target === null && !snapshot.admin)
      return {
        roomId: null,
        text: "Cannot verify who can see Private. Drop directly on the Room you want",
        blocked: true,
        at,
      };
    return { roomId, text: `Drop into ${roomName(roomId)}`, blocked: false, at };
  };
  const historyItem = (init: { readonly cardId?: CardId; readonly roomId?: RoomId }): MenuItem[] =>
    onOpenHistory ? [{ id: "history", label: "View history", onSelect: () => onOpenHistory(init) }] : [];
  const shareItem = (target: Target): MenuItem => ({
    id: "access",
    label: store.access ? "Share" : "Access Matrix",
    onSelect: () => {
      setMatrix(target);
      setShareTurn((turn) => turn + 1);
    },
  });
  const cardItems = (card: Card): MenuItem[] => {
    const address = checksAddress(snapshot.siteReleases[card.id]) ? null : cardFace(card).address;
    return [
      { id: "open", label: "Open", onSelect: () => onOpenCard(card.id) },
      // The card panel holds the name and notes (`CardAbout`).
      { id: "rename", label: "Rename or edit notes", onSelect: () => onOpenCard(card.id) },
      ...(onChangeIcon &&
      kernelGate(graph, snapshot.viewer, { op: "card.set_data", input: { cardId: card.id } }, now, gateOpts)
        .kind !== "deny"
        ? [{ id: "icon", label: "Change icon…", onSelect: () => onChangeIcon(card.id) }]
        : []),
      shareItem(cardTarget(card.id)),
      { id: "move", label: "Move to…", onSelect: () => setMoving(card.id) },
      ...historyItem({ cardId: card.id }),
      { id: "copy-id", label: "Copy card ID", onSelect: () => copy(card.id) },
      {
        id: "copy",
        label: "Copy address",
        disabled: address === null,
        onSelect: () => {
          if (address !== null) copy(addressUrl(address) ?? address);
        },
      },
      {
        id: "delete",
        label: "Delete card",
        danger: true,
        ...cardDeleteBlock(graph, card),
        onSelect: () => {
          // `card.delete` alone leaves an app where it runs, so an app card asks first.
          const known =
            (appKindOf(card) !== null || leftOnMachine(card) !== null) && !removedApps.has(card.id);
          if (known || workloadDriver(card) === "unknown") setDeleting(card.id);
          else void deleteCard(card);
        },
      },
    ];
  };
  const deleteItem = (room: Room, label: string, isPrivate: boolean, empty: boolean): MenuItem => ({
    id: "delete",
    label,
    danger: true,
    disabled: isPrivate || !empty,
    ...(isPrivate || !empty
      ? { hint: isPrivate ? "The Private room stays." : "Move its cards and folders out first." }
      : {}),
    onSelect: () => void deleteRoom(room),
  });
  /** The actions of a top-level Room: its `⋯` menu and its right-click menu. */
  const roomItems = (box: RoomBox): MenuItem[] => [
    ...(box.isPrivate && store.access ? [shareItem(roomTarget(box.room.id))] : []),
    // The kernel never wires or renames Private.
    ...(box.isPrivate
      ? []
      : [
          shareItem(roomTarget(box.room.id)),
          { id: "rename", label: "Rename", onSelect: () => startRename(roomTarget(box.room.id), true) },
        ]),
    { id: "focus", label: "Focus", onSelect: () => focusRoom(box) },
    ...historyItem({ roomId: box.room.id }),
    { id: "copy-id", label: "Copy Room ID", onSelect: () => copy(box.room.id) },
    {
      id: "folder",
      label: "New folder",
      onSelect: () => void store.run("room.create", { name: "New folder", parentRoomId: box.room.id }),
    },
    deleteItem(box.room, "Delete room", box.isPrivate, box.items.length === 0),
  ];
  /** The Rooms that a Folder can move into, with the gate of each move under its name. */
  const folderMoveItems = (folder: Room): MenuItem[] =>
    boxes
      .filter((box) => !box.isPrivate && box.room.id !== folder.parentRoomId)
      .map((box) => {
        const call: KernelCall = {
          op: "room.move",
          input: { roomId: folder.id, toParentRoomId: box.room.id },
        };
        const gate = kernelGate(graph, snapshot.viewer, call, now, gateOpts);
        return {
          id: `move-${box.room.id}`,
          label: gate.kind === "allow" ? box.room.name : `${box.room.name} ${GATE_GLYPH[gate.kind]}`,
          disabled: gate.kind === "deny",
          ...(gate.kind === "allow" ? {} : { hint: gateSentence(gate) }),
          onSelect: () => void store.run("room.move", { roomId: folder.id, toParentRoomId: box.room.id }),
        };
      });
  /** The tile sizes of a Folder in its parent Room, like the sizes that the card panel offers for a card. */
  const folderSizeItems = (folder: Room): MenuItem[] => {
    const tile = { kind: "folder", folder } as const;
    const now = sizeKey(tileSpan(graph, layout, tile));
    return FOLDER_SIZE_PRESETS.map((span) => ({
      id: sizeKey(span),
      label: `${span.w}×${span.h}`,
      ...(sizeKey(span) === now && { disabled: true, hint: "Current size" }),
      onSelect: () => onLayout((current) => resizeTile(graph, current, tile, span)),
    }));
  };
  /** The actions of a Folder: on its tile and on its open window. */
  const folderItems = (folder: Room, anchor: MenuAnchor): MenuItem[] => {
    const empty = ![...graph.cards.values()].some((card) => card.roomId === folder.id);
    return [
      {
        id: "open",
        label: openFolder === folder.id ? "Close" : "Open",
        onSelect: () => setOpenFolder(openFolder === folder.id ? null : folder.id),
      },
      shareItem(roomTarget(folder.id)),
      { id: "rename", label: "Rename", onSelect: () => startRename(roomTarget(folder.id)) },
      ...historyItem({ roomId: folder.id }),
      { id: "copy-id", label: "Copy Folder ID", onSelect: () => copy(folder.id) },
      {
        id: "move",
        label: "Move to…",
        onSelect: () =>
          setMapMenu({ label: `Move ${folder.name} to`, items: folderMoveItems(folder), anchor }),
      },
      {
        id: "size",
        label: "Tile size…",
        onSelect: () =>
          setMapMenu({ label: `Tile size of ${folder.name}`, items: folderSizeItems(folder), anchor }),
      },
      {
        id: "room",
        label: "Turn into Room",
        onSelect: () => {
          if (openFolder === folder.id) setOpenFolder(null);
          void store.run("room.turn_into_room", { roomId: folder.id });
        },
      },
      deleteItem(folder, "Delete folder", false, empty),
    ];
  };
  const canvasItems: MenuItem[] = [
    ...(onNewRoom ? [{ id: "room", label: "New Room", onSelect: onNewRoom }] : []),
    { id: "fit", label: "Fit to screen", onSelect: fit },
    { id: "arrange", label: "Arrange Rooms", onSelect: arrange },
    { id: "in", label: "Zoom in", onSelect: () => zoomBy(1.2) },
    { id: "out", label: "Zoom out", onSelect: () => zoomBy(1 / 1.2) },
    ...(onInspectMember ? [{ id: "who", label: "Who", onSelect: () => onInspectMember(who) }] : []),
  ];
  /** Right-click on the map: the menu of the Folder, Room or empty canvas under the pointer. Cards open their own. */
  const onMapContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const target = event.target as Element;
    // Panels, fields and controls over the map keep the browser menu.
    if (
      target.closest("input, textarea, a, .matrix, .who-dock, .map-tools, .pick-bar, .pager, [role='dialog']")
    )
      return;
    event.preventDefault();
    const anchor = { x: event.clientX, y: event.clientY };
    const folderId = target.closest<HTMLElement>("[data-folder]")?.dataset.folder;
    const dropValue = target.closest<HTMLElement>("[data-drop^='room|']")?.dataset.drop;
    const spot = dropValue === undefined ? null : parseDrop(dropValue);
    const roomId = folderId ?? (spot?.kind === "room" ? spot.roomId : undefined);
    const room = roomId === undefined ? undefined : graph.rooms.get(roomId as RoomId);
    if (room?.parentRoomId != null) {
      setMapMenu({ label: `Folder ${room.name} actions`, items: folderItems(room, anchor), anchor });
      return;
    }
    const box = room && boxes.find((each) => each.room.id === room.id);
    if (box) {
      setMapMenu({ label: `Room ${box.room.name} actions`, items: roomItems(box), anchor });
      return;
    }
    setMapMenu({ label: "Map actions", items: canvasItems, anchor });
  };
  /** The one card of a touch selection: its menu is also in the bar, away from the small `⋯` of the tile. */
  const pickedCard = picking?.size === 1 ? graph.cards.get([...picking][0]!) : undefined;
  const menuCard = cardMenu === null ? undefined : graph.cards.get(cardMenu.cardId);
  const movingCard = moving === null ? undefined : graph.cards.get(moving);
  const deletingCard = deleting === null ? undefined : graph.cards.get(deleting);
  const deletingPlace = deletingCard && graph.cards.get(leftOnMachine(deletingCard)?.placeId as CardId);
  const deletingMachine = deletingPlace ? cardFace(deletingPlace).title : "its machine";
  const deletingApp = deletingCard === undefined ? null : appKindOf(deletingCard);

  /** What a drop of several cards does, in words, for the pill under the drag ghost. */
  const groupGhostText = (cards: readonly Card[], intent: DropIntent | null) => {
    const count = cards.length;
    const text = `${count} cards`;
    if (intent === null) return `${text}: drop on a Room`;
    switch (intent.kind) {
      case "folder-new":
        return `Group ${count + 1} cards in a new folder`;
      case "into-folder":
        return `${text} into folder ${intent.folder.name}`;
      case "slot":
        // Name the Room as soon as one card changes rooms, also when the dragged card stays.
        if (cards.every((each) => each.roomId === intent.roomId))
          return `Reorder ${text} in ${roomName(intent.roomId)}`;
        return intent.roomId === PRIVATE_ROOM_ID
          ? `Make ${text} private`
          : `Move ${text} to ${roomName(intent.roomId)}`;
    }
  };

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
        if (intent.roomId === card.roomId)
          return intent.edge ? "Push aside" : `Reorder in ${roomName(intent.roomId)}`;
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
      const { card, intent, span, group } = drag;
      const sums =
        group.length === 0 && intent?.kind === "slot" && drag.sum && canSum(card.roomId, intent.roomId);
      return {
        span,
        roomId: intent && "roomId" in intent ? intent.roomId : card.roomId,
        tone: sums ? "sum" : intent?.kind === "folder-new" ? "group" : null,
        lead: (
          <GhostTile
            card={card}
            span={span}
            display={displayOf(layout, card)}
            siteMeta={store.siteMeta}
            className="lead"
          >
            {group.length > 0 && <span className="ghost-count">{group.length + 1}</span>}
          </GhostTile>
        ),
        behind: group.slice(0, GHOST_BEHIND),
        text: group.length > 0 ? groupGhostText([card, ...group], intent) : ghostText(card, intent, sums),
      };
    }
    if (drag?.kind === "folder" && drag.moved) {
      const { room, cards, rect } = drag.folder;
      const parent = room.parentRoomId;
      if (parent === null) throw new Error(`ghost: Folder ${room.id} has no parent Room`);
      const span = toSpan(rect.w, rect.h);
      return {
        span,
        roomId: drag.intent?.roomId ?? parent,
        tone: null,
        lead: (
          <div
            className={cx("tile ghost-card lead folder", `s${span.w}x${span.h}`)}
            style={{ width: spanPx(span.w, CELL_W), height: spanPx(span.h, CELL_H) }}
          >
            <FolderFace room={room} cards={cards} w={span.w} h={span.h} siteMeta={store.siteMeta} />
          </div>
        ),
        behind: [],
        text: folderGhostText(room, drag.intent),
      };
    }
    return null;
  })();

  /** What a drop to another Room does to access, and the gate that it needs, for the preview bar. */
  const impact = ((): ImpactPreview | null => {
    if (drag?.kind === "card" && drag.moved && drag.intent !== null) {
      const { card, group, intent } = drag;
      if (group.length === 0 && intent.kind === "slot" && drag.sum && canSum(card.roomId, intent.roomId))
        return null;
      const to = intent.kind === "into-folder" ? intent.folder.id : intent.roomId;
      const cards = [card, ...group];
      const room = graph.rooms.get(to);
      if (room === undefined || cards.every((each) => each.roomId === to)) return null;
      const froms = new Set(cards.map((each) => each.roomId));
      const [only] = froms;
      return {
        head: (
          <MoveHeadline
            graph={graph}
            subject={cardsSubject(cards)}
            from={froms.size === 1 && only !== undefined ? (graph.rooms.get(only) ?? null) : null}
            to={room}
          />
        ),
        diff: moveDiff(graph, cards, to, now),
        gate: moveGate(graph, snapshot.viewer, cards, to, now, gateOpts),
      };
    }
    if (drag?.kind === "folder" && drag.moved && drag.intent !== null) {
      const { room } = drag.folder;
      const to = graph.rooms.get(drag.intent.roomId);
      if (
        to === undefined ||
        room.parentRoomId === null ||
        to.id === room.parentRoomId ||
        !graph.rooms.has(room.id)
      )
        return null;
      return {
        head: (
          <MoveHeadline
            graph={graph}
            subject={<RoomChip room={room} />}
            from={graph.rooms.get(room.parentRoomId) ?? null}
            to={to}
          />
        ),
        diff: folderMoveDiff(graph, room, to.id, now),
        gate: kernelGate(
          graph,
          snapshot.viewer,
          { op: "room.move", input: { roomId: room.id, toParentRoomId: to.id } },
          now,
          gateOpts,
        ),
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
  const roomPill =
    drag?.kind === "room" && drag.moved && drag.group.length > 0
      ? `Move ${drag.group.length + 1} Rooms`
      : nestingText;
  /** The Rooms that move now: the pressed Room and the selected Rooms that go with it. */
  const movingRooms: ReadonlySet<RoomId> =
    drag?.kind === "room" ? new Set([drag.roomId, ...drag.group.map((each) => each.roomId)]) : NO_ROOMS;

  return (
    <>
      <div
        ref={viewport}
        className={cx(
          "map dots",
          uiPrefs.snapRoomsToGrid && "snap-grid",
          mode === "hand" && !phone && "hand",
          space && "space",
          // A Member dragged out of the Who panel: who-panel.css lets the drop through a Split view panel.
          drag?.kind === "who" && drag.moved && "who-drag",
        )}
        aria-label="Rooms map"
        role="application"
        onPointerDownCapture={(event) => {
          const start = { x: event.clientX, y: event.clientY };
          if (event.pointerType === "touch") {
            touches.current.set(event.pointerId, start);
            if (touches.current.size === 2) {
              event.stopPropagation();
              startPinch();
              return;
            }
          }
          // The middle button, or Space and the left button, pans from anywhere, also over a card.
          if (event.button === 1 || (event.button === 0 && space)) {
            event.preventDefault();
            event.stopPropagation();
            stopMotion();
            velocity.current = { x: 0, y: 0, at: event.timeStamp };
            beginDrag({
              kind: "pan",
              origin: viewRef.current,
              touch: false,
              start,
              pointer: start,
              moved: false,
              slop: SLOP,
            });
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const target = event.target as Element;
          if (
            target.closest(
              "[data-card], [data-folder], button, input, a, .knob, .matrix, .who-dock, .pick-bar, .pager",
            )
          )
            return;
          stopMotion();
          const start = { x: event.clientX, y: event.clientY };
          const touch = event.pointerType === "touch";
          const held = { start, pointer: start, moved: false, slop: touch ? TOUCH_SLOP : SLOP };
          // A finger pans; so does a mouse in Hand mode. In Select mode a mouse drag draws a marquee.
          if (touch || mode === "hand") {
            velocity.current = { x: 0, y: 0, at: event.timeStamp };
            beginDrag({ kind: "pan", origin: viewRef.current, touch, ...held });
            return;
          }
          const additive = event.shiftKey || event.metaKey || event.ctrlKey;
          const base = additive ? selection : NO_CARDS;
          const baseRooms = additive ? selectedRooms : NO_ROOMS;
          const rect = measureViewport();
          const frame = { x: rect?.left ?? 0, y: rect?.top ?? 0 };
          beginDrag({
            kind: "marquee",
            base,
            baseRooms,
            additive,
            hits: base,
            rooms: baseRooms,
            frame,
            ...held,
          });
        }}
        onDragEnter={(event) => {
          if (fromOutside(event)) outsideDepth.current += 1;
        }}
        onDragOver={(event) => {
          if (!fromOutside(event)) return;
          // The map takes every outside drop, so the browser never opens a dropped file in place of the map. A drop
          // that makes nothing says why in a notice.
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          const point = { x: event.clientX, y: event.clientY };
          placeOutsidePill(point);
          const next = outsideAt(point);
          setOutsideDrag((current) => (sameOutside(current, next) ? current : next));
        }}
        onDragLeave={(event) => {
          if (outsideDrag === null) return;
          outsideDepth.current -= 1;
          const related = event.relatedTarget;
          // Safari gives no relatedTarget, so the count decides there.
          const left =
            related instanceof Node ? !event.currentTarget.contains(related) : outsideDepth.current <= 0;
          if (left) endOutside();
        }}
        onDrop={(event) => {
          if (!fromOutside(event)) return;
          event.preventDefault();
          const verdict = outsideAt({ x: event.clientX, y: event.clientY });
          endOutside();
          if (verdict.roomId === null || verdict.blocked) {
            store.setNotice(
              snapshot.pauseMode !== "off"
                ? "kitshn is paused, so a drop makes nothing. Resume it, then drop again."
                : verdict.text.endsWith(".")
                  ? verdict.text
                  : `${verdict.text}.`,
            );
            return;
          }
          // The DataTransfer is empty once this handler returns: take it now, before any await.
          onDrop(verdict.roomId, takeDataTransfer(event.dataTransfer));
        }}
        onContextMenuCapture={(event) => {
          nameClick.cancel();
          // A touch hold lifts a tile and selects a card (`press`): the menu that Android opens for the same press opens
          // nothing.
          const native = event.nativeEvent;
          const mouse = "pointerType" in native && native.pointerType === "mouse";
          const onTile =
            event.target instanceof Element && event.target.closest("[data-card], [data-folder]") !== null;
          const holding =
            picking !== null ||
            touchHold.current !== null ||
            performance.now() - longPressAt.current < LONG_PRESS_MENU_MS;
          if (mouse || !onTile || !holding) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onContextMenu={onMapContextMenu}
        onDoubleClick={(event) => {
          const target = event.target as Element;
          const rename = nameClick.doubleClick(event);
          if (rename) {
            if (picking === null) startRename(rename, target.closest(".room-tab") !== null);
            return;
          }
          if (
            target.closest("[data-card], [data-folder], button, input, .matrix, .who-dock, .window, .pager")
          )
            return;
          const roomElement = target.closest<HTMLElement>("[data-drop^='room|']");
          const index = roomElement
            ? boxes.findIndex((each) => roomDrop(each.room.id) === roomElement.dataset.drop)
            : -1;
          const box = boxes[index];
          if (box) focusRoom(box);
          else fit();
        }}
      >
        <div ref={worldRef} className="world">
          {boxes.map((box) => {
            const preview = previewIn(box.room.id);
            // The room grows while a drop previews below its last row, so no slot shows outside its frame.
            const rows = Math.max(
              box.rows + (pendingPlan.extraRows.get(box.room.id) ?? 0),
              preview?.rows ?? 0,
            );
            const lit = highlight !== null && roomInHighlight(highlight, box);
            const direct = directWires(graph, roomTarget(box.room.id));
            const isPublic = publicRooms.has(box.room.id);
            const recommendedHoistCount = recommendedHoistCounts.get(box.room.id) ?? 0;
            const isRenaming = renaming?.inline && renaming.target.targetId === box.room.id;
            const items = roomItems(box);
            const mark: PendingMark | undefined = marks.get(targetKey(roomTarget(box.room.id)));
            return (
              <section
                key={box.room.id}
                ref={(el) => {
                  if (el) roomElsRef.current.set(box.room.id, el);
                  else roomElsRef.current.delete(box.room.id);
                }}
                className={cx(
                  "room",
                  box.isPrivate && "private",
                  bornRooms.has(box.room.id) && "born",
                  landedRooms.has(box.room.id) && drag?.kind !== "room" && "landed",
                  overRoom(box.room.id) && "over",
                  summing(box.room.id) && "sum",
                  highlight !== null ? (lit ? "lit" : "dim") : placementMiss(box) && "dim",
                  matrixRoomId === box.room.id && "open",
                  chosenRooms.has(box.room.id) && "selected",
                  dropRoom === box.room.id && "over drop-target",
                  movingRooms.has(box.room.id) && "moving",
                  nesting === box.room.id && "over-combine",
                  mark && cx("pending-mark", `mark-${mark.tone}`, mark.passkey && "mark-passkey"),
                )}
                style={
                  {
                    left: box.x,
                    top: box.y,
                    width: box.width,
                    height: roomHeight(rows),
                    ...accentStyle(box.room.id),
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
                      onFocus={(event) => event.currentTarget.select()}
                      onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") commitRename();
                        if (event.key === "Escape") setRenaming(null);
                      }}
                    />
                  ) : (
                    <span className="room-tab-wrap">
                      <button
                        type="button"
                        className="room-tab"
                        aria-expanded={box.isPrivate ? undefined : matrixRoomId === box.room.id}
                        onPointerDown={(event) =>
                          press(event, {
                            kind: "room",
                            roomId: box.room.id,
                            origin: { x: box.x, y: box.y },
                            nest: false,
                            over: null,
                            toggle: event.shiftKey || event.metaKey || event.ctrlKey,
                            group: roomGroupOf(box.room.id),
                          })
                        }
                        onClick={(event) => {
                          if (justDragged.current) {
                            justDragged.current = false;
                            return;
                          }
                          if (box.isPrivate) return;
                          if (event.detail === 0) toggleMatrix(box.room.id);
                          else nameClick.open(() => toggleMatrix(box.room.id));
                        }}
                      >
                        <span className="clip" data-rename-room={box.isPrivate ? undefined : box.room.id}>
                          {box.room.name}
                        </span>
                        <span className="count">{box.cardCount}</span>
                        {box.isPrivate && <span className="room-note">· 0 Wires</span>}
                      </button>
                      {mark && mark.label !== "" && (
                        <span
                          role="status"
                          className={cx("pending-sticker", "mark", `mark-${mark.tone}`)}
                          aria-label={`${box.room.name}: ${markWords(mark)}`}
                        >
                          <span className="clip">{markText(mark)}</span>
                        </span>
                      )}
                      {isPublic && (
                        <Tooltip content={PUBLIC_ROOM_TIP}>
                          <span className="room-public" role="img" aria-label="Public">
                            <Icon name="globe" />
                          </span>
                        </Tooltip>
                      )}
                      {recommendedHoistCount > 0 && (
                        <Tooltip
                          content={
                            recommendedHoistCount === 1
                              ? `Every card in ${box.room.name} shares a direct Wire. Open Access to hoist it to the Room.`
                              : `Every card in ${box.room.name} shares ${recommendedHoistCount} direct Wires. Open Access to hoist them to the Room.`
                          }
                        >
                          <button
                            type="button"
                            className="room-hoist-star"
                            aria-label={`Open Access for ${box.room.name}, hoist recommended`}
                            onClick={(event) => {
                              event.stopPropagation();
                              setMatrix(roomTarget(box.room.id));
                            }}
                          >
                            *
                          </button>
                        </Tooltip>
                      )}
                    </span>
                  )}
                  <div className="room-actions">
                    {!box.isPrivate &&
                      (isPublic ? (
                        <Tooltip content={PUBLIC_ROOM_TIP}>
                          <Button
                            size="sm"
                            className="public"
                            pressed={matrixRoomId === box.room.id}
                            aria-label={`${tierCounts(direct)}, public`}
                            onClick={() => toggleMatrix(box.room.id)}
                          >
                            <Icon name="globe" />
                            {tierCounts(direct)}
                          </Button>
                        </Tooltip>
                      ) : (
                        <Button
                          size="sm"
                          pressed={matrixRoomId === box.room.id}
                          onClick={() => toggleMatrix(box.room.id)}
                        >
                          {tierCounts(direct)}
                        </Button>
                      ))}
                    <Button
                      size="sm"
                      icon
                      aria-label={`Focus ${box.room.name}`}
                      onClick={() => focusRoom(box)}
                    >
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
                    height: gridHeight(rows),
                  }}
                >
                  {box.items.length === 0 && (
                    <p className="room-empty">
                      {box.isPrivate ? "Drop here to remove Room Wires" : "Drop cards here"}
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

          <PendingMoveLayer places={pendingPlan.asks} onOpen={showMove} />
          <FlightMoveLayer places={pendingPlan.flights} />
          <PendingActionLayer
            arrivals={pendingPlan.arrivals}
            rooms={pendingPlan.ghostRooms}
            links={pendingPlan.links}
          />
          <LensOverlay prepared={prepared} resolved={resolved} anchors={anchors} graph={graph} />

          {folder && folderParent && windowPlace && folderPack && (
            <FolderWindow
              folder={folder}
              accent={accentStyle(folder.id)}
              parentName={folderParent.room.name}
              place={windowPlace}
              rows={Math.max(folderPack.rows, folderPreview?.rows ?? 0)}
              cardCount={folderPack.cardCount}
              directWires={directWires(graph, roomTarget(folder.id)).length}
              directPublic={directPublic.has(targetKey(roomTarget(folder.id)))}
              hoistRecommended={(recommendedHoistCounts.get(folder.id) ?? 0) > 0}
              over={overRoom(folder.id) || dropRoom === folder.id}
              dropTarget={dropRoom === folder.id}
              moving={(drag?.kind === "window" || drag?.kind === "window-size") && drag.roomId === folder.id}
              landed={landedRooms.has(folder.id)}
              dim={folderDim(
                folder.id,
                folderPack.items.flatMap((item) => (item.kind === "card" ? [item.card] : [])),
              )}
              onHeadDown={(event) => press(event, { kind: "window", roomId: folder.id, origin: windowPlace })}
              onResizeStart={(event) =>
                press(event, { kind: "window-size", roomId: folder.id, origin: windowPlace })
              }
              onAccess={() => setMatrix(roomTarget(folder.id))}
              onTurnIntoRoom={() => {
                setOpenFolder(null);
                void store.run("room.turn_into_room", { roomId: folder.id });
              }}
              onOpenMenu={(anchor) =>
                setMapMenu({
                  label: `Folder ${folder.name} actions`,
                  items: folderItems(folder, anchor),
                  anchor,
                })
              }
              onClose={() => setOpenFolder(null)}
            >
              {folderPack.items.map((item) => renderItem(item, folder.id, folderPreview))}
              {slotGhost(folderPreview)}
            </FolderWindow>
          )}
        </div>
        <div className="map-shield" aria-hidden="true" />
        {outsideDrag !== null && (
          <div
            ref={outsidePillRef}
            className={cx("ghost", "outside-drop", outsideDrag.blocked && "blocked")}
            style={{ translate: `${outsideDrag.at.x}px ${outsideDrag.at.y}px` }}
            aria-hidden="true"
          >
            <span className="ghost-pill">{outsideDrag.text}</span>
          </div>
        )}

        {activeMember && picking === null && (
          <div className="who-dock" onPointerDown={(event) => event.stopPropagation()}>
            <span className="who-pill">
              <Button
                size="sm"
                variant="primary"
                className="who-pill-main"
                aria-label={`${activeMember.name}, ${whoRooms} ${whoRooms === 1 ? "room" : "rooms"}: open in Who`}
                onClick={() => onInspectMember?.(activeMember.id)}
              >
                <Icon name={memberIcon(activeMember)} />
                <span className="clip">{activeMember.name}</span>
                <span className="who-pill-count">{`· ${whoRooms} ${whoRooms === 1 ? "room" : "rooms"}`}</span>
              </Button>
              <Button size="sm" icon aria-label="Clear highlight" onClick={() => setWho(null)}>
                ×
              </Button>
            </span>
          </div>
        )}

        {matrix !== null && matrixValid && (
          <AccessMatrix
            ref={bindMatrix}
            reviewDrop={reviewDrop}
            key={targetKey(matrix) + shareTurn}
            graph={graph}
            snapshot={snapshot}
            target={matrix}
            now={now}
            runCall={store.runCall}
            runBatch={store.runBatch}
            store={store}
            dropTier={dropTier(matrix)}
            pending={accessPending(actions, matrix)}
            highlight={who}
            nav={matrixNav}
            onNewMember={onNewMember}
            onClose={closeMatrix}
          />
        )}

        <div className="map-tools" role="group" aria-label="Zoom">
          {/* A finger always pans, so the mode is for a mouse or a trackpad only. */}
          {!phone && <Segmented label="Canvas mode" options={MODES} value={mode} onChange={setMode} />}
          <span ref={zoomRef} className="zoom mono" />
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

        <p className="lens-sr" aria-live="polite">
          {resolved.announce}
        </p>
        {spotlight == null && override?.cards.size === 0 && graph.cards.size > 0 && (
          <p className="map-empty" role="status">
            No card matches “{search.trim()}”.
          </p>
        )}
        {drag?.kind === "marquee" && drag.moved && (
          <div ref={marqueeRef} className="marquee" aria-hidden="true" style={marqueeStyle(drag)} />
        )}

        {picking === null && selectedRooms.size > 1 && (
          <div className="pick-bar" role="toolbar" aria-label="Room selection">
            <strong>{`${selectedRooms.size} Rooms selected`}</strong>
            <span className="muted">Drag one Room tab to move them all</span>
            <Button size="sm" onClick={clearSelection}>
              Clear
            </Button>
          </div>
        )}

        {picking !== null && (
          <div className="pick-bar" role="toolbar" aria-label="Selection">
            <strong>{picking.size === 1 ? "1 card selected" : `${picking.size} cards selected`}</strong>
            <span className="muted">Tap cards to add or remove</span>
            {pickedCard && (
              <Menu
                label={`${cardFace(pickedCard).title} actions`}
                // A choice acts on this card alone, so it also ends the selection.
                items={cardItems(pickedCard).map((item) => ({
                  ...item,
                  onSelect: () => {
                    setPicking(null);
                    item.onSelect();
                  },
                }))}
              />
            )}
            <Button size="sm" onClick={() => setPicking(null)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                onSelect(picking);
                setPicking(null);
              }}
            >
              Done
            </Button>
          </div>
        )}

        {phone && jumpBox && (
          <nav className="pager" aria-label="Rooms">
            <Button icon aria-label="Previous room" onClick={() => step(-1)}>
              ‹
            </Button>
            <span className="pager-title">
              <strong className="clip" data-rename-room={jumpBox.isPrivate ? undefined : jumpBox.room.id}>
                {jumpBox.room.name}
              </strong>
              <span className="count">
                {Math.min(jump, boxes.length - 1) + 1} / {boxes.length}
              </span>
            </span>
            <Button icon aria-label="Next room" onClick={() => step(1)}>
              ›
            </Button>
          </nav>
        )}

        {ghost && drag && (
          <div
            ref={ghostRef}
            className={cx(
              "ghost",
              "lift",
              // The live bloom: grayscale over Private (which clears direct Wires), full color over a Room.
              ghost.roomId === PRIVATE_ROOM_ID && "priv",
              ghost.tone,
            )}
            style={accentStyle(ghost.roomId)}
            aria-hidden="true"
          >
            <div ref={ghostStackRef} className="ghost-stack">
              {/* The farthest card first, so each nearer card and the lead paint over it. Keys by card: no remount
                on a pointer move, so the gather plays once and the favicons never reload. */}
              {ghost.behind
                .map((card, index) => (
                  <GhostTile
                    key={card.id}
                    card={card}
                    span={ghost.span}
                    display={displayOf(layout, card)}
                    siteMeta={store.siteMeta}
                    className={`behind behind-${index + 1}`}
                  />
                ))
                .reverse()}
              {ghost.lead}
            </div>
            {impact === null && <span className="ghost-pill">{ghost.text}</span>}
          </div>
        )}
        {impact && <ImpactBar graph={graph} now={now} partial={!snapshot.admin} {...impact} />}
        {roomPill !== null && drag && (
          <div
            ref={roomPillRef}
            className={cx("ghost", nestingText !== null && nesting === null && "blocked")}
            style={{ translate: `${drag.pointer.x}px ${drag.pointer.y}px` }}
            aria-hidden="true"
          >
            <span className="ghost-pill">{roomPill}</span>
          </div>
        )}
        {drag?.kind === "who" && drag.moved && (
          <div
            ref={whoGhostRef}
            className="ghost"
            style={{ translate: `${drag.pointer.x}px ${drag.pointer.y}px` }}
            aria-hidden="true"
          >
            {(() => {
              const member = graph.members.get(drag.who);
              return (
                <span className="ghost-pill">
                  {member && <Icon name={memberIcon(member)} />}
                  {member ? `${member.name}: drop on a Room, card or tier` : drag.who}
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
        {renaming && !renaming.inline && (
          <Dialog
            open
            onClose={() => setRenaming(null)}
            className="rename-dialog"
            heading={`Rename ${renaming.original}`}
            footer={
              <>
                <Button onClick={() => setRenaming(null)}>Cancel</Button>
                <Button variant="primary" disabled={renaming.value.trim() === ""} onClick={commitRename}>
                  Rename
                </Button>
              </>
            }
          >
            <form
              className="form"
              onSubmit={(event) => {
                event.preventDefault();
                commitRename();
              }}
            >
              <Field
                label="Name"
                value={renaming.value}
                maxLength={renaming.target.targetKind === "card" ? 120 : 80}
                autoFocus
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setRenaming({ ...renaming, value: event.target.value })}
              />
            </form>
          </Dialog>
        )}
        {mapMenu && (
          <MenuPopover
            label={mapMenu.label}
            items={mapMenu.items}
            anchor={mapMenu.anchor}
            onClose={() => setMapMenu(null)}
          />
        )}
        {openMove && (
          <PendingMoveDialog
            move={openMove}
            graph={graph}
            complete={snapshot.admin}
            viewer={snapshot.viewer}
            now={now}
            onAnswer={answerMove}
            onCancel={cancelMove}
            canAnswer={askSource !== undefined}
            onClose={() => setOpenMoveId(null)}
          />
        )}
        {movingCard && (
          <Dialog open onClose={() => setMoving(null)} heading={`Move ${cardFace(movingCard).title} to…`}>
            <MoveTo
              graph={graph}
              cards={[movingCard]}
              viewer={snapshot.viewer}
              now={now}
              admin={snapshot.admin}
              pauseMode={snapshot.pauseMode}
              always
              foot="Read only here. Open the card to edit Wires."
              onMove={(toRoomId, intent) => {
                setMoving(null);
                land(cardTarget(movingCard.id));
                void moveAll([movingCard], toRoomId, intent);
              }}
            />
          </Dialog>
        )}
        {deletingCard && (
          <AppDeleteDialog
            card={deletingCard}
            app={deletingApp}
            machine={deletingMachine}
            onOpenCard={() => {
              setDeleting(null);
              onOpenCard(deletingCard.id);
            }}
            source={props.apps}
            mayRemove={mayRemoveWithCard(graph, snapshot.viewer, deletingCard, now, gateOpts)}
            onDelete={(removed) => void deleteCard(deletingCard, removed)}
            onClose={() => setDeleting(null)}
          />
        )}
      </div>
      {/* Outside the map element, so no event of the menu (in the topbar or its popover) bubbles to the map handlers. */}
      {lensHost &&
        createPortal(
          <LensMenu
            graph={graph}
            lens={lens}
            onLens={setLens}
            overlays={overlays}
            onOverlays={(patch) =>
              writeUiPrefs({
                ...(patch.pendingMoves === undefined ? {} : { pendingOnMap: patch.pendingMoves }),
                ...(patch.envAlerts === undefined ? {} : { envAlerts: patch.envAlerts }),
              })
            }
            pendingCount={everyPending.length}
            envCount={envCount}
            hasApps={hasApps}
          />,
          lensHost,
        )}
    </>
  );
}
