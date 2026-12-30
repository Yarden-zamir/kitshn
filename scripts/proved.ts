// Whether a push to main holds exactly the files that its pull request was checked with. Then its tests do not run a
// second time (.github/workflows/edge.yml). Only what GitHub itself says counts, and without an answer everything runs.
//
//   node scripts/proved.ts <commit>
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const WORKFLOW = ".github/workflows/edge.yml";

export interface Commit {
  /** The Git tree: the same one means the same files, byte for byte. */
  readonly tree: string;
  /** What it changed on main, also the old name of a file that moved. */
  readonly files: readonly string[];
  /** The last commit of the pull request that it merged. null: it merged none. */
  readonly head: string | null;
}
export interface Run {
  readonly url: string;
  readonly event: string;
  readonly path: string;
  readonly conclusion: string | null;
  readonly head: string;
  /** The repository that the commit came from. null: it is gone. */
  readonly from: string | null;
  /** The tree of the merge with main that the run checked out. null: GitHub does not say. */
  readonly tree: string | null;
}

/** The run that checked these files already, or why everything runs. */
export function proved(
  commit: Commit,
  runs: readonly Run[],
  repository: string,
): { readonly by: string } | { readonly why: string } {
  if (commit.head === null) return { why: "it merged no pull request" };
  // GitHub lists at most so many, and then nobody knows the others.
  if (commit.files.length === 0 || commit.files.length >= 300)
    return { why: "its list of files is not whole" };
  // A pull request runs its own version of the checks, so main looks at a change of them itself.
  const checks = commit.files.find((file) => file.startsWith(".github/") || file.startsWith("scripts/"));
  if (checks !== undefined) return { why: `it changes the checks (${checks})` };
  const green = runs.filter(
    (run) =>
      run.event === "pull_request" &&
      run.path === WORKFLOW &&
      run.conclusion === "success" &&
      run.head === commit.head &&
      run.from === repository,
  );
  if (green.length === 0) return { why: "the pull request has no green run of this repository" };
  const same = green.find((run) => run.tree === commit.tree);
  return same ? { by: same.url } : { why: "main had other files than the pull request was checked with" };
}

const api = <T>(path: string): T =>
  JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })) as T;

/** What GitHub knows about a commit of main and the runs of its pull request. */
export function look(sha: string, repository: string) {
  const at = (path: string) => `repos/${repository}/${path}`;
  const { commit, files = [] } = api<{
    commit: { tree: { sha: string } };
    files?: { filename: string; previous_filename?: string }[];
  }>(at(`commits/${sha}`));
  const pulls = api<{ merge_commit_sha: string; merged_at: string | null; head: { sha: string } }[]>(
    at(`commits/${sha}/pulls`),
  );
  const head =
    pulls.find((pull) => pull.merged_at !== null && pull.merge_commit_sha === sha)?.head.sha ?? null;
  const { workflow_runs: runs } =
    head === null
      ? { workflow_runs: [] }
      : api<{
          workflow_runs: {
            html_url: string;
            event: string;
            path: string;
            conclusion: string | null;
            head_sha: string;
            head_repository: { full_name: string } | null;
            referenced_workflows?: { path: string; sha: string }[];
          }[];
        }>(at(`actions/workflows/edge.yml/runs?head_sha=${head}&event=pull_request&status=success`));
  return {
    commit: {
      tree: commit.tree.sha,
      files: files.flatMap(({ filename, previous_filename: before }) =>
        before ? [filename, before] : [filename],
      ),
      head,
    } satisfies Commit,
    runs: runs.map((run): Run => {
      // The run took checks.yml from the commit that it checked out, and GitHub wrote that down.
      const merge = run.referenced_workflows?.find(({ path }) =>
        path.startsWith(`${repository}/.github/workflows/checks.yml@`),
      )?.sha;
      return {
        url: run.html_url,
        event: run.event,
        path: run.path,
        conclusion: run.conclusion,
        head: run.head_sha,
        from: run.head_repository?.full_name ?? null,
        tree: merge ? api<{ tree: { sha: string } }>(at(`git/commits/${merge}`)).tree.sha : null,
      };
    }),
  };
}

if (import.meta.main) {
  const repository = process.env.GITHUB_REPOSITORY!;
  let answer: ReturnType<typeof proved>;
  try {
    const { commit, runs } = look(process.argv[2]!, repository);
    answer = proved(commit, runs, repository);
  } catch (error) {
    console.warn(error);
    answer = { why: "GitHub did not answer" };
  }
  const text =
    "by" in answer
      ? `These are the files that the pull request was checked with, so its tests do not run again: ${answer.by}`
      : `All checks run, because ${answer.why}.`;
  console.log(text);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY!, text + "\n");
  appendFileSync(process.env.GITHUB_OUTPUT!, `proved=${"by" in answer ? answer.by : ""}\n`);
}
