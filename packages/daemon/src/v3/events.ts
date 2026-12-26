// The local events of this machine (place-events.ts) on their way to kitshn (docs/v3/architecture.md section 1.6).
// Online means that the current connection got an `events` message, so the daemon knows which types some
// subscription takes (`subscribed`):
// - Online, a type in `subscribed` goes out with `events.publish`; any other type costs no call at all (K-2101).
// - An event that is not out `OFFLINE_GRACE_MS` after it fired, while kitshn is unreachable, runs the offline triggers
//   that take it (`triggers.json`), each up to its `maxAttempts`, and each run goes to the outbox (outbox.ts). The
//   event stays (the newest `KEEP_EVENTS`, at most `KEEP_EVENT_MS`) to publish later.
// - On the next `events` message, the outbox goes out first (`deliveries.report`), and only then the kept events, so
//   kitshn's inbox already holds the offline runs and runs only the other subscriptions.
import { BUILT_IN_EVENTS, type EventType, type OfflineTrigger } from "@kitshn/core";
import type { CardId } from "@kitshn/core/client";
import { eventVars, runCommandLine } from "./event-command.ts";
import type { MachineOps } from "./machine-ops.ts";
import { type LocalEvent, type Outbox, flushOutbox } from "./outbox.ts";
import { errorText } from "./run.ts";
import type { Triggers } from "./triggers.ts";

/** An event that kitshn did not take in this time runs its offline triggers. */
export const OFFLINE_GRACE_MS = 30_000;
export const KEEP_EVENTS = 20;
export const KEEP_EVENT_MS = 24 * 60 * 60_000;
/** The wait before the next try of an offline trigger: 2 s, doubling, at most 30 s. */
export const offlineRetryMs = (attempt: number) => Math.min(2000 * 2 ** (attempt - 1), 30_000);

/** The event in the shape of `EventEnvelope`, as a handler reads it from `KITSHN_EVENT_JSON`. */
export const envelopeOf = (event: LocalEvent, source: string) => ({
  id: event.id,
  source,
  type: event.type,
  v: BUILT_IN_EVENTS[event.type].version,
  subject: event.subject,
  time: event.time,
  seq: event.seq,
  causationId: null,
  depth: 0,
  data: event.data,
});

/** Runs one try of an offline trigger; resolves with its exit code. */
export type TriggerRunner = (
  trigger: OfflineTrigger,
  event: LocalEvent,
  attempt: number,
  signal: AbortSignal,
) => Promise<number | null>;

export interface LocalEventsOptions {
  readonly placeId: CardId;
  readonly outbox: Outbox;
  readonly triggers: Triggers;
  readonly ops: MachineOps;
  readonly log: (text: string) => void;
  /** Missing: the command line through the shell (`runCommandLine`), with no secret and no delivery. */
  readonly runTrigger?: TriggerRunner;
  /** What such a command line starts with, besides the event. */
  readonly env?: () => Record<string, string>;
  readonly graceMs?: number;
  readonly retryMs?: (attempt: number) => number;
  readonly now?: () => number;
}

interface Kept {
  readonly event: LocalEvent;
  /** Whether its offline triggers wait, run or ran. A running one is never published: its runs are not out yet. */
  offline: "waiting" | "running" | "ran";
}

export class LocalEvents {
  readonly #source: string;
  /** The types that some subscription takes, from the `events` message of this connection; null while offline. */
  #subscribed: ReadonlySet<EventType> | null = null;
  #kept: Kept[] = [];
  #syncing: Promise<void> | null = null;
  #again = false;
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #runs = new Set<Promise<void>>();
  readonly #stopping = new AbortController();

  constructor(private readonly options: LocalEventsOptions) {
    this.#source = `place:${options.placeId}`;
  }

