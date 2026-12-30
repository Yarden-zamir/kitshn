// K-802, K-803: runs `kitshn.recipe.ts` in a short-lived Node child process and returns the compiled JSON. The CLI
// writes the `kitshn` module to a temporary folder that the child loads it from (`registerHooks`), so the single-file
// CLI needs no file beside it, and the child reads every `*.recipe.ts` as TypeScript ESM, so a repo with
// `"type": "commonjs"` works too. The module and the output go through files, not an env var or a pipe beyond stderr,
// because Windows caps an env var at 32,767 characters and gives a child no fd above 2. The child environment has no
// credential of the deploy, and the CLI checks the output for the values of its secrets before it sends anything.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fail } from "../cli-error.ts";
import { repoSlug, type Inputs } from "../index.ts";

/** The recipe file of an app repo. */
export const RECIPE_FILE = "kitshn.recipe.ts";
/** The recipe file before `kitshn.recipe.ts`, which the CLI no longer reads. */
const LEGACY_RECIPE_FILE = "kitshn.config.ts";

/** The JavaScript of the `kitshn` module, which every build of the CLI and the daemon defines (scripts/recipe-defines.ts). */
declare const KITSHN_RECIPE_RUNTIME: string;

/** How long a recipe may run. A recipe computes values; it does not build. */
const EVAL_TIMEOUT_MS = 30_000;

/** The credentials of the parent environment: the child never sees them, and a compiled recipe never holds them. */
const SECRET_ENV = [
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "KITSHN_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;

/**
 * The variables that the child never sees: the credentials, the URL that mints GitHub OIDC tokens and the params file
 * of the workflow. Defense in depth, as for builds (`childEnv`): the child runs as the same user.
 */
export const STRIPPED_ENV = [...SECRET_ENV, "ACTIONS_ID_TOKEN_REQUEST_URL", "KITSHN_PARAMS_JSON"] as const;

export function recipeChildEnv(env: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env))
    if (value !== undefined && !(STRIPPED_ENV as readonly string[]).includes(name.toUpperCase()))
      out[name] = value;
  return out;
}

// Shared by CLI evaluation and Node event callbacks. The child supplies runtime and runtimeFormat.
export const NODE_RECIPE_HOOKS = String.raw`
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "kitshn") return { url: "kitshn:recipe", format: runtimeFormat, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "kitshn:recipe") return { format: runtimeFormat, source: runtime, shortCircuit: true };
    if (url.endsWith(".recipe.ts"))
      return { ...next(url, { ...context, format: "module-typescript" }), format: "module-typescript" };
    return next(url, context);
  },
});
`;

/** The child: registers the hooks, imports the recipe and writes its compiled apps as JSON to the output file. */
const CHILD = String.raw`
import { registerHooks } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [recipeUrl, dir, inputsJson, runtimeFormat, runtimeFile, outputFile] = process.argv.slice(1);
const runtime = readFileSync(runtimeFile, "utf8");
if (typeof registerHooks !== "function") {
  console.error("kitshn.recipe.ts needs Node 24 or later (module.registerHooks).");
  process.exit(2);
}
${NODE_RECIPE_HOOKS}
const recipe = (await import(recipeUrl)).default;
const compile = recipe?.[Symbol.for("kitshn.recipe")];
if (typeof compile !== "function") {
  console.error("kitshn.recipe.ts needs export default defineApp(...) or defineApps(...) from \"kitshn\".");
  process.exit(2);
}
const apps = compile(JSON.parse(inputsJson), { exists: (path) => existsSync(join(dir, path)) });
writeFileSync(outputFile, JSON.stringify(apps));
`;

/** Whether a module URL is inside a compiled Bun binary (`/$bunfs/`, or `B:/~BUN/` on Windows), with no file on disk. */
export const isBunVirtual = (moduleUrl: string) =>
  moduleUrl.includes("/$bunfs/") || moduleUrl.includes("/~BUN/");

/**
 * The source and module format of the `kitshn` module: the bundle that a build defines, else the TypeScript source
 * beside this file. A compiled binary has no file beside it (`/$bunfs/`), so it needs the define.
 */
