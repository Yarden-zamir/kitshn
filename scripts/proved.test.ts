// Which commits of main count as checked, because their pull request was checked with the same files.
import { expect, test } from "bun:test";
import { type Commit, proved, type Run, WORKFLOW } from "./proved.ts";

const HERE = "acme/shop";
const commit: Commit = { tree: "same", files: ["packages/ui/src/a.ts"], head: "head" };
const run: Run = {
  url: "run",
  event: "pull_request",
  path: WORKFLOW,
  conclusion: "success",
  head: "head",
  from: HERE,
  tree: "same",
};
const MANY = Array.from({ length: 300 }, (_, i) => `docs/${i}.md`);

const TABLE: readonly (readonly [
  name: string,
  commit: Partial<Commit>,
  runs: Partial<Run>[],
  says: string,
])[] = [
  ["the same files", {}, [{}], "run"],
  ["one of several runs had them", {}, [{ tree: "older" }, { url: "second" }], "second"],
  ["main got other files meanwhile", {}, [{ tree: "older" }], "main had other files"],
  ["GitHub does not say which files", {}, [{ tree: null }], "main had other files"],
  ["no run", {}, [], "no green run"],
  ["a failed run", {}, [{ conclusion: "failure" }], "no green run"],
  ["a run that still goes on", {}, [{ conclusion: null }], "no green run"],
  ["a run of a fork", {}, [{ from: "somebody/shop" }], "no green run"],
  ["a run of a fork that is gone", {}, [{ from: null }], "no green run"],
  ["a run of an older push of the pull request", {}, [{ head: "before" }], "no green run"],
  ["a run that somebody started by hand", {}, [{ event: "workflow_dispatch" }], "no green run"],
  ["a run of another workflow", {}, [{ path: ".github/workflows/other.yml" }], "no green run"],
  ["a commit without a pull request", { head: null }, [{}], "merged no pull request"],
  ["a change of a workflow", { files: ["a.ts", WORKFLOW] }, [{}], `changes the checks (${WORKFLOW})`],
  ["a change of a script", { files: ["scripts/checks.ts"] }, [{}], "changes the checks (scripts/checks.ts)"],
  ["a script of a package", { files: ["packages/edge/scripts/release.ts"] }, [{}], "run"],
  ["more files than GitHub lists", { files: MANY }, [{}], "not whole"],
  ["no files", { files: [] }, [{}], "not whole"],
];
test.each(TABLE)("%s", (_name, more, runs, says) => {
  const answer = proved(
    { ...commit, ...more },
    runs.map((each) => ({ ...run, ...each })),
    HERE,
  );
  if (["run", "second"].includes(says)) expect(answer).toEqual({ by: says });
  else expect(answer).toEqual({ why: expect.stringContaining(says) });
});
