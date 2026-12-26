import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULTS, cellsFor, replay, settings, strokeProblem } from "./site/pattern.js";

const row = (id, createdAt, data) => ({ id, createdAt, createdBy: "m1", data: { epoch: 0, ...data } });

test("a later stroke paints over an earlier one, whatever order the rows arrive in", () => {
  const rows = [row("b", 2, { x: 1, y: 1, color: "sea" }), row("a", 1, { x: 1, y: 1, color: "coral" })];
  const { grid, applied } = replay(rows, {});
  assert.equal(grid[1][1], "#3a86ff");
  assert.equal(applied, 2);
});

test("symmetry is a setting: changing it repaints the same strokes", () => {
  const rows = [row("a", 1, { x: 0, y: 0, color: "ink" })];
  assert.equal(replay(rows, { symmetry: "none" }).grid[7][7], null);
  assert.equal(replay(rows, { symmetry: "mirror" }).grid[0][7], "#1d1b16");
  assert.equal(replay(rows, { symmetry: "quad" }).grid[7][7], "#1d1b16");
  assert.deepEqual(cellsFor(2, 3, "quad"), [
    [2, 3],
    [5, 3],
    [2, 4],
    [5, 4],
  ]);
});

test("paper erases, and a new canvas leaves the strokes of the old one out", () => {
  const rows = [row("a", 1, { x: 2, y: 2, color: "leaf" }), row("b", 2, { x: 2, y: 2, color: "paper" })];
  assert.equal(replay(rows, {}).grid[2][2], null);
  assert.equal(replay([row("a", 1, { x: 2, y: 2, color: "leaf" })], { epoch: 1 }).applied, 0);
});

test("a stroke that breaks a rule counts for nothing and says why", () => {
  for (const data of [
    { x: 8, y: 0, color: "ink" },
    { x: 1.5, y: 0, color: "ink" },
    { x: 0, y: -1, color: "ink" },
    { x: 0, y: 0, color: "gold" },
  ])
    assert.notEqual(strokeProblem(data), null);
  const { grid, ignored } = replay([row("a", 1, { x: 9, y: 0, color: "ink" })], {});
  assert.deepEqual(ignored, [{ id: "a", reason: "x is a whole number from 0 to 7" }]);
  assert.ok(grid.flat().every((cell) => cell === null));
});

test("settings fall back to their defaults one field at a time", () => {
  assert.deepEqual(settings(null), DEFAULTS);
  assert.deepEqual(settings({ symmetry: "spiral", repeat: 9, epoch: -1, title: " " }), DEFAULTS);
  assert.deepEqual(settings({ symmetry: "quad", repeat: 2, epoch: 3, title: "Kitchen floor" }), {
    title: "Kitchen floor",
    symmetry: "quad",
    repeat: 2,
    epoch: 3,
  });
});
