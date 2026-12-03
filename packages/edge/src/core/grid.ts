import { ROOM_GRID, type Room, type RoomItem, cellPxH, cellPxW, roomPxW } from "./rooms.ts";

/** K-528: phone breakpoint shared across the entire UI. */
export const MOBILE_BREAKPOINT = 720;

/** Zoom threshold at or above which mobile snaps the focused room's title to the top of the screen. */
export const MOBILE_SNAP_ZOOM = 0.56;

export interface GridRect {
  readonly id: string;
  readonly col: number;
  readonly row: number;
  readonly w: number;
  readonly h: number;
}

export type HitZone = "center" | "left" | "right" | "top" | "bottom";

export interface LogicalHit {
  readonly item: RoomItem;
  readonly zone: HitZone;
}

/**
 * Logical-grid center vs edge detector (never jitters against CSS transitions).
 * - Inner 48% × 48% (`edgeRatio = 0.26`) => `"center"` (stack / folder target).
 * - Outer 26% border => `"left" | "right" | "top" | "bottom"` (live edge push-aside).
 */
export function logicalCardHit(
  items: ReadonlyArray<RoomItem>,
  lx: number,
  ly: number,
  ignoreId: string | null,
  edgeRatio = 0.26,
): LogicalHit | null {
  for (const item of items) {
    if (item.id === ignoreId) continue;
    const x0 = item.col * (ROOM_GRID.cellW + ROOM_GRID.gap);
    const y0 = item.row * (ROOM_GRID.cellH + ROOM_GRID.gap);
    const w = cellPxW(item.w);
    const h = cellPxH(item.h);
    if (lx < x0 || lx > x0 + w || ly < y0 || ly > y0 + h) continue;
    const fx = (lx - x0) / Math.max(1, w);
    const fy = (ly - y0) / Math.max(1, h);
    if (fx >= edgeRatio && fx <= 1 - edgeRatio && fy >= edgeRatio && fy <= 1 - edgeRatio) {
      return { item, zone: "center" };
    }
    const dL = fx;
    const dR = 1 - fx;
    const dT = fy;
    const dB = 1 - fy;
    const nearest = Math.min(dL, dR, dT, dB);
    const zone: HitZone =
      nearest === dL ? "left" : nearest === dR ? "right" : nearest === dT ? "top" : "bottom";
    return { item, zone };
  }
  return null;
}

const rectsOverlap = (a: GridRect, b: GridRect) =>
  a.col < b.col + b.w && a.col + a.w > b.col && a.row < b.row + b.h && a.row + a.h > b.row;

function fitsRect(
  placed: ReadonlyArray<GridRect>,
  col: number,
  row: number,
  w: number,
  h: number,
  cols: number,
) {
  if (col < 0 || row < 0 || col + w > cols) return false;
  const candidate: GridRect = { id: "__cand__", col, row, w, h };
  return !placed.some((other) => rectsOverlap(candidate, other));
}

function firstFreeRect(
  placed: ReadonlyArray<GridRect>,
  w: number,
  h: number,
  cols: number,
): { readonly col: number; readonly row: number } {
  const clampedW = Math.min(w, cols);
  for (let row = 0; row < 200; row++) {
    for (let col = 0; col <= cols - clampedW; col++) {
      if (fitsRect(placed, col, row, clampedW, h, cols)) return { col, row };
    }
  }
  return { col: 0, row: 0 };
}

export interface PushLayoutResult {
  readonly col: number;
  readonly row: number;
  readonly w: number;
  readonly h: number;
  /** Displaced items mapped by item id to their new `(col, row)`. */
  readonly pushedMap: ReadonlyMap<string, { readonly col: number; readonly row: number }>;
  readonly requiredRows: number;
}

/**
 * Pure launcher live push-aside solver:
 * Reserves `(targetCol, targetRow, w, h)` for the dragged/resized widget and pushes any colliding
 * items cleanly to the nearest adjacent free slot (preferring same row / below).
 */