  get #now() {
    return (this.options.now ?? Date.now)();
  }

  /** One local event fired. */
  emit(event: LocalEvent) {
    if (this.#stopping.signal.aborted) return;
    if (this.#subscribed !== null && !this.#subscribed.has(event.type)) return;
    const kept: Kept = { event, offline: "waiting" };
    this.#kept.push(kept);
    this.#prune();
    if (this.#subscribed !== null) this.#sync();
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#subscribed !== null) this.#sync();
      else this.#track(this.#runOffline(kept));
    }, this.options.graceMs ?? OFFLINE_GRACE_MS);
    timer.unref?.();
    this.#timers.add(timer);
  }

  /** The `events` message of this connection: report the outbox, then publish what is kept. */
  online(subscribed: readonly EventType[]) {
    this.#subscribed = new Set(subscribed);
    this.#sync();
  }

  /** Whether some subscription takes `type` now, from the `events` message of this connection; null while offline. */
  takes(type: EventType): boolean | null {
    return this.#subscribed === null ? null : this.#subscribed.has(type);
  }

  /** The connection closed. */
  offline() {
    this.#subscribed = null;
  }

  stop() {
    this.#stopping.abort();
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }

  /** Resolves when no sync and no offline run is left (tests). */
  async idle(): Promise<void> {
    while (this.#syncing !== null || this.#runs.size > 0) await Promise.all([this.#syncing, ...this.#runs]);
  }

  #track(run: Promise<void>) {
    this.#runs.add(run);
    void run.finally(() => this.#runs.delete(run));
  }

  /** Keeps the newest `KEEP_EVENTS` of the last `KEEP_EVENT_MS`, and every event whose triggers run now. */
  #prune() {
    const oldest = this.#now - KEEP_EVENT_MS;
    const fresh = this.#kept.filter((kept) => kept.offline === "running" || kept.event.time >= oldest);
    const over = fresh.length - KEEP_EVENTS;
    this.#kept =
      over <= 0 ? fresh : fresh.filter((kept, index) => index >= over || kept.offline === "running");
  }

  #sync() {
    if (this.#syncing !== null) {
      this.#again = true;
      return;
    }
    this.#syncing = (async () => {
      try {
        do {
          this.#again = false;
          await this.#syncOnce();
        } while (this.#again && !this.#stopping.signal.aborted);
      } finally {
        this.#syncing = null;
      }
    })();
  }

  async #syncOnce() {
    const { ops, log } = this.options;
    if (this.#subscribed === null) return;
    // The runs go out first: a kept event published before its runs would run those subscriptions a second time.
    if (!(await flushOutbox(this.options.outbox, this.#source, ops, log))) return;
    for (const kept of this.#kept) {
      const subscribed = this.#subscribed;
      if (subscribed === null || this.#stopping.signal.aborted) return;
      if (kept.offline === "running") continue;
      if (subscribed.has(kept.event.type)) {
        const { id, type, subject, seq, data } = kept.event;
        try {
          await ops("events.publish", { id, type, subject: subject as CardId, seq, data });
        } catch (error) {
          log(`${type} ${id} not published, the next connection tries again: ${errorText(error)}`);
          return;
        }
      }
      this.#kept = this.#kept.filter((each) => each !== kept);
    }
  }

  async #runOffline(kept: Kept) {
    if (this.#subscribed !== null || kept.offline !== "waiting" || !this.#kept.includes(kept)) return;
    kept.offline = "running";
    try {
      for (const trigger of this.options.triggers.taking(kept.event)) {
        const run = await this.#runTrigger(trigger, kept.event);
        if (this.#stopping.signal.aborted) return;
        if (run === null) continue;
        this.options.outbox.append(
          {
            source: this.#source,
            run: { subscriptionId: trigger.subscriptionId, event: kept.event, ...run, ranAt: this.#now },
          },
          this.#now,
        );
      }
    } catch (error) {
      this.options.log(`offline runs of ${kept.event.id} not kept: ${errorText(error)}`);
    } finally {
      kept.offline = "ran";
    }
    if (this.#subscribed !== null) this.#sync();
  }

  /**
   * Runs one trigger up to its `maxAttempts`, each for at most its `timeoutMs`, and no try once its `until` passed.
   * Null when no try ran or the daemon stopped in between, so there is nothing to report.
   */
  async #runTrigger(
    trigger: OfflineTrigger,
    event: LocalEvent,
  ): Promise<{ ok: boolean; attempts: number; error?: string } | null> {
    const { log } = this.options;
    const stopping = this.#stopping.signal;
    const runTrigger =
      this.options.runTrigger ??
      ((each, which, attempt, abort) =>
        runCommandLine(
          each.run,
          eventVars(
            {},
            { event: envelopeOf(which, this.#source), deliveryId: "", attempt, checkpoint: null },
          ),
          abort,
          undefined,
          this.options.env,
        ));
    let error = "";
    let attempts = 0;
    while (attempts < trigger.maxAttempts) {
      if (trigger.until !== null && this.#now >= trigger.until) {
        log(`offline trigger ${trigger.subscriptionId} for ${event.id}: its Wire ended, so it runs no more`);
        break;
      }
      attempts += 1;
      const timeout = AbortSignal.timeout(trigger.timeoutMs);
      try {
        const code = await runTrigger(trigger, event, attempts, AbortSignal.any([stopping, timeout]));
        if (stopping.aborted) return null;
        error = timeout.aborted
          ? `timed out after ${trigger.timeoutMs / 1000} s`
          : `exit ${code ?? "by a signal"}`;
        log(`offline trigger ${trigger.subscriptionId} for ${event.id}, attempt ${attempts}: ${error}`);
        if (code === 0 && !timeout.aborted) return { ok: true, attempts };
      } catch (thrown) {
        if (stopping.aborted) return null;
        error = errorText(thrown).slice(0, 1000);
        log(`offline trigger ${trigger.subscriptionId} for ${event.id} did not start: ${error}`);
      }
      if (attempts < trigger.maxAttempts)
        await new Promise((resolve) =>
          setTimeout(resolve, (this.options.retryMs ?? offlineRetryMs)(attempts)),
        );
    }
    return attempts === 0 ? null : { ok: false, attempts, error };
  }
}
