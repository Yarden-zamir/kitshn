// Runs this checkout's `kitshn check` on the recipe of every public app repo of an owner, so a change to the recipe
// rules cannot break a live app unnoticed.
//   node scripts/check-app-recipes.ts [owner]
// The owner defaults to GITHUB_REPOSITORY_OWNER, then to the owner of the origin remote. It lists the owner's public
// repos with the GitHub API (with GITHUB_TOKEN or GH_TOKEN when set) and skips archived repos. An app repo is a repo
// with a recipe on its default branch, found with one cheap read per repo; each app repo is then checked in a shallow
// clone of that branch (or the local checkout for the current repo), so a recipe may import local modules and read
// repo files. It prints one line per app repo and exits 1 when a recipe fails, or when it finds no app repo, so an API
// failure never passes.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runCli, type CliIo } from "../packages/kitshn/src/v3/cli.ts";

/** The Recipe v4 file that `kitshn check` evaluates and checks. */
const RECIPE = "kitshn.recipe.ts";
/** The legacy recipe file; repos that still have only this fail so migrations are not missed. */
const LEGACY_RECIPE = "kitshn.config.ts";
/** How many app repos are cloned and checked at once. */
const CONCURRENCY = 6;

interface Repo {
  readonly name: string;
  readonly full_name: string;
  readonly private: boolean;
  readonly archived: boolean;
}

/** `owner/repo` from a GitHub remote URL, such as `git@github.com:owner/repo.git` or `https://github.com/owner/repo`. */
function slugOfRemote(): string | undefined {
  const url = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  const at = url.indexOf("github.com");
  if (at < 0) return undefined;
  const parts = url.slice(at + "github.com".length + 1).split("/");
  const owner = parts[0];
  const repo = parts[1]?.replace(/\.git$/, "");
  return owner && repo ? `${owner}/${repo}` : undefined;
}

const currentRepo = process.env["GITHUB_REPOSITORY"] ?? slugOfRemote();
const owner = process.argv[2] ?? process.env["GITHUB_REPOSITORY_OWNER"] ?? currentRepo?.split("/")[0];
if (!owner) {
  console.error("usage: node scripts/check-app-recipes.ts <owner>");
  process.exit(2);
}
const token = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
const headers: Record<string, string> = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
};

/** Every non-archived public repo of the owner (including forks, which may still hold a live app recipe). */
async function publicRepos(): Promise<Repo[]> {
  const repos: Repo[] = [];
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/users/${encodeURIComponent(owner!)}/repos?type=owner&per_page=100&page=${page}`;
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`GET ${url} answered ${response.status}: ${await response.text()}`);
    const batch = (await response.json()) as Repo[];
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  // The endpoint lists public repos only; the filter keeps a private one out of the output even if that changes.
  return repos.filter((repo) => !repo.private && !repo.archived);
}

function isCurrent(repo: Repo): boolean {
  return currentRepo !== undefined && repo.full_name.toLowerCase() === currentRepo.toLowerCase();
}

/** Whether the repo's default branch (or the local checkout when this repo is being checked) has the file. */
async function hasFile(repo: Repo, path: string): Promise<boolean> {
  if (isCurrent(repo)) return existsSync(path);
  // raw.githubusercontent.com, not the contents API: it serves public files without spending the API rate limit.
  const url = `https://raw.githubusercontent.com/${repo.full_name}/HEAD/${path}`;
  const response = await fetch(url, { method: "HEAD" });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`HEAD ${url} answered ${response.status}`);
  return true;
}

// A clone runs no user git config or hooks (the global core.hooksPath included) and never waits on a password prompt.
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/**
 * The output of `kitshn check` in a shallow clone of the repo's default branch (or this checkout), and whether it passed.
 * Known limit: the clone takes every file, so the largest app repo sets the run time (about half a minute for a repo of
 * 650 MB); revisit with a blob-filtered or sparse clone if the job nears its timeout.
 */
async function check(repo: Repo): Promise<{ readonly ok: boolean; readonly lines: string[] }> {
  const current = isCurrent(repo);
  const dir = current ? process.cwd() : mkdtempSync(join(tmpdir(), "kitshn-recipe-"));
  try {
    if (!current) {
      const url = `https://github.com/${repo.full_name}.git`;
      await promisify(execFile)(
        "git",
        ["clone", "--quiet", "--depth", "1", "--single-branch", "--no-tags", url, dir],
        {
          env: gitEnv,
        },
      );
    }
    const lines: string[] = [];
    const io: CliIo = {
      env: { GITHUB_REPOSITORY: repo.full_name },
      cwd: dir,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      write: () => {},
    };
    return { ok: (await runCli(["check", "--dir", dir], io)) === 0, lines };
  } finally {
    if (!current) rmSync(dir, { recursive: true, force: true });
  }
}

interface Result {
  readonly repo: Repo;
  readonly status: "ok" | "fail";
  readonly lines: string[];
}

/** Whether the repo is an app repo: null when it has no recipe, the failure when it has only the legacy one. */
async function appRepoOf(repo: Repo): Promise<Repo | Result | null> {
  const [recipe, legacy] = await Promise.all([hasFile(repo, RECIPE), hasFile(repo, LEGACY_RECIPE)]);
  if (recipe) return repo;
  if (!legacy) return null;
  return { repo, status: "fail", lines: [`${LEGACY_RECIPE} was replaced by ${RECIPE}; migrate this repo.`] };
}

/** `fn` on every item with at most `limit` calls running at once, results in item order. */
async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const repos = await publicRepos();
const found = (await Promise.all(repos.map(appRepoOf))).filter((entry) => entry !== null);
const results = await mapLimited(found, CONCURRENCY, async (entry): Promise<Result> => {
  if ("status" in entry) return entry;
  const { ok, lines } = await check(entry);
  return { repo: entry, status: ok ? "ok" : "fail", lines };
});
for (const result of results) {
  console.log(`${result.repo.full_name}: ${result.status === "ok" ? "ok" : "FAIL"}`);
  for (const line of result.lines) for (const part of line.split("\n")) console.log(`  ${part}`);
}
const failed = results.filter((result) => result.status === "fail").length;
console.log(
  `${results.length} app repos of ${repos.length} public repos of ${owner}: ${results.length - failed} ok, ${failed} failed.`,
);
if (results.length === 0) console.error("No app repo found: the repo list or the recipe reads went wrong.");
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
