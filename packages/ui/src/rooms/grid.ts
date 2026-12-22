// The pure logical grid of the Rooms map, adapted from the kitshn 2 launcher grid. Every hit test runs on
// logical cells, not on DOM boxes, so CSS transitions never make a drop target jitter. The `ui_layout` body
// is visual only: security never reads it (docs/v3/pillars.md section 6).

export const CELL_W = 112;
export const CELL_H = 88;
export const GAP = 10;
/** Room padding around the grid, and the room head above it. */
export const PAD = 12;
export const HEAD = 20;
export const ROOM_GAP = 44;
/** Canvas grid step for Room and Folder window drags when snap-to-grid is enabled, in world units. */
export const ROOM_GRID = 20;
export const MIN_COLS = 2;
export const MAX_COLS = 8;
export const DEFAULT_COLS = 4;
/** The phone breakpoint: at or below it the map opens on one room, and a bottom pager jumps between rooms. */
export const MOBILE_BREAKPOINT = 720;
/** The outer band of a card that pushes it aside. The inner 48% is the Folder target. */
export const EDGE_RATIO = 0.26;

/** The tile footprints, up to `3×3`. A Folder takes any of them; a card never a 1-wide tall one (`cardShape`). */
export interface Span {
  readonly w: 1 | 2 | 3;
  readonly h: 1 | 2 | 3;
}
/** The two kinds of tile on a grid. */
export type TileKind = "card" | "folder";

export interface Cell {
  readonly col: number;
  readonly row: number;
}
export type Slot = Cell & Span;
export interface GridRect extends Cell {
  readonly id: string;
  readonly w: number;
  readonly h: number;
}

export type Edge = "left" | "right" | "top" | "bottom";
export type HitZone = "center" | Edge;

export const spanPx = (cells: number, cell: number) => cells * cell + Math.max(0, cells - 1) * GAP;
export const gridWidth = (cols: number) => spanPx(cols, CELL_W);
export const gridHeight = (rows: number) => spanPx(rows, CELL_H);
export const roomWidth = (cols: number) => PAD * 2 + gridWidth(cols);
export const roomHeight = (rows: number) => HEAD + PAD * 2 + gridHeight(rows);
export const cellOrigin = ({ col, row }: Cell) => ({ x: col * (CELL_W + GAP), y: row * (CELL_H + GAP) });

/** Whether two Rooms sit closer than `ROOM_GAP` on both axes. */
export const roomsCollide = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width + ROOM_GAP &&
  b.x < a.x + a.width + ROOM_GAP &&
  a.y < b.y + b.height + ROOM_GAP &&
  b.y < a.y + a.height + ROOM_GAP;

/** Rounds a world coordinate to the nearest `ROOM_GRID` line without returning `-0`. */
export const snapRoomCoord = (value: number): number => Math.round(value / ROOM_GRID) * ROOM_GRID || 0;

/** Screen spacing of the world-aligned dot grid at `scale`, doubled while zoomed out so dots stay legible. */
export function snapGridStep(scale: number): number {
  let step = ROOM_GRID * scale;
  if (!(step > 0)) return ROOM_GRID;
  while (step < 12) step *= 2;
  return step;
}

export interface SnapObstacle {
  /** Where this obstacle sits after snapping (checked against snapped candidates). */
  readonly snapped: Box;
  /** Where this obstacle sat before snapping; defaults to `snapped` for stationary Rooms. */
  readonly raw?: Box;
}

/**
 * Snaps a dragged Room's world coordinates to `ROOM_GRID`. When `raw` clears every obstacle's unsnapped box but the
 * nearest grid line rounds into a snapped obstacle (such as auto-packed shelves at `width + ROOM_GAP`, or a sibling
 * Room in a multi-Room drag), picks the closest adjacent grid point that stays clear instead of triggering a
 * collision push-down.
 */
