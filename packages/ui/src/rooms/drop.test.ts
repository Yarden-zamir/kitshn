import { buildGraph, cardTarget, targetKey, type Card, type CardId, type RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { demoGraph } from "./demo.ts";
import {
  commitGroupSlots,
  commitSlots,
  planGroupSlots,
  rebaseSlot,
  resolveCardDrop,
  type DropGrid,
  type Lifted,
  type SlotIntent,
} from "./drop.ts";
import { CELL_H, CELL_W, EMPTY_LAYOUT, GAP, cellOrigin, toSpan, type GridRect, type Layout } from "./grid.ts";
import { layoutRooms, packRoom } from "./model.ts";

const NOW = Date.UTC(2026, 11, 1, 12);
const graph = buildGraph(demoGraph(NOW));
const grids = new Map<RoomId, DropGrid>(layoutRooms(graph, EMPTY_LAYOUT).map((box) => [box.room.id, box]));
const gridOf = (roomId: string) => {
  const grid = grids.get(roomId as RoomId);
  if (!grid) throw new Error(`no grid ${roomId}`);
  return grid;
};
const cardOf = (id: string): Card => {
  const card = graph.cards.get(id as CardId);
  if (!card) throw new Error(`no card ${id}`);
  return card;
};
const rectOf = (card: Card) =>
  gridOf(card.roomId).items.find((item) => item.rect.id === targetKey(cardTarget(card.id)))?.rect;
const lifted = (id: string): Lifted => ({ card: cardOf(id), rect: rectOf(cardOf(id)) });
/** The logical point at the center of a tile. */
const center = (rect: GridRect) => {
  const { x, y } = cellOrigin(rect);
  return [x + (rect.w * (CELL_W + GAP)) / 2, y + (rect.h * (CELL_H + GAP)) / 2] as const;
};

/** Every tile of `roomId` after the commit: the cards and Folders that stay, and the moved cards. */
function tilesIn(layout: Layout, roomId: string, moved: readonly string[]): GridRect[] {
  const ids = new Set([
    ...gridOf(roomId).items.map((item) => item.rect.id),
    ...moved.map((id) => targetKey(cardTarget(id as CardId))),
  ]);
  return [...ids].map((id) => {
    const slot = layout.slots[id];
    if (!slot) throw new Error(`no slot for ${id}`);
    return { id, ...slot };
  });
}
function expectNoOverlap(rects: readonly GridRect[], cols: number) {
  for (const rect of rects) {
    expect(rect.col).toBeGreaterThanOrEqual(0);
    expect(rect.col + rect.w).toBeLessThanOrEqual(cols);
  }
  for (const [index, a] of rects.entries())
    for (const b of rects.slice(index + 1)) {
      const overlap =
        a.col < b.col + b.w && a.col + a.w > b.col && a.row < b.row + b.h && a.row + a.h > b.row;
      expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
    }
}

describe("selection drops", () => {
  it("never folds a selection onto one of its own cards", () => {
    const sites = gridOf("sites");
    const [lead, other] = sites.items.flatMap((item) => (item.kind === "card" ? [item.card] : []));
    if (!lead || !other) throw new Error("Sites needs 2 cards");
    const otherRect = rectOf(other);
    if (!otherRect) throw new Error("no rect");
    const alone = resolveCardDrop(sites, lead, { w: 1, h: 1 }, ...center(otherRect), []);
    expect(alone).toMatchObject({ kind: "folder-new", target: { id: other.id } });
    const together = resolveCardDrop(sites, lead, { w: 1, h: 1 }, ...center(otherRect), [other]);
    expect(together.kind).toBe("slot");
    // The other selected card moves with the lead, so it is not pushed aside either.
    if (together.kind === "slot") expect(together.pushed.has(otherRect.id)).toBe(false);
  });

  it("reorders a selection inside its Room with no two tiles on one cell", () => {
    const sites = gridOf("sites");
    const cards = sites.items.flatMap((item) => (item.kind === "card" ? [item.card.id] : []));
    const [first, second, third] = cards;
    if (!first || !second || !third) throw new Error("Sites needs 3 cards");
    // The lead drops on the first cell: the offsets of the others point at taken or clamped cells.
    const intent = resolveCardDrop(sites, cardOf(second), { w: 1, h: 1 }, 5, 5, [
      cardOf(first),
      cardOf(third),
    ]);
    if (intent.kind !== "slot") throw new Error(`expected a slot, got ${intent.kind}`);
    const layout = commitGroupSlots(EMPTY_LAYOUT, sites, intent, lifted(second), [
      lifted(first),
      lifted(third),
    ]);
    expect(layout.slots[targetKey(cardTarget(second as CardId))]).toMatchObject({ col: 0, row: 0 });
    expectNoOverlap(tilesIn(layout, "sites", []), sites.cols);
  });

  it("moves a selection from 2 Rooms into a third with no two tiles on one cell", () => {
    const machines = gridOf("machines");
    const moved = ["minecraft", "trek-site", "docs", "config"];
    const [lead, ...rest] = moved;
    if (!lead) throw new Error("no lead");
    // The lead drops on the first cell, where a Machines card sits: it moves aside, and the rest fill free cells.
    const intent = resolveCardDrop(machines, cardOf(lead), { w: 1, h: 1 }, 5, 5, rest.map(cardOf));
    if (intent.kind !== "slot") throw new Error(`expected a slot, got ${intent.kind}`);
    expect(intent.pushed.size).toBeGreaterThan(0);
    const layout = commitGroupSlots(EMPTY_LAYOUT, machines, intent, lifted(lead), rest.map(lifted));
    expectNoOverlap(tilesIn(layout, "machines", moved), machines.cols);
  });

  it("keeps the shape of cards from the lead's Room when their cells are free", () => {
    const sites = gridOf("sites");
    const cards = sites.items.flatMap((item) => (item.kind === "card" ? [item.card.id] : []));
    const [lead, other] = cards;
    if (!lead || !other) throw new Error("Sites needs 2 cards");
    const games = gridOf("games");
    const from = rectOf(cardOf(lead));
    const to = rectOf(cardOf(other));
    if (!from || !to) throw new Error("no rect");
    // A free row far below the Games tiles: every offset cell there is free.
    const row = 20;
    const intent: SlotIntent = {
      kind: "slot",
      roomId: games.room.id,
      slot: { id: from.id, col: from.col, row, w: from.w, h: from.h },
      pushed: new Map(),
      edge: null,
    };
    const layout = commitGroupSlots(EMPTY_LAYOUT, games, intent, lifted(lead), [lifted(other)]);
    expect(layout.slots[to.id]).toMatchObject({ col: to.col, row: row + to.row - from.row });
  });

  it("keeps the saved size of a card from a closed Folder, which has no tile now", () => {
    const games = gridOf("games");
    const lead = lifted("minecraft");
    if (!lead.rect) throw new Error("no rect");
    const key = targetKey(cardTarget("pr-412" as CardId));
    const saved: Layout = { ...EMPTY_LAYOUT, slots: { [key]: { col: 0, row: 0, w: 2, h: 2 } } };
    const intent: SlotIntent = {
      kind: "slot",
      roomId: games.room.id,
      slot: { ...lead.rect, row: 20 },
      pushed: new Map(),
      edge: null,
    };
    const layout = commitGroupSlots(saved, games, intent, lead, [
      { card: cardOf("pr-412"), rect: undefined },
    ]);
    expect(layout.slots[key]).toMatchObject({ w: 2, h: 2 });
  });
});

describe("selection drop plan", () => {
  const keyOf = (id: string) => targetKey(cardTarget(id as CardId));
  /** Drops `moved` (the lead first) at a logical point of `grid`, and checks that the plan is what the commit saves. */
  function expectPlanIsCommit(
    saved: Layout,
    grid: DropGrid,
    moved: readonly Lifted[],
    point: readonly [number, number],
  ) {
    const [lead, ...group] = moved;
    if (!lead) throw new Error("no lead");
    const span = lead.rect ? toSpan(lead.rect.w, lead.rect.h) : toSpan(1, 1);
    const intent = resolveCardDrop(
      grid,
      lead.card,
      span,
      ...point,
      group.map(({ card }) => card),
    );
    if (intent.kind !== "slot") throw new Error(`expected a slot, got ${intent.kind}`);
    const plan = planGroupSlots(saved, grid, intent, lead, group);
    const layout = commitGroupSlots(saved, grid, intent, lead, group);
    const rects = [...plan.moving, ...plan.staying];
    for (const { id, col, row, w, h } of rects) expect(layout.slots[id], id).toEqual({ col, row, w, h });
    expect(plan.moving[0]).toEqual(intent.slot);
    expect(plan.moving.map(({ id }) => id).toSorted()).toEqual(
      moved.map(({ card }) => keyOf(card.id)).toSorted(),
    );
    expectNoOverlap(rects, grid.cols);
    return { intent, plan };
  }

  it("plans a reorder inside one Room with mixed spans as the commit saves it", () => {
    expectPlanIsCommit(
      EMPTY_LAYOUT,
      gridOf("sites"),
      [lifted("docs"), lifted("config"), lifted("trek-site")],
      [5, 5],
    );
  });

  it("plans a drop from 2 Rooms onto a taken cell as the commit saves it, with the taken card pushed aside", () => {
    const { intent } = expectPlanIsCommit(
      EMPTY_LAYOUT,
      gridOf("machines"),
      [lifted("minecraft"), lifted("trek-site"), lifted("docs"), lifted("config")],
      [5, 5],
    );
    expect(intent.pushed.size).toBeGreaterThan(0);
  });

  it("plans cards from closed Folders at their saved spans as the commit saves them", () => {
    const saved: Layout = { ...EMPTY_LAYOUT, slots: { [keyOf("pr-412")]: { col: 0, row: 0, w: 2, h: 2 } } };
    const closed = (id: string): Lifted => ({ card: cardOf(id), rect: undefined });
    const { plan } = expectPlanIsCommit(
      saved,
      gridOf("games"),
      [lifted("riffle"), closed("pr-412"), closed("jellyfin")],
      [5, 5],
    );
    expect(plan.moving.find(({ id }) => id === keyOf("pr-412"))).toMatchObject({ w: 2, h: 2 });
  });

  it("plans a wide card into a narrow Room at the Room width", () => {
    const room = graph.rooms.get("machines" as RoomId);
    if (!room) throw new Error("no Machines");
    const narrow = packRoom(graph, room, EMPTY_LAYOUT, 2);
    const saved: Layout = { ...EMPTY_LAYOUT, slots: { [keyOf("pr-412")]: { col: 0, row: 0, w: 3, h: 1 } } };
    const { plan } = expectPlanIsCommit(
      saved,
      { room, cols: narrow.cols, items: narrow.items },
      [lifted("config"), { card: cardOf("pr-412"), rect: undefined }, lifted("trek-site")],
      [5, 5],
    );
    for (const rect of plan.moving) expect(rect.w).toBeLessThanOrEqual(2);
  });
});

describe("a drop that lands later", () => {
  it("pushes aside the tiles that the room has when the move lands, not the tiles of the drop", () => {
    const machines = gridOf("machines");
    const docs = cardOf("docs");
    const intent = resolveCardDrop(machines, docs, { w: 1, h: 1 }, 5, 5, []);
    if (intent.kind !== "slot") throw new Error(`expected a slot, got ${intent.kind}`);
    // While the move of docs waits for the Worker, minecraft lands in Machines on the very slot of docs.
    const minecraft = cardOf("minecraft");
    const key = targetKey(cardTarget(minecraft.id));
    const now: DropGrid = {
      ...machines,
      items: [
        ...machines.items,
        { kind: "card", rect: { ...intent.slot, id: key }, card: { ...minecraft, roomId: machines.room.id } },
      ],
    };
    const rects = (layout: Layout) =>
      [...now.items.map((item) => item.rect.id), intent.slot.id].map((id) => ({ id, ...layout.slots[id]! }));
    const landed = rebaseSlot(now, intent);
    expect(landed.slot).toEqual(intent.slot);
    expect(landed.pushed.has(key)).toBe(true);
    expectNoOverlap(rects(commitSlots(EMPTY_LAYOUT, now.items, landed)), now.cols);
    // The intent of the drop alone would put docs on top of minecraft.
    expect(() => expectNoOverlap(rects(commitSlots(EMPTY_LAYOUT, now.items, intent)), now.cols)).toThrow();
    // A tile that moves with the dropped one is never pushed aside.
    expect(rebaseSlot(now, intent, new Set([key])).pushed.has(key)).toBe(false);
  });
});
