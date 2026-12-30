// Whether a push to main holds exactly the files that its pull request was checked with. Then its tests do not run a
// second time (.github/workflows/edge.yml). Only what GitHub itself says counts, and without an answer everything runs.
//
//   node scripts/proved.ts <commit>
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export interface Commit {
  /** The Git tree: the same one means the same files, byte for byte. */
  readonly tree: string;
  /** What it changed on main, also the old name of a file that moved. */
  readonly files: readonly string[];
}
/** A green run of edge.yml for the last push of the pull request. */
export interface Run {
  readonly url: string;
  /** The repository that the push came from. null: it is gone. */
  readonly from: string | null;
  /** The tree of the merge with main that the run checked out. null: GitHub does not say. */
  readonly tree: string | null;
}

/** The run that checked these files already, or why everything runs. */
export function proved(
  commit: Commit,
  runs: readonly Run[],
  repository: string,
): { by: string } | { why: string } {
  // GitHub lists at most so many files, and then nobody knows the others.
  if (commit.files.length === 0 || commit.files.length >= 300)
    return { why: "its list of files is not whole" };
  // A pull request runs its own version of the checks, so main looks at a change of them itself.
  const checks = commit.files.find((file) => /^(?:\.github|scripts)\//.test(file));
  if (checks !== undefined) return { why: `it changes the checks (${checks})` };
  const own = runs.filter((run) => run.from === repository);
  if (own.length === 0) return { why: "no pull request of this repository was checked for it" };
  const same = own.find((run) => run.tree === commit.tree);
  return same ? { by: same.url } : { why: "main had other files than the pull request was checked with" };
}

/** What GitHub knows about a commit of main and the runs of its pull request. */
export function look(sha: string, repository: string): [Commit, Run[]] {
  const ask = <T>(path: string, jq: string): T =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${repository}/${path}`, "--jq", jq], { encoding: "utf8" }),
    ) as T;
  const commit = ask<Commit>(
    `commits/${sha}`,
    "{tree: .commit.tree.sha, files: [.files[] | .filename, (.previous_filename // empty)]}",
  );
  const heads = ask<string[]>(
    `commits/${sha}/pulls`,
    `[.[] | select(.merged_at != null and .merge_commit_sha == "${sha}").head.sha]`,
  );
  // A run took checks.yml from the merge that it checked out, and GitHub wrote that commit down.
  const green = heads.flatMap((head) =>
    ask<(Run & { merge: string | null })[]>(
      `actions/workflows/edge.yml/runs?event=pull_request&status=success&head_sha=${head}`,
      `[.workflow_runs[] | {url: .html_url, from: .head_repository.full_name, merge: ([.referenced_workflows[]?
        | select(.path | startswith("${repository}/.github/workflows/checks.yml@")).sha][0])}]`,
    ),
  );
  return [
    commit,
    green.map(({ merge, ...run }) => ({
      ...run,
      tree: merge && ask<string>(`git/commits/${merge}`, ".tree.sha | tojson"),
    })),
  ];
}

if (import.meta.main) {
  const repository = process.env.GITHUB_REPOSITORY!;
  let answer: ReturnType<typeof proved>;
  try {
    answer = proved(...look(process.argv[2]!, repository), repository);
  } catch (error) {
    console.warn(error);
    answer = { why: "GitHub did not answer" };
  }
  const by = "by" in answer ? answer.by : "";
  const text = by
    ? `These are the files that the pull request was checked with, so its tests do not run again: ${by}`
    : `All checks run, because ${"why" in answer && answer.why}.`;
  console.log(text);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY!, text + "\n");
  appendFileSync(process.env.GITHUB_OUTPUT!, `proved=${by}\n`);
}
