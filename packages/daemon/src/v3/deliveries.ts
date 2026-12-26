// The delivery worker (docs/v3/architecture.md section 1.6, K-2104): on `deliveries.wake` and on each accepted
// connection, the daemon claims deliveries until kitshn has none, and runs up to `MAX_RUNNING` at
// once. A run heartbeats its lease every `KEEPALIVE_MS`. It is killed (its whole process group) and never completes
// when kitshn answers `fenced` or `canceled`, and when `LEASE_MS` passes with no heartbeat that kitshn took: by then
// kitshn may have given the delivery to another machine. A run longer than its `timeoutMs` is killed and retried.
// An event with a file gets a copy of it first (event-file.ts), which goes again before the run ends.
// The daemon does not update itself while a run goes on (`OpenRun`).
// A run whose event type this version does not know goes back at once, as with `NOT_HERE_EXIT`, so another machine gets it.
// Otherwise it ends with `deliveries.complete`; a complete that fails a few times is left, so the lease runs out and
// `onLost` decides on the Worker (K-2105).
import type { EventEnvelope, EventOpInput, EventOpOutput, Printed, RunEnd } from "@kitshn/core";
import { NO_RECIPE_RUNTIME, NOT_HERE_EXIT, isEventType, namesCommit, namesUpload } from "@kitshn/core";
import { KEEPALIVE_MS, LEASE_MS, type JobId } from "@kitshn/core/client";
import { CommitRefused, NoCode } from "./event-checkout.ts";
import type { EventFile, EventFiles } from "./event-file.ts";
import { type MachineOps, OpRefused, isTransient } from "./machine-ops.ts";
import { errorText } from "./run.ts";

type Checkpoint = Exclude<EventOpInput<"deliveries.heartbeat">["checkpoint"], undefined>;
type Claimed = NonNullable<EventOpOutput<"deliveries.claim">["delivery"]>;
/** A run whose event this version knows. No other one reaches a handler. */
export type Lease = Claimed & { readonly event: EventEnvelope };
const isKnown = (claimed: Claimed): claimed is Lease => isEventType(claimed.event.type);
export type Credentials = EventOpOutput<"deliveries.credentials">;
export type HeartbeatStatus = EventOpOutput<"deliveries.heartbeat">["status"];

/** One run of a handler. */
export interface HandlerRun {
  readonly lease: Lease;
  /** Values only in memory: they go into the child environment and never to a log or a file. */
  readonly credentials: Credentials;
  /** The path of the copy of the file that the event is about, or null for an event without one. */
  readonly file: string | null;
  /** Aborts when the lease is lost, fenced or canceled, the run timed out, or the daemon stops: kill the group. */
  readonly signal: AbortSignal;
  /** The command ended. What follows, such as an upload, does not count for `timeoutMs`. */
  commandEnded(): void;
  /** Asks for a token that may write the contents of the repo of this run, for its `files`. */
  releaseToken(): Promise<NonNullable<Credentials["repo"]>>;
  /** Extends the lease now and keeps `checkpoint` when given. Throws when kitshn cannot be reached. */
  heartbeat(checkpoint?: unknown): Promise<HeartbeatStatus>;
  /** Whether the machine still gets the code. kitshn hears it with the next heartbeat, and the commit shows it. */
  gettingCode(is: boolean): void;
  /** What the commit of the event shows of the output. It goes to kitshn with the end of the run. */
  printed(printed: Printed): void;
}

export type DeliveryHandler = (run: HandlerRun) => Promise<RunEnd>;

/** The place of one run in the work that an update of the daemon waits for (`SessionServer.openRun`). */
export interface OpenRun {
  /** The run has its lease. `stop` asks kitshn at once whether it still goes on. */
  started(jobId: JobId | null, stop: () => void): void;
  ended(): void;
}

/** How many deliveries one machine runs at once. */
export const MAX_RUNNING = 2;
const NO_CREDENTIALS: Credentials = { secrets: {}, secretKeys: [], repo: null };
/** The waits between the tries of `deliveries.complete`. */
const COMPLETE_RETRY_MS = [1000, 5000, 15_000] as const;
/** The waits before the next claim after a claim that did not reach kitshn; then the next wake claims. */
const CLAIM_RETRY_MS = [5000, 30_000, 120_000] as const;

