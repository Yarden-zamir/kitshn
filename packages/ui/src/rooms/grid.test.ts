import { describe, expect, it } from "vitest";
import {
  CELL_H,
  CELL_W,
  EMPTY_LAYOUT,
  GAP,
  HEAD,
  PAN_KEEP,
  ROOM_GAP,
  ROOM_GRID,
  clampView,
  computePushLayout,
  decodeLayout,
  hitZone,
  mobileSnapView,
  packGrid,
  placeBatch,
  roomWidth,
  roomsCollide,
  snapGridStep,
  snapRoomCoord,
  snapRoomPosition,
  snapSpan,
  spanPx,
  type GridRect,
} from "./grid.ts";

const overlap = (a: GridRect, b: GridRect) =>
  a.col < b.col + b.w && a.col + a.w > b.col && a.row < b.row + b.h && a.row + a.h > b.row;
const noOverlaps = (rects: readonly GridRect[]) =>
  rects.every((a, i) => rects.every((b, j) => i === j || !overlap(a, b)));

describe("logical grid", () => {
  const card: GridRect = { id: "a", col: 0, row: 0, w: 2, h: 1 };
  const w = spanPx(2, CELL_W);
  const h = spanPx(1, CELL_H);

  it("treats the inner 48% as the Folder target and the outer 26% as push-aside edges", () => {
    expect(hitZone(card, w * 0.5, h * 0.5)).toBe("center");
    expect(hitZone(card, w * 0.27, h * 0.27)).toBe("center");
    expect(hitZone(card, w * 0.2, h * 0.5)).toBe("left");
    expect(hitZone(card, w * 0.9, h * 0.5)).toBe("right");
    expect(hitZone(card, w * 0.5, h * 0.1)).toBe("top");
    expect(hitZone(card, w * 0.5, h * 0.9)).toBe("bottom");
    expect(hitZone(card, w + GAP, h * 0.5)).toBeNull();
  });

  it("pushes only the colliding cards aside, into free slots", () => {
    const rects: GridRect[] = [
      { id: "a", col: 0, row: 0, w: 2, h: 1 },
      { id: "b", col: 2, row: 0, w: 2, h: 1 },
      { id: "c", col: 0, row: 1, w: 1, h: 1 },
    ];
    const push = computePushLayout(rects, 4, { id: "c", col: 0, row: 0, w: 1, h: 1 });
    expect(push.slot).toMatchObject({ col: 0, row: 0 });
    expect(push.pushed.has("a")).toBe(true);
    expect(push.pushed.has("b")).toBe(false);
    const after = rects
      .filter((rect) => rect.id !== "c")
      .map((rect) => ({ ...rect, ...push.pushed.get(rect.id) }));
    expect(noOverlaps([push.slot, ...after])).toBe(true);
  });

  it("clamps a moving card inside the columns", () => {
    const push = computePushLayout([], 4, { id: "x", col: 9, row: -2, w: 2, h: 1 });
    expect(push.slot).toMatchObject({ col: 2, row: 0 });
  });

  it("snaps a corner resize to a footprint up to 3×3 that fits the columns", () => {
    const stepX = CELL_W + GAP;
    const stepY = CELL_H + GAP;
    expect(snapSpan(stepX, 0, { w: 1, h: 1 }, 4, "card")).toEqual({ w: 2, h: 1 });
    expect(snapSpan(0, stepY, { w: 2, h: 1 }, 4, "card")).toEqual({ w: 2, h: 2 });
    expect(snapSpan(stepX, stepY, { w: 2, h: 1 }, 4, "card")).toEqual({ w: 3, h: 2 });
    expect(snapSpan(-stepX, stepY * 3, { w: 2, h: 2 }, 4, "card")).toEqual({ w: 1, h: 1 });
    expect(snapSpan(stepX * 5, stepY * 5, { w: 1, h: 1 }, 4, "card")).toEqual({ w: 3, h: 3 });
    expect(snapSpan(stepX * 5, stepY, { w: 1, h: 1 }, 2, "card")).toEqual({ w: 2, h: 2 });
    expect(snapSpan(stepX, 0, { w: 1, h: 1 }, 1, "card")).toEqual({ w: 1, h: 1 });
    // A Folder takes 1-wide tall footprints too.
    expect(snapSpan(-stepX, stepY * 3, { w: 2, h: 2 }, 4, "folder")).toEqual({ w: 1, h: 3 });
    expect(snapSpan(0, stepY, { w: 1, h: 1 }, 4, "folder")).toEqual({ w: 1, h: 2 });
    expect(snapSpan(0, stepY, { w: 1, h: 1 }, 4, "card")).toEqual({ w: 1, h: 1 });
  });

  it("keeps the size of a saved slot that no longer fits, within the columns", () => {
    const packed = packGrid(
      [
        { id: "a", saved: { col: 0, row: 0, w: 2, h: 2 }, span: { w: 1, h: 1 } },
        { id: "b", saved: { col: 1, row: 0, w: 3, h: 2 }, span: { w: 2, h: 1 } },
      ],
      4,
    );
    expect(packed.rects.find((rect) => rect.id === "b")).toMatchObject({ w: 3, h: 2 });
    const narrow = packGrid([{ id: "c", saved: { col: 2, row: 0, w: 3, h: 3 }, span: { w: 2, h: 1 } }], 2);
    expect(narrow.rects[0]).toMatchObject({ col: 0, w: 2, h: 3 });
  });

  it("keeps 1-wide cards 1 high when clamped to a 1-column Folder while Folders stay tall", () => {
    const packed = packGrid(
      [
        { id: "card:tall", saved: { col: 0, row: 0, w: 2, h: 2 }, span: { w: 2, h: 2 } },
        { id: "room:folder", saved: { col: 0, row: 2, w: 2, h: 2 }, span: { w: 2, h: 2 } },
      ],
      1,
    );
    expect(packed.rects.find((rect) => rect.id === "card:tall")).toMatchObject({ col: 0, w: 1, h: 1 });
    expect(packed.rects.find((rect) => rect.id === "room:folder")).toMatchObject({ col: 0, w: 1, h: 2 });

    const pushed = computePushLayout([{ id: "card:existing", col: 0, row: 0, w: 2, h: 2 }], 1, {
      id: "card:drop",
      col: 0,
      row: 0,
      w: 2,
      h: 2,
    });
    expect(pushed.slot).toMatchObject({ col: 0, row: 0, w: 1, h: 1 });
    expect(pushed.pushed.get("card:existing")).toEqual({ col: 0, row: 1 });

    const batch = placeBatch(
      [{ id: "card:lead", col: 0, row: 0, w: 1, h: 1 }],
      1,
      { id: "card:lead", col: 0, row: 0, w: 1, h: 1 },
      [{ id: "card:other", w: 2, h: 3, prefer: null }],
    );
    expect(batch[0]).toMatchObject({ col: 0, row: 1, w: 1, h: 1 });
  });

  it("keeps valid saved slots and packs the rest without overlap", () => {
    const { rects } = packGrid(
      [
        { id: "saved", saved: { col: 1, row: 1, w: 2, h: 1 }, span: { w: 1, h: 1 } },
        { id: "clash", saved: { col: 2, row: 1, w: 1, h: 1 }, span: { w: 1, h: 1 } },
        { id: "outside", saved: { col: 2, row: 0, w: 2, h: 1 }, span: { w: 1, h: 1 } },
        { id: "wide", saved: undefined, span: { w: 2, h: 2 } },
        { id: "too-wide", saved: undefined, span: { w: 2, h: 1 } },
      ],
      3,
    );
    expect(rects.find((rect) => rect.id === "saved")).toMatchObject({ col: 1, row: 1 });
    expect(rects).toHaveLength(5);
    expect(noOverlaps(rects)).toBe(true);
    expect(rects.every((rect) => rect.col + rect.w <= 3)).toBe(true);
  });

  it("snaps a room to the full phone width with its title under the top edge", () => {
    const box = { x: 500, y: 300, width: 500, height: 400 };
    const view = mobileSnapView(box, 390, 12);
    expect(view.x + box.x * view.s).toBeCloseTo((390 - box.width * view.s) / 2);
    expect(view.y + (box.y - HEAD) * view.s).toBeCloseTo(12);
    expect(box.width * view.s).toBeLessThanOrEqual(390);
  });
});

