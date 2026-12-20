// Recipe callbacks run outside the daemon, which only loads bundled JavaScript. The child gets the
// release module over IPC and resolves the bare import "kitshn" in the checkout without an install.
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { NODE_RECIPE_HOOKS, RECIPE_FILE } from "./evaluate.ts";

/** The environment of a recipe run without the credentials of its parent, for the daemon to start the child with. */
export { recipeChildEnv, runtimeModule } from "./evaluate.ts";

/**
 * The child, for `bun -e` and `node --input-type=module --eval`; its folder is the checkout. It talks to the daemon over
 * IPC only, so what the recipe prints never mixes with it: it sends `ready`, gets `start` (with the `kitshn` module),
 * asks for heartbeats and sends what the function returned (`ack` for nothing). A callback that throws, or a recipe
 * that has no such function, sends `failed` without the error text because it may contain a secret.
 */
export const RECIPE_CHILD = String.raw`
const CALLBACK = Symbol.for("kitshn.recipe.callback");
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
  process.disconnect();
  // A leftover timer in the recipe must not keep the delivery open.
  process.exit(0);
};
if (typeof Bun === "object") {
  Bun.plugin({
    name: "kitshn-recipe",
    setup(build) {
      build.module("kitshn", () => ({ contents: start.runtime.source, loader: start.runtime.format === "module" ? "js" : "ts" }));
    },
  });
} else {
  const { registerHooks } = await import("node:module");
  if (Number.parseInt(process.versions.node, 10) < 24 || typeof registerHooks !== "function") {
    end = { type: "unsupported" };
    await finish();
  }
  const { source: runtime, format: runtimeFormat } = start.runtime;
  ${NODE_RECIPE_HOOKS}
}
let next = 1;
const heartbeat = (checkpoint) =>
  new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    void post({ type: "heartbeat", id, ...(checkpoint === undefined ? {} : { checkpoint }) });
  });
try {
  const { pathToFileURL } = await import("node:url");
  const recipe = (await import(pathToFileURL(process.cwd() + "/${RECIPE_FILE}").href)).default;
  const lookup = recipe?.[CALLBACK];
  const callback = typeof lookup === "function" ? lookup(start.inputs, start.name) : undefined;
  if (typeof callback === "function") {
    const value = await callback(start.event, { attempt: start.attempt, checkpoint: start.checkpoint, heartbeat });
    end = { type: "outcome", outcome: value === undefined ? { _tag: "ack" } : value };
  }
} catch {}
await finish();
`;

export interface RecipeRuntime {
  readonly kind: "bun" | "node";
  readonly path: string;
}

/** The runtime of a recipe function on this machine: Bun on PATH or in its install folder, else Node; null for none. */
export function recipeRuntime(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  executable: (path: string) => boolean = isExecutable,
): RecipeRuntime | null {
  const windows = platform === "win32";
  const { delimiter, isAbsolute, join } = windows ? win32 : posix;
  const search = env["PATH"] ?? (windows ? env["Path"] : undefined) ?? "";
  // Service managers often omit installer paths. Ignore relative entries because the child starts in the checkout.
  const folders = [
    ...search.split(delimiter).filter(isAbsolute),
    join(home, ".bun", "bin"),
    ...(windows ? ["C:\\Program Files\\nodejs"] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]),
  ];
  const suffix = windows ? ".exe" : "";
  for (const kind of ["bun", "node"] as const)
    for (const folder of folders) {
      const path = join(folder, kind + suffix);
      if (executable(path)) return { kind, path };
    }
  return null;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The argv that runs `RECIPE_CHILD` with a runtime. */
export const recipeChildArgv = (runtime: RecipeRuntime): readonly [string, ...string[]] =>
  runtime.kind === "bun"
    ? [runtime.path, "--no-install", "-e", RECIPE_CHILD]
    : [runtime.path, "--input-type=module", "--no-warnings", "--eval", RECIPE_CHILD];

/** The reason of the `term` of a delivery on a machine with no runtime for recipe functions. */
export const NO_RECIPE_RUNTIME =
  "Recipe functions need Bun or Node 24 or later. Install one on this machine and run the delivery again.";