export interface DeliveryWorkerOptions {
  readonly ops: MachineOps;
  readonly handlers: { readonly command: DeliveryHandler; readonly recipe: DeliveryHandler };
  /** Downloads the file of an event before its handler starts. */
  readonly files: EventFiles;
  readonly log: (text: string) => void;
  readonly keepaliveMs?: number;
  /** How long a lease holds after the last heartbeat that kitshn took; `LEASE_MS` when missing. */
  readonly leaseMs?: number;
  readonly completeRetryMs?: readonly number[];
  readonly claimRetryMs?: readonly number[];
  /** Whether this machine can run recipe-function deliveries (defaults to true). */
  readonly canRunRecipes?: () => boolean;
  /** Null while the daemon replaces itself: then it claims nothing. Missing: no update waits for a run. */
  readonly openRun?: () => OpenRun | null;
  readonly now?: () => number;
}

/** Why a run stopped before its end: then it never completes, except after a timeout. */
type Stop = "fenced" | "canceled" | "lost" | "timeout";

interface Running {
  readonly controller: AbortController;
  /** One heartbeat now; never throws. */
  readonly beat: () => Promise<void>;
}

const notStarted = (error: unknown): RunEnd => ({
  _tag: "not-started",
  reason: errorText(error).slice(0, 1000),
  ...(error instanceof NoCode && { shown: error.shown }),
});

export class DeliveryWorker {
  readonly #running = new Set<Running>();
  #claiming: Promise<void> | null = null;
  #again = false;
  #stopped = false;
  /** Set on an accept: every running lease heartbeats before the next claim. */
  #beatFirst: Promise<void> | null = null;
  #claimFailures = 0;
  #claimRetry: ReturnType<typeof setTimeout> | undefined;
  /** Settles when every run that started has ended (tests). */
  readonly #runs = new Set<Promise<void>>();

  constructor(private readonly options: DeliveryWorkerOptions) {}

