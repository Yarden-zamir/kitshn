// The `recipe` handler of a delivery: the `async run(event, ctx)` of a `subscribe(...)` in the `kitshn.recipe.ts` of a
// repo card. The daemon keeps a warm bare mirror of the repo at `repos/<repoCardId>.git` in its data folder, and
// fetches only branches and tags into it with the short-lived token of `deliveries.credentials`, which goes to git in
// its environment, never in argv or a file. It picks the commit (`chooseCommit`), checks it out into a new folder,
// runs `event-run <folder>` of this binary in its own process group, and removes the checkout after. A commit that no
// branch or tag of the repo holds, such as the head of a pull request from a fork, never runs. The secrets and the token
// of the delivery show as `[secret]` in what leaves the handler: the `term` reason of the callback and git errors.
import {
  BUILT_IN_EVENTS,
  type EventEnvelope,
  type Outcome,
  OutcomeSchema,
  decodeEventPayload,
  expandSecretVariants,
  scrubSecrets,
  secretValuesOf,
} from "@kitshn/core";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { repoSlug } from "kitshn";
import type { DeliveryHandler, HandlerRun } from "./deliveries.ts";
import { type Spawn, daemonEnv, eventVars, spawnGroup } from "./event-command.ts";
import type { ChildStart, FromChild, ToChild } from "./event-run.ts";
import { type Runner, errorText } from "./run.ts";
import { selfCommand } from "./self.ts";

/** The git of a mirror never reads the user's or the system's config (and so no hooks of them) and never prompts. */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
} as const;
const FETCH_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 60_000;

/** The variables that give git the token as an HTTP header for github.com only. */
export function tokenEnv(token: string): Record<string, string> {
  return {
    ...GIT_ENV,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/** `owner/name` as GitHub spells a repo: the same rule as the `repo` field of the GitHub events. */
const decodeFullName = Schema.decodeUnknownSync(BUILT_IN_EVENTS["github.pushed"].payload.fields.repo);

/** The git calls that `chooseCommit` needs of a mirror. */
export interface MirrorQuery {
  /** The full commit id of `rev`, or null when the mirror holds no such commit. */
  resolve(rev: string): Promise<string | null>;
  /** Whether a branch (`branches`) or a branch or tag (`refs`) of the mirror holds `sha`. */
  holds(sha: string, refs: "branches" | "refs"): Promise<boolean>;
}

export type CommitChoice =
  { readonly kind: "run"; readonly sha: string } | { readonly kind: "term"; readonly reason: string };

/**
 * The commit of a delivery: the `sha` of a push or tag of the handler's own repo, the head of a pull request of it
 * only when a branch of the repo holds it, and else the head of the default branch (`HEAD` of the mirror).
 */
export async function chooseCommit(
  event: Pick<EventEnvelope, "type" | "subject" | "data">,
  repoCardId: string,
  mirror: MirrorQuery,
): Promise<CommitChoice> {
  let wanted: { sha: string; refs: "branches" | "refs" } | null = null;
  if (event.subject === repoCardId)
    try {
      if (event.type === "github.pushed" || event.type === "github.tagged")
        wanted = { sha: decodeEventPayload(event.type, event.data).sha, refs: "refs" };
      else if (event.type === "github.pr_synced")
        wanted = { sha: decodeEventPayload(event.type, event.data).headSha, refs: "branches" };
    } catch (error) {
      return { kind: "term", reason: `the event holds no commit that kitshn can read: ${errorText(error)}` };
    }
  if (wanted === null) {
    const head = await mirror.resolve("HEAD");
    return head === null
      ? { kind: "term", reason: "the repo has no default branch" }
      : { kind: "run", sha: head };
  }
  const sha = await mirror.resolve(wanted.sha);
  if (sha === null || !(await mirror.holds(sha, wanted.refs)))
    return {
      kind: "term",
      reason: `commit ${wanted.sha} is on no ${wanted.refs === "branches" ? "branch" : "branch or tag"} of the repo (a fork?), so it does not run`,
    };
  return { kind: "run", sha };
}

/** Runs the callback in a checkout and resolves with its outcome. */
export type ChildRunner = (
  folder: string,
  start: ChildStart,
  env: Readonly<Record<string, string>>,
  run: Pick<HandlerRun, "signal" | "heartbeat">,
) => Promise<Outcome>;

export interface RecipeHandlerOptions {
  readonly data: string;
  readonly runner: Runner;
  /** The zone of the last `accepted`. */
  readonly zone: () => string | null;
  readonly log: (text: string) => void;
  /** Missing: `event-run` of this binary (`spawnEventRun`). */
  readonly child?: ChildRunner;
  /** The URL of a repo; tests give a local folder. */
  readonly remoteUrl?: (fullName: string) => string;
  /**
   * The environment of the callback before the event and the secrets, with no credential of the daemon. Missing:
   * `recipeChildEnv` of `kitshn/recipe-callback`, as `kitshn deploy` runs a recipe.
   */
  readonly baseEnv?: () => Promise<Record<string, string>>;
}

export function recipeHandler(options: RecipeHandlerOptions): DeliveryHandler {
  const { data, runner, log } = options;
  const remoteUrl = options.remoteUrl ?? ((fullName: string) => `https://github.com/${fullName}.git`);
  // A daemon that stopped during a run left its checkout; the `worktree prune` after the next run of each mirror
  // forgets it there too.
  rmSync(join(data, "event-runs"), { recursive: true, force: true });
  /** One git change of a mirror at a time; two deliveries of one repo would race for its lock files. */
  const locks = new Map<string, Promise<unknown>>();
  const locked = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, next);
    return next;
  };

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
    const mirror = join(data, "repos", `${handler.repo}.git`);
    const git = async (
      args: readonly string[],
      env: Record<string, string> = GIT_ENV,
      timeoutMs = GIT_TIMEOUT_MS,
    ) => runner.run(["git", "--git-dir", mirror, ...args], { env, timeoutMs });
    const ok = async (args: readonly string[], env?: Record<string, string>, timeoutMs?: number) => {
      const ran = await git(args, env, timeoutMs);
      if (ran.code !== 0)
        throw new Error(scrubSecrets(`git ${args[0]} failed: ${ran.stderr.trim().slice(-300)}`, masks));
      return ran.stdout.trim();
    };

    const picked = await locked(handler.repo, async () => {
      if (run.signal.aborted) return { kind: "aborted" as const };
      await fetchMirror(runner, mirror, remoteUrl(fullName), repo.token, ok);
      if (run.signal.aborted) return { kind: "aborted" as const };
      const choice = await chooseCommit(lease.event, handler.repo, {
        async resolve(rev) {
          const ran = await git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
          return ran.code === 0 ? ran.stdout.trim() : null;
        },
        async holds(sha, refs) {
          const scopes = refs === "branches" ? ["refs/heads/"] : ["refs/heads/", "refs/tags/"];
          return (await ok(["for-each-ref", "--count=1", "--contains", sha, ...scopes])) !== "";
        },
      });
      if (choice.kind === "term") return choice;
      if (run.signal.aborted) return { kind: "aborted" as const };
      mkdirSync(join(data, "event-runs"), { recursive: true, mode: 0o700 });
      const folder = mkdtempSync(join(data, "event-runs", "r-"));
      await ok(["worktree", "add", "--detach", "--force", folder, choice.sha]);
      return { kind: "checkout" as const, folder };
    });
    if (picked.kind === "aborted") return { _tag: "retry" };
    if (picked.kind === "term") {
      log(`delivery ${lease.deliveryId}: ${picked.reason}`);
      return { _tag: "term", reason: picked.reason };
    }
    const { folder } = picked;
    try {
      const [owner, name] = fullName.split("/") as [string, string];
      const start: ChildStart = {
        name: handler.export,
        inputs: { zone, zones: [zone], repo: { owner, name, slug: repoSlug(name) } },
        event: lease.event,
        attempt: lease.attempt,
        checkpoint: lease.checkpoint,
      };
      const base =
        options.baseEnv === undefined
          ? (await import("kitshn/recipe-callback")).recipeChildEnv(daemonEnv())
          : await options.baseEnv();
      const env = {
        ...(base as Record<string, string>),
        ...eventVars(credentials.secrets, {
          event: lease.event,
          deliveryId: lease.deliveryId,
          attempt: lease.attempt,
          checkpoint: lease.checkpoint,
        }),
      };
      const outcome = await (options.child ?? spawnEventRun())(folder, start, env, run);
      // The reason goes to History and the Events panel, so a secret that the callback put in it never does.
      return outcome._tag === "term" ? { ...outcome, reason: scrubSecrets(outcome.reason, masks) } : outcome;
    } finally {
      await locked(handler.repo, async () => {
        await git(["worktree", "remove", "--force", folder]);
        rmSync(folder, { recursive: true, force: true });
        await git(["worktree", "prune"]);
      }).catch((error: unknown) => log(`the checkout ${folder} was not removed: ${errorText(error)}`));
    }
  };
}

