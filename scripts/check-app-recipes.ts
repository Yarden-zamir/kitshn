// Runs this checkout's `kitshn check` on the recipe of every public app repo of an owner, so a change to the recipe
// rules cannot break a live app unnoticed.
//   node scripts/check-app-recipes.ts [owner]
// The owner defaults to GITHUB_REPOSITORY_OWNER, then to the owner of the origin remote. It lists the owner's public
// repos with the GitHub API (with GITHUB_TOKEN or GH_TOKEN when set), skips archived repos and forks, and reads the
// recipe from each default branch. An app repo is a repo with a recipe. It prints one line per app repo and exits 1
// when a recipe fails, or when it finds no app repo, so an API failure never passes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliIo } from "../packages/kitshn/src/v3/cli.ts";

/** The file that `kitshn check` reads. It reads no other file, so the check needs only this one. */
const RECIPE = "kitshn.config.ts";
/**
 * The file name of Recipe v4. This kitshn cannot check it yet, so a repo that has it fails rather than passing
 * unchecked. Revisit when the CLI reads it: check it like RECIPE.
 */
const NEXT_RECIPE = "kitshn.recipe.ts";

interface Repo {
  readonly name: string;
  readonly full_name: string;
  readonly default_branch: string;
  readonly private: boolean;
  readonly archived: boolean;
  readonly fork: boolean;
}

/** The owner part of a GitHub remote URL, such as `git@github.com:owner/repo.git` or `https://github.com/owner/repo`. */
function ownerOfRemote(): string | undefined {
  const url = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  const at = url.indexOf("github.com");
  return at < 0 ? undefined : url.slice(at + "github.com".length + 1).split("/")[0] || undefined;
}

const owner = process.argv[2] ?? process.env["GITHUB_REPOSITORY_OWNER"] ?? ownerOfRemote();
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

/** Every public repo of the owner that is neither archived nor a fork. */
async function publicRepos(): Promise<Repo[]> {
  const repos: Repo[] = [];
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/users/${owner}/repos?type=owner&per_page=100&page=${page}`;
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`GET ${url} answered ${response.status}: ${await response.text()}`);
    const batch = (await response.json()) as Repo[];
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  // The endpoint lists public repos only; the filter keeps a private one out of the output even if that changes.
  return repos.filter((repo) => !repo.private && !repo.archived && !repo.fork);
}

/** A file of the default branch, or null when the repo does not have it. */
async function fileOf(repo: Repo, path: string): Promise<string | null> {
  // raw.githubusercontent.com, not the contents API: it serves public files without spending the API rate limit.
  const url = `https://raw.githubusercontent.com/${repo.full_name}/${encodeURI(repo.default_branch)}/${path}`;
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}: ${await response.text()}`);
  return response.text();
}

/** The output of `kitshn check` on one recipe, and whether it passed. */
async function check(source: string): Promise<{ readonly ok: boolean; readonly lines: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-recipe-"));
  try {
    writeFileSync(join(dir, RECIPE), source);
    const lines: string[] = [];
    const io: CliIo = {
      env: {},
      cwd: dir,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      write: () => {},
    };
    return { ok: (await runCli(["check", "--dir", dir], io)) === 0, lines };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Result {
  readonly repo: Repo;
  readonly status: "ok" | "fail";
  readonly lines: string[];
}

/** The check of one repo, or null when it is no app repo. */
async function resultOf(repo: Repo): Promise<Result | null> {
  const [recipe, next] = await Promise.all([fileOf(repo, RECIPE), fileOf(repo, NEXT_RECIPE)]);
  if (next !== null)
    return { repo, status: "fail", lines: [`${NEXT_RECIPE} is a recipe that this kitshn cannot check yet.`] };
  if (recipe === null) return null;
  const { ok, lines } = await check(recipe);
  return { repo, status: ok ? "ok" : "fail", lines };
}

const repos = await publicRepos();
const results = (await Promise.all(repos.map(resultOf))).filter((result) => result !== null);
for (const result of results) {
  console.log(`${result.repo.full_name}: ${result.status === "ok" ? "ok" : "FAIL"}`);
  for (const line of result.lines) for (const part of line.split("\n")) console.log(`  ${part}`);
}
const failed = results.filter((result) => result.status === "fail").length;
console.log(
  `${results.length} app repos of ${repos.length} public repos of ${owner}: ${results.length - failed} ok, ${failed} failed.`,
);
if (results.length === 0) console.log("No app repo found: the repo list or the recipe reads went wrong.");
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