export function snapRoomPosition(
  raw: { readonly x: number; readonly y: number },
  size: { readonly width: number; readonly height: number },
  obstacles: readonly (Box | SnapObstacle)[],
): { readonly x: number; readonly y: number } {
  const sx = snapRoomCoord(raw.x);
  const sy = snapRoomCoord(raw.y);
  if (obstacles.length === 0) return { x: sx, y: sy };
  const normalized = obstacles.map((obstacle) =>
    "snapped" in obstacle ? obstacle : { snapped: obstacle, raw: obstacle },
  );
  const hitsSnapped = (x: number, y: number) =>
    normalized.some(({ snapped }) => roomsCollide({ x, y, width: size.width, height: size.height }, snapped));
  const hitsRaw = normalized.some(({ raw: box, snapped }) =>
    roomsCollide({ x: raw.x, y: raw.y, width: size.width, height: size.height }, box ?? snapped),
  );
  if (!hitsSnapped(sx, sy) || hitsRaw) return { x: sx, y: sy };
  const altXs =
    sx === raw.x ? [sx - ROOM_GRID, sx + ROOM_GRID] : [sx < raw.x ? sx + ROOM_GRID : sx - ROOM_GRID];
  const altYs =
    sy === raw.y ? [sy - ROOM_GRID, sy + ROOM_GRID] : [sy < raw.y ? sy + ROOM_GRID : sy - ROOM_GRID];
  const xs = [sx, ...altXs];
  const ys = [sy, ...altYs];
  let best: { readonly x: number; readonly y: number } | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const x of xs) {
    for (const y of ys) {
      if (x === sx && y === sy) continue;
      if (hitsSnapped(x, y)) continue;
      const dist = Math.hypot(x - raw.x, y - raw.y);
      if (dist < bestDist) {
        bestDist = dist;
        best = { x: x || 0, y: y || 0 };
      }
    }
  }
  return best ?? { x: sx, y: sy };
}

const toCells = (n: number): Span["w"] => (n >= 3 ? 3 : n >= 2 ? 2 : 1);
export const toSpan = (w: number, h: number): Span => ({ w: toCells(w), h: toCells(h) });
/** A card face at 1 wide is an icon over its name, so a 1-wide card is always 1 high. */
export const cardShape = (span: Span): Span => (span.w === 1 ? { w: 1, h: 1 } : span);

/** Clamps a tile's footprint to `cols`, keeping 1-wide cards 1 high (`cardShape`) while Folders stay free. */
export const fitSpan = (id: string, w: number, h: number, cols: number): Span => {
  const span = toSpan(Math.max(1, Math.min(w, cols)), h);
  return id.startsWith("card:") ? cardShape(span) : span;
};

const overlaps = (a: GridRect, b: GridRect) =>
  a.col < b.col + b.w && a.col + a.w > b.col && a.row < b.row + b.h && a.row + a.h > b.row;

/** The zone of `rect` under the logical point, or null when the point is outside it. */
export function hitZone(rect: GridRect, lx: number, ly: number): HitZone | null {
  const { x, y } = cellOrigin(rect);
  const w = spanPx(rect.w, CELL_W);
  const h = spanPx(rect.h, CELL_H);
  if (lx < x || lx > x + w || ly < y || ly > y + h) return null;
  const fx = (lx - x) / w;
  const fy = (ly - y) / h;
  const inner = (f: number) => f >= EDGE_RATIO && f <= 1 - EDGE_RATIO;
  if (inner(fx) && inner(fy)) return "center";
  const distances: readonly [Edge, number][] = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  return distances.reduce((best, next) => (next[1] < best[1] ? next : best))[0];
}

/** The first rect under the logical point, skipping `ignoreId` (the dragged card). */
export function hitRect<T extends GridRect>(
  rects: readonly T[],
  lx: number,
  ly: number,
  ignoreId: string | null,
): { readonly rect: T; readonly zone: HitZone } | null {
  for (const rect of rects) {
    if (rect.id === ignoreId) continue;
    const zone = hitZone(rect, lx, ly);
    if (zone !== null) return { rect, zone };
  }
  return null;
}

/** The cell under the logical point, clamped so a `w`-wide card fits in `cols`. */
export function cellAt(lx: number, ly: number, cols: number, w = 1): Cell {
  const col = Math.floor(lx / (CELL_W + GAP));
  const row = Math.floor(ly / (CELL_H + GAP));
  return { col: Math.max(0, Math.min(cols - Math.min(w, cols), col)), row: Math.max(0, row) };
}

