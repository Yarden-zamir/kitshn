// Which commits of main count as checked, because their pull request was checked with the same files.
import { expect, test } from "bun:test";
import { proved, type Run } from "./proved.ts";

const HERE = "acme/shop";
const run: Run = { url: "run", from: HERE, tree: "same" };
const PAGE = ["packages/ui/src/a.ts"];
const MANY = Array.from({ length: 300 }, (_, i) => `docs/${i}.md`);

const TABLE: readonly (readonly [name: string, files: string[], runs: Partial<Run>[], says: string])[] = [
  ["the same files", PAGE, [{}], "run"],
  ["one of several runs had them", PAGE, [{ tree: "older" }, { url: "second" }], "second"],
  ["a script of a package", ["packages/edge/scripts/release.ts"], [{}], "run"],
  ["main got other files meanwhile", PAGE, [{ tree: "older" }], "main had other files"],
  ["GitHub does not say which files", PAGE, [{ tree: null }], "main had other files"],
  ["no green run, or no pull request", PAGE, [], "no pull request of this repository"],
  ["a run of a fork", PAGE, [{ from: "somebody/shop" }], "no pull request of this repository"],
  ["a run of a fork that is gone", PAGE, [{ from: null }], "no pull request of this repository"],
  ["a change of a workflow", [...PAGE, ".github/workflows/edge.yml"], [{}], "changes the checks (.github/"],
  ["a change of a script", ["scripts/checks.ts"], [{}], "changes the checks (scripts/checks.ts)"],
  ["more files than GitHub lists", MANY, [{}], "not whole"],
  ["no files", [], [{}], "not whole"],
];
test.each(TABLE)("%s", (_name, files, runs, says) => {
  const all = runs.map((each) => ({ ...run, ...each }));
  const answer = proved({ tree: "same", files }, all, HERE);
  if (["run", "second"].includes(says)) expect(answer).toEqual({ by: says });
  else expect(answer).toEqual({ why: expect.stringContaining(says) });
});
