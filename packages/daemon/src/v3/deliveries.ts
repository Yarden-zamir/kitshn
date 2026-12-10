// The delivery worker (docs/v3/architecture.md section 1.6, K-2104): on `deliveries.wake` and on each accepted
// connection to a Worker of 4.3, the daemon claims deliveries until kitshn has none, and runs up to `MAX_RUNNING` at
// once. A run heartbeats its lease every `KEEPALIVE_MS`; `fenced` or `canceled` kills its process group at once and
// the run never completes, because the lease is no longer this machine's. Otherwise it ends with `deliveries.complete`.
// A complete that fails a few times is left: the lease runs out and `onLost` decides on the Worker (K-2105).
import type { EventOpInput, EventOpOutput, Outcome } from "@kitshn/core";
import { KEEPALIVE_MS } from "@kitshn/core/client";
import { type MachineOps, OpRefused } from "./machine-ops.ts";
import { errorText } from "./run.ts";

type Checkpoint = Exclude<EventOpInput<"deliveries.heartbeat">["checkpoint"], undefined>;
export type Lease = NonNullable<EventOpOutput<"deliveries.claim">["delivery"]>;
export type Credentials = EventOpOutput<"deliveries.credentials">;
export type HeartbeatStatus = EventOpOutput<"deliveries.heartbeat">["status"];

/** One run of a handler. */
export interface HandlerRun {
  readonly lease: Lease;
  /** Values only in memory: they go into the child environment and never to a log or a file. */
  readonly credentials: Credentials;
  /** Aborts when kitshn fences or cancels the lease, or the daemon stops: kill the process group. */
  readonly signal: AbortSignal;
  /** Extends the lease now and keeps `checkpoint` when given. Throws when kitshn cannot be reached. */
  heartbeat(checkpoint?: unknown): Promise<HeartbeatStatus>;
}

export type DeliveryHandler = (run: HandlerRun) => Promise<Outcome>;

/** How many deliveries one machine runs at once. */
export const MAX_RUNNING = 2;
const NO_CREDENTIALS: Credentials = { secrets: {}, repo: null };
/** The waits between the tries of `deliveries.complete`. */
const COMPLETE_RETRY_MS = [1000, 5000, 15_000] as const;

export interface DeliveryWorkerOptions {
  readonly ops: MachineOps;
  readonly handlers: { readonly command: DeliveryHandler; readonly recipe: DeliveryHandler };
  readonly log: (text: string) => void;
  readonly keepaliveMs?: number;
  readonly completeRetryMs?: readonly number[];
}

export class DeliveryWorker {
  readonly #running = new Set<AbortController>();
  #claiming: Promise<void> | null = null;
  #again = false;
  #stopped = false;
  /** Settles when every run that started has ended (tests). */
  #runs = new Set<Promise<void>>();

  constructor(private readonly options: DeliveryWorkerOptions) {}

  /** Claims now, or once more after the claims that run. Never throws. */
  wake() {
    if (this.#stopped) return;
    if (this.#claiming !== null) {
      this.#again = true;
      return;
    }
    this.#claiming = this.#claim();
  }

  /** The daemon stops: every run is killed, and its lease runs out on the Worker. */
  stop() {
    this.#stopped = true;
    for (const controller of this.#running) controller.abort();
  }

  /** Resolves when no claim and no run is left (tests). */
  async idle(): Promise<void> {
    while (this.#claiming !== null || this.#runs.size > 0) await Promise.all([this.#claiming, ...this.#runs]);
  }

  async #claim(): Promise<void> {
    try {
      do {
        this.#again = false;
        while (!this.#stopped && this.#running.size < MAX_RUNNING) {
          let lease: Lease | null;
          try {
            lease = (await this.options.ops("deliveries.claim", {})).delivery;
          } catch (error) {
            this.options.log(`no delivery claimed, the next wake tries again: ${errorText(error)}`);
            return;
          }
          if (lease === null) break;
          const run = this.#run(lease);
          this.#runs.add(run);
          void run.finally(() => {
            this.#runs.delete(run);
            this.wake();
          });
        }
      } while (this.#again && !this.#stopped);
    } finally {
      this.#claiming = null;
    }
  }

  async #run(lease: Lease): Promise<void> {
    const { ops, log } = this.options;
    const name = `delivery ${lease.deliveryId} (attempt ${lease.attempt})`;
    const controller = new AbortController();
    this.#running.add(controller);
    const fence = { deliveryId: lease.deliveryId, attempt: lease.attempt };
    const state: {
      /** kitshn took the lease away: the run never completes. */
      stopped: Exclude<HeartbeatStatus, "ok"> | null;
      /** The last checkpoint of the handler, until kitshn keeps it. Each heartbeat carries it once. */
      checkpoint: { readonly value: Checkpoint } | null;
    } = { stopped: null, checkpoint: null };
    const heartbeat = async (next?: unknown): Promise<HeartbeatStatus> => {
      if (next !== undefined) state.checkpoint = { value: next as Checkpoint };
      const carried = state.checkpoint;
      let status: HeartbeatStatus;
      try {
        ({ status } = await ops("deliveries.heartbeat", {
          ...fence,
          ...(carried === null ? {} : { checkpoint: carried.value }),
        }));
      } catch (error) {
        // A checkpoint that kitshn refuses (too large, no JSON) would fail every later heartbeat and lose the lease.
        if (error instanceof OpRefused && state.checkpoint === carried) state.checkpoint = null;
        throw error;
      }
      if (status === "ok" && state.checkpoint === carried) state.checkpoint = null;
      if (status !== "ok" && state.stopped === null) {
        state.stopped = status;
        log(`${name}: kitshn answered ${status}, so the handler is killed`);
        controller.abort();
      }
      return status;
    };
    const timer = setInterval(
      () =>
        void heartbeat().catch((error: unknown) =>
          log(`${name}: no heartbeat, the next one tries again: ${errorText(error)}`),
        ),
      this.options.keepaliveMs ?? KEEPALIVE_MS,
    );
    let outcome: Outcome;
    try {
      outcome = await this.#outcome(lease, controller.signal, heartbeat);
    } finally {
      clearInterval(timer);
      this.#running.delete(controller);
    }
    if (state.stopped !== null || this.#stopped) return;
    await this.#complete(name, {
      ...fence,
      outcome,
      ...(state.checkpoint === null ? {} : { checkpoint: state.checkpoint.value }),
    });
  }

  async #outcome(lease: Lease, signal: AbortSignal, heartbeat: HandlerRun["heartbeat"]): Promise<Outcome> {
    const { handler } = lease;
    if (handler.kind === "op") return { _tag: "term", reason: "a machine runs no op handler" };
    try {
      const credentials = lease.credentials
        ? await this.options.ops("deliveries.credentials", {
            deliveryId: lease.deliveryId,
            attempt: lease.attempt,
          })
        : NO_CREDENTIALS;
      return await this.options.handlers[handler.kind]({ lease, credentials, signal, heartbeat });
    } catch (error) {
      // A message of our own code (a spawn, git or kitshn call), never output of the handler.
      this.options.log(`delivery ${lease.deliveryId} failed: ${errorText(error)}`);
      return { _tag: "retry" };
    }
  }

  async #complete(name: string, input: EventOpInput<"deliveries.complete">) {
    const waits = this.options.completeRetryMs ?? COMPLETE_RETRY_MS;
    for (let tries = 0; ; tries++) {
      try {
        const { status } = await this.options.ops("deliveries.complete", input);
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
