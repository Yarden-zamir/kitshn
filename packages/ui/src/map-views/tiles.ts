// Places on a Screen as data: what a view changed, and where tiles go that come from another Room.
import {
  roomTarget,
  targetKey,
  type Graph,
  type RoomId,
  type ViewRect,
  type ViewTiles,
  type ViewTilesPatch,
} from "@kitshn/core/client";
import {
  computePushLayout,
  decodeLayout,
  placeBatch,
  toSpan,
  type GridRect,
  type Slot,
} from "../rooms/grid.ts";
import { DEFAULT_WINDOW, packRoom } from "../rooms/model.ts";

const PARTS = ["rooms", "slots", "windows", "display"] as const;

const sameEntry = (a: object | undefined, b: object | undefined): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const [one, two] = [Object.entries(a), Object.entries(b)];
  return (
    one.length === two.length && one.every(([key, value]) => (b as Record<string, unknown>)[key] === value)
  );
};

/** What changes `before` into `after`. null: nothing. */
export function tilesPatch(before: ViewTiles, after: ViewTiles): ViewTilesPatch | null {
  const patch: Record<string, Record<string, object | null>> = {};
  for (const part of PARTS) {
    const [old, next]: Readonly<Record<string, object>>[] = [before[part], after[part]];
    if (old === next) continue;
    const changed: Record<string, object | null> = {};
    for (const [key, value] of Object.entries(next!)) if (!sameEntry(old![key], value)) changed[key] = value;
    for (const key of Object.keys(old!)) if (!Object.hasOwn(next!, key)) changed[key] = null;
    if (Object.keys(changed).length > 0) patch[part] = changed;
  }
  return Object.keys(patch).length === 0 ? null : (patch as ViewTilesPatch);
}

/** `tiles` with `patch` on top. What no Screen can show drops out, so a view cannot store it. */
export function patchTiles(tiles: ViewTiles, patch: ViewTilesPatch): ViewTiles {
  const next: Record<string, unknown> = { ...tiles };
  const good = decodeLayout({ ...patch, version: 1 });
  for (const part of PARTS) {
    const changes = patch[part];
    if (changes === undefined) continue;
    const gone = new Set(Object.keys(changes).filter((key) => changes[key] === null));
    const kept = Object.entries(tiles[part]).filter(([key]) => !gone.has(key));
    next[part] = { ...Object.fromEntries(kept), ...good[part] };
  }
  return next as unknown as ViewTiles;
}

/** The grid of a Room or of the window of a Folder, as it shows now. */
export function roomGrid(graph: Graph, tiles: ViewTiles, roomId: RoomId) {
  const room = graph.rooms.get(roomId);
  if (!room) return null;
  const cols =
    room.parentRoomId === null
      ? (tiles.rooms[roomId]?.cols ?? null)
      : (tiles.windows[roomId]?.cols ?? DEFAULT_WINDOW.cols);
  return packRoom(graph, room, tiles, cols);
}

/** The slot of one tile that comes into a Room. `key`: its `targetKey`. */
export type Coming = ViewRect & { readonly key: string };

const rectOf = ({ key, col, row, w, h }: Coming): GridRect => ({ id: key, col, row, w, h });

/** What a drop into `roomId` pushes aside now. */
function pushedBy(graph: Graph, tiles: ViewTiles, roomId: RoomId, coming: readonly Coming[]) {
  const grid = roomGrid(graph, tiles, roomId);
  const [lead] = coming;
  if (grid === null || lead === undefined) return null;
  const moving = new Set(coming.map(({ key }) => key));
  const staying = grid.items.map((item) => item.rect).filter((rect) => !moving.has(rect.id));
  return { grid, staying, ...computePushLayout(staying, grid.cols, rectOf(lead)) };
}

/** The first of `coming` takes a free slot, so it can wait there and covers nothing. */
export const slotIsFree = (graph: Graph, tiles: ViewTiles, roomId: RoomId, coming: readonly Coming[]) =>
  pushedBy(graph, tiles, roomId, coming)?.pushed.size === 0;

/**
 * Saves a Room as it shows after tiles came in from elsewhere. It works on the Room of now, not of the drop: another
 * change can have moved its tiles while the move waited. The first tile keeps its slot and pushes others aside. Each other
 * one takes its slot when that is still free, else the next free one.
 */
export function landTiles(
  graph: Graph,
  tiles: ViewTiles,
  roomId: RoomId,
  coming: readonly Coming[],
): ViewTiles {
  const push = pushedBy(graph, tiles, roomId, coming);
  if (push === null) return tiles;
  const staying = push.staying.map((rect) => ({ ...rect, ...push.pushed.get(rect.id) }));
  const rest = placeBatch(
    [push.slot, ...staying],
    push.grid.cols,
    push.slot,
    coming.slice(1).map(({ key, col, row, w, h }) => ({ id: key, ...toSpan(w, h), prefer: { col, row } })),
  );
  const slots: Record<string, Slot> = { ...tiles.slots };
  for (const { id, col, row, w, h } of [push.slot, ...rest, ...staying])
    slots[id] = { col, row, ...toSpan(w, h) };
  return { ...tiles, slots };
}

export const folderKey = (roomId: RoomId) => targetKey(roomTarget(roomId));
