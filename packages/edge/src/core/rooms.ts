import {
  ADMIN_RESOURCE_ID,
  type CardKind,
  type Circle,
  EVERYONE_CIRCLE_ID,
  type LayoutEntry,
  OWNER_CIRCLE_ID,
  type Resource,
  type Stack,
  type State,
  normalizeMembership,
  stackTitle,
} from "./model.ts";
import type { Box } from "./place.ts";

/** Signature for the flush Private zone holding unshared / tray cards (K-509). */
export const PRIVATE_ROOM_KEY = "_private";

/** Launcher grid metrics (in map world units, shared with CSS variables in styles.css). */
export const ROOM_GRID = {
  cellW: 112,
  cellH: 88,
  gap: 10,
  pad: 12,
  headH: 20,
  roomGapX: 44,
  roomGapY: 44,
  minCols: 2,
  defaultCols: 4,
  maxCols: 10,
  minRows: 1,
  defaultWinCols: 3,
  defaultWinRows: 2,
} as const;

export const cellPxW = (span: number) => span * ROOM_GRID.cellW + Math.max(0, span - 1) * ROOM_GRID.gap;
export const cellPxH = (span: number) => span * ROOM_GRID.cellH + Math.max(0, span - 1) * ROOM_GRID.gap;
export const roomPxW = (cols: number) => ROOM_GRID.pad * 2 + cellPxW(cols);
export const roomPxH = (rows: number) => ROOM_GRID.headH + ROOM_GRID.pad * 2 + cellPxH(rows);

/** Canonical room signature for a card's circle membership set. */
export const roomSignature = (circleIds: Iterable<string>): string => {
  const sorted = normalizeMembership(circleIds);
  return sorted.length === 0 ? PRIVATE_ROOM_KEY : sorted.join(",");
};

/** K-518 layout keys in `State.layout` / `map_layout`. */
export const roomLayoutKey = (signature: string) => `room:${signature}`;
export const cardLayoutKey = (cardId: string) => `card:${cardId}`;
export const stackLayoutKey = (stackId: string) => `stack:${stackId}`;

export type RoomItem =
  | {
      readonly kind: "card";
      readonly id: string;
      readonly resource: Resource;
      readonly col: number;
      readonly row: number;
      readonly w: number;
      readonly h: number;
    }
  | {
      readonly kind: "stack";
      /** `stack:<id>` for user stacks (K-521), `group:<group>|<sig>` for group stacks (K-508). */
      readonly id: string;
      readonly stackKey: string;
      readonly userStack: Stack | null;
      readonly title: string;
      readonly members: ReadonlyArray<Resource>;
      readonly col: number;
      readonly row: number;
      readonly w: number;
      readonly h: number;
      readonly winCols: number;
      readonly winRows: number;
    };

export interface Room {
  readonly signature: string;
  readonly isPrivate: boolean;
  readonly title: string;
  readonly color: string;
  readonly circleIds: ReadonlyArray<string>;
  readonly circles: ReadonlyArray<Circle>;
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
  readonly items: ReadonlyArray<RoomItem>;
  readonly cardCount: number;
}

/** Default widget footprint for a card kind when no explicit `map_layout` entry is stored. */
export function defaultCardSpan(resource: Resource): { readonly w: number; readonly h: number } {
  if (
    resource.id === ADMIN_RESOURCE_ID ||
    resource.kind === "machine" ||
    resource.kind === "site.static" ||
    resource.kind === "site.worker" ||
    resource.kind === "site.compose" ||
    resource.kind === "site.live"
  )
    return { w: 2, h: 1 };
  return { w: 1, h: 1 };
}

/** Whether a candidate grid rect `(col, row, w, h)` fits within `cols` without hitting `occupied`. */
function slotFree(
  occupied: ReadonlySet<string>,
  col: number,
  row: number,
  w: number,
  h: number,
  cols: number,
) {
  if (col < 0 || row < 0 || col + w > cols) return false;
  for (let r = row; r < row + h; r++)
    for (let c = col; c < col + w; c++) if (occupied.has(`${c},${r}`)) return false;
  return true;
}

function markSlot(occupied: Set<string>, col: number, row: number, w: number, h: number) {
  for (let r = row; r < row + h; r++) for (let c = col; c < col + w; c++) occupied.add(`${c},${r}`);
}

/** Finds the earliest `(col, row)` in row-major order where a `w × h` item fits. */
export function findFreeSlot(
  occupied: ReadonlySet<string>,
  w: number,
  h: number,
  cols: number,
): { readonly col: number; readonly row: number } {
  const clampedW = Math.max(1, Math.min(w, cols));
  for (let row = 0; row < 500; row++) {
    for (let col = 0; col <= cols - clampedW; col++) {
      if (slotFree(occupied, col, row, clampedW, h, cols)) return { col, row };
    }
  }
  return { col: 0, row: 0 };
}

