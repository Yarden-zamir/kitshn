import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type Edit,
  type ShareDiff,
  applyChanges,
  lockoutReason,
  resolveEdits,
  shareDiff,
} from "../core/changes.ts";
import {
  type CardKind,
  type Circle,
  type Level,
  type Point,
  type State,
  normalizeMembership,
} from "../core/model.ts";
import {
  MOBILE_BREAKPOINT,
  MOBILE_SNAP_ZOOM,
  type HitZone,
  computePushLayout,
  edgeInsertCell,
  logicalCardHit,
  mobileRoomSnapView,
  pickMobileSnapRoom,
  snapCardSpan,
} from "../core/grid.ts";
import {
  PRIVATE_ROOM_KEY,
  ROOM_GRID,
  type Room,
  type RoomItem,
  cardBoxInRooms,
  cardLayoutKey,
  cellPxH,
  cellPxW,
  deriveRooms,
  packStackCards,
  roomBox,
  roomLayoutKey,
  roomPxH,
  roomPxW,
  stackLayoutKey,
} from "../core/rooms.ts";
import type { AccessState, MachineView, Snapshot } from "../core/protocol.ts";
import { reachOf } from "../core/reach.ts";
import { parseSiteInput } from "../core/sites.ts";
import { openToAll } from "../core/library.ts";
import { type Box } from "../core/place.ts";
import { AccessMatrixPopover, memberKey, roomAccessBadge } from "./AccessMatrix.tsx";
import { type MenuTarget, NEW_CIRCLE, refusal, untilText } from "./actions.ts";
import { MoreButton } from "./controls.tsx";
import { type DropTarget, dropHover } from "./drop.ts";
import { ItemIcon } from "./ItemIcon.tsx";
import { CIRCLE_COLORS, LEVEL_COLORS, MEMBER_ICONS, kindInfo } from "./kinds.ts";
import { type Fingers, type View, ZOOM, fitView, pinchView } from "./layout.ts";
import { ACCESS_TIPS, ALONE_KEY, type Selection } from "./Map.tsx";
import { CardPreview } from "./Peek.tsx";
import type { Rect } from "./popover.ts";
import { HOLD_MS, type Press, fingerDown, startPress, stepPress } from "./press.ts";
import { ProgressSticker } from "./Progress.tsx";
import { ReachLayer, useShareClock } from "./Reach.tsx";
import { whenText } from "./time.ts";
import { WhoDrawer, type WhoEntry, collectWhoEntries, whoRoomLevel } from "./WhoDrawer.tsx";

const px = (value: number) => `${Math.round(value)}px`;

interface OpenStackWindow {
  readonly stackKey: string;
  readonly roomSignature: string;
  readonly x: number;
  readonly y: number;
}

type DragState =
  | { readonly type: "pan"; readonly sx: number; readonly sy: number; readonly view: View }
  | { readonly type: "pinch"; readonly from: Fingers; readonly view: View }
  | { readonly type: "box"; readonly start: Point; readonly end: Point; readonly base: ReadonlySet<string> }
  | {
      readonly type: "room";
      readonly signature: string;
      readonly startWorld: Point;
      readonly origin: Point;
      readonly cols: number;
      readonly rows: number;
      current: Point;
      moved: boolean;
    }
  | {
      readonly type: "resizeRoom";
      readonly signature: string;
      readonly originX: number;
      readonly originY: number;
      readonly startClient: Point;
      readonly startCols: number;
      readonly startRows: number;
      cols: number;
      rows: number;
    }
  | {
      readonly type: "moveStackWin";
      readonly startClient: Point;
      readonly origin: Point;
      current: Point;
    }
  | {
      readonly type: "resizeStackWin";
      readonly stackId: string;
      readonly col: number;
      readonly row: number;
      readonly w: number;
      readonly h: number;
      readonly startClient: Point;
      readonly startCols: number;
      readonly startRows: number;
      winCols: number;
      winRows: number;
    }
  | {
      readonly type: "resizeCard";
      readonly roomSignature: string;
      readonly cardId: string;
      readonly col: number;
      readonly row: number;
      readonly startClient: Point;
      readonly startW: number;
      readonly startH: number;
      w: number;
      h: number;
    }
  | {
      readonly type: "cards";
      readonly ids: ReadonlyArray<string>;
      readonly fromStackId: string | null;
      readonly sourceRoom: string;
      readonly clicked: string;
      readonly movingItemId: string;
      readonly movingW: number;
      readonly movingH: number;
      readonly startClient: Point;
      pointer: Point;
      lastX: number;
      tilt: number;
      combine: boolean;
      moved: boolean;
    }
  | {
      readonly type: "who";
      readonly entry: WhoEntry;
      readonly startClient: Point;
      pointer: Point;
      moved: boolean;
    };

export interface RoomsProps {
  readonly state: State;
  readonly access: Readonly<Record<string, AccessState>>;
  readonly uptime: Snapshot["uptime"];
  readonly progress: Snapshot["progress"];
  readonly machines: ReadonlyMap<string, MachineView>;
  readonly pullRequests: Readonly<Record<string, number>>;
  readonly selection: Selection;
  readonly onSelect: (selection: Selection) => void;
  readonly onTapSelect: (selection: Selection) => void;
  readonly hidden: ReadonlySet<CardKind>;
  readonly view: View;
  readonly previews: boolean;
  readonly zone: string;
  readonly onView: (view: View) => void;
  readonly onFit: () => void;
  readonly panelOpen: boolean;
  readonly flash: ReadonlySet<string>;
  readonly onDrop: (moves: ReadonlyMap<string, Point>, target: DropTarget) => void;
  readonly onDropFiles: (files: Array<File>, at: Point | null, circles: ReadonlyArray<string>) => void;
  readonly onDropFolders: (
    folders: Array<FileSystemDirectoryEntry>,
    at: Point | null,
    circles: ReadonlyArray<string>,
  ) => void;
  readonly onDropSite: (text: string) => void;
  readonly onUploadToRoom: (circles: ReadonlyArray<string>) => void;
  readonly onCommit: (edits: Array<Edit>, diffs: Array<ShareDiff>, done?: string) => void;
  readonly onError: (message: string) => void;
  readonly onOpenAddress: (address: string) => void;
  readonly onJoinMachineToCircle: (machineId: string, circle: Circle) => void;
  readonly onRenameStack: (stackId: string, name: string) => void;
  readonly onUnstack: (stackId: string) => void;
  readonly onNewCircleFor: (ids: ReadonlyArray<string>) => void;
  readonly onMenu: (menu: { readonly target: MenuTarget; readonly anchor: Rect } | null) => void;
}

const progressSays = (progress: Snapshot["progress"][string] | null, error: string) =>
  progress?.retry?.reason === error ||
  (progress?.outcome.state === "failed" && progress.outcome.reason === error);

