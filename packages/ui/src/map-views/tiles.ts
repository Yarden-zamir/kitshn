// Places on a Screen as data: what a view changed, and where tiles go that come from another Room.
import {
  roomTarget,
  targetKey,
  type Graph,
  type RoomId,
  type ViewRect,
  type ViewTiles,
} from "@kitshn/core/client";
import { computePushLayout, placeBatch, toSpan, type GridRect, type Slot } from "../rooms/grid.ts";
export { patchTiles, tilesPatch } from "@kitshn/core/client";
import { DEFAULT_WINDOW, packRoom } from "../rooms/model.ts";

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