type PendingItem =
  | {
      readonly kind: "card";
      readonly id: string;
      readonly resource: Resource;
      readonly saved: Extract<LayoutEntry, { _tag: "card" }> | null;
      readonly defaultW: number;
      readonly defaultH: number;
    }
  | {
      readonly kind: "stack";
      readonly id: string;
      readonly stackKey: string;
      readonly userStack: Stack | null;
      readonly title: string;
      readonly members: ReadonlyArray<Resource>;
      readonly saved: Extract<LayoutEntry, { _tag: "stack" }> | null;
    };

function packRoomItems(
  pending: ReadonlyArray<PendingItem>,
  cols: number,
  minRows: number,
): { readonly items: ReadonlyArray<RoomItem>; readonly rows: number } {
  const occupied = new Set<string>();
  const placed: Array<RoomItem> = [];
  const overflow: Array<PendingItem> = [];

  // Place items with valid saved slots first so manual arrangement stays stable.
  for (const item of pending) {
    const saved = item.saved;
    if (!saved) {
      overflow.push(item);
      continue;
    }
    const w = Math.max(1, Math.min(saved.w, cols));
    const h = Math.max(1, saved.h);
    if (slotFree(occupied, saved.col, saved.row, w, h, cols)) {
      markSlot(occupied, saved.col, saved.row, w, h);
      if (item.kind === "card") {
        placed.push({
          kind: "card",
          id: item.id,
          resource: item.resource,
          col: saved.col,
          row: saved.row,
          w,
          h,
        });
      } else {
        const stackSaved = item.saved;
        placed.push({
          kind: "stack",
          id: item.id,
          stackKey: item.stackKey,
          userStack: item.userStack,
          title: item.title,
          members: item.members,
          col: saved.col,
          row: saved.row,
          w,
          h,
          winCols: stackSaved?.winCols ?? ROOM_GRID.defaultWinCols,
          winRows: stackSaved?.winRows ?? ROOM_GRID.defaultWinRows,
        });
      }
    } else {
      overflow.push(item);
    }
  }

  for (const item of overflow) {
    const rawW = item.saved?.w ?? (item.kind === "card" ? item.defaultW : 1);
    const rawH = item.saved?.h ?? (item.kind === "card" ? item.defaultH : 1);
    const w = Math.max(1, Math.min(rawW, cols));
    const h = Math.max(1, rawH);
    const slot = findFreeSlot(occupied, w, h, cols);
    markSlot(occupied, slot.col, slot.row, w, h);
    placed.push(
      item.kind === "card"
        ? { kind: "card", id: item.id, resource: item.resource, col: slot.col, row: slot.row, w, h }
        : {
            kind: "stack",
            id: item.id,
            stackKey: item.stackKey,
            userStack: item.userStack,
            title: item.title,
            members: item.members,
            col: slot.col,
            row: slot.row,
            w,
            h,
            winCols: item.saved?.winCols ?? ROOM_GRID.defaultWinCols,
            winRows: item.saved?.winRows ?? ROOM_GRID.defaultWinRows,
          },
    );
  }

  placed.sort((a, b) => a.row - b.row || a.col - b.col || a.id.localeCompare(b.id));
  const usedRows = placed.reduce((max, item) => Math.max(max, item.row + item.h), 0);
  return { items: placed, rows: Math.max(ROOM_GRID.minRows, minRows, usedRows) };
}

/** Packs the cards inside an open stack mini-canvas window into a logical grid. */
export function packStackCards(
  members: ReadonlyArray<Resource>,
  layout: ReadonlyMap<string, LayoutEntry> | undefined,
  cols: number,
  minRows: number,
): { readonly items: ReadonlyArray<Extract<RoomItem, { kind: "card" }>>; readonly rows: number } {
  const pending: Array<Extract<PendingItem, { kind: "card" }>> = members.map((resource) => {
    const entry = layout?.get(cardLayoutKey(resource.id));
    const saved = entry?._tag === "card" ? entry : null;
    return { kind: "card", id: resource.id, resource, saved, defaultW: 1, defaultH: 1 };
  });
  const packed = packRoomItems(pending, cols, minRows);
  return {
    items: packed.items.filter((item): item is Extract<RoomItem, { kind: "card" }> => item.kind === "card"),
    rows: packed.rows,
  };
}

