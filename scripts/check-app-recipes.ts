// The default check uses only this revision. --live [owner] discovers public consumers for the scheduled job.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runCli, type CliIo } from "../packages/kitshn/src/v3/cli.ts";
import { RECIPE_FILE, repoOf } from "../packages/kitshn/src/v3/evaluate.ts";

/** The legacy recipe file; repos that still have only this fail so migrations are not missed. */
const LEGACY_RECIPE = "kitshn.config.ts";
/** How many app repos are cloned and checked at once. */
const CONCURRENCY = 6;

interface Repo {
  readonly full_name: string;
  readonly private: boolean;
  readonly archived: boolean;
}

const [mode, requestedOwner, ...extra] = process.argv.slice(2);
if ((mode !== undefined && mode !== "--live") || extra.length > 0) {
  console.error("usage: node scripts/check-app-recipes.ts [--live [owner]]");
  process.exit(2);
}

const current = mode === "--live" ? repoOf(process.cwd(), process.env) : null;
const currentRepo = current && `${current.owner}/${current.name}`;
const owner = requestedOwner ?? process.env["GITHUB_REPOSITORY_OWNER"] ?? current?.owner;
const token = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
const headers: Record<string, string> = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
};

/** What GitHub answers. A lost connection, a 429 and a 5xx often pass, so it asks up to four times within about 13 seconds. */
async function ask(method: "GET" | "HEAD", url: string, headers: Record<string, string> = {}) {
  for (let attempt = 1; ; attempt++) {
    let said: string;
    try {
      const response = await fetch(url, { method, headers, signal: AbortSignal.timeout(30_000) });
      const text = await response.text();
      said = `answered ${response.status}${text && `: ${text}`}`;
      if (response.status !== 429 && response.status < 500)
        return { status: response.status, ok: response.ok, text, said: `${method} ${url} ${said}` };
    } catch (error) {
      const cause = error instanceof Error && error.cause !== undefined ? ` (${String(error.cause)})` : "";
      said = `got no answer: ${String(error)}${cause}`;
    }
    if (attempt === 4) throw new Error(`${method} ${url} ${said}, also at attempt ${attempt}`);
    const seconds = 3 ** (attempt - 1);
    console.log(`${method} ${url} ${said}. It asks again in ${seconds} s.`);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

/** Every non-archived public repo of the owner (including forks, which may still hold a live app recipe). */
async function publicRepos(owner: string): Promise<Repo[]> {
  const repos: Repo[] = [];
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/users/${encodeURIComponent(owner)}/repos?type=owner&per_page=100&page=${page}`;
    const answer = await ask("GET", url, headers);
    if (!answer.ok) throw new Error(answer.said);
    const batch = JSON.parse(answer.text) as Repo[];
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  // The endpoint lists public repos only; the filter keeps a private one out of the output even if that changes.
  return repos.filter((repo) => !repo.private && !repo.archived);
}

function isCurrent(repo: Repo): boolean {
  return currentRepo !== null && repo.full_name.toLowerCase() === currentRepo.toLowerCase();
}

/** Whether the repo's default branch (or the local checkout when this repo is being checked) has the file. */
async function hasFile(repo: Repo, path: string): Promise<boolean> {
  if (isCurrent(repo)) return existsSync(path);
  // raw.githubusercontent.com, not the contents API: it serves public files without spending the API rate limit.
  const url = `https://raw.githubusercontent.com/${repo.full_name}/HEAD/${path}`;
  const answer = await ask("HEAD", url);
  if (answer.status !== 404 && !answer.ok) throw new Error(answer.said);
  return answer.ok;
}

// A clone runs no user git config or hooks (the global core.hooksPath included) and never waits on a password prompt.
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

async function checkDirectory(dir: string, slug: string) {
  const lines: string[] = [];
  const io: CliIo = {
    env: { GITHUB_REPOSITORY: slug },
    cwd: dir,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    write: () => {},
  };
  return { ok: (await runCli(["check", "--dir", dir], io)) === 0, lines };
}

async function checkPinned() {
  const root = join(import.meta.dirname, "app-recipes");
  const fixtures = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (fixtures.length === 0) throw new Error("No pinned consumer recipes.");
  for (const { name } of fixtures) {
    const { ok, lines } = await checkDirectory(join(root, name), `fixtures/${name}`);
    console.log(name, ...lines);
    if (!ok) process.exitCode = 1;
  }
}

/**
 * The output of `kitshn check` in a shallow clone of the repo's default branch (or this checkout), and whether it passed.
 * Known limit: the clone takes every file, so the largest app repo sets the run time.
 * Use sparse clones if the job nears its timeout.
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
    return await checkDirectory(dir, repo.full_name);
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
  const [recipe, legacy] = await Promise.all([hasFile(repo, RECIPE_FILE), hasFile(repo, LEGACY_RECIPE)]);
  if (recipe) return repo;
  if (!legacy) return null;
  return {
    repo,
    status: "fail",
    lines: [`${LEGACY_RECIPE} was replaced by ${RECIPE_FILE}; migrate this repo.`],
  };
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

async function checkLive(owner: string) {
  const repos = await publicRepos(owner);
  const found = (await mapLimited(repos, CONCURRENCY, appRepoOf)).filter((entry) => entry !== null);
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
  if (failed > 0 || results.length === 0) process.exitCode = 1;
}

if (mode === "--live") {
  if (!owner) throw new Error("Specify the GitHub owner after --live.");
  await checkLive(owner);
} else {
  await checkPinned();
}