/** The cell where a `w`-wide card lands when it drops on one edge of `target`. */
export function edgeInsertCell(target: GridRect, edge: Edge, w: number, cols: number): Cell {
  const fit = (col: number) => Math.max(0, Math.min(cols - w, col));
  switch (edge) {
    case "left":
      return { col: fit(target.col - w), row: target.row };
    case "right":
      return { col: fit(target.col + target.w), row: target.row };
    case "top":
      return { col: fit(target.col), row: target.row };
    case "bottom":
      return { col: fit(target.col), row: target.row + target.h };
  }
}

const fits = (placed: readonly GridRect[], rect: GridRect, cols: number) =>
  rect.col >= 0 && rect.row >= 0 && rect.col + rect.w <= cols && !placed.some((o) => overlaps(rect, o));

function firstFree(
  placed: readonly GridRect[],
  id: string,
  w: number,
  h: number,
  cols: number,
  fromRow = 0,
): Cell {
  if (w > cols) throw new Error(`grid: a ${w}-wide rect never fits in ${cols} columns`);
  for (let row = fromRow; ; row += 1)
    for (let col = 0; col + w <= cols; col += 1)
      if (fits(placed, { id, col, row, w, h }, cols)) return { col, row };
}

export interface PushLayout {
  /** The slot reserved for the moving card. */
  readonly slot: GridRect;
  /** The cards that moved out of the way, by id. */
  readonly pushed: ReadonlyMap<string, Cell>;
  readonly rows: number;
}

/**
 * Live push-aside: reserves the slot of the moving card and moves each card that collides with it to the
 * nearest free slot, preferring the same row and the rows below.
 */
export function computePushLayout(rects: readonly GridRect[], cols: number, moving: GridRect): PushLayout {
  const { w, h } = fitSpan(moving.id, moving.w, moving.h, cols);
  const slot: GridRect = {
    ...moving,
    w,
    h,
    col: Math.max(0, Math.min(cols - w, moving.col)),
    row: Math.max(0, moving.row),
  };
  const placed: GridRect[] = [slot];
  const displaced: GridRect[] = [];
  for (const rect of rects) {
    if (rect.id === moving.id) continue;
    if (overlaps(rect, slot)) displaced.push(rect);
    else placed.push(rect);
  }
  const pushed = new Map<string, Cell>();
  const lastRow = placed.reduce((max, rect) => Math.max(max, rect.row + rect.h), 0) + 2;
  for (const rect of displaced) {
    const { w: rw, h: rh } = fitSpan(rect.id, rect.w, rect.h, cols);
    let best: Cell | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let row = 0; row <= lastRow + rh; row += 1)
      for (let col = 0; col + rw <= cols; col += 1) {
        if (!fits(placed, { id: rect.id, col, row, w: rw, h: rh }, cols)) continue;
        const score = Math.hypot(col - rect.col, (row - rect.row) * 1.15) + (row < rect.row ? 0.4 : 0);
        if (score < bestScore) {
          bestScore = score;
          best = { col, row };
        }
      }
    const spot = best ?? firstFree(placed, rect.id, rw, rh, cols);
    placed.push({ ...rect, ...spot, w: rw, h: rh });
    pushed.set(rect.id, spot);
  }
  const rows = placed.reduce((max, rect) => Math.max(max, rect.row + rect.h), 1);
  return { slot, pushed, rows };
}

/** One more card of a dropped batch: its footprint, and the cell that keeps its offset from the lead card, if any. */
export interface BatchItem {
  readonly id: string;
  readonly w: number;
  readonly h: number;
  readonly prefer: Cell | null;
}

/**
 * Places the rest of a dropped batch around the lead card. `placed` holds the lead slot and every card that stays.
 * Each card takes its preferred cell when that cell is free, else the first free cell from the row of the lead card
 * on. No rect of the result overlaps another or any rect of `placed`.
 */
export function placeBatch(
  placed: readonly GridRect[],
  cols: number,
  lead: GridRect,
  rest: readonly BatchItem[],
) {
  const taken = [...placed];
  return rest.map((item): GridRect => {
    const { w, h } = fitSpan(item.id, item.w, item.h, cols);
    const preferred = item.prefer && { id: item.id, ...item.prefer, w, h };
    const rect =
      preferred && fits(taken, preferred, cols)
        ? preferred
        : { id: item.id, ...firstFree(taken, item.id, w, h, cols, lead.row), w, h };
    taken.push(rect);
    return rect;
  });
}

