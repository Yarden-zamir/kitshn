import { buildGraph } from "@kitshn/core/client";
import { expect, it } from "vitest";
import { largeDemoGraph, largeDemoSource } from "./demo-large.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { layoutRooms } from "./model.ts";

it("has the 21 Rooms and 138 cards of a real map", () => {
  const boxes = layoutRooms(buildGraph(largeDemoGraph(0)), EMPTY_LAYOUT);
  expect(boxes.map((box) => box.cardCount).sort((a, b) => b - a)).toEqual([
    21, 17, 16, 13, 10, 7, 7, 6, 6, 6, 5, 5, 4, 3, 3, 2, 2, 2, 2, 1, 0,
  ]);
});

it("shares everything with each view, as a new kitshn does", async () => {
  const { views } = await largeDemoSource().load();
  expect(Object.values(views!).map(({ reads }) => reads)).toEqual(["all", "all"]);
});
