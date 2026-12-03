import { describe, expect, it } from "vitest";
import {
  MOBILE_BREAKPOINT,
  MOBILE_SNAP_ZOOM,
  computePushLayout,
  edgeInsertCell,
  logicalCardHit,
  mobileRoomSnapView,
  pickMobileSnapRoom,
  snapCardSpan,
} from "./grid.ts";
import { ROOM_GRID, type Room, type RoomItem, cellPxH, cellPxW } from "./rooms.ts";

const makeCardItem = (id: string, col: number, row: number, w = 2, h = 1): RoomItem => ({
  kind: "card",
  id,
  resource: {
    id,
    kind: "site.static",
    name: id,
    addresses: [`${id}.example.com`],
    status: "running",
    group: null,
    machine: null,
  },
  col,
  row,
  w,
  h,
});

describe("logical launcher grid & mobile room snap", () => {
  it("classifies inner 48% of a card as center (stack) and outer 26% borders as edge push-aside", () => {
    const item = makeCardItem("a", 0, 0, 2, 1);
    const w = cellPxW(2);
    const h = cellPxH(1);

    expect(logicalCardHit([item], w * 0.5, h * 0.5, null)?.zone).toBe("center");
    expect(logicalCardHit([item], w * 0.1, h * 0.5, null)?.zone).toBe("left");
    expect(logicalCardHit([item], w * 0.9, h * 0.5, null)?.zone).toBe("right");
    expect(logicalCardHit([item], w * 0.5, h * 0.1, null)?.zone).toBe("top");
    expect(logicalCardHit([item], w * 0.5, h * 0.9, null)?.zone).toBe("bottom");
    expect(logicalCardHit([item], w * 0.5, h * 0.5, "a")).toBeNull();
  });

  it("pushes colliding widgets cleanly to the nearest non-overlapping slot", () => {
    const items = [
      { id: "a", col: 0, row: 0, w: 2, h: 1 },
      { id: "b", col: 2, row: 0, w: 2, h: 1 },
      { id: "c", col: 0, row: 1, w: 1, h: 1 },
    ];
    const pushed = computePushLayout(items, 4, 2, "c", 0, 0, 1, 1);
    expect(pushed.col).toBe(0);
    expect(pushed.row).toBe(0);
    // "a" collided with (0,0,1,1) and must be displaced without overlapping "b" or reserved slot.
    const movedA = pushed.pushedMap.get("a");
    expect(movedA).toBeDefined();
    expect(movedA?.row).toBeGreaterThanOrEqual(1);
    // "b" did not collide, so it stays untouched.
    expect(pushed.pushedMap.has("b")).toBe(false);
  });

  it("snaps card resize spans cleanly into 1x1, 2x1, and 2x2", () => {
    const stepX = ROOM_GRID.cellW + ROOM_GRID.gap;
    const stepY = ROOM_GRID.cellH + ROOM_GRID.gap;
    expect(snapCardSpan(-stepX, 0, 2, 1, 4)).toEqual({ w: 1, h: 1 });
    expect(snapCardSpan(stepX, 0, 1, 1, 4)).toEqual({ w: 2, h: 1 });
    expect(snapCardSpan(0, stepY, 2, 1, 4)).toEqual({ w: 2, h: 2 });
    expect(snapCardSpan(0, stepY, 1, 1, 4)).toEqual({ w: 1, h: 1 });
  });

  it("computes edge insert cells and mobile top-aligned room snap (K-528, 720px)", () => {
    expect(MOBILE_BREAKPOINT).toBe(720);
    expect(edgeInsertCell({ col: 0, row: 0, w: 2, h: 1 }, "right", 1, 1, 4)).toEqual({ col: 2, row: 0 });
    expect(edgeInsertCell({ col: 0, row: 0, w: 2, h: 1 }, "bottom", 2, 1, 4)).toEqual({ col: 0, row: 1 });

    const roomA: Room = {
      signature: "owner",
      isPrivate: false,
      title: "Owner",
      color: "#6C5CE7",
      circleIds: ["owner"],
      circles: [],
      x: 100,
      y: 200,
      cols: 4,
      rows: 2,
      width: 502,
      height: 230,
      items: [],
      cardCount: 2,
    };
    const roomB: Room = { ...roomA, signature: "her", title: "Her", x: 700, y: 200 };

    const snapped = mobileRoomSnapView(roomA, 390, 64);
    expect(snapped.s).toBeGreaterThanOrEqual(MOBILE_SNAP_ZOOM);
    // Title tab at (roomA.y - 16) maps to topOffset + 12 = 76 px from top of screen.
    expect(Math.round((roomA.y - 16) * snapped.s + snapped.y)).toBe(76);

    // Decisive left swipe steps to next room.
    expect(pickMobileSnapRoom([roomA, roomB], snapped, 390, 844, "owner", -80)?.signature).toBe("her");
    // Without a swipe, stays on nearest room.
    expect(pickMobileSnapRoom([roomA, roomB], snapped, 390, 844, "owner", 0)?.signature).toBe("owner");
  });
});
