// The view of the map that a reload brings back, and the view of a first visit.
import type { RoomId, Target } from "@kitshn/core/client";
import { readPlace, writePlace } from "../lib/place.ts";
import { HEAD, clampZoom, fitView, mobileSnapView, type Box, type View } from "./grid.ts";
import { READABLE_ZOOM } from "./lod.ts";
import type { RoomBox } from "./model.ts";

interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * The world point in the middle of the screen, from the corner of the Room nearest to it, so the view follows a Room
 * that moved and survives another window size.
 */
interface SavedView {
  readonly room: RoomId;
  readonly dx: number;
  readonly dy: number;
  readonly s: number;
}

export interface MapPlace {
  readonly view: SavedView | null;
  readonly folder: RoomId | null;
  readonly matrix: Target | null;
}

const PLACE = "map";
/** The zoom of a first visit to a map whose Fit is too small. Names show as text here with every Overview setting. */
const OPEN_ZOOM = 0.66;
/** Screen pixels between the edge of the screen and the first Room there. */
const OPEN_MARGIN = 40;
/** On a phone, and on a first visit, the title of the first Room sits this far down: below the zoom tools. */
export const VIEW_TOP = 48;
/** A restored view shows at least this many screen pixels of a Room on each axis, or the map opens as on a first visit. */
const MIN_SHOWN = 60;

const gap = (value: number, low: number, high: number) => Math.max(low - value, value - high, 0);

/** The index of the Room at a world point, or of the nearest one. */
function nearestRoom(boxes: readonly Box[], x: number, y: number): number {
  const far = boxes.map((box) =>
    Math.hypot(gap(x, box.x, box.x + box.width), gap(y, box.y - HEAD, box.y + box.height)),
  );
  return far.indexOf(Math.min(...far));
}

export function saveMapPlace(
  view: View,
  boxes: readonly RoomBox[],
  { width, height }: Size,
  open: Pick<MapPlace, "folder" | "matrix">,
): void {
  const x = (width / 2 - view.x) / view.s;
  const y = (height / 2 - view.y) / view.s;
  const box = boxes[nearestRoom(boxes, x, y)];
  if (!box) return;
  const place: MapPlace = { view: { room: box.room.id, dx: x - box.x, dy: y - box.y, s: view.s }, ...open };
  writePlace(PLACE, place);
}

export function readMapPlace(): MapPlace {
  const { view, folder, matrix } = readPlace(PLACE) as Partial<MapPlace>;
  return {
    view: view && [view.dx, view.dy, view.s].every(Number.isFinite) ? view : null,
    folder: folder ?? null,
    matrix: matrix ?? null,
  };
}

/** The saved view on this screen; null when its Room is gone or it would show no Room. */
export function restoredView(
  saved: SavedView | null,
  boxes: readonly RoomBox[],
  { width, height }: Size,
): View | null {
  const anchor = saved && boxes.find((box) => box.room.id === saved.room);
  if (!saved || !anchor) return null;
  const s = clampZoom(saved.s);
  const view = { s, x: width / 2 - (anchor.x + saved.dx) * s, y: height / 2 - (anchor.y + saved.dy) * s };
  const shown = (start: number, length: number, screen: number) =>
    Math.min(start + length, screen) - Math.max(start, 0) >= Math.min(MIN_SHOWN, length);
  return boxes.some(
    (box) =>
      shown(view.x + box.x * s, box.width * s, width) && shown(view.y + box.y * s, box.height * s, height),
  )
    ? view
    : null;
}

/** The view of a first visit: a phone opens on the first Room, a desktop on Fit unless the tiles get too small there. */
export function firstView(boxes: readonly RoomBox[], { width, height }: Size, phone: boolean): View {
  const [first] = boxes;
  if (first && phone) return mobileSnapView(first, width, VIEW_TOP);
  const fit = fitView(boxes, width, height);
  if (!first || fit.s >= READABLE_ZOOM) return fit;
  return { s: OPEN_ZOOM, x: OPEN_MARGIN - first.x * OPEN_ZOOM, y: VIEW_TOP - (first.y - HEAD) * OPEN_ZOOM };
}
