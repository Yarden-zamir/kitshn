// The runner of a `recipe` handler (docs/v3/architecture.md section 1.6): the hidden `event-run` child of the daemon
// calls it in a checkout of the repo, and it runs the function of one `subscribe(...)` of `kitshn.recipe.ts`. Bun only:
// a Bun plugin maps the bare import `kitshn` to the same in-memory module that a recipe run gets (`runtimeModule` of
// evaluate.ts), which also works in a compiled Bun binary, where no `kitshn` package lies beside the repo.
import { OutcomeSchema, type Outcome } from "@kitshn/core";
import { Schema } from "effect";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { errorText, fail } from "../cli-error.ts";
import { RECIPE_FILE, runtimeModule } from "./evaluate.ts";

/** The environment of a recipe run without the credentials of its parent, for the daemon to start the child with. */
export { recipeChildEnv } from "./evaluate.ts";

/** The part of the Bun runtime that this file uses; the package compiles with the Node types only. */
interface BunRuntime {
  plugin(plugin: {
    readonly name: string;
    setup(build: {
      module(
        specifier: string,
        load: () => { readonly contents: string; readonly loader: "js" | "ts" },
      ): void;
    }): void;
  }): void;
}

/** The key of the callback lookup of a recipe (`CALLBACK` of src/index.ts). */
const CALLBACK = Symbol.for("kitshn.recipe.callback");

let registered = false;

/** Serves `kitshn` as a virtual module once per process. */
function registerRuntime(bun: BunRuntime) {
  if (registered) return;
  const runtime = runtimeModule();
  bun.plugin({
    name: "kitshn-recipe",
    setup(build) {
      build.module("kitshn", () => ({
        contents: runtime.source,
        loader: runtime.format === "module" ? "js" : "ts",
      }));
    },
  });
  registered = true;
}

export interface RecipeCallbackOptions {
  /** The checkout of the repo, which holds `kitshn.recipe.ts`. */
  readonly dir: string;
  /** The subscription, which is the `export` of its `recipe` handler. */
  readonly name: string;
  readonly inputs: {
    readonly zone: string;
    readonly zones: readonly string[];
    readonly repo: { readonly owner: string; readonly name: string; readonly slug: string };
  };
  readonly event: unknown;
  readonly attempt: number;
  readonly checkpoint: unknown;
  readonly heartbeat: (checkpoint?: unknown) => Promise<"ok" | "fenced" | "canceled">;
}

/**
 * Runs the function of the subscription `name` once and answers its outcome: what it returned, or `ack` when it
 * returned nothing. It rejects when the recipe has no such function, when the function throws, or when it returns
 * something that is no outcome.
 */
export async function runRecipeCallback(options: RecipeCallbackOptions): Promise<Outcome> {
  const bun = (globalThis as { readonly Bun?: BunRuntime }).Bun;
  if (bun === undefined) return fail("a function of a recipe runs on Bun only (the kitshn daemon).");
  registerRuntime(bun);
  const module = (await import(pathToFileURL(join(options.dir, RECIPE_FILE)).href)) as { default?: unknown };
  const recipe = module.default;
  const lookup =
    typeof recipe === "object" && recipe !== null ? (recipe as Record<symbol, unknown>)[CALLBACK] : undefined;
  if (typeof lookup !== "function")
    return fail(`${RECIPE_FILE} needs export default defineApp(...) or defineApps(...) from "kitshn".`);
  const callback: unknown = lookup(options.inputs, options.name);
  if (typeof callback !== "function")
    return fail(`${RECIPE_FILE} has no subscription ${options.name} whose run is a function.`);
  const value: unknown = await callback(options.event, {
    attempt: options.attempt,
    checkpoint: options.checkpoint,
    heartbeat: options.heartbeat,
  });
  if (value === undefined) return { _tag: "ack" };
  try {
    return Schema.decodeUnknownSync(OutcomeSchema)(value);
  } catch (error) {
    return fail(
      `the function of ${options.name} returned no outcome; return nothing, ack(), retry(), snooze() or term() of "kitshn". ${errorText(error)}`,
    );
  }
}