export function runtimeModule(
  bundled: string | null = typeof KITSHN_RECIPE_RUNTIME === "string" ? KITSHN_RECIPE_RUNTIME : null,
  moduleUrl: string = import.meta.url,
): { readonly source: string; readonly format: "module" | "module-typescript" } {
  if (bundled !== null) return { source: bundled, format: "module" };
  if (isBunVirtual(moduleUrl))
    return fail("this kitshn binary carries no kitshn module for recipes. Update kitshn on this machine.");
  return { source: readFileSync(new URL("../index.ts", moduleUrl), "utf8"), format: "module-typescript" };
}

/** The Node binary for the child: this one, unless the CLI runs on Bun, which has no `registerHooks`. */
const nodeBinary = () => (process.versions["bun"] === undefined ? process.execPath : "node");

/**
 * The compiled apps of `<dir>/kitshn.recipe.ts`, unchecked: the caller validates them with `validateRecipe`. A recipe
 * that throws, exits or runs too long fails with its own message.
 */
export function evaluateRecipe(
  dir: string,
  inputs: Inputs,
  env: Readonly<Record<string, string | undefined>>,
): unknown {
  const file = join(dir, RECIPE_FILE);
  if (!existsSync(file))
    return fail(
      existsSync(join(dir, LEGACY_RECIPE_FILE))
        ? `${LEGACY_RECIPE_FILE} was replaced by ${RECIPE_FILE}: rename it and write it with defineApp or defineApps from "kitshn" (see the kitshn skill).`
        : `${file} does not exist.`,
    );
  const runtime = runtimeModule();
  const temp = mkdtempSync(join(tmpdir(), "kitshn-recipe-"));
  try {
    const runtimeFile = join(temp, "kitshn.js");
    const outputFile = join(temp, "recipe.json");
    writeFileSync(runtimeFile, runtime.source);
    return runChild(file, dir, inputs, env, runtime.format, runtimeFile, outputFile);
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Transient Windows file locks on cleanup must not mask the evaluation result or error.
    }
  }
}