export function computePushLayout(
  items: ReadonlyArray<GridRect>,
  cols: number,
  rows: number,
  movingId: string | null,
  targetCol: number,
  targetRow: number,
  w: number,
  h: number,
): PushLayoutResult {
  const effW = Math.max(1, Math.min(w, cols));
  const effH = Math.max(1, h);
  const col = Math.max(0, Math.min(cols - effW, targetCol));
  const row = Math.max(0, targetRow);
  const reserved: GridRect = { id: movingId ?? "__moving__", col, row, w: effW, h: effH };

  const others = items.filter((item) => item.id !== movingId);
  const fixed: Array<GridRect> = [reserved];
  const displaced: Array<GridRect> = [];
  for (const item of others) {
    if (rectsOverlap(item, reserved)) displaced.push(item);
    else fixed.push(item);
  }

  const pushedMap = new Map<string, { readonly col: number; readonly row: number }>();
  for (const item of displaced) {
    const iw = Math.max(1, Math.min(item.w, cols));
    let best: { readonly col: number; readonly row: number } | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    const maxR = Math.max(rows + 4, row + effH + 4);
    for (let rr = 0; rr <= maxR; rr++) {
      for (let cc = 0; cc <= cols - iw; cc++) {
        if (!fitsRect(fixed, cc, rr, iw, item.h, cols)) continue;
        const score = Math.hypot(cc - item.col, (rr - item.row) * 1.15) + (rr < item.row ? 0.4 : 0);
        if (score < bestScore) {
          bestScore = score;
          best = { col: cc, row: rr };
        }
      }
    }
    const spot = best ?? firstFreeRect(fixed, iw, item.h, cols);
    fixed.push({ id: item.id, col: spot.col, row: spot.row, w: iw, h: item.h });
    if (spot.col !== item.col || spot.row !== item.row) pushedMap.set(item.id, spot);
  }

  const requiredRows = fixed.reduce((max, item) => Math.max(max, item.row + item.h), Math.max(1, rows));
  return { col, row, w: effW, h: effH, pushedMap, requiredRows };
}

/** Allowed widget footprints on the Rooms launcher grid (`1×1`, `2×1`, `2×2`). */
export function snapCardSpan(
  dxWorld: number,
  dyWorld: number,
  startW: number,
  startH: number,
  maxCols: number,
): { readonly w: number; readonly h: number } {
  const rawW = startW + Math.round(dxWorld / (ROOM_GRID.cellW + ROOM_GRID.gap));
  const rawH = startH + Math.round(dyWorld / (ROOM_GRID.cellH + ROOM_GRID.gap));
  const w = Math.max(1, Math.min(Math.min(2, maxCols), rawW));
  const h = w === 1 ? 1 : Math.max(1, Math.min(2, rawH));
  return { w, h };
}

/** Computes the target cell when dropping onto a specific edge of `targetItem`. */
export function edgeInsertCell(
  target: Pick<GridRect, "col" | "row" | "w" | "h">,
  edge: Exclude<HitZone, "center">,
  movingW: number,
  movingH: number,
  roomCols: number,
): { readonly col: number; readonly row: number } {
  if (edge === "left") return { col: target.col, row: target.row };
  if (edge === "right") return { col: Math.min(roomCols - movingW, target.col + target.w), row: target.row };
  if (edge === "top") return { col: Math.min(roomCols - movingW, target.col), row: target.row };
  return { col: Math.min(roomCols - movingW, target.col), row: target.row + target.h };
}

/**
 * K-528: aligns the target room's title tab cleanly to the top of the mobile screen (below the toolbar).
 */
export function mobileRoomSnapView(
  room: Room,
  viewportWidth: number,
  topOffset: number,
): { readonly x: number; readonly y: number; readonly s: number } {
  const vw = Math.max(220, viewportWidth);
  const rw = roomPxW(room.cols);
  const s = Math.max(MOBILE_SNAP_ZOOM, Math.min(1.02, (vw - 20) / Math.max(220, rw)));
  const x = (vw - rw * s) / 2 - room.x * s;
  // Room title tab perches 16 world units above `room.y`; place it 12 px below the top bar.
  const y = topOffset + 12 - (room.y - 16) * s;
  return { x, y, s };
}

/** Picks the next/previous room on a decisive mobile horizontal swipe, or the nearest room to the screen center. */
export function pickMobileSnapRoom(
  rooms: ReadonlyArray<Room>,
  view: { readonly x: number; readonly y: number; readonly s: number },
  viewportWidth: number,
  viewportHeight: number,
  currentSig: string | null,
  swipeDx = 0,
): Room | null {
  if (rooms.length === 0) return null;
  if (currentSig && Math.abs(swipeDx) > 52) {
    const idx = rooms.findIndex((room) => room.signature === currentSig);
    if (idx >= 0) {
      const next = (idx + (swipeDx < 0 ? 1 : -1) + rooms.length) % rooms.length;
      return rooms[next] ?? rooms[0] ?? null;
    }
  }
  const cx = (viewportWidth / 2 - view.x) / view.s;
  const cy = (viewportHeight * 0.42 - view.y) / view.s;
  let best = rooms[0] ?? null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const room of rooms) {
    const rx = room.x + room.width / 2;
    const ry = room.y + room.height / 2;
    const dist = Math.hypot(rx - cx, ry - cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = room;
    }
  }
  return best;
}