export function RoomsView(props: RoomsProps) {
  const { state, view } = props;
  const now = useShareClock(state);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [openWin, setOpenWin] = useState<OpenStackWindow | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>("");
  const [renamingRoom, setRenamingRoom] = useState<{
    readonly signature: string;
    readonly circleId: string;
    readonly value: string;
  } | null>(null);
  const [openMatrices, setOpenMatrices] = useState<ReadonlySet<string>>(new Set());
  const [whoOpen, setWhoOpen] = useState(false);
  const [highlightWho, setHighlightWho] = useState<string | null>(null);
  const [overMatrixTarget, setOverMatrixTarget] = useState<{
    readonly roomSig: string;
    readonly level: Level;
  } | null>(null);
  const [overRoomSig, setOverRoomSig] = useState<string | null>(null);
  const [overCombine, setOverCombine] = useState<boolean>(false);
  const [overCardId, setOverCardId] = useState<string | null>(null);
  const [overStackWin, setOverStackWin] = useState<boolean>(false);
  const [pushPreview, setPushPreview] = useState<{
    readonly roomSig: string;
    readonly col: number;
    readonly row: number;
    readonly w: number;
    readonly h: number;
    readonly pushedMap: ReadonlyMap<string, { readonly col: number; readonly row: number }>;
    readonly edgeBar: { readonly item: RoomItem; readonly edge: Exclude<HitZone, "center"> } | null;
  } | null>(null);
  const [landedId, setLandedId] = useState<string | null>(null);
  const [mobSnapSig, setMobSnapSig] = useState<string | null>(null);
  const landedTimer = useRef<number | null>(null);
  const wheelSnapTimer = useRef<number | null>(null);
  const [hoverLabel, setHoverLabel] = useState<{
    readonly lines: ReturnType<typeof dropHover>["lines"];
    readonly pointer: Point;
  } | null>(null);
  const [glide, setGlide] = useState(false);
  const glideTimer = useRef<number | null>(null);
  const proxRaf = useRef<number>(0);
  const proxPt = useRef<Point | null>(null);

  const fingers = useRef(new Map<number, Point>());
  const hold = useRef<{ press: Press; readonly target: MenuTarget; timer: number | null } | null>(null);
  const rightRelease = useRef<{ readonly panned: boolean } | null>(null);

  const triggerGlide = () => {
    setGlide(true);
    if (glideTimer.current !== null) window.clearTimeout(glideTimer.current);
    glideTimer.current = window.setTimeout(() => setGlide(false), 280);
  };

  useEffect(() => {
    const forget = () => {
      rightRelease.current = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (renamingRoom) setRenamingRoom(null);
        else if (openWin) setOpenWin(null);
        else if (openMatrices.size > 0) setOpenMatrices(new Set());
      }
    };
    addEventListener("pointerdown", forget, true);
    addEventListener("blur", forget);
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("pointerdown", forget, true);
      removeEventListener("blur", forget);
      removeEventListener("keydown", onKey);
    };
  }, [openWin, openMatrices, renamingRoom]);

  // Proximity-reveal hover zones: room top-third (+ outside halo) reveals actions; bottom-right corner halo reveals resize knob.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const applyProximity = () => {
      proxRaf.current = 0;
      if (!proxPt.current || drag !== null) return;
      const { x: cx, y: cy } = proxPt.current;
      const PAD = 22;
      const TOP_PAD = 34;
      const RSZ_ROOM_R = 38;
      const RSZ_CARD_R = 26;
      for (const roomEl of vp.querySelectorAll<HTMLElement>(".lroom")) {
        const rect = roomEl.getBoundingClientRect();
        const inTop =
          cx >= rect.left - PAD &&
          cx <= rect.right + PAD &&
          cy >= rect.top - TOP_PAD &&
          cy <= rect.top + Math.max(48, rect.height * 0.36);
        const inRsz = Math.hypot(cx - rect.right, cy - rect.bottom) <= RSZ_ROOM_R;
        roomEl.classList.toggle("hot-top", inTop);
        roomEl.classList.toggle("hot-rsz", inRsz);
      }
      for (const cardEl of vp.querySelectorAll<HTMLElement>(".lw")) {
        const rect = cardEl.getBoundingClientRect();
        const inRsz =
          Math.hypot(cx - rect.right, cy - rect.bottom) <= RSZ_CARD_R &&
          cx >= rect.left - 8 &&
          cy >= rect.top - 8;
        cardEl.classList.toggle("hot-rsz", inRsz);
      }
      const fpop = vp.querySelector<HTMLElement>(".fpop");
      if (fpop) {
        const rect = fpop.getBoundingClientRect();
        fpop.classList.toggle("hot-rsz", Math.hypot(cx - rect.right, cy - rect.bottom) <= 36);
      }
    };
    const onMove = (event: PointerEvent) => {
      if (drag !== null) return;
      proxPt.current = { x: event.clientX, y: event.clientY };
      if (!proxRaf.current) proxRaf.current = requestAnimationFrame(applyProximity);
    };
    const onLeave = () => {
      proxPt.current = null;
      for (const el of vp.querySelectorAll(".hot-top, .hot-rsz")) el.classList.remove("hot-top", "hot-rsz");
    };
    vp.addEventListener("pointermove", onMove);
    vp.addEventListener("pointerleave", onLeave);
    return () => {
      vp.removeEventListener("pointermove", onMove);
      vp.removeEventListener("pointerleave", onLeave);
      if (proxRaf.current) cancelAnimationFrame(proxRaf.current);
      proxRaf.current = 0;
    };
  }, [drag]);

  const rooms = useMemo(() => deriveRooms(state, props.hidden), [state, props.hidden]);
  const roomBySig = useMemo(() => new Map(rooms.map((room) => [room.signature, room])), [rooms]);
  const whoEntries = useMemo(() => collectWhoEntries(state), [state]);

  // Keep open stack window synced with current state; close if the stack disappeared.
  const activeStack = useMemo(() => {
    if (!openWin) return null;
    for (const room of rooms) {
      for (const item of room.items) {
        if (item.kind === "stack" && item.stackKey === openWin.stackKey) {
          return { room, stack: item };
        }
      }
    }
    return null;
  }, [openWin, rooms]);

  useEffect(() => {
    if (openWin && !activeStack) setOpenWin(null);
  }, [openWin, activeStack]);

  const toWorld = (clientX: number, clientY: number): Point => ({
    x: (clientX - view.x) / view.s,
    y: (clientY - view.y) / view.s,
  });

  const twoFingers = (): Fingers | null => {
    const [a, b] = [...fingers.current.values()];
    return a && b ? { a, b } : null;
  };

  const markLanded = (id: string) => {
    setLandedId(id);
    if (landedTimer.current !== null) window.clearTimeout(landedTimer.current);
    landedTimer.current = window.setTimeout(() => setLandedId(null), 260);
  };

  const isMobileWidth = () => (viewportRef.current?.clientWidth ?? innerWidth) <= MOBILE_BREAKPOINT;

  const snapMobileToRoom = (room: Room) => {
    const topOffset = document.querySelector("header.bar")?.getBoundingClientRect().bottom ?? 58;
    const vw = viewportRef.current?.clientWidth ?? innerWidth;
    setMobSnapSig(room.signature);
    triggerGlide();
    props.onView(mobileRoomSnapView(room, vw, topOffset));
  };

  const checkMobileSnap = (nextView: View, swipeDx = 0) => {
    if (!isMobileWidth()) {
      if (mobSnapSig !== null) setMobSnapSig(null);
      return;
    }
    if (nextView.s >= MOBILE_SNAP_ZOOM) {
      const vw = viewportRef.current?.clientWidth ?? innerWidth;
      const vh = viewportRef.current?.clientHeight ?? innerHeight;
      const picked = pickMobileSnapRoom(rooms, nextView, vw, vh, mobSnapSig, swipeDx);
      if (picked) snapMobileToRoom(picked);
    } else if (mobSnapSig !== null) {
      setMobSnapSig(null);
    }
  };

  const focusRoom = (room: Room) => {
    if (isMobileWidth()) {
      snapMobileToRoom(room);
      return;
    }
    const area: Box = {
      left: 24,
      top: (document.querySelector("header.bar")?.getBoundingClientRect().bottom ?? 64) + 20,
      right: props.panelOpen && innerWidth > MOBILE_BREAKPOINT ? innerWidth - 440 : innerWidth - 24,
      bottom: innerHeight - 44,
    };
    triggerGlide();
    props.onView(fitView(roomBox(room), area, 0.25, 1.15));
  };

  const endPress = () => {
    const entry = hold.current;
    hold.current = null;
    if (entry?.timer != null) window.clearTimeout(entry.timer);
    return entry;
  };

  const targetAt = (element: Element | null, at: Point): MenuTarget => {
    const card = element?.closest<HTMLElement>("[data-card]")?.dataset["card"];
    if (card) return { _tag: "card", id: card };
    const stackId = element?.closest<HTMLElement>("[data-user-stack]")?.dataset["userStack"];
    if (stackId) return { _tag: "stack", id: stackId };
    const circleId = element?.closest<HTMLElement>("[data-room-circle]")?.dataset["roomCircle"];
    if (circleId) return { _tag: "circle", id: circleId };
    const roomSig = element?.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"];
    if (roomSig) {
      const room = roomBySig.get(roomSig);
      if (room) {
        return {
          _tag: "room",
          signature: room.signature,
          circleIds: room.circleIds,
          title: room.title,
        };
      }
    }
    return { _tag: "map", at };
  };

  const toggleMatrix = (signature: string) => {
    setOpenMatrices((prev) => {
      const next = new Set(prev);
      if (next.has(signature)) next.delete(signature);
      else next.add(signature);
      return next;
    });
  };

  /** Drops a dragged `WhoEntry` onto a room (and optional explicit tier row inside an Access Matrix). */
  const dropWhoIntoRoom = (entry: WhoEntry, room: Room, wantedTier: Level | null) => {
    if (room.isPrivate) {
      props.onError("Private holds unshared cards. Drop into a shared room instead.");
      return;
    }
    const targetCircle =
      (wantedTier ? room.circles.find((circle) => circle.level === wantedTier) : room.circles[0]) ?? null;

    if (entry.machineId && targetCircle) {
      props.onJoinMachineToCircle(entry.machineId, targetCircle);
      return;
    }

    if (targetCircle) {
      if (targetCircle.members.some((member) => memberKey(member) === entry.key)) {
        props.onError(`${entry.label} is already in ${targetCircle.name}.`);
        return;
      }
      const nextCircle: Circle = { ...targetCircle, members: [...targetCircle.members, entry.member] };
      const lockout = lockoutReason(targetCircle, nextCircle, state);
      if (lockout) {
        props.onError(lockout);
        return;
      }
      const edits: Array<Edit> = [{ _tag: "circle", id: targetCircle.id, after: nextCircle }];
      const reason = refusal(state, edits);
      if (reason) {
        props.onError(reason);
        return;
      }
      const diffs = shareDiff(state, applyChanges(state, resolveEdits(state, edits)));
      props.onCommit(edits, diffs, `Added ${entry.label} to ${targetCircle.name}.`);
      return;
    }

    // Room has no circle at `wantedTier` yet: create one for this room's cards in one atomic revision.
    const tier: Level = wantedTier ?? "view";
    const newId = `c-${crypto.randomUUID().slice(0, 8)}`;
    const newCircle: Circle = {
      ...NEW_CIRCLE,
      id: newId,
      name: `${room.title} · ${tier}`,
      color: CIRCLE_COLORS[state.circles.size % CIRCLE_COLORS.length] ?? "#6C5CE7",
      level: tier,
      members: [entry.member],
      x: Math.round(room.x + room.width / 2),
      y: Math.round(room.y + room.height / 2),
      r: 220,
    };
    const cardsInRoom = [...state.resources.values()].filter((resource) => {
      const held = normalizeMembership(state.memberships.get(resource.id) ?? []);
      return held.join(",") === room.circleIds.join(",");
    });
    const edits: Array<Edit> = [
      { _tag: "circle", id: newId, after: newCircle },
      ...cardsInRoom.map((resource): Edit => ({
        _tag: "membership",
        id: resource.id,
        after: normalizeMembership([...(state.memberships.get(resource.id) ?? []), newId]),
      })),
    ];
    const reason = refusal(state, edits);
    if (reason) {
      props.onError(reason);
      return;
    }
    const diffs = shareDiff(state, applyChanges(state, resolveEdits(state, edits)));
    props.onCommit(edits, diffs, `Added ${entry.label} at ${tier} to ${room.title}.`);
  };

  const commitRoomRename = () => {
    if (!renamingRoom) return;
    const circle = state.circles.get(renamingRoom.circleId);
    const nextName = renamingRoom.value.trim().slice(0, 80);
    setRenamingRoom(null);
    if (!circle || !nextName || nextName === circle.name) return;
    props.onCommit(
      [{ _tag: "circle", id: circle.id, after: { ...circle, name: nextName } }],
      [],
      `Renamed ${circle.name} to ${nextName}.`,
    );
  };

  const openMenuAt = (target: MenuTarget, at: Point) =>
    props.onMenu({ target, anchor: { left: at.x, top: at.y, width: 0, height: 0 } });

  const beginPress = (event: PointerEvent, then?: () => void) => {
    endPress();
    const start = { x: event.clientX, y: event.clientY };
    const entry = {
      press: startPress(start),
      target: targetAt(event.target as Element, toWorld(event.clientX, event.clientY)),
      timer: null as number | null,
    };
    if (event.pointerType === "touch") {
      entry.timer = window.setTimeout(() => {
        entry.timer = null;
        entry.press = stepPress(entry.press, { type: "elapsed" });
        then?.();
        openMenuAt(entry.target, start);
      }, HOLD_MS);
    }
    hold.current = entry;
  };

  const openStackPopup = (room: Room, item: Extract<RoomItem, { kind: "stack" }>, anchorEl: HTMLElement) => {
    const rect = anchorEl.getBoundingClientRect();
    const winW = ROOM_GRID.pad * 2 + cellPxW(item.winCols) + 12;
    const winH = 44 + ROOM_GRID.pad * 2 + cellPxH(item.winRows) + 12;
    const x = Math.max(12, Math.min(innerWidth - winW - 12, Math.round(rect.left)));
    const y = Math.max(68, Math.min(innerHeight - winH - 24, Math.round(rect.bottom + 8)));
    setRenameDraft(item.userStack?.name ?? "");
    setOpenWin({ stackKey: item.stackKey, roomSignature: room.signature, x, y });
  };

  /** Computes the drop target under `(clientX, clientY)` for a card drag. */
  const hitDropTarget = (
    clientX: number,
    clientY: number,
    dragged: ReadonlySet<string>,
    clicked: string,
  ): {
    readonly target: DropTarget;
    readonly roomSig: string | null;
    readonly cardId: string | null;
    readonly intoOpenStack: boolean;
  } => {
    const els = document.elementsFromPoint(clientX, clientY);
    const top = els.find((el) => {
      const cardId = el.closest<HTMLElement>("[data-card]")?.dataset["card"];
      return !cardId || !dragged.has(cardId);
    });
    if (top?.closest(".overlay-panel, header.bar")) {
      return { target: { _tag: "away" }, roomSig: null, cardId: null, intoOpenStack: false };
    }
    // Dropping onto an open user stack window stacks with its first member.
    if (activeStack?.stack.userStack && top?.closest(".fpop")) {
      const firstMember = activeStack.stack.members[0]?.id;
      if (firstMember && !dragged.has(firstMember)) {
        return {
          target: { _tag: "card", id: firstMember },
          roomSig: activeStack.room.signature,
          cardId: null,
          intoOpenStack: true,
        };
      }
      return { target: { _tag: "away" }, roomSig: null, cardId: null, intoOpenStack: false };
    }
    // Dropping onto another card stacks onto it (K-522).
    const hitCard = top?.closest<HTMLElement>(".world [data-card]")?.dataset["card"];
    if (hitCard && hitCard !== clicked && !dragged.has(hitCard)) {
      const hitRoomSig = top?.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? null;
      return {
        target: { _tag: "card", id: hitCard },
        roomSig: hitRoomSig,
        cardId: hitCard,
        intoOpenStack: false,
      };
    }
    // Dropping onto a user stack tile stacks onto its first member.
    const hitStackCard = top?.closest<HTMLElement>(".world [data-stack-first]")?.dataset["stackFirst"];
    if (hitStackCard && !dragged.has(hitStackCard)) {
      const hitRoomSig = top?.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? null;
      return {
        target: { _tag: "card", id: hitStackCard },
        roomSig: hitRoomSig,
        cardId: hitStackCard,
        intoOpenStack: false,
      };
    }
    // Dropping onto a room (shared or flush Private zone).
    const roomSig = top?.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? null;
    if (roomSig) {
      const room = roomBySig.get(roomSig);
      if (room?.isPrivate) {
        return { target: { _tag: "tray" }, roomSig, cardId: null, intoOpenStack: false };
      }
      if (room) {
        return {
          target: { _tag: "map", circles: room.circleIds },
          roomSig,
          cardId: null,
          intoOpenStack: false,
        };
      }
    }
    return { target: { _tag: "away" }, roomSig: null, cardId: null, intoOpenStack: false };
  };

  /** Maps a pointer drop inside a room grid to grid-local `(lx, ly)` and `(col, row)`. */
  const gridPointAt = (
    roomSig: string,
    clientX: number,
    clientY: number,
  ): { readonly col: number; readonly row: number; readonly lx: number; readonly ly: number } | null => {
    const room = roomBySig.get(roomSig);
    const gridEl = viewportRef.current?.querySelector<HTMLElement>(
      `[data-grid-room="${CSS.escape(roomSig)}"]`,
    );
    if (!room || !gridEl) return null;
    const rect = gridEl.getBoundingClientRect();
    const lx = (clientX - rect.left) / view.s - ROOM_GRID.pad;
    const ly = (clientY - rect.top) / view.s - ROOM_GRID.pad;
    const col = Math.max(0, Math.min(room.cols - 1, Math.floor(lx / (ROOM_GRID.cellW + ROOM_GRID.gap))));
    const row = Math.max(0, Math.floor(ly / (ROOM_GRID.cellH + ROOM_GRID.gap)));
    return { col, row, lx, ly };
  };

  /** Builds layout edits for every displaced neighbor in `pushedMap`. */
  const pushedLayoutEdits = (
    room: Room,
    pushedMap: ReadonlyMap<string, { readonly col: number; readonly row: number }>,
  ): Array<Edit> => {
    const edits: Array<Edit> = [];
    for (const [id, pos] of pushedMap) {
      const item = room.items.find((each) => each.id === id);
      if (!item) continue;
      if (item.kind === "card") {
        edits.push({
          _tag: "layout",
          id: cardLayoutKey(item.id),
          after: { _tag: "card", col: pos.col, row: pos.row, w: item.w, h: item.h },
        });
      } else if (item.userStack) {
        edits.push({
          _tag: "layout",
          id: stackLayoutKey(item.userStack.id),
          after: {
            _tag: "stack",
            col: pos.col,
            row: pos.row,
            w: item.w,
            h: item.h,
            winCols: item.winCols,
            winRows: item.winRows,
          },
        });
      }
    }
    return edits;
  };

  const onPointerDown = (event: PointerEvent) => {
    const target = event.target as HTMLElement;

    // Click outside an open Stack mini-canvas window closes it cleanly!
    if (openWin && !target.closest(".fpop, .menu, .dialog, .toast")) {
      setOpenWin(null);
    }
    // Click outside an open Access Matrix popover closes it cleanly (keep open when using Who drawer).
    if (
      openMatrices.size > 0 &&
      !target.closest(".sk-matrix, [data-act='roomsock'], .pier, .who-fab, .menu, .dialog")
    ) {
      setOpenMatrices(new Set());
    }

    // Ignore clicks on buttons, inputs, or overlay controls.
    if (target.closest("button, input, textarea, .rooms-ctl, .pier, .who-fab, .sk-matrix")) return;

    endPress();
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Uncapturable pointer still drags inside the viewport.
    }

    if (event.pointerType === "touch") {
      const both = fingerDown(
        fingers.current,
        event.pointerId,
        { x: event.clientX, y: event.clientY },
        event.isPrimary,
      );
      if (both) {
        props.onMenu(null);
        setHoverLabel(null);
        setOverRoomSig(null);
        setOverCardId(null);
        setDrag({ type: "pinch", from: both, view });
        return;
      }
    }

    if (event.button === 1 || event.button === 2) {
      if (event.button === 2) beginPress(event);
      setDrag({ type: "pan", sx: event.clientX, sy: event.clientY, view });
      return;
    }

    // 1. Resize stack window
    const rszStack = target.closest<HTMLElement>("[data-rsz-stack]");
    if (rszStack && activeStack?.stack.userStack) {
      event.preventDefault();
      setDrag({
        type: "resizeStackWin",
        stackId: activeStack.stack.userStack.id,
        col: activeStack.stack.col,
        row: activeStack.stack.row,
        w: activeStack.stack.w,
        h: activeStack.stack.h,
        startClient: { x: event.clientX, y: event.clientY },
        startCols: activeStack.stack.winCols,
        startRows: activeStack.stack.winRows,
        winCols: activeStack.stack.winCols,
        winRows: activeStack.stack.winRows,
      });
      return;
    }

    // 2. Move open stack window by its header
    if (target.closest("[data-drag-fpop]") && openWin) {
      event.preventDefault();
      setDrag({
        type: "moveStackWin",
        startClient: { x: event.clientX, y: event.clientY },
        origin: { x: openWin.x, y: openWin.y },
        current: { x: openWin.x, y: openWin.y },
      });
      return;
    }

    // 2.5. Resize card widget corner knob
    const rszCardEl = target.closest<HTMLElement>("[data-rsz-card]");
    if (rszCardEl) {
      const cardId = rszCardEl.dataset["rszCard"] ?? "";
      const roomSig = rszCardEl.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? "";
      const room = roomBySig.get(roomSig);
      const item = room?.items.find((each) => each.kind === "card" && each.id === cardId);
      if (room && item?.kind === "card") {
        event.preventDefault();
        setDrag({
          type: "resizeCard",
          roomSignature: room.signature,
          cardId: item.id,
          col: item.col,
          row: item.row,
          startClient: { x: event.clientX, y: event.clientY },
          startW: item.w,
          startH: item.h,
          w: item.w,
          h: item.h,
        });
      }
      return;
    }

    // 3. Resize room knob
    const rszRoomSig = target.closest<HTMLElement>("[data-rsz-room]")?.dataset["rszRoom"];
    if (rszRoomSig) {
      const room = roomBySig.get(rszRoomSig);
      if (room) {
        event.preventDefault();
        setDrag({
          type: "resizeRoom",
          signature: room.signature,
          originX: room.x,
          originY: room.y,
          startClient: { x: event.clientX, y: event.clientY },
          startCols: room.cols,
          startRows: room.rows,
          cols: room.cols,
          rows: room.rows,
        });
      }
      return;
    }

    // 4. Drag room by title tab
    const dragRoomSig = target.closest<HTMLElement>("[data-drag-room]")?.dataset["dragRoom"];
    if (dragRoomSig) {
      const room = roomBySig.get(dragRoomSig);
      if (room) {
        event.preventDefault();
        setDrag({
          type: "room",
          signature: room.signature,
          startWorld: toWorld(event.clientX, event.clientY),
          origin: { x: room.x, y: room.y },
          cols: room.cols,
          rows: room.rows,
          current: { x: room.x, y: room.y },
          moved: false,
        });
      }
      return;
    }

    // 5. Drag a card inside an open stack window
    const fcardEl = target.closest<HTMLElement>("[data-fcard]");
    if (fcardEl && activeStack) {
      const id = fcardEl.dataset["fcard"] ?? "";
      if (id) {
        event.preventDefault();
        if (event.pointerType === "touch") beginPress(event);
        setDrag({
          type: "cards",
          ids: [id],
          fromStackId: activeStack.stack.userStack?.id ?? null,
          sourceRoom: activeStack.room.signature,
          clicked: id,
          movingItemId: id,
          movingW: 2,
          movingH: 1,
          startClient: { x: event.clientX, y: event.clientY },
          pointer: { x: event.clientX, y: event.clientY },
          lastX: event.clientX,
          tilt: -2,
          combine: Boolean(event[ALONE_KEY.property]),
          moved: false,
        });
      }
      return;
    }

    // 6. Drag a card or stack tile inside a room
    const cardEl = target.closest<HTMLElement>(".world [data-card]");
    if (cardEl) {
      const id = cardEl.dataset["card"] ?? "";
      const roomSig = cardEl.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? PRIVATE_ROOM_KEY;
      const room = roomBySig.get(roomSig);
      const item = room?.items.find((each) => each.kind === "card" && each.id === id);
      if (event.shiftKey) {
        const cards = new Set(props.selection.cards);
        if (cards.has(id)) cards.delete(id);
        else cards.add(id);
        props.onSelect({ cards, circle: null });
        return;
      }
      const ids = props.selection.cards.has(id) ? [...props.selection.cards] : [id];
      if (event.pointerType === "touch") beginPress(event);
      setDrag({
        type: "cards",
        ids,
        fromStackId: null,
        sourceRoom: roomSig,
        clicked: id,
        movingItemId: item?.id ?? id,
        movingW: item?.w ?? 2,
        movingH: item?.h ?? 1,
        startClient: { x: event.clientX, y: event.clientY },
        pointer: { x: event.clientX, y: event.clientY },
        lastX: event.clientX,
        tilt: -2,
        combine: Boolean(event[ALONE_KEY.property]),
        moved: false,
      });
      return;
    }

    const stackEl = target.closest<HTMLElement>(".world [data-stack-key]");
    if (stackEl) {
      const stackKey = stackEl.dataset["stackKey"] ?? "";
      const roomSig = stackEl.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? PRIVATE_ROOM_KEY;
      const room = roomBySig.get(roomSig);
      const item = room?.items.find((each) => each.kind === "stack" && each.stackKey === stackKey);
      if (item?.kind === "stack") {
        const ids = item.members.map((member) => member.id);
        if (event.pointerType === "touch") beginPress(event);
        setDrag({
          type: "cards",
          ids,
          fromStackId: null,
          sourceRoom: roomSig,
          clicked: ids[0] ?? "",
          movingItemId: item.id,
          movingW: item.w,
          movingH: item.h,
          startClient: { x: event.clientX, y: event.clientY },
          pointer: { x: event.clientX, y: event.clientY },
          lastX: event.clientX,
          tilt: -2,
          combine: Boolean(event[ALONE_KEY.property]),
          moved: false,
        });
      }
      return;
    }

    // 7. Shift+drag on empty canvas = box select; plain drag = smooth canvas pan
    if (event.shiftKey) {
      const world = toWorld(event.clientX, event.clientY);
      setDrag({ type: "box", start: world, end: world, base: props.selection.cards });
      return;
    }
    if (event.pointerType === "touch") beginPress(event);
    setDrag({ type: "pan", sx: event.clientX, sy: event.clientY, view });
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch" && fingers.current.has(event.pointerId)) {
      fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (hold.current) {
      hold.current.press = stepPress(hold.current.press, {
        type: "move",
        at: { x: event.clientX, y: event.clientY },
      });
      if (hold.current.press.phase === "moved" && hold.current.timer != null) {
        window.clearTimeout(hold.current.timer);
        hold.current.timer = null;
      }
    }
    if (!drag) return;

    if (drag.type === "pinch") {
      const nowFingers = twoFingers();
      if (nowFingers) props.onView(pinchView(drag.view, drag.from, nowFingers));
      return;
    }
    if (drag.type === "pan") {
      props.onView({
        ...drag.view,
        x: drag.view.x + (event.clientX - drag.sx),
        y: drag.view.y + (event.clientY - drag.sy),
      });
      return;
    }
    if (drag.type === "box") {
      setDrag({ ...drag, end: toWorld(event.clientX, event.clientY) });
      return;
    }
    if (drag.type === "moveStackWin") {
      const x = Math.max(8, Math.min(innerWidth - 180, drag.origin.x + (event.clientX - drag.startClient.x)));
      const y = Math.max(
        56,
        Math.min(innerHeight - 120, drag.origin.y + (event.clientY - drag.startClient.y)),
      );
      drag.current = { x, y };
      setOpenWin((prev) => (prev ? { ...prev, x, y } : null));
      return;
    }
    if (drag.type === "resizeStackWin") {
      const dx = event.clientX - drag.startClient.x;
      const dy = event.clientY - drag.startClient.y;
      const winCols = Math.max(
        2,
        Math.min(6, drag.startCols + Math.round(dx / (ROOM_GRID.cellW + ROOM_GRID.gap))),
      );
      const winRows = Math.max(
        1,
        Math.min(8, drag.startRows + Math.round(dy / (ROOM_GRID.cellH + ROOM_GRID.gap))),
      );
      if (winCols !== drag.winCols || winRows !== drag.winRows) {
        setDrag({ ...drag, winCols, winRows });
      }
      return;
    }
    if (drag.type === "room") {
      const world = toWorld(event.clientX, event.clientY);
      const dx = world.x - drag.startWorld.x;
      const dy = world.y - drag.startWorld.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      const next = { x: Math.round(drag.origin.x + dx), y: Math.round(drag.origin.y + dy) };
      setDrag({ ...drag, current: next, moved: true });
      return;
    }
    if (drag.type === "resizeRoom") {
      const dx = (event.clientX - drag.startClient.x) / view.s;
      const dy = (event.clientY - drag.startClient.y) / view.s;
      const cols = Math.max(
        ROOM_GRID.minCols,
        Math.min(ROOM_GRID.maxCols, drag.startCols + Math.round(dx / (ROOM_GRID.cellW + ROOM_GRID.gap))),
      );
      const rows = Math.max(
        ROOM_GRID.minRows,
        Math.min(20, drag.startRows + Math.round(dy / (ROOM_GRID.cellH + ROOM_GRID.gap))),
      );
      if (cols !== drag.cols || rows !== drag.rows) {
        setDrag({ ...drag, cols, rows });
      }
      return;
    }
    if (drag.type === "who") {
      const dist = Math.hypot(event.clientX - drag.startClient.x, event.clientY - drag.startClient.y);
      if (!drag.moved && dist < 5) return;
      const pointer = { x: event.clientX, y: event.clientY };
      setDrag({ ...drag, moved: true, pointer });
      const els = document.elementsFromPoint(event.clientX, event.clientY);
      const matrixEl = els.find((el) => el instanceof HTMLElement && el.dataset["dropMatrix"]) as
        HTMLElement | undefined;
      if (matrixEl?.dataset["dropMatrix"]) {
        const [sig = "", lv = ""] = matrixEl.dataset["dropMatrix"].split(":");
        setOverMatrixTarget({ roomSig: sig, level: lv as Level });
        setOverRoomSig(sig);
        return;
      }
      setOverMatrixTarget(null);
      const roomEl = els.find((el) => el instanceof HTMLElement && el.dataset["roomSig"]) as
        HTMLElement | undefined;
      setOverRoomSig(roomEl?.dataset["roomSig"] ?? null);
      return;
    }

    if (drag.type === "resizeCard") {
      const room = roomBySig.get(drag.roomSignature);
      if (!room) return;
      const dx = (event.clientX - drag.startClient.x) / view.s;
      const dy = (event.clientY - drag.startClient.y) / view.s;
      const next = snapCardSpan(dx, dy, drag.startW, drag.startH, room.cols);
      if (next.w !== drag.w || next.h !== drag.h) {
        setDrag({ ...drag, w: next.w, h: next.h });
        const pushed = computePushLayout(
          room.items,
          room.cols,
          room.rows,
          drag.cardId,
          drag.col,
          drag.row,
          next.w,
          next.h,
        );
        setPushPreview({
          roomSig: room.signature,
          col: pushed.col,
          row: pushed.row,
          w: pushed.w,
          h: pushed.h,
          pushedMap: pushed.pushedMap,
          edgeBar: null,
        });
      }
      return;
    }

    if (drag.type === "cards") {
      const dist = Math.hypot(event.clientX - drag.startClient.x, event.clientY - drag.startClient.y);
      if (!drag.moved && dist < 5) return;
      const pointer = { x: event.clientX, y: event.clientY };
      const vx = event.clientX - drag.lastX;
      const desiredTilt = Math.max(-6.5, Math.min(6.5, vx * 0.42 - 1.4));
      const tilt = drag.tilt * 0.65 + desiredTilt * 0.35;
      const combine = Boolean(event[ALONE_KEY.property]);
      setDrag({ ...drag, moved: true, pointer, lastX: event.clientX, tilt, combine });

      const dragged = new Set(drag.ids);
      const hit = hitDropTarget(event.clientX, event.clientY, dragged, drag.clicked);
      const dstRoom = hit.roomSig ? roomBySig.get(hit.roomSig) : undefined;
      const srcRoom = roomBySig.get(drag.sourceRoom);

      // Logical-grid center vs edge detection inside a room (zero transition flicker!).
      let effectiveTarget: DropTarget = hit.target;
      let stackCardId: string | null = null;
      let nextPush: typeof pushPreview = null;
      const combining =
        combine &&
        dstRoom !== undefined &&
        !dstRoom.isPrivate &&
        srcRoom !== undefined &&
        !srcRoom.isPrivate &&
        dstRoom.signature !== srcRoom.signature;

      if (combining && dstRoom && srcRoom) {
        const merged = normalizeMembership([...srcRoom.circleIds, ...dstRoom.circleIds]);
        effectiveTarget = { _tag: "map", circles: merged };
      } else if (dstRoom && !hit.intoOpenStack) {
        const pt = gridPointAt(dstRoom.signature, event.clientX, event.clientY);
        if (pt) {
          const ignoreId = dstRoom.signature === drag.sourceRoom ? drag.movingItemId : null;
          const logical = logicalCardHit(dstRoom.items, pt.lx, pt.ly, ignoreId);
          if (logical?.zone === "center") {
            const targetCardId =
              logical.item.kind === "card" ? logical.item.id : (logical.item.members[0]?.id ?? null);
            if (targetCardId && !dragged.has(targetCardId)) {
              stackCardId = targetCardId;
              effectiveTarget = { _tag: "card", id: targetCardId };
            }
          } else {
            const targetCell = logical
              ? edgeInsertCell(logical.item, logical.zone, drag.movingW, drag.movingH, dstRoom.cols)
              : { col: pt.col, row: pt.row };
            const pushed = computePushLayout(
              dstRoom.items,
              dstRoom.cols,
              dstRoom.rows,
              ignoreId,
              targetCell.col,
              targetCell.row,
              drag.movingW,
              drag.movingH,
            );
            nextPush = {
              roomSig: dstRoom.signature,
              col: pushed.col,
              row: pushed.row,
              w: pushed.w,
              h: pushed.h,
              pushedMap: pushed.pushedMap,
              edgeBar: logical ? { item: logical.item, edge: logical.zone } : null,
            };
            effectiveTarget = dstRoom.isPrivate
              ? { _tag: "tray" }
              : { _tag: "map", circles: dstRoom.circleIds };
          }
        }
      }

      setOverRoomSig(hit.roomSig);
      setOverCombine(combining);
      setOverCardId(stackCardId);
      setOverStackWin(hit.intoOpenStack);
      setPushPreview(nextPush);

      const moves = new Map<string, Point>();
      const world = toWorld(event.clientX, event.clientY);
      for (const id of drag.ids) moves.set(id, { x: Math.round(world.x), y: Math.round(world.y) });
      const info = dropHover(state, moves, effectiveTarget, now);
      if (combining && dstRoom && srcRoom) {
        setHoverLabel({
          lines: [
            { text: `${ALONE_KEY.label} Combine → ${srcRoom.title} + ${dstRoom.title}` },
            ...info.lines,
          ],
          pointer,
        });
      } else if (info.lines.length > 0) {
        setHoverLabel({ lines: info.lines, pointer });
      } else if (nextPush?.edgeBar) {
        setHoverLabel({ lines: [{ text: "⇄ Push aside" }], pointer });
      } else if (dstRoom && dstRoom.signature !== drag.sourceRoom) {
        setHoverLabel({
          lines: [{ text: dstRoom.isPrivate ? "Move to Private" : `Move to ${dstRoom.title}` }],
          pointer,
        });
      } else {
        setHoverLabel(null);
      }
    }
  };

  const clearDragFeedback = () => {
    setOverRoomSig(null);
    setOverCombine(false);
    setOverCardId(null);
    setOverStackWin(false);
    setOverMatrixTarget(null);
    setPushPreview(null);
    setHoverLabel(null);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (event.pointerType === "touch") fingers.current.delete(event.pointerId);
    const held = endPress();
    if (held && event.button === 2) {
      const panned = held.press.phase === "moved";
      rightRelease.current = { panned };
      if (!panned) openMenuAt(held.target, { x: event.clientX, y: event.clientY });
      setDrag(null);
      clearDragFeedback();
      return;
    }

    if (!drag) return;
    const finished = drag;
    setDrag(null);
    clearDragFeedback();

    if (finished.type === "pan") {
      if (isMobileWidth()) {
        const swipeDx = event.clientX - finished.sx;
        checkMobileSnap(view, swipeDx);
      }
      return;
    }

    if (finished.type === "pinch") {
      if (isMobileWidth()) checkMobileSnap(view, 0);
      return;
    }

    if (finished.type === "resizeCard") {
      const room = roomBySig.get(finished.roomSignature);
      if (room && (finished.w !== finished.startW || finished.h !== finished.startH)) {
        const pushed = computePushLayout(
          room.items,
          room.cols,
          room.rows,
          finished.cardId,
          finished.col,
          finished.row,
          finished.w,
          finished.h,
        );
        const edits: Array<Edit> = [
          {
            _tag: "layout",
            id: cardLayoutKey(finished.cardId),
            after: {
              _tag: "card",
              col: pushed.col,
              row: pushed.row,
              w: pushed.w,
              h: pushed.h,
            },
          },
          ...pushedLayoutEdits(room, pushed.pushedMap),
        ];
        props.onCommit(edits, []);
        markLanded(finished.cardId);
      }
      return;
    }

    if (finished.type === "who") {
      if (!finished.moved) {
        setHighlightWho((prev) => (prev === finished.entry.key ? null : finished.entry.key));
        return;
      }
      const els = document.elementsFromPoint(event.clientX, event.clientY);
      const matrixEl = els.find((el) => el instanceof HTMLElement && el.dataset["dropMatrix"]) as
        HTMLElement | undefined;
      if (matrixEl?.dataset["dropMatrix"]) {
        const [sig = "", lv = ""] = matrixEl.dataset["dropMatrix"].split(":");
        const room = roomBySig.get(sig);
        if (room) dropWhoIntoRoom(finished.entry, room, lv as Level);
        return;
      }
      const roomEl = els.find((el) => el instanceof HTMLElement && el.dataset["roomSig"]) as
        HTMLElement | undefined;
      const room = roomEl?.dataset["roomSig"] ? roomBySig.get(roomEl.dataset["roomSig"]) : undefined;
      if (room) dropWhoIntoRoom(finished.entry, room, null);
      return;
    }

    if (finished.type === "box") {
      const left = Math.min(finished.start.x, finished.end.x);
      const right = Math.max(finished.start.x, finished.end.x);
      const top = Math.min(finished.start.y, finished.end.y);
      const bottom = Math.max(finished.start.y, finished.end.y);
      const cards = new Set(finished.base);
      for (const room of rooms) {
        for (const item of room.items) {
          const ids = item.kind === "card" ? [item.id] : item.members.map((m) => m.id);
          const box = cardBoxInRooms([room], ids[0] ?? "");
          if (box && box.right >= left && box.left <= right && box.bottom >= top && box.top <= bottom) {
            for (const id of ids) cards.add(id);
          }
        }
      }
      props.onSelect({ cards, circle: null });
      return;
    }

    if (finished.type === "room") {
      if (finished.moved) {
        const edits: Array<Edit> = [
          {
            _tag: "layout",
            id: roomLayoutKey(finished.signature),
            after: {
              _tag: "room",
              x: finished.current.x,
              y: finished.current.y,
              cols: finished.cols,
              rows: finished.rows,
            },
          },
        ];
        props.onCommit(edits, []);
      } else {
        const room = roomBySig.get(finished.signature);
        if (room && room.circles.length === 1 && room.circles[0]) {
          props.onSelect({ cards: new Set(), circle: room.circles[0].id });
        }
      }
      return;
    }

    if (finished.type === "resizeRoom") {
      if (finished.cols !== finished.startCols || finished.rows !== finished.startRows) {
        props.onCommit(
          [
            {
              _tag: "layout",
              id: roomLayoutKey(finished.signature),
              after: {
                _tag: "room",
                x: finished.originX,
                y: finished.originY,
                cols: finished.cols,
                rows: finished.rows,
              },
            },
          ],
          [],
        );
      }
      return;
    }

    if (finished.type === "resizeStackWin") {
      if (finished.winCols !== finished.startCols || finished.winRows !== finished.startRows) {
        props.onCommit(
          [
            {
              _tag: "layout",
              id: stackLayoutKey(finished.stackId),
              after: {
                _tag: "stack",
                col: finished.col,
                row: finished.row,
                w: finished.w,
                h: finished.h,
                winCols: finished.winCols,
                winRows: finished.winRows,
              },
            },
          ],
          [],
        );
      }
      return;
    }

    if (finished.type === "cards") {
      if (!finished.moved) {
        // Plain click on card or stack tile.
        const targetEl = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
        const stackTile = targetEl?.closest<HTMLElement>(".world [data-stack-key]");
        if (stackTile && !finished.fromStackId) {
          const stackKey = stackTile.dataset["stackKey"] ?? "";
          const roomSig = stackTile.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? "";
          const room = roomBySig.get(roomSig);
          const item = room?.items.find((each) => each.kind === "stack" && each.stackKey === stackKey);
          if (room && item?.kind === "stack") {
            openStackPopup(room, item, stackTile);
            return;
          }
        }
        const selection: Selection = { cards: new Set([finished.clicked]), circle: null };
        if (event.pointerType === "touch") props.onTapSelect(selection);
        else props.onSelect(selection);
        return;
      }

      const dragged = new Set(finished.ids);
      const hit = hitDropTarget(event.clientX, event.clientY, dragged, finished.clicked);
      const world = toWorld(event.clientX, event.clientY);
      const dstRoom = hit.roomSig ? roomBySig.get(hit.roomSig) : undefined;
      const srcRoom = roomBySig.get(finished.sourceRoom);

      // Dragging a card out of an open user stack window onto a room: pull out + move in one revision!
      if (finished.fromStackId && !hit.intoOpenStack && dstRoom) {
        const stack = state.stacks.get(finished.fromStackId);
        const cardId = finished.ids[0];
        if (stack && cardId) {
          const rest = stack.members.filter((member) => member !== cardId);
          const edits: Array<Edit> = [
            { _tag: "stack", id: stack.id, after: rest.length > 1 ? { ...stack, members: rest } : null },
            {
              _tag: "membership",
              id: cardId,
              after: dstRoom.isPrivate ? null : [...dstRoom.circleIds],
            },
            {
              _tag: "place",
              id: cardId,
              after: dstRoom.isPrivate ? null : { x: Math.round(world.x), y: Math.round(world.y) },
            },
          ];
          const pt = gridPointAt(dstRoom.signature, event.clientX, event.clientY);
          if (pt) {
            const existing = state.layout?.get(cardLayoutKey(cardId));
            const w = existing?._tag === "card" ? existing.w : 2;
            const h = existing?._tag === "card" ? existing.h : 1;
            const pushed = computePushLayout(
              dstRoom.items,
              dstRoom.cols,
              dstRoom.rows,
              null,
              pt.col,
              pt.row,
              w,
              h,
            );
            edits.push(
              {
                _tag: "layout",
                id: cardLayoutKey(cardId),
                after: { _tag: "card", col: pushed.col, row: pushed.row, w: pushed.w, h: pushed.h },
              },
              ...pushedLayoutEdits(dstRoom, pushed.pushedMap),
            );
          }
          const diffs = shareDiff(state, applyChanges(state, resolveEdits(state, edits)));
          props.onCommit(
            edits,
            diffs,
            `Pulled ${state.resources.get(cardId)?.name ?? cardId} into ${dstRoom.title}.`,
          );
          markLanded(cardId);
          if (rest.length <= 1) setOpenWin(null);
          return;
        }
      }

      // ⌘+Drag = Sum: combine source room's circles with target room's circles!
      const combining =
        Boolean(event[ALONE_KEY.property] || finished.combine) &&
        dstRoom !== undefined &&
        !dstRoom.isPrivate &&
        srcRoom !== undefined &&
        !srcRoom.isPrivate &&
        dstRoom.signature !== srcRoom.signature;
      if (combining && dstRoom && srcRoom) {
        const merged = normalizeMembership([...srcRoom.circleIds, ...dstRoom.circleIds]);
        const moves = new Map<string, Point>();
        for (const id of finished.ids) moves.set(id, { x: Math.round(world.x), y: Math.round(world.y) });
        props.onDrop(moves, { _tag: "map", circles: merged });
        markLanded(finished.movingItemId);
        return;
      }

      // Logical-grid center (stack) vs edge/free-cell push-aside drop!
      if (!finished.fromStackId && dstRoom && !hit.intoOpenStack) {
        const pt = gridPointAt(dstRoom.signature, event.clientX, event.clientY);
        if (pt) {
          const ignoreId = dstRoom.signature === finished.sourceRoom ? finished.movingItemId : null;
          const logical = logicalCardHit(dstRoom.items, pt.lx, pt.ly, ignoreId);
          if (logical?.zone === "center") {
            const targetCardId =
              logical.item.kind === "card" ? logical.item.id : (logical.item.members[0]?.id ?? null);
            if (targetCardId && !dragged.has(targetCardId)) {
              const moves = new Map<string, Point>();
              for (const id of finished.ids)
                moves.set(id, { x: Math.round(world.x), y: Math.round(world.y) });
              props.onDrop(moves, { _tag: "card", id: targetCardId });
              return;
            }
          } else if (dstRoom.signature === finished.sourceRoom) {
            // Same-room edge push-aside or free cell snap: persist moved item + all pushed neighbors atomically!
            const targetCell = logical
              ? edgeInsertCell(logical.item, logical.zone, finished.movingW, finished.movingH, dstRoom.cols)
              : { col: pt.col, row: pt.row };
            const pushed = computePushLayout(
              dstRoom.items,
              dstRoom.cols,
              dstRoom.rows,
              finished.movingItemId,
              targetCell.col,
              targetCell.row,
              finished.movingW,
              finished.movingH,
            );
            const item = dstRoom.items.find((each) => each.id === finished.movingItemId);
            const edits: Array<Edit> = [];
            if (item?.kind === "card") {
              edits.push({
                _tag: "layout",
                id: cardLayoutKey(item.id),
                after: { _tag: "card", col: pushed.col, row: pushed.row, w: pushed.w, h: pushed.h },
              });
            } else if (item?.kind === "stack" && item.userStack) {
              edits.push({
                _tag: "layout",
                id: stackLayoutKey(item.userStack.id),
                after: {
                  _tag: "stack",
                  col: pushed.col,
                  row: pushed.row,
                  w: pushed.w,
                  h: pushed.h,
                  winCols: item.winCols,
                  winRows: item.winRows,
                },
              });
            }
            edits.push(...pushedLayoutEdits(dstRoom, pushed.pushedMap));
            if (edits.length > 0) {
              props.onCommit(edits, []);
              markLanded(finished.movingItemId);
            }
            return;
          }
        }
      }

      // Cross-room drop, stack drop, or drop to Private -> standard `onDrop` -> `dropPlan` -> `commit` (K-210, K-503)!
      const moves = new Map<string, Point>();
      for (const id of finished.ids) moves.set(id, { x: Math.round(world.x), y: Math.round(world.y) });
      props.onDrop(moves, hit.target);
      markLanded(finished.movingItemId);
    }
  };

  const onWheel = (event: WheelEvent) => {
    if ((event.target as HTMLElement | null)?.closest(".fpop-body, .overlay-panel")) return;
    event.preventDefault();
    let nextView: View;
    if (event.ctrlKey || event.metaKey) {
      const factor = Math.exp(-event.deltaY * 0.008);
      const s = Math.min(ZOOM.max, Math.max(ZOOM.min, view.s * factor));
      nextView = {
        s,
        x: event.clientX - ((event.clientX - view.x) / view.s) * s,
        y: event.clientY - ((event.clientY - view.y) / view.s) * s,
      };
    } else {
      nextView = { ...view, x: view.x - event.deltaX, y: view.y - event.deltaY };
    }
    props.onView(nextView);
    if (isMobileWidth()) {
      if (wheelSnapTimer.current !== null) window.clearTimeout(wheelSnapTimer.current);
      wheelSnapTimer.current = window.setTimeout(() => checkMobileSnap(nextView, -event.deltaX), 160);
    }
  };

  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    if (rightRelease.current?.panned) {
      rightRelease.current = null;
      return;
    }
    const target = targetAt(event.target as Element, toWorld(event.clientX, event.clientY));
    openMenuAt(target, { x: event.clientX, y: event.clientY });
  };

  /** Double-click actions: room title = inline rename, room background = focus, empty canvas = Fit, card = open/select, stack = open window. */
  const onDoubleClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("button, input, textarea, .sk-matrix, .pier, .who-fab, .fpop, .rooms-ctl")) return;

    const cardEl = target.closest<HTMLElement>(".world [data-card]");
    if (cardEl) {
      const id = cardEl.dataset["card"] ?? "";
      const resource = state.resources.get(id);
      if (resource?.addresses[0]) props.onOpenAddress(resource.addresses[0]);
      else if (resource) props.onSelect({ cards: new Set([resource.id]), circle: null });
      return;
    }

    const stackEl = target.closest<HTMLElement>(".world [data-stack-key]");
    if (stackEl) {
      const stackKey = stackEl.dataset["stackKey"] ?? "";
      const roomSig = stackEl.closest<HTMLElement>("[data-room-sig]")?.dataset["roomSig"] ?? "";
      const room = roomBySig.get(roomSig);
      const item = room?.items.find((each) => each.kind === "stack" && each.stackKey === stackKey);
      if (room && item?.kind === "stack") openStackPopup(room, item, stackEl);
      return;
    }

    const tabEl = target.closest<HTMLElement>("[data-drag-room]");
    if (tabEl) {
      const sig = tabEl.dataset["dragRoom"] ?? "";
      const room = roomBySig.get(sig);
      if (room && room.circles.length === 1 && room.circles[0]) {
        setRenamingRoom({
          signature: room.signature,
          circleId: room.circles[0].id,
          value: room.circles[0].name,
        });
      } else if (room) {
        focusRoom(room);
      }
      return;
    }

    const roomEl = target.closest<HTMLElement>("[data-room-sig]");
    if (roomEl) {
      const room = roomBySig.get(roomEl.dataset["roomSig"] ?? "");
      if (room) focusRoom(room);
      return;
    }

    triggerGlide();
    props.onFit();
  };

  const onDragOver = (event: DragEvent) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    const roomSig = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-room-sig]")?.dataset[
      "roomSig"
    ];
    setOverRoomSig(roomSig ?? null);
  };

  const onDragLeave = (event: DragEvent) => {
    if (event.currentTarget === event.target) setOverRoomSig(null);
  };

  const onNativeDrop = (event: DragEvent) => {
    event.preventDefault();
    setOverRoomSig(null);
    const dt = event.dataTransfer;
    if (!dt) return;
    const roomSig = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-room-sig]")?.dataset[
      "roomSig"
    ];
    const room = roomSig ? roomBySig.get(roomSig) : undefined;
    const circles = room && !room.isPrivate ? room.circleIds : [];
    const at = room && !room.isPrivate ? toWorld(event.clientX, event.clientY) : null;

    const entries = [...(dt.items ?? [])].flatMap((item) => {
      const entry = item.webkitGetAsEntry?.();
      return entry?.isDirectory ? [entry as FileSystemDirectoryEntry] : [];
    });
    if (entries.length > 0) {
      props.onDropFolders(entries, at, circles);
      return;
    }
    const files = [...dt.files];
    if (files.length > 0) {
      props.onDropFiles(files, at, circles);
      return;
    }
    const text = dt.getData("text/uri-list") || dt.getData("text/plain");
    if (text && parseSiteInput(text)) props.onDropSite(text.trim());
  };

  // K-537: Reach lens when one card is selected.
  const lensId = props.selection.cards.size === 1 ? [...props.selection.cards][0] : undefined;
  const lensLines = useMemo(() => (lensId ? reachOf(state, lensId, now) : []), [state, lensId, now]);
  const lit = useMemo(() => {
    if (!lensId || lensLines.length === 0) return null;
    return new Set([
      lensId,
      ...lensLines.flatMap((line) => [line.to, ...(line.from._tag === "card" ? [line.from.id] : [])]),
    ]);
  }, [lensId, lensLines]);
  const drawnCenters = useMemo(() => {
    const map = new Map<string, Point>();
    if (!lit) return map;
    for (const id of lit) {
      const box = cardBoxInRooms(rooms, id);
      if (box) map.set(id, { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });
    }
    return map;
  }, [lit, rooms]);

  const draggedIds = useMemo(
    () => (drag?.type === "cards" && drag.moved ? new Set(drag.ids) : new Set<string>()),
    [drag],
  );

  const zoomClass = view.s < 0.48 ? "far" : view.s < 0.88 ? "mid" : "near";
  const mobileSnapped = isMobileWidth() && mobSnapSig !== null && view.s >= MOBILE_SNAP_ZOOM;

  const renderWidget = (room: Room, item: RoomItem, inStackWin = false) => {
    const pushedPos =
      !inStackWin && pushPreview?.roomSig === room.signature ? pushPreview.pushedMap.get(item.id) : undefined;
    const resizingCard =
      !inStackWin &&
      drag?.type === "resizeCard" &&
      drag.roomSignature === room.signature &&
      drag.cardId === item.id;
    const col = pushedPos?.col ?? item.col;
    const row = pushedPos?.row ?? item.row;
    const w = resizingCard ? drag.w : item.w;
    const h = resizingCard ? drag.h : item.h;
    const left = ROOM_GRID.pad + col * (ROOM_GRID.cellW + ROOM_GRID.gap);
    const top = ROOM_GRID.pad + row * (ROOM_GRID.cellH + ROOM_GRID.gap);
    const width = cellPxW(w);
    const height = cellPxH(h);
    const sizeCls = w === 1 && h === 1 ? "sz-1x1" : h === 1 ? "sz-2x1" : "sz-rich";
    const pushedCls = pushedPos ? " pushed" : "";
    const landedCls = landedId === item.id ? " landed" : "";

    if (item.kind === "stack") {
      const selected = item.members.some((member) => props.selection.cards.has(member.id));
      const flash = item.members.some((member) => props.flash.has(`card:${member.id}`));
      const dragging = item.members.some((member) => draggedIds.has(member.id));
      const target = item.members.some((member) => overCardId === member.id);
      const dim = lit !== null && !item.members.some((member) => lit.has(member.id));
      const previewNames = item.members
        .slice(0, 3)
        .map((m) => m.name)
        .join(" · ");
      return (
        <div
          key={item.id}
          class={`lw lf ${sizeCls}${pushedCls}${landedCls}${selected ? " sel" : ""}${dragging ? " is-dragging" : ""}${target ? " stack-target" : ""}${flash ? " flash" : ""}${dim ? " dim" : ""}`}
          style={{ left: px(left), top: px(top), width: px(width), height: px(height) }}
          data-stack-key={item.stackKey}
          data-user-stack={item.userStack?.id}
          data-stack-first={item.members[0]?.id}
          tabIndex={0}
          role="button"
          aria-label={`Stack ${item.title} (${item.members.length} cards)`}
          data-tip={`${item.title}: ${item.members.length} cards. Click to open stack window, drag to move.`}
        >
          <span class="lf-cnt">{item.members.length}</span>
          {w === 1 && h === 1 ? (
            <>
              <div class="lf-mini">
                {item.members.slice(0, 4).map((member) => (
                  <ItemIcon key={member.id} resource={member} />
                ))}
              </div>
              <span class="lw-nm">{item.title}</span>
            </>
          ) : (
            <div class="lw-2body">
              <div class="lf-mini">
                {item.members.slice(0, 4).map((member) => (
                  <ItemIcon key={member.id} resource={member} />
                ))}
              </div>
              <div class="lw-meta">
                <div class="lw-nm">{item.title}</div>
                <div class="lw-sub">{previewNames}</div>
              </div>
            </div>
          )}
          {item.userStack ? (
            <div class="lw-more">
              <MoreButton
                name={item.title}
                onOpen={(anchor) =>
                  props.onMenu({ target: { _tag: "stack", id: item.userStack?.id ?? "" }, anchor })
                }
              />
            </div>
          ) : null}
        </div>
      );
    }

    const { resource } = item;
    const selected = props.selection.cards.has(resource.id);
    const dragging = draggedIds.has(resource.id);
    const target = overCardId === resource.id;
    const flash = props.flash.has(`card:${resource.id}`);
    const dim = lit !== null && !lit.has(resource.id);
    const isMach = resource.kind === "machine";
    const machine = props.machines.get(resource.id) ?? null;
    const access = props.access[resource.id] ?? null;
    const progress = props.progress[resource.id] ?? null;
    const downSince =
      props.uptime[resource.id]?.up === false ? (props.uptime[resource.id]?.since ?? null) : null;
    const pullRequest = props.pullRequests[resource.id] ?? null;
    const endsAt = state.ends.get(resource.id);
    const offline =
      downSince !== null || resource.status === "offline" || (machine !== null && !machine.online);
    const statusCls = offline ? "down" : resource.status === "unknown" ? "unknown" : "running";
    const hostShort = resource.addresses[0]?.replace(`.${props.zone}`, "") ?? kindInfo(resource).name;
    const tip = `${resource.name} (${kindInfo(resource).name})${resource.addresses[0] ? ` · ${resource.addresses[0]}` : ""}. Click for details, drag to move or stack.`;

    const badges = (
      <div class="lw-badges">
        {progress ? (
          <ProgressSticker progress={progress} panel={`#map/${encodeURIComponent(resource.id)}`} />
        ) : null}
        {access?.state === "applying" && !progress ? (
          <span class="sticker wait" data-tip={ACCESS_TIPS.applying}>
            applying
          </span>
        ) : null}
        {access?.state === "retrying" && !progressSays(progress, access.error) ? (
          <span class="sticker wait" data-tip={`${ACCESS_TIPS.retrying} ${access.error}`}>
            retrying
          </span>
        ) : null}
        {access?.state === "failed" && !progressSays(progress, access.error) ? (
          <span class="sticker" data-tip={`Failed: ${access.error}`}>
            failed
          </span>
        ) : null}
        {downSince !== null ? (
          <span class="sticker" data-tip={`Down since ${whenText(downSince)}.`}>
            down
          </span>
        ) : null}
        {pullRequest !== null ? <span class="sticker info">PR #{pullRequest}</span> : null}
        {endsAt !== undefined ? <span class="sticker wait">⏱ {untilText(endsAt)}</span> : null}
        {resource.kind === "port" && openToAll(state, resource, now) ? (
          <span class="sticker info">open to all</span>
        ) : null}
      </div>
    );

    const dataProps = inStackWin
      ? { "data-fcard": resource.id, "data-card": resource.id }
      : { "data-card": resource.id };

    return (
      <div
        key={resource.id}
        class={`lw ${sizeCls}${pushedCls}${landedCls}${isMach ? " is-machine" : ""}${selected ? " sel" : ""}${dragging ? " is-dragging" : ""}${target ? " stack-target" : ""}${flash ? " flash" : ""}${dim ? " dim" : ""}${offline ? " down" : ""}`}
        style={{ left: px(left), top: px(top), width: px(width), height: px(height) }}
        {...dataProps}
        tabIndex={0}
        role="button"
        aria-label={resource.name}
        data-tip={tip}
      >
        {w === 1 && h === 1 ? (
          <>
            <span class={`lw-dot lw-dot-abs ${statusCls}`} />
            <span class="lw-ic">
              <ItemIcon resource={resource} />
            </span>
            <span class="lw-nm">{resource.name}</span>
          </>
        ) : h === 1 ? (
          <>
            {!isMach ? (
              <span class="lw-bar">
                <i />
                <i />
                <i />
                <span class="lw-host">{hostShort}</span>
              </span>
            ) : null}
            <div class="lw-2body">
              {isMach ? (
                <span class="rack-leds">
                  <i />
                  <i />
                </span>
              ) : (
                <span class="lw-ic">
                  <ItemIcon resource={resource} />
                </span>
              )}
              <div class="lw-meta">
                <div class="lw-nm">{resource.name}</div>
                <div class="lw-sub">
                  {isMach && machine ? (machine.online ? "online" : "offline") : hostShort}
                </div>
                {badges}
              </div>
              {!isMach ? <span class={`lw-dot ${statusCls}`} /> : null}
            </div>
          </>
        ) : (
          <>
            <span class="lw-bar">
              <i />
              <i />
              <i />
              <span class="lw-host">{hostShort}</span>
            </span>
            <div class="lw-art">
              {props.previews && resource.addresses[0] ? (
                <CardPreview resource={resource} state={state} zone={props.zone} />
              ) : (
                <span class="lw-ic" style={{ fontSize: "2rem" }}>
                  <ItemIcon resource={resource} />
                </span>
              )}
            </div>
            <div class="lw-titlebar">
              <span class="lw-nm" style={{ flex: 1 }}>
                {resource.name}
              </span>
              <span class={`lw-dot ${statusCls}`} />
            </div>
          </>
        )}
        <div class="lw-more">
          <MoreButton
            name={resource.name}
            onOpen={(anchor) => props.onMenu({ target: { _tag: "card", id: resource.id }, anchor })}
          />
        </div>
        {!inStackWin ? (
          <span
            class="rsz"
            data-rsz-card={resource.id}
            data-tip={`Drag corner knob to resize ${resource.name} (1×1, 2×1, or 2×2).`}
          />
        ) : null}
      </div>
    );
  };

  return (
    <div
      ref={viewportRef}
      class={`viewport rooms-viewport ${zoomClass}${drag?.type === "pan" ? " panning" : ""}${mobileSnapped ? " mob-snapped" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        setDrag(null);
        clearDragFeedback();
      }}
      onWheel={onWheel}
      onContextMenu={onContextMenu}
      onDblClick={onDoubleClick}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onNativeDrop}
    >
      <div
        class={`world${glide ? " glide" : ""}`}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}
      >
        {rooms.map((room) => {
          const moving = drag?.type === "room" && drag.signature === room.signature && drag.moved;
          const resizing = drag?.type === "resizeRoom" && drag.signature === room.signature;
          const x = moving ? drag.current.x : room.x;
          const y = moving ? drag.current.y : room.y;
          const cols = resizing ? drag.cols : room.cols;
          const rows = resizing ? drag.rows : room.rows;
          const width = roomPxW(cols);
          const height = roomPxH(rows);
          const selectedCircle =
            props.selection.circle !== null && room.circleIds.includes(props.selection.circle);
          const flashRoom = room.circleIds.some((id) => props.flash.has(`circle:${id}`));
          const over = overRoomSig === room.signature;
          const singleCircle = room.circles.length === 1 ? room.circles[0] : null;
          const matrixOpen = !room.isPrivate && openMatrices.has(room.signature);
          const whoTier = highlightWho ? whoRoomLevel(room, highlightWho) : null;
          const whoLit = highlightWho !== null && whoTier !== null;
          const whoDim = highlightWho !== null && !whoLit;
          const isRenaming = renamingRoom?.signature === room.signature;
          return (
            <article
              key={room.signature}
              class={`lroom${room.isPrivate ? " private-flush" : ""}${moving ? " moving" : ""}${selectedCircle ? " sel" : ""}${whoLit ? " lit" : ""}${whoDim ? " dim" : ""}${matrixOpen ? " has-overlay" : ""}${over && overCombine ? " over-combine" : over ? " over-target" : ""}${flashRoom ? " flash" : ""}`}
              data-room-sig={room.signature}
              data-room-circle={singleCircle?.id}
              style={{
                left: px(x),
                top: px(y),
                width: px(width),
                height: px(height),
                "--rc": room.color,
              }}
            >
              <header class="lrh">
                <div
                  class="lrh-tab"
                  data-drag-room={room.signature}
                  data-tip={
                    room.isPrivate
                      ? "Private zone: cards here are in no circle. Drag to move, double-click to focus."
                      : `${room.title}: drag to move, double-click to ${singleCircle ? "rename" : "focus"}, right-click for actions.`
                  }
                >
                  <span>{room.isPrivate ? "🔒" : room.circles.length > 1 ? "🧩" : "🏠"}</span>
                  {isRenaming ? (
                    <input
                      class="field lrh-rename"
                      aria-label="Room name"
                      value={renamingRoom.value}
                      autoFocus
                      onInput={(event) =>
                        setRenamingRoom((prev) =>
                          prev ? { ...prev, value: (event.target as HTMLInputElement).value } : null,
                        )
                      }
                      onBlur={commitRoomRename}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") commitRoomRename();
                        if (event.key === "Escape") setRenamingRoom(null);
                      }}
                    />
                  ) : (
                    <span class="clip">{room.title}</span>
                  )}
                  <span class="lrh-count">{room.cardCount}</span>
                  {room.isPrivate ? <span class="lrh-priv-note">· private</span> : null}
                </div>
                <div class="lrh-actions">
                  {!room.isPrivate ? (
                    <button
                      type="button"
                      class="btn sm"
                      data-act="roomsock"
                      aria-pressed={matrixOpen}
                      data-tip={`Open Access Matrix for ${room.title}.`}
                      onClick={() => toggleMatrix(room.signature)}
                    >
                      {roomAccessBadge(room)}
                    </button>
                  ) : null}
                  {whoTier ? (
                    <span class="lrh-tag" style={{ background: LEVEL_COLORS[whoTier] }}>
                      {whoTier}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    class="btn icon sm"
                    aria-label={`Upload to ${room.title}`}
                    data-tip={`Upload a file directly into ${room.title}.`}
                    onClick={() => props.onUploadToRoom(room.circleIds)}
                  >
                    📎
                  </button>
                  <button
                    type="button"
                    class="btn icon sm"
                    aria-label={`Focus ${room.title}`}
                    data-tip={`Focus ${room.title}.`}
                    onClick={() => focusRoom(room)}
                  >
                    🔍
                  </button>
                  <MoreButton
                    name={room.title}
                    onOpen={(anchor) =>
                      props.onMenu({
                        target: singleCircle
                          ? { _tag: "circle", id: singleCircle.id }
                          : {
                              _tag: "room",
                              signature: room.signature,
                              circleIds: room.circleIds,
                              title: room.title,
                            },
                        anchor,
                      })
                    }
                  />
                </div>
              </header>
              <div class="lbody">
                {matrixOpen ? (
                  <AccessMatrixPopover
                    room={room}
                    state={state}
                    highlightKey={highlightWho}
                    dropTier={overMatrixTarget?.roomSig === room.signature ? overMatrixTarget.level : null}
                    onSelectCircle={(circleId) => props.onSelect({ cards: new Set(), circle: circleId })}
                    onCommit={props.onCommit}
                    onError={props.onError}
                    onClose={() => toggleMatrix(room.signature)}
                  />
                ) : null}
                <div
                  class="lgrid-wrap"
                  data-grid-room={room.signature}
                  style={{ minHeight: px(ROOM_GRID.pad * 2 + cellPxH(rows)) }}
                >
                  {room.items.length === 0 ? (
                    <div class="lroom-empty">
                      {room.isPrivate ? "Drop cards here to make them private" : "Drop cards or files here"}
                    </div>
                  ) : (
                    room.items.map((item) => renderWidget(room, item, false))
                  )}
                  {pushPreview?.roomSig === room.signature ? (
                    <>
                      <div
                        class="lgrid-cell-ghost"
                        style={{
                          left: px(ROOM_GRID.pad + pushPreview.col * (ROOM_GRID.cellW + ROOM_GRID.gap)),
                          top: px(ROOM_GRID.pad + pushPreview.row * (ROOM_GRID.cellH + ROOM_GRID.gap)),
                          width: px(cellPxW(pushPreview.w)),
                          height: px(cellPxH(pushPreview.h)),
                        }}
                      />
                      {pushPreview.edgeBar
                        ? (() => {
                            const { item: targetItem, edge } = pushPreview.edgeBar;
                            const lx = ROOM_GRID.pad + targetItem.col * (ROOM_GRID.cellW + ROOM_GRID.gap);
                            const ty = ROOM_GRID.pad + targetItem.row * (ROOM_GRID.cellH + ROOM_GRID.gap);
                            const tw = cellPxW(targetItem.w);
                            const th = cellPxH(targetItem.h);
                            const style =
                              edge === "left"
                                ? { left: px(lx - 6), top: px(ty + 4), width: "5px", height: px(th - 8) }
                                : edge === "right"
                                  ? {
                                      left: px(lx + tw + 1),
                                      top: px(ty + 4),
                                      width: "5px",
                                      height: px(th - 8),
                                    }
                                  : edge === "top"
                                    ? { left: px(lx + 4), top: px(ty - 6), width: px(tw - 8), height: "5px" }
                                    : {
                                        left: px(lx + 4),
                                        top: px(ty + th + 1),
                                        width: px(tw - 8),
                                        height: "5px",
                                      };
                            return <div class="edge-bar" style={style} />;
                          })()
                        : null}
                    </>
                  ) : null}
                </div>
              </div>
              <span
                class="rsz"
                data-rsz-room={room.signature}
                data-tip={`Drag corner knob to resize ${room.title} (${cols}×${rows}).`}
              />
            </article>
          );
        })}
        {lensId && lensLines.length > 0 ? (
          <ReachLayer state={state} selected={lensId} lines={lensLines} drawn={drawnCenters} />
        ) : null}
      </div>

      {/* Movable, resizable Stack mini-canvas window (click outside closes!) */}
      {openWin && activeStack
        ? (() => {
            const { room, stack } = activeStack;
            const resizingWin = drag?.type === "resizeStackWin" && drag.stackId === stack.userStack?.id;
            const winCols = resizingWin ? drag.winCols : stack.winCols;
            const winRows = resizingWin ? drag.winRows : stack.winRows;
            const packed = packStackCards(stack.members, state.layout, winCols, winRows);
            const innerW = ROOM_GRID.pad * 2 + cellPxW(winCols);
            const innerH = ROOM_GRID.pad * 2 + cellPxH(packed.rows);
            const winW = Math.min(innerWidth - 24, innerW + 8);
            const winH = Math.min(innerHeight - 96, 44 + innerH + 8);
            return (
              <section
                class={`fpop${overStackWin ? " over-target" : ""}`}
                style={{ left: px(openWin.x), top: px(openWin.y), width: px(winW), height: px(winH) }}
                role="dialog"
                aria-label={`Stack ${stack.title}`}
              >
                <header class="fpop-h" data-drag-fpop="1">
                  <span>📁</span>
                  {stack.userStack ? (
                    <input
                      class="field fpop-title"
                      value={renameDraft}
                      placeholder="Stack name"
                      aria-label="Stack name"
                      data-tip="Rename this stack."
                      onInput={(event) => setRenameDraft((event.target as HTMLInputElement).value)}
                      onBlur={() => {
                        if (stack.userStack) props.onRenameStack(stack.userStack.id, renameDraft);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          (event.target as HTMLInputElement).blur();
                        }
                      }}
                    />
                  ) : (
                    <span class="fpop-title-static">{stack.title}</span>
                  )}
                  <span class="lrh-count">{stack.members.length}</span>
                  {stack.userStack ? (
                    <button
                      type="button"
                      class="btn sm"
                      data-tip="Unpack every card of this stack back into its room."
                      onClick={() => {
                        if (stack.userStack) {
                          props.onUnstack(stack.userStack.id);
                          setOpenWin(null);
                        }
                      }}
                    >
                      Unpack
                    </button>
                  ) : null}
                  <button
                    type="button"
                    class="btn sm primary"
                    data-tip="Create a new circle (room) holding these cards (K-529)."
                    onClick={() => {
                      props.onNewCircleFor(stack.members.map((m) => m.id));
                      setOpenWin(null);
                    }}
                  >
                    Turn into room
                  </button>
                  <button
                    type="button"
                    class="btn icon sm"
                    aria-label="Close stack window"
                    data-tip="Close stack window (or click outside)."
                    onClick={() => setOpenWin(null)}
                  >
                    ✕
                  </button>
                </header>
                <div class="fpop-body">
                  <div class="lgrid-wrap" style={{ width: px(innerW), minHeight: px(innerH) }}>
                    {packed.items.map((item) => renderWidget(room, item, true))}
                  </div>
                </div>
                {stack.userStack ? (
                  <span
                    class="rsz"
                    data-rsz-stack={stack.userStack.id}
                    data-tip={`Drag corner knob to resize stack window (${winCols}×${winRows}).`}
                  />
                ) : null}
              </section>
            );
          })()
        : null}

      {/* Collapsible Who drawer (top-left of canvas, collapsed by default) */}
      <WhoDrawer
        open={whoOpen}
        entries={whoEntries}
        rooms={rooms}
        highlightKey={highlightWho}
        onToggleOpen={() => setWhoOpen((prev) => !prev)}
        onHighlight={setHighlightWho}
        onDragStart={(entry, event) => {
          try {
            viewportRef.current?.setPointerCapture(event.pointerId);
          } catch {
            // Uncapturable pointer still drags inside the viewport.
          }
          setDrag({
            type: "who",
            entry,
            startClient: { x: event.clientX, y: event.clientY },
            pointer: { x: event.clientX, y: event.clientY },
            moved: false,
          });
        }}
      />

      {drag?.type === "who" && drag.moved ? (
        <div class="who-ghost" style={{ left: px(drag.pointer.x), top: px(drag.pointer.y) }}>
          {MEMBER_ICONS[drag.entry.kind]} {drag.entry.label} →{" "}
          {overMatrixTarget
            ? `${roomBySig.get(overMatrixTarget.roomSig)?.title ?? "room"} (${overMatrixTarget.level})`
            : overRoomSig
              ? (roomBySig.get(overRoomSig)?.title ?? "room")
              : "Drop on a room"}
        </div>
      ) : null}

      {/* Lifted velocity-tilted drag ghost (blooms between Private grayscale and shared color mid-drag!) */}
      {drag?.type === "cards" && drag.moved
        ? (() => {
            const lead = state.resources.get(drag.clicked);
            const overPriv =
              overRoomSig === PRIVATE_ROOM_KEY ||
              (overRoomSig === null && drag.sourceRoom === PRIVATE_ROOM_KEY);
            return lead ? (
              <div
                class={`drag-ghost${overPriv ? " is-priv" : ""}${overCombine ? " is-combine" : ""}`}
                style={{
                  left: px(drag.pointer.x),
                  top: px(drag.pointer.y),
                  "--tilt": `${drag.tilt.toFixed(1)}deg`,
                }}
              >
                <ItemIcon resource={lead} />
                <span class="clip">
                  {drag.ids.length > 1 ? `${lead.name} (+${drag.ids.length - 1})` : lead.name}
                </span>
              </div>
            ) : null;
          })()
        : null}

      {/* Mobile top-aligned room snap bottom pager (K-528, <= 720 px) */}
      {isMobileWidth() && mobSnapSig && view.s >= MOBILE_SNAP_ZOOM
        ? (() => {
            const idx = rooms.findIndex((room) => room.signature === mobSnapSig);
            const cur = rooms[idx];
            if (!cur) return null;
            const step = (delta: number) => {
              const next = rooms[(idx + delta + rooms.length) % rooms.length];
              if (next) snapMobileToRoom(next);
            };
            return (
              <div class="mob-snapbar" role="navigation" aria-label="Room switcher">
                <button
                  type="button"
                  class="btn icon sm"
                  aria-label="Previous room"
                  data-tip="Previous room."
                  onClick={() => step(-1)}
                >
                  ‹
                </button>
                <span class="mob-snap-title">
                  {cur.isPrivate ? "🔒" : "🏠"} {cur.title}{" "}
                  <span class="lrh-count">
                    {idx + 1}/{rooms.length}
                  </span>
                </span>
                <button
                  type="button"
                  class="btn icon sm"
                  aria-label="Next room"
                  data-tip="Next room."
                  onClick={() => step(1)}
                >
                  ›
                </button>
                <button
                  type="button"
                  class="btn sm"
                  aria-label="Toggle Who drawer"
                  data-tip="Open Who drawer."
                  onClick={() => setWhoOpen((prev) => !prev)}
                >
                  👥
                </button>
                <button
                  type="button"
                  class="btn sm primary"
                  data-tip="Zoom out to fit all rooms."
                  onClick={() => {
                    setMobSnapSig(null);
                    triggerGlide();
                    props.onFit();
                  }}
                >
                  All
                </button>
              </div>
            );
          })()
        : null}

      <div class={`rooms-ctl${props.panelOpen ? " beside-panel" : ""}`}>
        <button
          type="button"
          class="btn sm"
          data-tip="Fit all rooms in view."
          onClick={() => {
            triggerGlide();
            props.onFit();
          }}
        >
          Fit
        </button>
      </div>

      {drag?.type === "box" ? (
        <div
          class="box"
          style={{
            left: px(Math.min(drag.start.x, drag.end.x) * view.s + view.x),
            top: px(Math.min(drag.start.y, drag.end.y) * view.s + view.y),
            width: px(Math.abs(drag.end.x - drag.start.x) * view.s),
            height: px(Math.abs(drag.end.y - drag.start.y) * view.s),
          }}
        />
      ) : null}

      {hoverLabel && hoverLabel.lines.length > 0 ? (
        <div class="drop-label" style={{ left: px(hoverLabel.pointer.x), top: px(hoverLabel.pointer.y) }}>
          {hoverLabel.lines.map((line, index) => (
            <span key={index} class={line.minus ? "minus" : ""}>
              {line.text}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