/** The footprint of a `kind` tile after a corner resize drag of `(dx, dy)` world units. */
export function snapSpan(dx: number, dy: number, start: Span, cols: number, kind: TileKind): Span {
  const w = start.w + Math.round(dx / (CELL_W + GAP));
  const h = start.h + Math.round(dy / (CELL_H + GAP));
  const span = toSpan(Math.min(w, cols), h);
  return kind === "card" ? cardShape(span) : span;
}

export interface PackItem {
  readonly id: string;
  readonly saved: Slot | undefined;
  readonly span: Span;
}

/** Places saved slots first, so a manual arrangement stays stable, then fills the rest in reading order. */
export function packGrid(items: readonly PackItem[], cols: number, minRows = 1) {
  const placed: GridRect[] = [];
  const rest: PackItem[] = [];
  for (const item of items) {
    const saved = item.saved;
    const rect = saved && { id: item.id, col: saved.col, row: saved.row, w: saved.w, h: saved.h };
    if (rect && fits(placed, rect, cols)) placed.push(rect);
    // A saved slot that no longer fits keeps its size and flows to the first free cell.
    else rest.push(saved ? { ...item, span: toSpan(saved.w, saved.h) } : item);
  }
  for (const item of rest) {
    const span = fitSpan(item.id, item.span.w, item.span.h, cols);
    placed.push({ id: item.id, ...firstFree(placed, item.id, span.w, span.h, cols), w: span.w, h: span.h });
  }
  const rows = placed.reduce((max, rect) => Math.max(max, rect.row + rect.h), minRows);
  return { rects: placed, rows };
}

export interface View {
  readonly x: number;
  readonly y: number;
  readonly s: number;
}
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 1.6;
export const clampZoom = (s: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, s));

/** Zooms by `factor` and keeps the world point under `(px, py)` in place. */
export function zoomAt(view: View, factor: number, px: number, py: number): View {
  const s = clampZoom(view.s * factor);
  const k = s / view.s;
  return { s, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
}

/** The world box around every room, with the room heads. */
function bounds(boxes: readonly Box[]) {
  return {
    left: Math.min(...boxes.map((b) => b.x)),
    top: Math.min(...boxes.map((b) => b.y - HEAD)),
    right: Math.max(...boxes.map((b) => b.x + b.width)),
    bottom: Math.max(...boxes.map((b) => b.y + b.height)),
  };
}

/** Screen pixels between the edge of the viewport and the rooms after a Fit: less on a phone, where width is scarce. */
const fitMargin = (width: number) => (width <= MOBILE_BREAKPOINT ? 12 : 40);
/** Screen pixels above the rooms after a Fit: clear of the zoom tools (`.map-tools`), which float over the top right. */
const FIT_TOP = 56;

/** The zoom that shows every box in a viewport of `width × height`, before any limit. */
export function fitZoom(
  boxes: readonly Box[],
  width: number,
  height: number,
  margin = fitMargin(width),
): number {
  const { left, top, right, bottom } = bounds(boxes);
  return Math.min((width - margin * 2) / (right - left), (height - FIT_TOP - margin) / (bottom - top));
}

/** The view that shows every box in a viewport of `width × height`, with a margin. */
export function fitView(
  boxes: readonly Box[],
  width: number,
  height: number,
  margin = fitMargin(width),
): View {
  if (boxes.length === 0) return { x: margin, y: margin, s: 1 };
  const { left, top, right } = bounds(boxes);
  const s = clampZoom(Math.min(1, fitZoom(boxes, width, height, margin)));
  // A map that is still wider than the screen starts at its left edge.
  const free = Math.max(margin, (width - (right - left) * s) / 2);
  return { s, x: free - left * s, y: FIT_TOP - top * s };
}

/** Screen pixels of the rooms that a pan keeps in the viewport on each axis, so the map never gets lost. */
export const PAN_KEEP = 80;

/** Clamps a pan so that at least `PAN_KEEP` pixels of the rooms stay in a viewport of `width × height`. */
export function clampView(view: View, boxes: readonly Box[], width: number, height: number): View {
  if (boxes.length === 0 || width <= 0 || height <= 0) return view;
  const { left, top, right, bottom } = bounds(boxes);
  const within = (value: number, low: number, high: number) =>
    Math.max(Math.min(low, high), Math.min(Math.max(low, high), value));
  const keepX = Math.min(PAN_KEEP, width / 2);
  const keepY = Math.min(PAN_KEEP, height / 2);
  return {
    s: view.s,
    x: within(view.x, keepX - right * view.s, width - keepX - left * view.s),
    y: within(view.y, keepY - bottom * view.s, height - keepY - top * view.s),
  };
}

/** The mobile room snap: the room fills the width and its title sits right under the top edge. */
export function mobileSnapView(box: Box, viewportWidth: number, top = 12): View {
  const vw = Math.max(220, viewportWidth);
  const s = clampZoom(Math.min(1, (vw - 24) / box.width));
  return { s, x: (vw - box.width * s) / 2 - box.x * s, y: top - (box.y - HEAD) * s };
}

// --- ui_layout -------------------------------------------------------------------------------------------

export interface RoomPlace {
  readonly x: number;
  readonly y: number;
  readonly cols: number;
}
export interface WindowPlace {
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}

/** `auto` follows the global preference and the size of the tile; `on` and `off` override both. */
export const SHOW_MODES = ["auto", "on", "off"] as const;
export type ShowMode = (typeof SHOW_MODES)[number];

/** How one card tile shows its site. Visual only, like the rest of `ui_layout`. A missing field means `auto`. */
export interface CardDisplay {
  readonly livePreview?: ShowMode;
  readonly showAddress?: boolean;
  readonly showDescription?: ShowMode;
}

/**
 * The `ui_layout` body: canvas positions and card display settings. Slot and display keys are core `targetKey`s
 * (`card:<id>`, `room:<id>`).
 */
export interface Layout {
  readonly version: 1;
  readonly rooms: Readonly<Record<string, RoomPlace>>;
  readonly slots: Readonly<Record<string, Slot>>;
  readonly windows: Readonly<Record<string, WindowPlace>>;
  readonly display: Readonly<Record<string, CardDisplay>>;
}

export const EMPTY_LAYOUT: Layout = { version: 1, rooms: {}, slots: {}, windows: {}, display: {} };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;
const isCoord = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function entries<T>(value: unknown, decode: (entry: Record<string, unknown>, key: string) => T | null) {
  const out: Record<string, T> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    const decoded = isRecord(entry) ? decode(entry, key) : null;
    if (decoded !== null) out[key] = decoded;
  }
  return out;
}