function roomSortOrder(sig: string, circles: ReadonlyArray<Circle>): number {
  if (sig === PRIVATE_ROOM_KEY) return 0;
  if (circles.length === 1 && circles[0]?.id === OWNER_CIRCLE_ID) return 1;
  if (circles.length === 1 && circles[0]?.id === EVERYONE_CIRCLE_ID) return 3;
  if (circles.length === 1) return 2;
  return 4 + circles.length;
}

/**
 * Derives the Rooms canvas from `State.memberships`, `State.circles`, `State.resources`, `State.stacks`,
 * and `State.layout` (`K-204`, `K-518`).
 *
 * - One flush Private room (`_private`) holds all unshared / tray cards.
 * - One room per distinct non-empty sorted circle-set signature holds cards sharing that exact circle set.
 * - Empty circles (with zero cards currently assigned) still appear as single-circle rooms so the owner can
 *   drag cards into them immediately.
 */
export function deriveRooms(state: State, hidden: ReadonlySet<CardKind> = new Set()): ReadonlyArray<Room> {
  const visible = [...state.resources.values()].filter((resource) => !hidden.has(resource.kind));
  const buckets = new Map<
    string,
    { readonly circleIds: ReadonlyArray<string>; readonly cards: Array<Resource> }
  >();

  // Always create the Private zone when any unshared card exists or when there are no circles yet.
  for (const resource of visible) {
    const circleIds = normalizeMembership(
      (state.memberships.get(resource.id) ?? []).filter((id) => state.circles.has(id)),
    );
    const sig = roomSignature(circleIds);
    const bucket = buckets.get(sig);
    if (bucket) bucket.cards.push(resource);
    else buckets.set(sig, { circleIds, cards: [resource] });
  }

  // Ensure every existing circle has at least its own single-circle room on the canvas.
  for (const circle of state.circles.values()) {
    const sig = roomSignature([circle.id]);
    if (!buckets.has(sig)) buckets.set(sig, { circleIds: [circle.id], cards: [] });
  }

  // Always keep Private present as the drop target for unsharing cards (K-509).
  if (!buckets.has(PRIVATE_ROOM_KEY)) {
    buckets.set(PRIVATE_ROOM_KEY, { circleIds: [], cards: [] });
  }

  // Map visible cards into user stacks (K-521) first.
  const userStackOf = new Map<string, Stack>();
  for (const stack of state.stacks.values()) {
    const present = stack.members.filter((id) => {
      const resource = state.resources.get(id);
      return resource !== undefined && !hidden.has(resource.kind);
    });
    if (present.length >= 2) {
      for (const id of present) userStackOf.set(id, stack);
    }
  }

  const rawRooms = [...buckets.entries()].map(([sig, { circleIds, cards }]) => {
    const circles = circleIds.flatMap((id) => state.circles.get(id) ?? []);
    const isPrivate = sig === PRIVATE_ROOM_KEY;
    const title = isPrivate ? "Private" : circles.map((circle) => circle.name).join(" + ");
    const color = isPrivate ? "#c8c8c3" : (circles[0]?.color ?? "#5cc8ff");

    // Group cards into user stacks, group stacks, and standalone cards.
    const seenStackIds = new Set<string>();
    const groupBuckets = new Map<string, Array<Resource>>();
    const pending: Array<PendingItem> = [];

    for (const resource of cards) {
      const userStack = userStackOf.get(resource.id);
      if (userStack) {
        if (seenStackIds.has(userStack.id)) continue;
        seenStackIds.add(userStack.id);
        const members = userStack.members.flatMap((id) => {
          const card = state.resources.get(id);
          return card && !hidden.has(card.kind) ? [card] : [];
        });
        const saved = state.layout?.get(stackLayoutKey(userStack.id));
        pending.push({
          kind: "stack",
          id: `stack:${userStack.id}`,
          stackKey: `stack:${userStack.id}`,
          userStack,
          title: stackTitle(state, userStack),
          members,
          saved: saved?._tag === "stack" ? saved : null,
        });
        continue;
      }
      if (resource.group) {
        const list = groupBuckets.get(resource.group);
        if (list) list.push(resource);
        else groupBuckets.set(resource.group, [resource]);
        continue;
      }
      const saved = state.layout?.get(cardLayoutKey(resource.id));
      const span = defaultCardSpan(resource);
      pending.push({
        kind: "card",
        id: resource.id,
        resource,
        saved: saved?._tag === "card" ? saved : null,
        defaultW: span.w,
        defaultH: span.h,
      });
    }

    for (const [group, members] of groupBuckets) {
      if (members.length < 2) {
        for (const resource of members) {
          const saved = state.layout?.get(cardLayoutKey(resource.id));
          const span = defaultCardSpan(resource);
          pending.push({
            kind: "card",
            id: resource.id,
            resource,
            saved: saved?._tag === "card" ? saved : null,
            defaultW: span.w,
            defaultH: span.h,
          });
        }
        continue;
      }
      const stackKey = `${group}|${sig === PRIVATE_ROOM_KEY ? "" : sig}`;
      const saved = state.layout?.get(stackLayoutKey(stackKey));
      pending.push({
        kind: "stack",
        id: `group:${stackKey}`,
        stackKey,
        userStack: null,
        title: group,
        members,
        saved: saved?._tag === "stack" ? saved : null,
      });
    }

    const savedRoom = state.layout?.get(roomLayoutKey(sig));
    const roomSaved = savedRoom?._tag === "room" ? savedRoom : null;
    const defaultCols =
      cards.length >= 10 ? 6 : cards.length >= 5 ? 4 : cards.length === 0 ? 2 : ROOM_GRID.defaultCols;
    const cols = Math.max(ROOM_GRID.minCols, Math.min(ROOM_GRID.maxCols, roomSaved?.cols ?? defaultCols));
    const packed = packRoomItems(pending, cols, roomSaved?.rows ?? ROOM_GRID.minRows);

    return {
      signature: sig,
      isPrivate,
      title,
      color,
      circleIds,
      circles,
      cols,
      rows: packed.rows,
      width: roomPxW(cols),
      height: roomPxH(packed.rows),
      items: packed.items,
      cardCount: cards.length,
      savedPos: roomSaved ? { x: roomSaved.x, y: roomSaved.y } : null,
    };
  });

  rawRooms.sort(
    (a, b) =>
      roomSortOrder(a.signature, a.circles) - roomSortOrder(b.signature, b.circles) ||
      a.title.localeCompare(b.title) ||
      a.signature.localeCompare(b.signature),
  );

  // Auto-pack unpositioned rooms in a 3-column masonry flow.
  const colCount = Math.min(3, Math.max(1, rawRooms.length));
  const colY = Array.from({ length: colCount }, () => 28);
  const colWidth = roomPxW(ROOM_GRID.defaultCols);
  const autoColX = (col: number) => 28 + col * (colWidth + ROOM_GRID.roomGapX);

  return rawRooms.map((room) => {
    if (room.savedPos) {
      return {
        signature: room.signature,
        isPrivate: room.isPrivate,
        title: room.title,
        color: room.color,
        circleIds: room.circleIds,
        circles: room.circles,
        x: room.savedPos.x,
        y: room.savedPos.y,
        cols: room.cols,
        rows: room.rows,
        width: room.width,
        height: room.height,
        items: room.items,
        cardCount: room.cardCount,
      };
    }
    // Pick the shortest masonry column.
    let bestCol = 0;
    for (let c = 1; c < colCount; c++) {
      if ((colY[c] ?? 0) < (colY[bestCol] ?? 0)) bestCol = c;
    }
    const x = autoColX(bestCol);
    const y = colY[bestCol] ?? 28;
    colY[bestCol] = y + room.height + ROOM_GRID.roomGapY;
    return {
      signature: room.signature,
      isPrivate: room.isPrivate,
      title: room.title,
      color: room.color,
      circleIds: room.circleIds,
      circles: room.circles,
      x,
      y,
      cols: room.cols,
      rows: room.rows,
      width: room.width,
      height: room.height,
      items: room.items,
      cardCount: room.cardCount,
    };
  });
}