/**
 * Makes the mirror when it is missing, fetches its branches and tags (pruning the ones that went), and points its
 * `HEAD` at the default branch of the remote.
 */
async function fetchMirror(
  runner: Runner,
  mirror: string,
  url: string,
  token: string,
  ok: (args: readonly string[], env?: Record<string, string>, timeoutMs?: number) => Promise<string>,
) {
  const auth = tokenEnv(token);
  // The mirrors hold private code: only the daemon user reads them, as the data folder.
  mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dirname(mirror), 0o700);
  const init = await runner.run(["git", "init", "--bare", "--quiet", mirror], {
    env: GIT_ENV,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (init.code !== 0) throw new Error(`git init failed: ${init.stderr.trim().slice(-300)}`);
  await ok(
    [
      "fetch",
      "--prune",
      "--quiet",
      "--no-write-fetch-head",
      url,
      "+refs/heads/*:refs/heads/*",
      "+refs/tags/*:refs/tags/*",
    ],
    auth,
    FETCH_TIMEOUT_MS,
  );
  // `ref: refs/heads/<default>\tHEAD` is the first line of a remote with a default branch.
  const first = (await ok(["ls-remote", "--symref", url, "HEAD"], auth)).split("\n")[0] ?? "";
  if (first.startsWith("ref: refs/heads/") && first.endsWith("\tHEAD"))
    await ok(["symbolic-ref", "HEAD", first.slice("ref: ".length, -"\tHEAD".length)]);
}

/**
 * Starts `event-run <folder>` of this binary in its own process group and serves its IPC: `start` once it is ready,
 * each heartbeat it asks for, and its outcome. An abort kills the group. A child that ends with no valid outcome
 * retries; its output is never read.
 */
export function spawnEventRun(spawn: Spawn = spawnGroup): ChildRunner {
  const decodeOutcome = Schema.decodeUnknownSync(OutcomeSchema);
  return async (folder, start, env, run) => {
    if (run.signal.aborted) return { _tag: "retry" };
    let end: Outcome | null = null;
    let child: ReturnType<Spawn> | null = null;
    const send = (message: ToChild) => child?.send?.(message);
    const onMessage = (raw: unknown) => {
      const message = raw as FromChild;
      switch (message.type) {
        case "ready":
          return send({ type: "start", start });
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
      }
    };
    child = spawn([...selfCommand(), "event-run", folder], { env, cwd: folder, ipc: onMessage });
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
    return end ?? { _tag: "retry" };
  };
}
