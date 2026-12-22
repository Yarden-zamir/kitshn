// An Active Site goes back to an earlier time: the steps that its own object takes. The kernel owns the order of the
// steps and the way back (`kernel/site-go-back.ts`), because everything in this database, the marker below included,
// is replaced by the restore. Each step answers a repeat, a lost reply and a restart in its middle.
import { MAX_CRONS, nextCronTime, uploadsPrefix, type RowShape } from "@kitshn/core/active-site";
import type { SiteIndex } from "@kitshn/core/active-site";
import type { SiteData } from "../shared/site-data.ts";
import { OUTBOX_SCHEMA } from "./submissions.ts";

/**
 * The history that Cloudflare keeps of a SQLite Durable Object (point-in-time recovery). The local runtime has none, so
 * tests bring their own (`test/point-in-time.ts`).
 */
export interface PointInTime {
  /** The bookmark of now. Bookmarks sort by time as text. */
  current(): Promise<string>;
  /** The bookmark of about this time, which must lie in the last 30 days. */
  at(time: number): Promise<string>;
  /** The next start of the object opens the database as it was at the bookmark. */
  restoreOnRestart(bookmark: string): Promise<void>;
  /** Ends this instance now. Nothing after it runs, and the caller of the object gets an error. */
  restart(): Promise<never>;
}

export const cloudflareHistory = (ctx: DurableObjectState): PointInTime => ({
  current: () => ctx.storage.getCurrentBookmark(),
  at: (time) => ctx.storage.getBookmarkForTime(time),
  restoreOnRestart: async (bookmark) => {
    await ctx.storage.onNextSessionRestoreBookmark(bookmark);
  },
  restart: async () => {
    ctx.abort("The app goes back in time.");
    throw new Error("The object restarts.");
  },
});

/** What waits in the queues of the app, or a part of it. Bounded, so the kernel can keep it. */
export interface Waits {
  /** The IDs of hook calls. */
  readonly calls: readonly string[];
  /** The first new-row events. An event keeps its position for life, but another life of the data can use it again. */
  readonly events: readonly { readonly position: number; readonly id: string }[];
}

/** How a hook call ended, in the columns of the hook log. */
type Ended = {
  readonly status: string;
  readonly confirmed: number;
  readonly attempts: number;
  readonly last_status: number | null;
  readonly last_error: string | null;
  readonly updated_at: number;
};

/** What only the data of now knows of its queues, read before the data of then replaces it. */
export interface Carry {
  readonly waits: Waits;
  readonly ended: Readonly<Record<string, Ended>>;
  /**
   * For an Undo: what the data of the way back must not send by itself. The data of now took it over when it settled, or
   * it was on its way when the app left that data. Null when the app goes back to a time.
   */
  readonly taken: Waits | null;
}

export interface ClosePlan {
  /** The point just before the app closed: the way back. */
  readonly undo: string;
  /** What was on its way at that point. It can arrive, so nothing sends it again. */
  readonly out: Waits;
  readonly target: string;
  readonly carry: Carry;
}

export type GoBackStep =
  | {
      readonly step: "close";
      readonly seq: number;
      /** The chosen time, or the way back that an Undo takes. */
      readonly to: { readonly time: number } | { readonly bookmark: string; readonly out: Waits };
    }
  | { readonly step: "restore"; readonly seq: number; readonly bookmark: string }
  | {
      readonly step: "settle";
      readonly seq: number;
      readonly siteId: string;
      readonly carry: Carry;
      /** The way back of this change. An Undo that uses it knows by this name what the data took over. */
      readonly undo: string;
      readonly shapes: Record<string, RowShape>;
      readonly indexes: readonly SiteIndex[];
      readonly crons: readonly { readonly name: string; readonly schedule: string }[];
    }
  /**
   * `armed`: a restore was asked for, so it can have happened after all. `settled`: the data went through its own
   * change. Other data stays closed, because the kernel goes on with that change.
   */
  | { readonly step: "reopen"; readonly seq: number; readonly armed: boolean; readonly settled: boolean }
  | { readonly step: "files"; readonly siteId: string };

