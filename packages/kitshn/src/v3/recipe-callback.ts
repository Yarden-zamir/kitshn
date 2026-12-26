// Recipe callbacks run outside the daemon, which only loads bundled JavaScript. The child gets the
// release module over IPC and resolves the bare import "kitshn" in the checkout without an install.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { NO_RECIPE_RUNTIME } from "@kitshn/core";
import { NODE_RECIPE_HOOKS, RECIPE_FILE } from "./evaluate.ts";

/** The environment of a recipe run without the credentials of its parent, for the daemon to start the child with. */
export { recipeChildEnv, runtimeModule } from "./evaluate.ts";
export { NO_RECIPE_RUNTIME };

/** Shared by both children: `load` resolves with the function of `start` in the working folder, or null when this Node is too old. */
const LOAD = String.raw`
const load = async (start) => {
  if (typeof Bun === "object") {
    Bun.plugin({
      name: "kitshn-recipe",
      setup(build) {
        build.module("kitshn", () => ({ contents: start.runtime.source, loader: start.runtime.format === "module" ? "js" : "ts" }));
      },
    });
  } else {
    const { registerHooks } = await import("node:module");
    if (Number.parseInt(process.versions.node, 10) < 24 || typeof registerHooks !== "function") return null;
    const { source: runtime, format: runtimeFormat } = start.runtime;
    ${NODE_RECIPE_HOOKS}
  }
  const { pathToFileURL } = await import("node:url");
  const recipe = (await import(pathToFileURL(process.cwd() + "/${RECIPE_FILE}").href)).default;
  const lookup = recipe?.[Symbol.for("kitshn.recipe.callback")];
  return (typeof lookup === "function" && lookup(start.inputs, start.name)) || undefined;
};
`;

/**
 * The child of a function that builds a commit. It starts in the checkout of the deploy, because Bun reads `bunfig.toml`
 * and `.env` where it starts, and goes to the commit right before it calls the function. `start` comes as JSON on stdin.
 * It ends as a command does, so all else of a run is the same: 0 when the function returned, 1 when it threw, and 75 when
 * the build is not for this machine. It writes why into the file `KITSHN_WHY`.
 */
export const BUILD_CHILD = String.raw`
${LOAD}
let text = "";
for await (const part of process.stdin.setEncoding("utf8")) text += part;
const start = JSON.parse(text);
let code = 1;
const { writeFileSync } = await import("node:fs");
const { KITSHN_WHY } = process.env;
const why = (text, said = text) => {
  console.error(said);
  writeFileSync(KITSHN_WHY, String(text));
};
const notHere = (text) => {
  why(text, "not on this machine: " + text);
  code = 75;
};
// Bun and Node end with 13 when nothing is left that could settle the promise of the function.
process.on("exit", (code) => {
  if (code === 13) why("the function never came to an end. It waits for something that nothing will answer.");
});
try {
  const callback = await load(start);
  process.chdir(start.commit);
  if (callback === undefined) throw new Error("The deployed recipe has no function " + start.name + ".");
  if (callback === null) notHere("this Node is older than 24");
  else {
    const value = await callback(start.event, { attempt: start.attempt });
    if (["retry", "snooze", "term"].includes(value?._tag))
      throw new Error("The same commit gives the same result, so a build cannot " + value._tag + ". Return, throw, or return notHere(why).");
    if (value?._tag === "not-here") notHere(value.why);
    else code = 0;
  }
} catch (error) {
  why(error?.message ?? error, error);
}
for (const stream of [process.stdout, process.stderr]) await new Promise((done) => stream.write("", done));
// A leftover timer in the recipe must not keep the build open.
process.exit(code);
`;

/**
 * The child, for `bun -e` and `node --input-type=module --eval`; its folder is the checkout. It talks to the daemon over
 * IPC only, so what the recipe prints never mixes with it: it sends `ready`, gets `start` (with the `kitshn` module),
 * asks for heartbeats and sends what the function returned (`ack` for nothing). A callback that throws, or a recipe
 * that has no such function, sends `failed` without the error text because it may contain a secret. A daemon that dies
 * cannot end it, so it ends itself and its process group when the channel closes. Known limit: a function that never
 * lets go of the thread hears nothing.
 */