  get #now() {
    return (this.options.now ?? Date.now)();
  }

  /** Claims now, or once more after the claims that run. Never throws. */
  wake() {
    if (this.#stopped) return;
    if (this.#claiming !== null) {
      this.#again = true;
      return;
    }
    this.#claiming = this.#claim();
  }

  /**
   * kitshn accepted a connection: after a cut, every running lease heartbeats first, so a lease that kitshn gave away
   * meanwhile is killed before this machine claims more.
   */
  accepted() {
    if (this.#stopped) return;
    const beats = [...this.#running].map((run) => run.beat());
    this.#beatFirst = Promise.all(beats).then(() => {});
    this.wake();
  }

  /** The daemon stops: every run is killed, and its lease runs out on the Worker. */
  stop() {
    this.#stopped = true;
    clearTimeout(this.#claimRetry);
    for (const run of this.#running) run.controller.abort();
  }

  /** Resolves when no claim and no run is left (tests). */
  async idle(): Promise<void> {
    while (this.#claiming !== null || this.#runs.size > 0) await Promise.all([this.#claiming, ...this.#runs]);
  }

  async #claim(): Promise<void> {
    try {
      do {
        await this.#beatFirst;
        this.#again = false;
        while (!this.#stopped && this.#running.size < MAX_RUNNING) {
          const open = this.options.openRun?.();
          if (open === null) return this.#claimLater("an update of kitshn runs");
          const sentAt = this.#now;
          let lease: Claimed | null;
          try {
            const pinnedRecipes = this.options.canRunRecipes?.() ?? true;
            lease = (await this.options.ops("deliveries.claim", { pinnedRecipes })).delivery;
          } catch (error) {
            open?.ended();
            this.#claimFailed(error);
            return;
          }
          this.#claimFailures = 0;
          if (lease === null) {
            open?.ended();
            break;
          }
          const run = this.#run(lease, sentAt, open);
          this.#runs.add(run);
          void run.finally(() => {
            open?.ended();
            this.#runs.delete(run);
            this.wake();
          });
        }
      } while (this.#again && !this.#stopped);
    } finally {
      this.#claiming = null;
    }
  }

  #claimFailed(error: unknown) {
    const waits = this.options.claimRetryMs ?? CLAIM_RETRY_MS;
    const wait = isTransient(error) ? waits[this.#claimFailures] : undefined;
    this.#claimFailures += 1;
    if (wait === undefined) {
      this.#claimFailures = 0;
      this.options.log(`no delivery claimed, the next wake tries again: ${errorText(error)}`);
      return;
    }
    this.#claimLater(errorText(error), wait);
  }

  #claimLater(why: string, wait: number = CLAIM_RETRY_MS[1]) {
    this.options.log(`no delivery claimed, trying again in ${wait / 1000} s: ${why}`);
    clearTimeout(this.#claimRetry);
    this.#claimRetry = setTimeout(() => this.wake(), wait);
    this.#claimRetry.unref?.();
  }

  async #run(lease: Claimed, claimedAt: number, open?: OpenRun): Promise<void> {
    const { ops, log } = this.options;
    const name = `delivery ${lease.deliveryId} (attempt ${lease.attempt})`;
    const controller = new AbortController();
    const fence = { deliveryId: lease.deliveryId, attempt: lease.attempt };
    const leaseMs = this.options.leaseMs ?? LEASE_MS;
    const state: {
      stopped: Stop | null;
      /** The last checkpoint of the handler, until kitshn keeps it. Each heartbeat carries it until then. */
      checkpoint: { readonly value: Checkpoint } | null;
      printed: Printed | null;
      /** Whether the machine still gets the code, and what kitshn knows of it. */
      code: { readonly getting: boolean; readonly told: boolean };
    } = { stopped: null, checkpoint: null, printed: null, code: { getting: false, told: false } };
    const stop = (why: Stop, text: string) => {
      if (state.stopped !== null) return;
      state.stopped = why;
      log(`${name}: ${text}, so the handler is killed`);
      controller.abort();
    };
    // The lease runs from when kitshn got the request, which is after it went out: a local deadline from the send
    // time plus the server's remaining lease ends the run no later than kitshn's own (even when kitshn skips a write
    // while more than half the lease remains).
    let lost: ReturnType<typeof setTimeout> | undefined;
    const holdUntil = (sentAt: number, remainingMs: number) => {
      clearTimeout(lost);
      lost = setTimeout(
        () => stop("lost", `no heartbeat reached kitshn for ${leaseMs / 1000} s`),
        Math.max(0, sentAt + Math.min(leaseMs, remainingMs) - this.#now),
      );
    };
    holdUntil(claimedAt, leaseMs);
    const heartbeat = async (next?: unknown): Promise<HeartbeatStatus> => {
      if (next !== undefined) state.checkpoint = { value: next as Checkpoint };
      const carried = state.checkpoint;
      const { getting, told } = state.code;
      const sentAt = this.#now;
      let status: HeartbeatStatus;
      let remainingMs: number | undefined;
      try {
        ({ status, remainingMs } = await ops("deliveries.heartbeat", {
          ...fence,
          ...(carried === null ? {} : { checkpoint: carried.value }),
          ...(getting === told ? {} : { gettingCode: getting }),
        }));
      } catch (error) {
        // A checkpoint that kitshn refuses (too large, no JSON) would fail every later heartbeat and lose the lease;
        // one that did not reach kitshn goes with the next heartbeat.
        if (!isTransient(error) && state.checkpoint === carried) state.checkpoint = null;
        throw error;
      }
      if (status === "ok") {
        if (state.checkpoint === carried) state.checkpoint = null;
        state.code = { ...state.code, told: getting };
        if (state.stopped === null) holdUntil(sentAt, remainingMs ?? Math.floor(leaseMs / 2));
      } else stop(status, `kitshn answered ${status}`);
      return status;
    };
    const beat = () =>
      heartbeat().then(
        () => {},
        (error: unknown) => log(`${name}: no heartbeat, the next one tries again: ${errorText(error)}`),
      );
    const running: Running = { controller, beat };
    this.#running.add(running);
    open?.started(
      lease.execution.log === "jobs.output" ? (lease.execution.id as JobId) : null,
      () => void beat(),
    );
    const ticker = setInterval(() => void beat(), this.options.keepaliveMs ?? KEEPALIVE_MS);
    const timeout = setTimeout(
      () => stop("timeout", `it ran longer than ${lease.timeoutMs / 1000} s`),
      lease.timeoutMs,
    );
    let outcome: RunEnd;
    try {
      outcome = await this.#outcome(lease, controller.signal, heartbeat, {
        printed: (printed) => void (state.printed = printed),
        commandEnded: () => clearTimeout(timeout),
        gettingCode: (getting) => {
          if (state.code.getting === getting) return;
          state.code = { ...state.code, getting };
          // The heartbeat right before the start of the command says the other one.
          if (getting) void beat();
        },
      });
    } finally {
      clearInterval(ticker);
      clearTimeout(timeout);
      clearTimeout(lost);
      this.#running.delete(running);
    }
    if (this.#stopped) return;
    if (state.stopped === "canceled") {
      await this.#complete(name, fence);
      return;
    }
    if (state.stopped === "timeout") {
      // A command that ended by itself in time keeps its end, also when the removal of its checkout took too long.
      if (outcome._tag === "not-started")
        outcome = notStarted(
          new NoCode(
            "getting ready took longer than the timeout",
            "Getting the code took longer than the timeout of the run.",
          ),
        );
      else if (outcome._tag !== "exited") outcome = { _tag: "retry" };
      else if (outcome.code === null) outcome = { ...outcome, timedOut: true };
    } else if (state.stopped !== null) return;
    await this.#complete(name, {
      ...fence,
      outcome,
      ...(state.printed === null ? {} : { printed: state.printed }),
      ...(state.checkpoint === null ? {} : { checkpoint: state.checkpoint.value }),
    });
  }

  async #outcome(
    lease: Claimed,
    signal: AbortSignal,
    heartbeat: HandlerRun["heartbeat"],
    tell: Pick<HandlerRun, "printed" | "commandEnded" | "gettingCode">,
  ): Promise<RunEnd> {
    if (!isKnown(lease))
      return {
        _tag: "exited",
        code: NOT_HERE_EXIT,
        signal: null,
        why: `this kitshn is too old for ${lease.event.type}`.slice(0, 300),
      };
    const { handler } = lease;
    if (
      lease.execution?.target !== "machine" ||
      (handler.kind === "recipe" && handler.revision !== lease.execution.revision) ||
      lease.execution.attempt !== lease.attempt ||
      (lease.event.type === "github.pr_synced" &&
        (lease.event.data as { trusted?: unknown } | null)?.trusted !== true)
    )
      return { _tag: "term", reason: "this event or execution cannot run on a machine" };
    const job = handler.kind === "command" || namesCommit(lease.event.type);
    // The next machine gets a build at once, and this one never sees its keys.
    if (job && handler.kind === "recipe" && this.options.canRunRecipes?.() === false)
      return notStarted(NO_RECIPE_RUNTIME);
    let credentials = NO_CREDENTIALS;
    if (lease.credentials)
      try {
        credentials = await this.options.ops("deliveries.credentials", {
          deliveryId: lease.deliveryId,
          attempt: lease.attempt,
        });
      } catch (error) {
        // kitshn refused the secrets or the repo (a Wire went, a card is gone): the same call fails at every attempt.
        if (error instanceof OpRefused && (error.code === "refused" || error.code === "not-found"))
          return { _tag: "term", reason: errorText(error).slice(0, 1000) };
        this.options.log(`delivery ${lease.deliveryId}: no credentials: ${errorText(error)}`);
        return notStarted(error);
      }
    let file: EventFile | null = null;
    try {
      file = await this.#file(lease, signal, heartbeat);
      return await this.options.handlers[job ? "command" : "recipe"]({
        lease,
        credentials,
        file: file?.path ?? null,
        signal,
        heartbeat,
        ...tell,
        releaseToken: async () => {
          const fence = { deliveryId: lease.deliveryId, attempt: lease.attempt };
          const { repo } = await this.options.ops("deliveries.credentials", { ...fence, release: true });
          if (repo === null) throw new Error("kitshn gave no token for the release");
          return repo;
        },
      });
    } catch (error) {
      // A message of our own code (a spawn, git or kitshn call), never output of the handler.
      this.options.log(`delivery ${lease.deliveryId} failed: ${errorText(error)}`);
      return error instanceof CommitRefused ? { _tag: "term", reason: error.message } : notStarted(error);
    } finally {
      // Before the run completes, so that no copy outlives it.
      await file?.release();
    }
  }

  /**
   * The copy of the file of the event. Afterwards kitshn confirms the lease, also when there is no file: a run that was
   * fenced, canceled or dropped meanwhile stops here, and never starts its handler or asks for another attempt.
   */
  async #file(
    lease: Lease,
    signal: AbortSignal,
    heartbeat: HandlerRun["heartbeat"],
  ): Promise<EventFile | null> {
    if (!namesUpload(lease.event.type)) return null;
    let file: EventFile | null = null;
    let failed: unknown;
    try {
      file = await this.options.files.take(lease, signal);
    } catch (error) {
      failed = error;
    }
    try {
      if (signal.aborted) throw new Error("the run stopped during the download");
      const status = await heartbeat();
      if (failed !== undefined) throw failed;
      if (status !== "ok" || signal.aborted) throw new Error("the run stopped before its handler started");
      return file;
    } catch (error) {
      await file?.release();
      throw error;
    }
  }

  async #complete(
    name: string,
    input: EventOpInput<"deliveries.complete"> | EventOpInput<"deliveries.stopped">,
  ) {
    const waits = this.options.completeRetryMs ?? COMPLETE_RETRY_MS;
    for (let tries = 0; ; tries++) {
      try {
        const { status } =
          "outcome" in input
            ? await this.options.ops("deliveries.complete", input)
            : await this.options.ops("deliveries.stopped", input);
        if (status === "fenced")
          this.options.log(`${name}: kitshn answered fenced to its end, so it keeps none`);
        return;
      } catch (error) {
        const wait = waits[tries];
        if (wait === undefined || this.#stopped) {
          this.options.log(
            `${name}: its end did not reach kitshn, so its lease runs out: ${errorText(error)}`,
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }
}
