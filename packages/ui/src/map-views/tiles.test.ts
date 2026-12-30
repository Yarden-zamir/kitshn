import {
  buildGraph,
  cardTarget,
  targetKey,
  type Card,
  type CardId,
  type Graph,
  type RoomId,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { demoGraph } from "../rooms/demo.ts";
import {
  commitGroupSlots,
  commitSlots,
  planGroupSlots,
  resolveCardDrop,
  type Lifted,
} from "../rooms/drop.ts";
import { EMPTY_LAYOUT, type GridRect, type Layout } from "../rooms/grid.ts";
import { landTiles, patchTiles, roomGrid, slotIsFree, tilesPatch, type Coming } from "./tiles.ts";

const input = demoGraph(Date.UTC(2026, 11, 1, 12));
const graph = buildGraph(input);
const MACHINES = "machines" as RoomId;
const cardOf = (id: string): Card => graph.cards.get(id as CardId)!;
const keyOf = (id: string) => targetKey(cardTarget(id as CardId));
const gridOf = (roomId: RoomId, now: Graph = graph, tiles: Layout = EMPTY_LAYOUT) =>
  roomGrid(now, tiles, roomId)!;
const coming = ({ id, col, row, w, h }: GridRect): Coming => ({ key: id, col, row, w, h });
const dropOn = (roomId: RoomId, id: string, x = 5, y = 5) => {
  const grid = { room: graph.rooms.get(roomId)!, ...gridOf(roomId) };
  const intent = resolveCardDrop(grid, cardOf(id), { w: 1, h: 1 }, x, y, []);
  if (intent.kind !== "slot") throw new Error(`expected a slot, got ${intent.kind}`);
  return { grid, intent };
};
function expectNoOverlap(rects: readonly GridRect[]) {
  for (const [index, a] of rects.entries())
    for (const b of rects.slice(index + 1)) {
      const overlap =
        a.col < b.col + b.w && a.col + a.w > b.col && a.row < b.row + b.h && a.row + a.h > b.row;
      expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
    }
}

describe("landTiles", () => {
  it("saves the Room as the drop showed it, when nothing changed meanwhile", () => {
    const { grid, intent } = dropOn(MACHINES, "docs");
    const landed = landTiles(graph, EMPTY_LAYOUT, MACHINES, [coming(intent.slot)]);
    expect(landed).toEqual(commitSlots(EMPTY_LAYOUT, grid.items, intent));
  });

  it("puts a group where its preview showed it", () => {
    const { grid, intent } = dropOn(MACHINES, "docs");
    const lifted = (id: string): Lifted => ({
      card: cardOf(id),
      rect: gridOf(cardOf(id).roomId).items.find((item) => item.rect.id === keyOf(id))?.rect,
    });
    const group = ["config", "trek-site"].map(lifted);
    const { moving } = planGroupSlots(EMPTY_LAYOUT, grid, intent, lifted("docs"), group);
    expect(moving).toHaveLength(3);
    expect(landTiles(graph, EMPTY_LAYOUT, MACHINES, moving.map(coming))).toEqual(
      commitGroupSlots(EMPTY_LAYOUT, grid, intent, lifted("docs"), group),
    );
  });

  it("pushes aside the tiles that the Room has when the move lands, not the tiles of the drop", () => {
    const { intent } = dropOn(MACHINES, "docs");
    // While the move of docs waits for the Worker, minecraft lands in Machines on the very slot of docs.
    const cards = input.cards.map((card) => (card.id === "minecraft" ? { ...card, roomId: MACHINES } : card));
    const now = buildGraph({ ...input, cards });
    const { id: _id, ...slot } = intent.slot;
    const tiles: Layout = { ...EMPTY_LAYOUT, slots: { [keyOf("minecraft")]: slot as never } };
    const { items } = gridOf(MACHINES, now, tiles);
    const rects = (layout: Layout) =>
      [...items.map((item) => item.rect.id), intent.slot.id].map((id) => ({ id, ...layout.slots[id]! }));
    const landed = landTiles(now, tiles, MACHINES, [coming(intent.slot)]);
    expect(landed.slots[intent.slot.id]).toEqual(slot);
    expect(landed.slots[keyOf("minecraft")]).not.toEqual(slot);
    expectNoOverlap(rects(landed));
    // The intent of the drop alone would put docs on top of minecraft.
    expect(() => expectNoOverlap(rects(commitSlots(tiles, items, intent)))).toThrow();
    expect(slotIsFree(now, tiles, MACHINES, [coming(intent.slot)])).toBe(false);
    // A tile that moves with the dropped one finds a place of its own.
    const together = [coming(intent.slot), { ...coming(intent.slot), key: keyOf("minecraft") }];
    const { rows } = gridOf(MACHINES, now, tiles);
    const below = together.map((tile) => ({ ...tile, row: rows + 1 }));
    expect(slotIsFree(now, tiles, MACHINES, below)).toBe(true);
    const other = landTiles(now, tiles, MACHINES, together);
    expect(other.slots[intent.slot.id]).toEqual(slot);
    expectNoOverlap(rects(other));
  });

  it("changes nothing for a Room that is gone", () => {
    const tile = { key: "card:docs", col: 0, row: 0, w: 1, h: 1 };
    expect(landTiles(graph, EMPTY_LAYOUT, "gone" as RoomId, [tile])).toBe(EMPTY_LAYOUT);
  });
});

describe("a patch", () => {
  const before: Layout = {
    ...EMPTY_LAYOUT,
    rooms: { games: { x: 0, y: 0, cols: 3 }, sites: { x: 9, y: 9, cols: 4 } },
    slots: { "card:docs": { col: 0, row: 0, w: 1, h: 1 } },
  };

  it("names only what changed, and brings the other side to the same places", () => {
    const { sites: _gone, ...rest } = before.rooms;
    const after: Layout = {
      ...before,
      rooms: { ...rest, games: { x: 5, y: 0, cols: 3 } },
      slots: { "card:docs": { ...before.slots["card:docs"]! } },
    };
    const patch = tilesPatch(before, after)!;
    expect(patch).toEqual({ rooms: { games: { x: 5, y: 0, cols: 3 }, sites: null } });
    expect(patchTiles(before, structuredClone(patch))).toEqual(after);
  });

  it("is nothing when nothing changed", () => {
    expect(tilesPatch(before, structuredClone(before))).toBeNull();
  });
});
