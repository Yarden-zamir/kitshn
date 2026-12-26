import { expect, it } from "bun:test";
import { LOOK_OPS, lookRows, type LookOp } from "./look.ts";

const rows = (...ops: readonly LookOp[]) => lookRows(ops).map(({ text }) => text);

it("names each read in a row, also when it is the only one", () => {
  for (const op of LOOK_OPS) expect(rows(op), op).not.toEqual([]);
});

it("says whose things a look shows, and claims no read that it does not open", () => {
  expect(rows("jobs.list", "jobs.get", "jobs.output")).toEqual(["Jobs and their output, of everybody"]);
  expect(rows("jobs.list")).toEqual(["Jobs of everybody, not their output"]);
  expect(rows("jobs.output")).toEqual(["Output of its Jobs, of everybody"]);
  expect(rows("diagnostics.read", "place.stats")).toContain("Settings and use of all its apps too");
  expect(rows("diagnostics.read")).toEqual([
    "Settings, addresses and last changes, on a machine of all its apps",
  ]);
  expect(rows("diagnostics.read", "compose.stats").join()).not.toContain("all its apps");
  expect(lookRows(["site.rows_list"], "control").map(({ text }) => text)).toEqual([
    "Entries of everybody, with authors",
  ]);
});