export interface MissingFiles {
  readonly names: readonly string[];
  readonly count: number;
}

export type GoBackReply =
  | { readonly step: "closed"; readonly plan: ClosePlan }
  | { readonly step: "restored" }
  | { readonly step: "settled"; readonly left: number; readonly shapeProblem: string | null }
  /** The app has the data that it had. */
  | { readonly step: "reopened" }
  | { readonly step: "files"; readonly missing: MissingFiles }
  /** A definite no: this step did not happen, and nothing waits for the next restart. */
  | { readonly step: "problem"; readonly problem: string };

const MARKER = "go-back";
/** An attempt of a hook ends after 10 seconds, so closing waits a little longer for the calls that are out. */
const IDLE_MS = 12_000;
/** A restore that did not show after this many restarts never will. */
const MAX_RESTARTS = 5;
const MISSING_NAMES = 20;
/** An event queue has no limit, so only this many events go on. The queue of calls holds no more than this. */
export const MAX_CARRIED = 200;

const NOT_THAT_TIME =
  "Cloudflare did not give the data of that time. Try again, or choose a later time if it stays like this.";
const NOTHING_SINCE = "The app holds the data of that time already.";
const STALE = "Another change of the time replaced this one.";
const NOT_CLOSED = "The app did not answer.";
const MAY_HAVE_GONE = "The app went back to an earlier time. This call may have gone out before.";
const NOT_RESTORED = "Cloudflare did not bring the data of that time back.";

/** In the database on purpose: when it is gone, the restore happened. */
interface Marker {
  readonly seq: number;
  readonly closed: boolean;
  /** What this data took over at its settle step, and the way back that it belongs to. It outlives a failed change. */
  readonly taken?: Waits & { readonly undo: string };
  /** The calls that waited in the data before and are not in this one. */
  readonly left?: number;
  readonly plan?: ClosePlan;
  readonly restarts?: number;
  readonly problem?: string;
}

const QUEUED = "status IN ('queued', 'retrying')";
const NOTHING: Waits = { calls: [], events: [] };
const idOf = (event: string) => (JSON.parse(event) as { id: string }).id;

export interface GoBackHost {
  readonly storage: DurableObjectStorage;
  readonly data: SiteData;
  history(): PointInTime;
  /** What is on its way right now: the IDs of calls, the first event, and the calls of schedules, which have no ID. */
  out(): { readonly calls: ReadonlySet<string>; readonly event: boolean; readonly crons: boolean };
  /** Plans the one alarm again from what the database holds. */
  wake(): Promise<void>;
  /** Where the uploads live, or null without a bucket. */
  readonly bucket: Pick<R2Bucket, "list"> | null;
}

export class GoBack {
  readonly #host: GoBackHost;
  #marker: Marker;
  /** Closing began, and the marker is not written yet. */
  #closing = false;
  /** The kernel knows this data as the data of now. A restart can bring other data, so each start asks again. */
  #confirmed = false;
  /** One step at a time: a step that a restarted kernel sends again waits for the first one. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(host: GoBackHost) {
    this.#host = host;
    this.#marker = host.storage.kv.get<Marker>(MARKER) ?? { seq: 0, closed: false };
  }

  get closed(): boolean {
    return this.#closing || this.#marker.closed;
  }

  /**
   * Whether the data may send its calls and events and run its schedules by itself. Data that was just restored cannot
   * tell that it is old, so the kernel says it: `ask` gets the last change of the time that the data went through.
   */
  async mayAct(ask: (change: number) => Promise<boolean>): Promise<boolean> {
    if (!this.closed && !this.#confirmed && (await ask(this.#marker.seq))) this.#confirmed = true;
    return this.#confirmed && !this.closed;
  }

  /** The storage was deleted: a new life of the object starts with no marker. */
  reset(): void {
    this.#marker = { seq: 0, closed: false };
    this.#closing = false;
    this.#confirmed = false;
  }

  run(step: GoBackStep): Promise<GoBackReply> {
    const next = this.#last.then(() => this.#run(step));
    this.#last = next.catch(() => undefined);
    return next;
  }

  #run(step: GoBackStep): Promise<GoBackReply> {
    switch (step.step) {
      case "close":
        return this.#close(step);
      case "restore":
        return this.#restore(step);
      case "settle":
        return this.#settle(step);
      case "reopen":
        return this.#reopen(step);
      case "files":
        return this.#files(step.siteId);
    }
  }

