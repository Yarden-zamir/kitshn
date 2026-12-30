// The Worker tests share processes (scripts/groups.ts). No file may get lost there, and no failure either.
import { describe, expect, it, vi } from "vitest";
import { groups, runGroup, type TestFile } from "../../scripts/groups.ts";

const file = (name: string, size = 1000, projectName = "e2e"): TestFile => ({
  file: name,
  projectName,
  size,
});
const [a, b, c] = ["a", "b", "c"].map((name) => file(name)) as [TestFile, TestFile, TestFile];

/** One process for each call. `ran`: the files with a result, each with two tests. */
const processes = (...ends: { passed: boolean; ran?: string; failed?: number }[]) =>
  vi.fn(async (_files: readonly TestFile[]) => {
    const { passed, ran, failed = 0 } = ends.shift()!;
    const testResults = ["a", "b", "c"].map((name) => ({
      name,
      assertionResults: ran?.includes(name) ? [{}, {}] : [],
    }));
    const report = { testResults, numFailedTests: failed, numTotalTests: 2 * (ran?.length ?? 0) };
    return { passed, report: ran === undefined ? null : report };
  });
const names = (run: ReturnType<typeof processes>) =>
  run.mock.calls.map(([files]) => files.map((each) => each.file).join(""));

describe("a group", () => {
  it.each([
    ["all is well", [{ passed: true, ran: "abc" }], "abc", { ok: true, files: 3, tests: 6 }],
    [
      "one is lost, and alone it runs",
      [
        { passed: true, ran: "ac" },
        { passed: true, ran: "b" },
      ],
      "abc b",
      { ok: true, files: 3, tests: 6 },
    ],
    [
      "one is lost, and alone too",
      [
        { passed: true, ran: "ac" },
        { passed: true, ran: "" },
      ],
      "abc b",
      { ok: false, files: 2, tests: 4 },
    ],
    [
      "one is lost, and alone it fails",
      [
        { passed: true, ran: "ac" },
        { passed: false, ran: "b", failed: 1 },
      ],
      "abc b",
      { ok: false, files: 3, tests: 6 },
    ],
    ["a test fails", [{ passed: false, ran: "abc", failed: 1 }], "abc", { ok: false, files: 3, tests: 6 }],
    [
      "a test fails and one is lost",
      [
        { passed: false, ran: "ab", failed: 1 },
        { passed: true, ran: "c" },
      ],
      "abc c",
      { ok: false, files: 3, tests: 6 },
    ],
    [
      "it stops without a failed test, and one file does so alone",
      [
        { passed: false, ran: "abc" },
        { passed: true, ran: "a" },
        { passed: false, ran: "b" },
        { passed: true, ran: "c" },
      ],
      "abc a b c",
      { ok: false },
    ],
    [
      "it stops without a report, and alone all is well",
      [{ passed: false }, { passed: true, ran: "a" }, { passed: true, ran: "b" }, { passed: true, ran: "c" }],
      "abc a b c",
      { ok: true, files: 3, tests: 6 },
    ],
  ])("%s", async (_name, ends, ran, says) => {
    const run = processes(...ends);
    expect(await runGroup([a, b, c], run)).toMatchObject(says);
    expect(names(run).join(" ")).toBe(ran);
  });
});

it("puts each file into one group, with others of its project and of its size", () => {
  const large = file("large", 200_000);
  const small = Array.from({ length: 20 }, (_, i) => file(`s${i}`, 1000, i % 2 ? "e2e" : "db"));
  const all = groups([large, ...small]);
  expect(
    all
      .flat()
      .map((each) => each.file)
      .sort(),
  ).toEqual([large, ...small].map((each) => each.file).sort());
  expect(all.map((group) => group.length)).toEqual([1, 8, 8, 2, 2]);
  for (const group of all) expect(new Set(group.map((each) => each.projectName)).size).toBe(1);
});