const oneOf = <T extends string>(options: readonly T[], value: unknown): T | undefined =>
  options.find((option) => option === value);

/** The known fields of a stored display entry; an entry with none drops out. */
function decodeDisplay(entry: Record<string, unknown>): CardDisplay | null {
  const livePreview = oneOf(SHOW_MODES, entry.livePreview);
  const showDescription = oneOf(SHOW_MODES, entry.showDescription);
  const display: CardDisplay = {
    ...(livePreview && { livePreview }),
    ...(typeof entry.showAddress === "boolean" && { showAddress: entry.showAddress }),
    ...(showDescription && { showDescription }),
  };
  return Object.keys(display).length === 0 ? null : display;
}

/**
 * Reads a stored `ui_layout` body. The body is visual only and may come from an older build, so a bad entry
 * drops out and a bad body reads as empty: the map then packs that part again.
 */
export function decodeLayout(value: unknown): Layout {
  if (!isRecord(value) || value.version !== 1) return EMPTY_LAYOUT;
  return {
    version: 1,
    rooms: entries(value.rooms, ({ x, y, cols }) =>
      isCoord(x) && isCoord(y) && isCount(cols)
        ? { x, y, cols: Math.max(MIN_COLS, Math.min(MAX_COLS, cols)) }
        : null,
    ),
    // Slot keys are core `targetKey`s, so a `card:` key holds a card, which keeps the card shape.
    slots: entries(value.slots, ({ col, row, w, h }, key) => {
      if (!(isCount(col) && isCount(row) && isCount(w) && isCount(h))) return null;
      const span = toSpan(w, h);
      return { col, row, ...(key.startsWith("card:") ? cardShape(span) : span) };
    }),
    windows: entries(value.windows, ({ x, y, cols, rows }) =>
      isCoord(x) && isCoord(y) && isCount(cols) && isCount(rows) && cols > 0 && rows > 0
        ? { x, y, cols, rows }
        : null,
    ),
    // Bodies from before the display settings have no `display`: every card then shows `auto`.
    display: entries(value.display, decodeDisplay),
  };
}