export const RECIPE_CHILD = String.raw`
const { spawnSync } = await import("node:child_process");
let finished = false;
const orphaned = () => {
  if (finished) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(process.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-process.pid, "SIGKILL");
  } catch {}
  process.exit(1);
};
process.once("disconnect", orphaned);
if (!process.connected) orphaned();
${LOAD}
const post = (message) => new Promise((resolve) => process.send(message, undefined, undefined, () => resolve()));
const waiting = new Map();
const start = await new Promise((resolve) => {
  process.on("message", (message) => {
    if (message.type === "start") return resolve(message.start);
    const pending = waiting.get(message.id);
    if (pending === undefined) return;
    waiting.delete(message.id);
    if ("error" in message) pending.reject(new Error(message.error));
    else pending.resolve(message.status);
  });
  void post({ type: "ready" });
});
let end = { type: "failed" };
const finish = async () => {
  await post(end);
  finished = true;
  process.disconnect();
  // A leftover timer in the recipe must not keep the delivery open.
  process.exit(0);
};
let next = 1;
const heartbeat = (checkpoint) =>
  new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    void post({ type: "heartbeat", id, ...(checkpoint === undefined ? {} : { checkpoint }) });
  });
try {
  const callback = await load(start);
  if (callback === null) end = { type: "unsupported" };
  if (typeof callback === "function") {
    const { attempt, checkpoint, file } = start;
    const value = await callback(start.event, { attempt, checkpoint, heartbeat, ...(file && { file }) });
    end = { type: "outcome", outcome: value === undefined ? { _tag: "ack" } : value };
  }
} catch {}
await finish();
`;

export interface RecipeRuntime {
  readonly kind: "bun" | "node";
  readonly path: string;
  /** This Node did not say its version in time, so it may be too old. */
  readonly unproven?: true;
}

const MIN_NODE_MAJOR = 24;
const NODE_VERSION_TIMEOUT_MS = 2_000;
const nodeVersionCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly ino: number; readonly supported: boolean }
>();

/** What `path --version` prints: "" when it fails, null when it gives no answer in time. */
export function nodeVersion(path: string, timeoutMs: number = NODE_VERSION_TIMEOUT_MS): string | null {
  const result = spawnSync(path, ["--version"], {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return null;
  return result.status === 0 ? result.stdout.trim() : "";
}

/**
 * Whether `path` is Node 24 or later (`registerHooks` + type stripping), or null when it gave no answer. An answer is
 * cached per binary stat to avoid re-spawning.
 */
export function isSupportedNode(path: string, version: typeof nodeVersion = nodeVersion): boolean | null {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return false;
  }
  const cached = nodeVersionCache.get(path);
  if (
    cached !== undefined &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  )
    return cached.supported;
  const answer = version(path);
  if (answer === null) return null;
  const match = /^v(\d+)\./.exec(answer);
  const supported = match !== null && Number.parseInt(match[1]!, 10) >= MIN_NODE_MAJOR;
  if (nodeVersionCache.size >= 32) nodeVersionCache.clear();
  nodeVersionCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, supported });
  return supported;
}

/**
 * The runtime of a recipe function on this machine: Bun on PATH or in its install folder, else Node 24+; null for none.
 * A Node that gave no answer comes last, so a slow machine still runs its deliveries. The child checks its own version.
 */
export function recipeRuntime(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  executable: (path: string) => boolean = isExecutable,
  nodeSupported: (path: string) => boolean | null = executable === isExecutable
    ? isSupportedNode
    : () => true,
): RecipeRuntime | null {
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;
  const search = env["PATH"] ?? (windows ? env["Path"] : undefined) ?? "";
  // Service managers often omit installer paths. Ignore relative entries because the child starts in the checkout.
  const folders = [
    ...new Set([
      ...search.split(pathApi.delimiter).filter((entry) => pathApi.isAbsolute(entry)),
      pathApi.join(home, ".bun", "bin"),
      ...(windows ? ["C:\\Program Files\\nodejs"] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]),
    ]),
  ];
  const suffix = windows ? ".exe" : "";
  let unproven: RecipeRuntime | null = null;
  for (const kind of ["bun", "node"] as const)
    for (const folder of folders) {
      const path = pathApi.join(folder, kind + suffix);
      if (!executable(path)) continue;
      const supported = kind === "bun" || nodeSupported(path);
      if (supported) return { kind, path };
      if (supported === null) unproven ??= { kind, path, unproven: true };
    }
  return unproven;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The argv that runs a child with a runtime. */
export const recipeChildArgv = (
  runtime: RecipeRuntime,
  child: string = RECIPE_CHILD,
): readonly [string, ...string[]] =>
  runtime.kind === "bun"
    ? [runtime.path, "--no-install", "-e", child]
    : [runtime.path, "--input-type=module", "--no-warnings", "--eval", child];