/** Bounding box of one room, including its perched title tab. */
export function roomBox(room: Room): Box {
  return {
    left: room.x - 12,
    top: room.y - 24,
    right: room.x + room.width + 12,
    bottom: room.y + room.height + 12,
  };
}

/** Bounding box of all rooms on the canvas, or null if empty. */
export function roomsBounds(rooms: ReadonlyArray<Room>): Box | null {
  if (rooms.length === 0) return null;
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const room of rooms) {
    const box = roomBox(room);
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  return { left, top, right, bottom };
}

/** Finds the bounding box of a card inside the derived rooms, or null if hidden/missing. */
export function cardBoxInRooms(rooms: ReadonlyArray<Room>, cardId: string): Box | null {
  for (const room of rooms) {
    for (const item of room.items) {
      const hit =
        item.kind === "card" ? item.id === cardId : item.members.some((member) => member.id === cardId);
      if (!hit) continue;
      const left = room.x + ROOM_GRID.pad + item.col * (ROOM_GRID.cellW + ROOM_GRID.gap);
      const top = room.y + ROOM_GRID.headH + ROOM_GRID.pad + item.row * (ROOM_GRID.cellH + ROOM_GRID.gap);
      return { left, top, right: left + cellPxW(item.w), bottom: top + cellPxH(item.h) };
    }
  }
  return null;
}
