import { describe, expect, it } from "vitest";
import { envChanges, foldDiff, lineDiff } from "./recipe-diff.ts";

describe("recipe diff", () => {
  it("diffs lines and keeps three lines around each change", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const after = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "J"];
    const lines = lineDiff(before, after);
    expect(lines.filter((line) => line.kind !== "same")).toEqual([
      { kind: "del", text: "j" },
      { kind: "add", text: "J", line: 10 },
    ]);
    const folded = foldDiff(lines);
    expect(folded[0]).toEqual({ kind: "gap", count: 6 });
    expect(folded.filter((line) => line.kind === "same")).toHaveLength(3);
  });

  it("marks env keys added, changed and removed since the previous deploy", () => {
    const changes = envChanges(
      {
        A: { kind: "secret" },
        B: { kind: "value", type: "int", max: 100 },
        C: { kind: "literal", value: "2" },
      },
      {
        B: { kind: "value", type: "int", max: 50 },
        C: { kind: "literal", value: "2" },
        D: { kind: "secret" },
      },
    );
    expect(changes.map((change) => [change.key, change.change])).toEqual([
      ["A", "add"],
      ["B", "chg"],
      ["C", "same"],
      ["D", "del"],
    ]);
    expect(envChanges({ A: { kind: "secret" } }, null)[0]!.change).toBe("same");
  });

  it("bounds large diffs without allocating a quadratic table", () => {
    const before = ["head", ...Array.from({ length: 700 }, (_, i) => `old-${i}`), "tail"];
    const after = ["head", ...Array.from({ length: 700 }, (_, i) => `new-${i}`), "tail"];
    const lines = lineDiff(before, after);
    expect(lines[0]).toEqual({ kind: "same", text: "head", line: 1 });
    expect(lines.at(-1)).toEqual({ kind: "same", text: "tail", line: 702 });
    expect(lines.filter((line) => line.kind === "del")).toHaveLength(700);
    expect(lines.filter((line) => line.kind === "add")).toHaveLength(700);
  });
});
