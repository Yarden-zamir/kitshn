// The `recipe` handler of a delivery: the `async run(event, ctx)` of a `subscribe(...)` in the `kitshn.recipe.ts` of a
// repo card. It runs in a checkout (event-checkout.ts) of the commit that the deploy pinned, with the machine's Bun or
// Node (`RECIPE_CHILD` of kitshn/recipe-callback) in its own process group. The event is input only.
// Mask delivery secrets and the repo token in callback termination reasons.
import {
  CALLBACK_REVISION,
  type Outcome,
  OutcomeSchema,
  expandSecretVariants,
  scrubSecrets,
  secretValuesOf,
} from "@kitshn/core";
import { Schema } from "effect";
import { repoSlug } from "kitshn";
import {
  NO_RECIPE_RUNTIME,
  type RecipeRuntime,
  recipeChildArgv,
  recipeChildEnv,
  recipeRuntime,
  runtimeModule,
} from "kitshn/recipe-callback";
import type { DeliveryHandler, HandlerRun } from "./deliveries.ts";
import { type Spawn, daemonEnv, eventVars, spawnGroup } from "./event-command.ts";
import type { ChildStart, FromChild, ToChild } from "./event-run.ts";
import { type Checkouts, decodeFullName } from "./event-checkout.ts";
import { errorText } from "./run.ts";

/** Runs the callback in a checkout and resolves with its outcome. */
export type ChildRunner = (
  folder: string,
  start: ChildStart,
  env: Readonly<Record<string, string>>,
  run: Pick<HandlerRun, "signal" | "heartbeat">,
) => Promise<Outcome>;

export interface RecipeHandlerOptions {
  readonly checkouts: Checkouts;
  /** The zone of the last `accepted`. */
  readonly zone: () => string | null;
  /** Missing: the machine's Bun or Node (`spawnEventRun`). */
  readonly child?: ChildRunner;
  /**
   * The environment of the callback before the event and the secrets, with no credential of the daemon. Missing:
   * `recipeChildEnv` of `kitshn/recipe-callback`, as `kitshn deploy` runs a recipe.
   */
  readonly baseEnv?: () => Promise<Record<string, string>>;
}

export function recipeHandler(options: RecipeHandlerOptions): DeliveryHandler {
  return async (run) => {
    if (run.signal.aborted) return { _tag: "retry" };
    const { lease, credentials } = run;
    const { handler } = lease;
    if (handler.kind !== "recipe") throw new Error(`the recipe runner got a ${handler.kind} handler`);
    const repo = credentials.repo;
    if (repo === null) return { _tag: "term", reason: "kitshn gave no repo token for this recipe" };
    const masks = expandSecretVariants([
      ...secretValuesOf(credentials.secrets, credentials.secretKeys),
      repo.token,
    ]);
    const fullName = decodeFullName(repo.fullName);
    const zone = options.zone();
    if (zone === null) throw new Error("kitshn has named no zone for this machine yet");
    // The deployed revision selects the code. The event is input only, including a push to this repo.
    const { revision } = handler;
    if (!CALLBACK_REVISION.test(revision))
      return { _tag: "term", reason: "the callback has no immutable revision" };
    const checkout = { cardId: handler.repo, repo, revision, signal: run.signal };
    return options.checkouts(checkout, async (folder) => {
      const [owner, name] = fullName.split("/") as [string, string];
      const start: ChildStart = {
        name: handler.export,
        inputs: { zone, zones: [zone], repo: { owner, name, slug: repoSlug(name) } },
        event: lease.event,
        attempt: lease.attempt,
        checkpoint: lease.checkpoint,
        ...(run.file === null ? {} : { file: { path: run.file } }),
      };
      const base = options.baseEnv === undefined ? recipeChildEnv(daemonEnv()) : await options.baseEnv();
      const env = {
        ...(base as Record<string, string>),
        ...eventVars(credentials.secrets, {
          event: lease.event,
          deliveryId: lease.deliveryId,
          attempt: lease.attempt,
          checkpoint: lease.checkpoint,
          file: run.file,
        }),
      };
      // The fetch and the checkout can take minutes. A run that lost its lease meanwhile never starts with the file.
      if (run.file !== null && ((await run.heartbeat()) !== "ok" || run.signal.aborted))
        return { _tag: "retry" };
      const outcome = await (options.child ?? spawnEventRun())(folder, start, env, run);
      // The reason goes to History and the Events panel, so a secret that the callback put in it never does.
      return outcome._tag === "term" ? { ...outcome, reason: scrubSecrets(outcome.reason, masks) } : outcome;
    });
  };
}

/**
 * Starts `RECIPE_CHILD` with the machine's Bun or Node in its own process group and serves its IPC: `start` once it is
 * ready, each heartbeat it asks for, and its outcome. An abort kills the group. A child that ends with no valid outcome
 * retries; its output is never read. A machine with no runtime, or a Node known to be too old, ends the delivery (`term`).
 */
export function spawnEventRun(
  spawn: Spawn = spawnGroup,
  runtime: () => RecipeRuntime | null = () => recipeRuntime(process.env),
): ChildRunner {
  const decodeOutcome = Schema.decodeUnknownSync(OutcomeSchema);
  return async (folder, start, env, run) => {
    if (run.signal.aborted) return { _tag: "retry" };
    // Select the executable from the daemon's PATH before the child receives any subscription variables.
    const found = runtime();
    if (found === null) return { _tag: "term", reason: NO_RECIPE_RUNTIME };
    let end: Outcome | null = null;
    let child: ReturnType<Spawn> | null = null;
    const send = (message: ToChild) => child?.send?.(message);
    const onMessage = (raw: unknown) => {
      if (run.signal.aborted || end !== null || typeof raw !== "object" || raw === null) return;
      const message = raw as FromChild;
      switch (message.type) {
        case "ready":
          return send({ type: "start", start: { ...start, runtime: runtimeModule() } });
        case "heartbeat":
          return void ("checkpoint" in message ? run.heartbeat(message.checkpoint) : run.heartbeat()).then(
            (status) => send({ type: "heartbeat", id: message.id, status }),
            (error: unknown) => send({ type: "heartbeat", id: message.id, error: errorText(error) }),
          );
        case "outcome":
          try {
            end = decodeOutcome(message.outcome);
          } catch {
            end = { _tag: "term", reason: "the recipe callback returned no outcome that kitshn knows" };
          }
          return;
        case "failed":
          end = { _tag: "retry" };
          return;
        case "unsupported":
          // The version check got no answer, so another Node here may still fit: the next attempt checks again.
          end = found.unproven ? { _tag: "retry" } : { _tag: "term", reason: NO_RECIPE_RUNTIME };
          return;
      }
    };
    child = spawn(recipeChildArgv(found), { env, cwd: folder, ipc: onMessage });
    const kill = () => child?.kill();
    if (run.signal.aborted) {
      kill();
      await child.exited;
      return { _tag: "retry" };
    }
    run.signal.addEventListener("abort", kill, { once: true });
    try {
      await child.exited;
    } finally {
      run.signal.removeEventListener("abort", kill);
    }
    return run.signal.aborted || end === null ? { _tag: "retry" } : end;
  };
}