function runChild(
  file: string,
  dir: string,
  inputs: Inputs,
  env: Readonly<Record<string, string | undefined>>,
  format: "module" | "module-typescript",
  runtimeFile: string,
  outputFile: string,
): unknown {
  const result = spawnSync(
    nodeBinary(),
    [
      "--input-type=module",
      "--no-warnings",
      "--eval",
      CHILD,
      pathToFileURL(file).href,
      dir,
      JSON.stringify(inputs),
      format,
      runtimeFile,
      outputFile,
    ],
    {
      cwd: dir,
      env: recipeChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EVAL_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const text = (index: number) => result.output?.[index]?.toString("utf8") ?? "";
  // What the recipe prints is for the person who runs the CLI, never part of the result.
  const logs = `${text(1)}${text(2)}`.trim();
  if (result.error !== undefined)
    return fail(
      (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
        ? `${RECIPE_FILE} ran longer than ${EVAL_TIMEOUT_MS / 1000} s.`
        : `${RECIPE_FILE} did not run: ${result.error.message}`,
    );
  // A deploy can run anywhere, also where no Bun is.
  if (result.status !== 0 && /Cannot find package 'bun'/.test(logs))
    return fail(
      `${RECIPE_FILE} imports "bun", and a deploy reads it with Node. Import it in your function: await import("bun").`,
    );
  if (result.status !== 0) return fail(`${RECIPE_FILE} failed:\n${logs || `exit ${result.status}`}`);
  try {
    return JSON.parse(readFileSync(outputFile, "utf8"));
  } catch {
    return fail(`${RECIPE_FILE} wrote no recipe.${logs === "" ? "" : `\n${logs}`}`);
  }
}

/** Secrets shorter than this match too much text by chance, so the scan skips them. */
const MIN_SECRET_LENGTH = 8;

/**
 * The names of the secrets whose value the serialized recipe holds, as is or JSON-escaped. Only real secret values
 * count: the params secrets of the workflow and the credentials of the environment, never `KITSHN_SERVER`, the
 * artifact variables or the public params vars.
 */
export function leakedSecrets(
  json: string,
  params: { readonly secrets?: Readonly<Record<string, string>> },
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const secrets: [string, string][] = [
    ...Object.entries(params.secrets ?? {}),
    ...SECRET_ENV.flatMap((name): [string, string][] => {
      const value = env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  ];
  return [
    ...new Set(
      secrets
        .filter(([, value]) => value.length >= MIN_SECRET_LENGTH)
        .filter(([, value]) => json.includes(value) || json.includes(JSON.stringify(value).slice(1, -1)))
        .map(([name]) => name),
    ),
  ];
}

/** The GitHub repo of an app folder: `GITHUB_REPOSITORY` in Actions, else the `origin` remote of git. */
export function repoOf(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly owner: string; readonly name: string } | null {
  const fromEnv = env["GITHUB_REPOSITORY"];
  const remote =
    fromEnv ??
    (() => {
      try {
        return execFileSync("git", ["config", "--get", "remote.origin.url"], {
          cwd: dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
        }).trim();
      } catch {
        return "";
      }
    })();
  const path = remote
    .replace(/\.git$/, "")
    .replace(/^.*github\.com[:/]/, "")
    .split("/");
  const [owner, name] = path.slice(-2);
  return owner && name && path.length >= 2 ? { owner, name } : null;
}

/**
 * The repository on github.com of the Git remote `origin`, or null. Another host can have the same `owner/name`, so it
 * counts for nothing here. A login in the address stays out.
 */
export function githubRemoteOf(dir: string): string | null {
  let remote: string;
  try {
    remote = execFileSync("git", ["config", "--get", "remote.origin.url"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  } catch {
    return null;
  }
  const found =
    /^(?:https?:\/\/(?:[^@/]*@)?(?:www\.)?github\.com(?::443)?\/|ssh:\/\/git@(?:ssh\.)?github\.com(?::\d+)?\/|git@github\.com:\/?)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      remote,
    );
  return found ? `${found[1]}/${found[2]}` : null;
}

/**
 * Whether git can find a repo from `dir`: `GIT_DIR` names one, or a `.git` is in the folder or above it. That is a folder,
 * or a file in a linked worktree. A start of git costs far more than this look.
 */
export function insideGit(dir: string): boolean {
  if (process.env["GIT_DIR"] !== undefined) return true;
  let folder: string;
  try {
    // Git looks from where the folder really is.
    folder = realpathSync(dir);
  } catch {
    return false;
  }
  for (;;) {
    if (existsSync(join(folder, ".git"))) return true;
    const parent = dirname(folder);
    if (parent === folder) return false;
    folder = parent;
  }
}

/** Path of `dir` inside its git worktree (with no leading/trailing slash), or `""` at repo root or outside git. */
function repoPrefix(dir: string): string {
  if (!insideGit(dir)) return "";
  try {
    return execFileSync("git", ["rev-parse", "--show-prefix"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    })
      .trim()
      .replace(/^\/+|\/+$/g, "");
  } catch {
    return "";
  }
}

/**
 * Which recipe this is, for the marker of its subscriptions (`recipe.source`): `owner/name` of its GitHub repo (plus
 * `:<subdir>` when invoked from a subdirectory so two recipes in one repo stay apart), else `local:<folder>-<hash>`.
 * The hash of the full path keeps two folders of one name apart, and keeps the path itself out of kitshn.
 */
export function recipeSource(dir: string, env: Readonly<Record<string, string | undefined>>): string {
  const repo = repoOf(dir, env);
  if (repo !== null) {
    const base = `${repo.owner}/${repo.name}`.toLowerCase();
    const prefix = repoPrefix(dir);
    if (prefix === "") return base;
    const full = `${base}:${prefix}`;
    if (full.length <= 200) return full;
    const hash = createHash("sha256").update(prefix).digest("hex").slice(0, 12);
    return `${base}:${prefix.slice(0, Math.max(1, 200 - base.length - 14))}-${hash}`;
  }
  let folder = resolve(dir);
  try {
    folder = realpathSync(folder);
  } catch {
    // A folder that does not resolve keeps its plain absolute path.
  }
  const hash = createHash("sha256").update(folder).digest("hex").slice(0, 12);
  return `local:${(basename(folder) || "root").slice(0, 100)}-${hash}`;
}

/** The inputs of a recipe run. Outside a repo with a GitHub remote, the repo is the folder name. */
export function inputsFor(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  zones: readonly string[],
): Inputs {
  const [zone = "example.com", ...rest] = zones.map((each) => each.toLowerCase() as Lowercase<string>);
  const repo = repoOf(dir, env) ?? {
    owner: "local",
    name: dir.split(/[\\/]/).filter(Boolean).pop() ?? "app",
  };
  return { zone, zones: [zone, ...rest], repo: { ...repo, slug: repoSlug(repo.name) } };
}