  #mark(next: Marker): void {
    const { taken } = this.#marker;
    const marker = taken ? { taken, ...next } : next;
    this.#host.storage.kv.put(MARKER, marker);
    this.#marker = marker;
  }

  async #close({ seq, to }: Extract<GoBackStep, { step: "close" }>): Promise<GoBackReply> {
    const marker = this.#marker;
    if (marker.seq === seq && marker.closed && marker.plan) return { step: "closed", plan: marker.plan };
    if (marker.seq >= seq) return { step: "problem", problem: marker.problem ?? STALE };
    const { storage, data } = this.#host;
    const history = this.#host.history();
    this.#closing = true;
    try {
      data.closeAll(1012, "the app goes back in time");
      const busy = () => {
        const { calls, event, crons } = this.#host.out();
        return event || crons || calls.size > 0;
      };
      for (const end = Date.now() + IDLE_MS; busy() && Date.now() < end;)
        await new Promise((resolve) => setTimeout(resolve, 50));
      // Read before the way back, which holds these as waiting even if they arrive a moment later.
      const { calls, event } = this.#host.out();
      const out = { calls: [...calls], events: event ? this.#events(1) : [] };
      // The way back holds every write that a visitor saw as saved. It comes before the marker, so it opens an app
      // that is not closed.
      await storage.sync();
      const undo = await history.current();
      const target = await this.#target(to, undo, history);
      if ("problem" in target) {
        this.#mark({ seq, closed: false, problem: target.problem });
        await this.#host.wake();
        return { step: "problem", problem: target.problem };
      }
      const plan = {
        undo,
        out,
        target: target.bookmark,
        carry: "bookmark" in to ? this.#undoes(to, out) : { ...this.#queues(out), taken: null },
      };
      this.#mark({ seq, closed: true, plan });
      await storage.sync();
      return { step: "closed", plan };
    } finally {
      this.#closing = false;
    }
  }

  /** Only a chosen time can be refused. The bookmark of an Undo is known, so it needs no look at the history. */
  async #target(
    to: Extract<GoBackStep, { step: "close" }>["to"],
    now: string,
    history: PointInTime,
  ): Promise<{ readonly bookmark: string } | { readonly problem: string }> {
    if ("bookmark" in to) return to;
    try {
      const bookmark = await history.at(to.time);
      return bookmark < now ? { bookmark } : { problem: NOTHING_SINCE };
    } catch (error) {
      console.error("v3 site: no bookmark of that time", error);
      return { problem: NOT_THAT_TIME };
    }
  }

  /** Data that did not settle for this way back never opened, so its queues know nothing of what went out since. */
  #undoes({ bookmark, out }: { readonly bookmark: string; readonly out: Waits }, now: Waits): Carry {
    const { taken } = this.#marker;
    if (taken?.undo !== bookmark) return { waits: NOTHING, ended: {}, taken: out };
    return {
      ...this.#queues(now),
      taken: { calls: [...taken.calls, ...out.calls], events: [...taken.events, ...out.events] },
    };
  }

  /** The queues of now, without what is on its way. */
  #queues(out: Waits): Pick<Carry, "waits" | "ended"> {
    const { sql } = this.#host.storage;
    const ended: Record<string, Ended> = {};
    for (const { id, ...end } of sql.exec<Ended & { id: string }>(
      `SELECT id, status, confirmed, attempts, last_status, substr(last_error, 1, 300) AS last_error, updated_at
       FROM hook_deliveries WHERE NOT ${QUEUED} ORDER BY updated_at DESC LIMIT ?`,
      MAX_CARRIED,
    ))
      ended[id] = end;
    return {
      ended,
      waits: {
        calls: this.#queued().filter((id) => !out.calls.includes(id)),
        events: this.#events(MAX_CARRIED).filter(({ id }) => !out.events.some((event) => event.id === id)),
      },
    };
  }

  #events(limit: number): Waits["events"] {
    return this.#host.storage.sql
      .exec<{ position: number; event: string }>(
        "SELECT position, event FROM site_outbox ORDER BY position LIMIT ?",
        limit,
      )
      .toArray()
      .map(({ position, event }) => ({ position, id: idOf(event) }));
  }

  #queued(): string[] {
    return this.#host.storage.sql
      .exec<{ id: string }>(`SELECT id FROM hook_deliveries WHERE ${QUEUED}`)
      .toArray()
      .map(({ id }) => id);
  }

  async #restore({ seq, bookmark }: Extract<GoBackStep, { step: "restore" }>): Promise<GoBackReply> {
    const marker = this.#marker;
    // The kernel asks for this step only after the marker was on disk. When it is gone, the old data is back.
    if (marker.seq < seq) return { step: "restored" };
    // Opened again meanwhile: a late call must not arm a restore of an app that people use.
    if (marker.seq > seq || !marker.closed || !marker.plan) return { step: "problem", problem: STALE };
    const restarts = marker.restarts ?? 0;
    if (restarts >= MAX_RESTARTS) return { step: "problem", problem: NOT_RESTORED };
    this.#mark({ ...marker, restarts: restarts + 1 });
    const history = this.#host.history();
    try {
      await history.restoreOnRestart(bookmark);
    } catch (error) {
      console.error("v3 site: the restore was refused", error);
    }
    try {
      await this.#host.storage.sync();
    } catch (error) {
      console.error("v3 site: the database did not confirm its writes before the restore", error);
    }
    // In every case: no restore may stay armed for a restart that comes after people use the app again.
    return history.restart();
  }

  async #settle(step: Extract<GoBackStep, { step: "settle" }>): Promise<GoBackReply> {
    const { storage, data } = this.#host;
    const { sql } = storage;
    if (this.#marker.seq > step.seq) return { step: "problem", problem: STALE };
    const now = Date.now();
    if (this.#marker.seq < step.seq || this.#marker.closed) {
      let marker = this.#marker;
      storage.transactionSync(() => {
        const taken = this.#settleQueues(step.carry, now);
        // The bytes of a transfer that was under way then can belong to a later upload. Undo needs them, so forget the
        // transfer instead of letting its sweep delete them.
        sql.exec("DELETE FROM site_receipts_uploads WHERE started > 0");
        // An action ID of the later data must read as unknown, never as done and never as new. A new key does that
        // with one write, and the old receipts leave as they expire.
        sql.exec(
          "UPDATE site_receipt_state SET signing_key = ?",
          [...crypto.getRandomValues(new Uint8Array(32))]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join(""),
        );
        // A page of rows that someone holds must not continue in the old data.
        sql.exec("INSERT OR REPLACE INTO site_import_epoch VALUES (1, ?)", crypto.randomUUID());
        // A schedule is a setting: the one of now counts, from now.
        sql.exec("DELETE FROM cron_state");
        for (const cron of step.crons.slice(0, MAX_CRONS))
          sql.exec(
            "INSERT INTO cron_state (name, site_id, schedule, last_run_at, next_run_at) VALUES (?, ?, ?, NULL, ?)",
            cron.name,
            step.siteId,
            cron.schedule,
            nextCronTime(cron.schedule, now),
          );
        data.adoptShapes(step.siteId, step.shapes, now);
        marker = {
          seq: step.seq,
          closed: false,
          taken: { ...taken, undo: step.undo },
          left: step.carry.waits.calls.length - taken.calls.length,
        };
        storage.kv.put(MARKER, marker);
      });
      this.#marker = marker;
    }
    data.syncIndexes(step.indexes);
    this.#confirmed = true;
    // The alarm of the old data, or of the time in between, says nothing about now.
    await storage.deleteAlarm();
    await this.#host.wake();
    await storage.sync();
    return { step: "settled", left: this.#marker.left ?? 0, shapeProblem: data.checkShapes(step.shapes) };
  }

  /**
   * What went out stays out. Back at a time, a call or an event goes on only if it also waits in the data of now. In an
   * Undo the whole queue goes on, without `taken` that waits no more. Returns what both have waiting.
   *
   * The cost does not grow with the queue of events: dropping a table writes no row.
   */
  #settleQueues({ waits, ended, taken }: Carry, now: number): Waits {
    const { sql } = this.#host.storage;
    const queued = this.#queued();
    const waiting = new Set(waits.calls);
    for (const id of queued) {
      if (waiting.has(id) || (taken !== null && !taken.calls.includes(id))) continue;
      const end = ended[id];
      sql.exec(
        `UPDATE hook_deliveries SET status = ?, confirmed = ?, attempts = COALESCE(?, attempts), next_retry_at = NULL,
           last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
        end?.status ?? "failed",
        end?.confirmed ?? 0,
        end?.attempts ?? null,
        end?.last_status ?? null,
        end ? end.last_error : MAY_HAVE_GONE,
        end?.updated_at ?? now,
        id,
      );
    }
    const find = ({ position, id }: Waits["events"][number]) =>
      sql
        .exec<{ position: number; event: string; due: number }>(
          "SELECT * FROM site_outbox WHERE position = ?",
          position,
        )
        .toArray()
        .filter(({ event }) => idOf(event) === id);
    const both = waits.events.flatMap(find);
    if (taken === null) {
      sql.exec("DROP TABLE site_outbox");
      sql.exec(OUTBOX_SCHEMA);
      for (const { position, event, due } of both)
        sql.exec("INSERT INTO site_outbox (position, event, due) VALUES (?, ?, ?)", position, event, due);
    } else {
      const still = new Set(waits.events.map(({ id }) => id));
      for (const { position } of taken.events.filter(({ id }) => !still.has(id)).flatMap(find))
        sql.exec("DELETE FROM site_outbox WHERE position = ?", position);
    }
    return {
      calls: queued.filter((id) => waiting.has(id)),
      events: both.map(({ position, event }) => ({ position, id: idOf(event) })),
    };
  }

  async #reopen({ seq, armed, settled }: Extract<GoBackStep, { step: "reopen" }>): Promise<GoBackReply> {
    const marker = this.#marker;
    // The restore that seemed to fail did happen.
    if (marker.seq < seq && armed) return { step: "restored" };
    // A late call must not close an app that settled meanwhile.
    if (marker.seq > seq || (marker.seq === seq && !marker.closed && !settled))
      return { step: "problem", problem: STALE };
    // Written also when nothing closed the app, so a late `close` or `restore` of this change is refused.
    this.#mark({ seq, closed: !settled, problem: armed ? NOT_RESTORED : NOT_CLOSED });
    this.#confirmed = settled;
    if (settled) await this.#host.wake();
    await this.#host.storage.sync();
    return { step: "reopened" };
  }

  async #files(siteId: string): Promise<GoBackReply> {
    const { storage, bucket } = this.#host;
    const uploads = storage.sql
      .exec<{ r2_key: string; filename: string }>(
        "SELECT r2_key, filename FROM uploads ORDER BY created_at, id",
      )
      .toArray();
    if (uploads.length === 0 || bucket === null) return { step: "files", missing: { names: [], count: 0 } };
    const stored = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix: uploadsPrefix(siteId), ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) stored.add(object.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor !== undefined);
    const gone = uploads.filter((upload) => !stored.has(upload.r2_key));
    return {
      step: "files",
      missing: { names: gone.slice(0, MISSING_NAMES).map((upload) => upload.filename), count: gone.length },
    };
  }
}