describe("pan bounds", () => {
  const boxes = [{ x: 0, y: 100, width: 400, height: 300 }];
  it("keeps part of the rooms on screen after a pan far away, and leaves a pan in range alone", () => {
    const far = clampView({ x: 5000, y: -5000, s: 1 }, boxes, 390, 700);
    expect(far.x).toBe(390 - PAN_KEEP);
    expect(far.y).toBe(PAN_KEEP - 400);
    const near = { x: 10, y: 20, s: 1 };
    expect(clampView(near, boxes, 390, 700)).toEqual(near);
    // No size yet (the first layout): the view stays as it is.
    expect(clampView(far, boxes, 0, 0)).toBe(far);
  });
});

describe("ui_layout", () => {
  it("reads a stored body, drops bad entries and normalizes spans", () => {
    const layout = decodeLayout({
      version: 1,
      rooms: { a: { x: 10, y: 20, cols: 99 }, bad: { x: "1", y: 2, cols: 3 } },
      slots: {
        "card:x": { col: 1, row: 0, w: 1, h: 2 },
        "card:y": { col: -1, row: 0, w: 1, h: 1 },
        "room:f": { col: 0, row: 0, w: 1, h: 5 },
      },
      windows: { f: { x: 0, y: 0, cols: 0, rows: 1 } },
    });
    expect(layout.rooms).toEqual({ a: { x: 10, y: 20, cols: 8 } });
    // A 1-wide card is 1 high; a Folder keeps its 1-wide tall footprint.
    expect(layout.slots).toEqual({
      "card:x": { col: 1, row: 0, w: 1, h: 1 },
      "room:f": { col: 0, row: 0, w: 1, h: 3 },
    });
    expect(layout.windows).toEqual({});
    expect(layout.display).toEqual({});
  });

  it("reads 3-wide slots and the per-card display settings, and drops unknown display values", () => {
    const layout = decodeLayout({
      version: 1,
      rooms: {},
      slots: { "card:big": { col: 0, row: 0, w: 5, h: 9 } },
      windows: {},
      display: {
        "card:a": { iconMode: "type", livePreview: "on", showAddress: false, showDescription: "off" },
        "card:b": { iconMode: "huge", livePreview: "auto", showAddress: "no" },
        "card:c": { color: "red" },
        "card:d": "nope",
      },
    });
    expect(layout.slots["card:big"]).toEqual({ col: 0, row: 0, w: 3, h: 3 });
    expect(layout.display).toEqual({
      "card:a": { livePreview: "on", showAddress: false, showDescription: "off" },
      "card:b": { livePreview: "auto" },
    });
    // A saved body round-trips through JSON.
    expect(decodeLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
  });

  it("reads an unknown version or a broken body as empty", () => {
    expect(decodeLayout({ version: 2, rooms: {} })).toBe(EMPTY_LAYOUT);
    expect(decodeLayout("nope")).toBe(EMPTY_LAYOUT);
  });
});

describe("room snap-to-grid", () => {
  it("rounds world coordinates to ROOM_GRID without returning -0", () => {
    expect(snapRoomCoord(0)).toBe(0);
    expect(snapRoomCoord(9)).toBe(0);
    expect(snapRoomCoord(10)).toBe(ROOM_GRID);
    expect(snapRoomCoord(546)).toBe(540);
    expect(snapRoomCoord(551)).toBe(560);
    expect(Object.is(snapRoomCoord(-1), 0)).toBe(true);
    expect(snapRoomCoord(-11)).toBe(-ROOM_GRID);
  });

  it("scales the dot grid step and doubles it when zoomed out", () => {
    expect(snapGridStep(1)).toBe(20);
    expect(snapGridStep(0.75)).toBe(15);
    expect(snapGridStep(0.5)).toBe(20);
    expect(snapGridStep(0.3)).toBe(12);
    expect(snapGridStep(0)).toBe(ROOM_GRID);
  });

  it("avoids snapping an adjacent Room backward into a neighbor's collision gap", () => {
    const width = roomWidth(4);
    const left = { x: 0, y: 20, width, height: 230 };
    const size = { width, height: 132 };
    // Auto-packed sibling starts right at width + ROOM_GAP = 546. A straight vertical drag must not round to 540.
    const pos = snapRoomPosition({ x: width + ROOM_GAP, y: 35 }, size, [left]);
    expect(pos).toEqual({ x: 560, y: 40 });
    expect(roomsCollide({ ...pos, ...size }, left)).toBe(false);
  });

  it("keeps sibling Rooms separated during a multi-Room snapped drag", () => {
    const width = roomWidth(4);
    const size = { width, height: 132 };
    const leadRaw = { x: 15, y: 20, width, height: 230 };
    const leadSnapped = { x: 20, y: 20, width, height: 230 };
    // Both moved right by 15px: raw boxes stay ROOM_GAP apart, while snapped lead shifts right by 5px.
    const pos = snapRoomPosition({ x: width + ROOM_GAP + 15, y: 20 }, size, [
      { raw: leadRaw, snapped: leadSnapped },
    ]);
    expect(pos).toEqual({ x: 580, y: 20 });
    expect(roomsCollide({ ...pos, ...size }, leadSnapped)).toBe(false);
  });

  it("keeps standard nearest-grid snapping when dragging directly over another Room or into a narrow gap", () => {
    const width = roomWidth(4);
    const left = { x: 0, y: 20, width, height: 230 };
    const size = { width, height: 132 };
    expect(snapRoomPosition({ x: 213, y: 37 }, size, [left])).toEqual({ x: 220, y: 40 });
    // Narrow corridor: left needs x >= 546, right needs x <= 550 (neither 540 nor 560 clears both).
    const right = { x: 550 + width + ROOM_GAP, y: 20, width, height: 230 };
    expect(snapRoomPosition({ x: 548, y: 20 }, size, [left, right])).toEqual({ x: 540, y: 20 });
  });
});
