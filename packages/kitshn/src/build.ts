// K-805, K-806, K-815: the build steps of a recipe, shared by `kitshn deploy` and `kitshn try`.
import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { MAX_MODULE_CHARS } from "@kitshn/core/client";
import { errorText, fail } from "./cli-error.ts";
import type { WorkerApp } from "./recipe.ts";

/**
 * The environment of the build command and of npx, without the two variables that mint GitHub OIDC tokens. This is
 * defense in depth, not isolation: a build runs as the same user and can still read the environment of this process,
 * and hosted runners give sudo. A build that runs untrusted code belongs in its own job without `id-token: write`,
 * which passes its output as an artifact (K-805).
 */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  delete env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  return env;
}

/** Runs a program whose output is on the terminal. Its failure is one line, and ends only the app of this build. */
function runStep(what: string, run: () => void) {
  try {
    run();
  } catch (error) {
    const code = error instanceof Error && "status" in error ? error.status : null;
    fail(
      typeof code === "number" ? `${what} failed with exit code ${code}.` : `${what}: ${errorText(error)}`,
    );
  }
}

/** In the shell of the system, which is `cmd.exe` on Windows. */
export function runBuild(dir: string, command: string) {
  console.log(`kitshn: building with: ${command}`);
  runStep("the build", () => execSync(command, { cwd: dir, stdio: "inherit", env: childEnv() }));
}

/** A path of the recipe after symlinks, or a failure when it leaves the repo. */
export function insideRepo(dir: string, path: string, what: string): string {
  const full = resolve(dir, path);
  // realpath follows a symlink, so a link cannot point outside the repo.
  const real = existsSync(full) ? realpathSync(full) : full;
  const root = realpathSync(dir);
  if (real !== root && !real.startsWith(root + sep)) fail(`${what} ${path} is outside the repo.`);
  if (!existsSync(full)) fail(`${what} ${path} does not exist after the build.`);
  return full;
}

/**
 * K-806: the esbuild that bundles Worker apps, pinned. Known limit: npx downloads it from npm in each deploy, so a
 * deploy needs the npm registry and trusts that package. Revisit when that download fails a deploy, or when the
 * kitshn release can ship esbuild itself.
 */
export const ESBUILD = "esbuild@0.28.2";

/** K-806: the Worker module, or a failure before the upload when kitshn would refuse it for its size. */
export function moduleThatFits(module: string): string {
  if (module.length > MAX_MODULE_CHARS)
    fail(
      `the Worker module has ${module.length} characters; kitshn takes at most ${MAX_MODULE_CHARS}. This is a limit of kitshn, not of Cloudflare. Move data from the module to static assets, or leave out a large package.`,
    );
  return module;
}

/**
 * K-806: whether a Worker module goes through esbuild. A plain JS module with no build, assets or storage goes as is.
 */
export const workerNeedsBundle = (app: {
  readonly main: string;
  readonly build?: unknown;
  readonly assets?: unknown;
  readonly durableObjects?: unknown;
  readonly kv?: unknown;
}) =>
  app.main.endsWith(".ts") ||
  app.main.endsWith(".tsx") ||
  app.main.endsWith(".mts") ||
  app.build !== undefined ||
  app.assets !== undefined ||
  app.durableObjects !== undefined ||
  app.kv !== undefined;

/**
 * K-806: the esbuild command that bundles `main` into one ES module `worker.js` in `work`, the same for `kitshn deploy`
 * and `kitshn try`. Run it from `work` and with the public registry, so the .npmrc and node_modules of the repo do not
 * choose the esbuild that runs.
 */
export function esbuildArgv(main: string, work: string) {
  const file = join(work, "worker.js");
  const metafile = join(work, "meta.json");
  const argv = [
    "npx",
    "--yes",
    "--registry=https://registry.npmjs.org",
    ESBUILD,
    main,
    "--bundle",
    "--format=esm",
    "--platform=neutral",
    "--conditions=workerd,worker,browser",
    "--main-fields=module,main",
    "--external:cloudflare:*",
    "--external:node:*",
    `--outfile=${file}`,
    `--metafile=${metafile}`,
    "--log-level=warning",
  ] as const;
  return { argv, file, metafile };
}

/** K-806: the bundle that `esbuildArgv` wrote, checked for the size limit and the classes of the Durable Objects. */
export function readBundle(app: Pick<WorkerApp, "main" | "durableObjects">, file: string, metafile: string) {
  const module = moduleThatFits(readFileSync(file, "utf8"));
  const meta = JSON.parse(readFileSync(metafile, "utf8")) as {
    outputs: Record<string, { exports?: ReadonlyArray<string> }>;
  };
  const exports = new Set(Object.values(meta.outputs).flatMap((output) => output.exports ?? []));
  for (const [binding, name] of Object.entries(app.durableObjects ?? {}))
    if (!exports.has(name))
      fail(`${app.main} exports no class ${name} for the Durable Object binding ${binding}.`);
  return { file, module };
}

/** K-806: runs the recipe's `build`, then bundles `main` with `esbuildArgv` and checks it with `readBundle`. */
export function bundleWorker(dir: string, app: WorkerApp, work: string) {
  if (app.build) runBuild(dir, app.build);
  const main = insideRepo(dir, app.main, "the entry module");
  const { argv, file, metafile } = esbuildArgv(main, work);
  console.log(`kitshn: bundling ${app.main} with ${ESBUILD}`);
  const [program, ...args] = argv;
  runStep(`the bundle of ${app.main}`, () =>
    execFileSync(program, args, { cwd: work, stdio: "inherit", env: childEnv() }),
  );
  return readBundle(app, file, metafile);
}
