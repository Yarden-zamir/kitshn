// An Active Site goes back to an earlier time: the steps that its own object takes. The kernel owns the order of the
// steps and the way back (`kernel/site-go-back.ts`), because everything in this database, the marker below included,
// is replaced by the restore. Each step answers a repeat, a lost reply and a restart in its middle.
import { MAX_CRONS, nextCronTime, uploadsPrefix, type RowShape } from "@kitshn/core/active-site";
import type { SiteIndex } from "@kitshn/core/active-site";
import type { SiteData } from "../shared/site-data.ts";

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

/** Where a call that comes back with the old data stands outside this database: when it went out, or what is known. */
export type Fate = number | "unsent" | "unsure";

/** What only the data of now knows, read before the data of then replaces it. */
export interface ClosePlan {
  /** The point just before the app closed: the way back. */
  readonly undo: string;
  readonly target: string;
  /** The highest version that a browser can have seen. */
  readonly floor: number;
  readonly fates: Readonly<Record<string, Fate>>;
}

export type GoBackStep =
  | {
      readonly step: "close";
      readonly seq: number;
      /** The chosen time, or the bookmark of an Undo. */
      readonly to: { readonly time: number } | { readonly bookmark: string };
    }
  | { readonly step: "restore"; readonly seq: number; readonly bookmark: string }
  | {
      readonly step: "settle";
      readonly seq: number;
      readonly siteId: string;
      readonly floor: number;
      readonly fates: Readonly<Record<string, Fate>>;
      /** A waiting call made after this time can only have gone out from the data that comes back. null: it may have. */
      readonly unsentAfter: number | null;
      readonly shapes: Record<string, RowShape>;
      readonly indexes: readonly SiteIndex[];
      readonly crons: readonly { readonly name: string; readonly schedule: string }[];
    }
  /** `armed`: a restore was asked for, so it can have happened after all. */
  | { readonly step: "reopen"; readonly seq: number; readonly armed: boolean }
  | { readonly step: "files"; readonly siteId: string };

export interface MissingFiles {
  readonly names: readonly string[];
  readonly count: number;
}

export type GoBackReply =
  | { readonly step: "closed"; readonly plan: ClosePlan }
  | { readonly step: "restored" }
  | { readonly step: "settled"; readonly waiting: number; readonly shapeProblem: string | null }
  /** The app is open with the data that it had. */
  | { readonly step: "reopened" }
  | { readonly step: "files"; readonly missing: MissingFiles }
  /** A definite no: this step did not happen, and nothing waits for the next restart. */
  | { readonly step: "problem"; readonly problem: string };

/** A call that waited in the queue at the chosen time. It goes out only when a person says so. */
export interface WaitingWork {
  readonly id: string;
  /** `call`: a hook call. `schedule`: a hook call that a schedule made. `event`: a new row for the subscribers. */
  readonly kind: "call" | "schedule" | "event";
  /** The hook, or the collection of the new row. */
  readonly name: string;
  readonly since: number;
  readonly targetCard: string | null;
  readonly fate: Fate;
}

/** Every call of a closed app fails with this text, so the Worker can answer it as closed and not as broken. */
export const SITE_CLOSED = "kitshn-site-closed";

const MARKER = "go-back";
/** An attempt of a hook ends after 10 seconds, so closing waits a little longer for the calls that are out. */
const IDLE_MS = 12_000;
/** A restore that did not show after this many restarts never will. */
const MAX_RESTARTS = 5;
const MISSING_NAMES = 20;

const NOT_THAT_TIME = "Cloudflare has no data of this app for that time.";
const NOTHING_SINCE = "The app holds the data of that time already.";
const STALE = "Another change of the time replaced this one.";
const NOT_CLOSED = "The app did not answer.";
const NOT_RESTORED = "Cloudflare did not bring the data of that time back.";

/** In the database on purpose: when it is gone, the restore happened. */
interface Marker {
  readonly seq: number;
  readonly closed: boolean;
  /** Kept for as long as the database lives, also when a later step fails. */
  readonly floor: number;
  readonly plan?: ClosePlan;
  readonly restarts?: number;
  readonly problem?: string;
}

const WAITING_SCHEMA = `CREATE TABLE IF NOT EXISTS site_waiting (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  name        TEXT NOT NULL,
  since       INTEGER NOT NULL,
  target_card TEXT,
  fate        TEXT NOT NULL,
  record      TEXT NOT NULL
)`;
type WaitingRow = {
  id: string;
  kind: WaitingWork["kind"];
  name: string;
  since: number;
  target_card: string | null;
  fate: string;
  record: string;
};
type QueuedCall = {
  id: string;
  site_id: string;
  hook: string;
  attempts: number;
  max_attempts: number;
  hop: number;
  target_card: string | null;
  target_place: string | null;
  payload_json: string;
  envelope: string | null;
  created_by: string | null;
  created_at: number;
};
const QUEUED = "status IN ('queued', 'retrying')";

/** A cron fills the actor of its call. A body in another form shows as an ordinary call. */
function madeBySchedule(payload: string): boolean {
  try {
    return (JSON.parse(payload) as { actor?: { kind?: unknown } } | null)?.actor?.kind === "cron";
  } catch {
    return false;
  }
}

export interface GoBackHost {
  readonly storage: DurableObjectStorage;
  readonly data: SiteData;
  history(): PointInTime;
  /** The calls that are out right now. */
  inflight(): ReadonlySet<string>;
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
  /** One step at a time: a step that a restarted kernel sends again waits for the first one. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(host: GoBackHost) {
    this.#host = host;
    this.#marker = host.storage.kv.get<Marker>(MARKER) ?? { seq: 0, closed: false, floor: 0 };
    host.data.floor = this.#marker.floor;
  }

  get closed(): boolean {
    return this.#closing || this.#marker.closed;
  }

  /** The storage was deleted: a new life of the object starts with no marker. */
  reset(): void {
    this.#marker = { seq: 0, closed: false, floor: 0 };
    this.#closing = false;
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

  #mark(marker: Marker): void {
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
      for (const end = Date.now() + IDLE_MS; this.#host.inflight().size > 0 && Date.now() < end;)
        await new Promise((resolve) => setTimeout(resolve, 50));
      let problem = NOT_THAT_TIME;
      try {
        // Before the marker, so the way back opens an app that is not closed.
        const undo = await history.current();
        const target = "bookmark" in to ? to.bookmark : await history.at(to.time);
        if (target < undo) {
          const plan = { undo, target, floor: this.#topVersion(), fates: this.#fates() };
          this.#mark({ seq, closed: true, floor: marker.floor, plan });
          await storage.sync();
          return { step: "closed", plan };
        }
        problem = NOTHING_SINCE;
      } catch (error) {
        // A database that takes no write is no answer about the time.
        if (this.#marker.closed) throw error;
        console.error("v3 site: no bookmark of that time", error);
      }
      this.#mark({ seq, closed: false, floor: marker.floor, problem });
      await this.#host.wake();
      return { step: "problem", problem };
    } finally {
      this.#closing = false;
    }
  }

  /** Every version in the database, and the floor that its next write starts from. */
  #topVersion(): number {
    const [row] = this.#host.storage.sql
      .exec<{ top: number }>(
        `SELECT MAX(COALESCE((SELECT MAX(version) FROM rows), 0),
                    COALESCE((SELECT MAX(version) FROM kv), 0)) AS top`,
      )
      .toArray();
    return Math.max(row?.top ?? 0, this.#marker.floor);
  }

  /** What became of each call that the data of now knows. */
  #fates(): Record<string, Fate> {
    const { sql } = this.#host.storage;
    const fates: Record<string, Fate> = {};
    if (this.#hasWaiting())
      for (const row of sql.exec<{ id: string; fate: string }>("SELECT id, fate FROM site_waiting"))
        fates[row.id] = JSON.parse(row.fate) as Fate;
    for (const { event } of sql.exec<{ event: string }>("SELECT event FROM site_outbox"))
      fates[(JSON.parse(event) as { id: string }).id] = "unsent";
    const out = this.#host.inflight();
    for (const row of sql.exec<{ id: string; status: string; attempts: number; updated_at: number }>(
      "SELECT id, status, attempts, updated_at FROM hook_deliveries",
    ))
      fates[row.id] =
        row.status === "delivered"
          ? row.updated_at
          : row.attempts > 0 || out.has(row.id)
            ? "unsure"
            : "unsent";
    return fates;
  }

  async #restore({ seq, bookmark }: Extract<GoBackStep, { step: "restore" }>): Promise<GoBackReply> {
    const marker = this.#marker;
    // The kernel asks for this step only after the marker was on disk. When it is gone, the old data is back.
    if (marker.seq < seq) return { step: "restored" };
    // Opened again meanwhile: a late call must not arm a restore of an app that people use.
    if (marker.seq > seq || !marker.closed) return { step: "problem", problem: STALE };
    const restarts = marker.restarts ?? 0;
    if (restarts >= MAX_RESTARTS) return { step: "problem", problem: NOT_RESTORED };
    this.#mark({ ...marker, restarts: restarts + 1 });
    const history = this.#host.history();
    try {
      await history.restoreOnRestart(bookmark);
    } catch (error) {
      console.error("v3 site: the restore was refused", error);
    }
    await this.#host.storage.sync();
    // Also after a refusal: no restore may stay armed for a restart that comes after people use the app again.
    return history.restart();
  }

  async #settle(step: Extract<GoBackStep, { step: "settle" }>): Promise<GoBackReply> {
    const { storage, data } = this.#host;
    const { sql } = storage;
    if (this.#marker.seq > step.seq) return { step: "problem", problem: STALE };
    const now = Date.now();
    if (this.#marker.seq < step.seq || this.#marker.closed) {
      const floor = Math.max(this.#marker.floor, step.floor);
      storage.transactionSync(() => {
        this.#hold(step);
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
        storage.kv.put(MARKER, { seq: step.seq, closed: false, floor } satisfies Marker);
      });
      this.#marker = { seq: step.seq, closed: false, floor };
      data.floor = floor;
    }
    data.syncIndexes(step.indexes);
    // The alarm of the old data, or of the time in between, says nothing about now.
    await storage.deleteAlarm();
    await this.#host.wake();
    await storage.sync();
    return { step: "settled", waiting: this.waiting().length, shapeProblem: data.checkShapes(step.shapes) };
  }

  /** Takes every call out of the queue, so none of them runs by itself. */
  #hold(step: Extract<GoBackStep, { step: "settle" }>): void {
    const { sql } = this.#host.storage;
    sql.exec(WAITING_SCHEMA);
    const fate = (id: string, since: number, attempts = 0): string =>
      JSON.stringify(
        step.fates[id] ??
          (attempts === 0 && step.unsentAfter !== null && since >= step.unsentAfter ? "unsent" : "unsure"),
      );
    // A call that waited then already, from an earlier time change, can have gone out since.
    for (const { id, since } of sql
      .exec<{ id: string; since: number }>("SELECT id, since FROM site_waiting")
      .toArray())
      sql.exec("UPDATE site_waiting SET fate = ? WHERE id = ?", fate(id, since), id);
    const add = (work: Omit<WaitingRow, "fate">, attempts = 0) =>
      sql.exec(
        "INSERT OR REPLACE INTO site_waiting (id, kind, name, since, target_card, fate, record) VALUES (?, ?, ?, ?, ?, ?, ?)",
        work.id,
        work.kind,
        work.name,
        work.since,
        work.target_card,
        fate(work.id, work.since, attempts),
        work.record,
      );
    for (const row of sql.exec<QueuedCall>(`SELECT * FROM hook_deliveries WHERE ${QUEUED}`).toArray())
      add(
        {
          id: row.id,
          kind: madeBySchedule(row.payload_json) ? "schedule" : "call",
          name: row.hook,
          since: row.created_at,
          target_card: row.target_card,
          record: JSON.stringify(row),
        },
        row.attempts,
      );
    sql.exec(`DELETE FROM hook_deliveries WHERE ${QUEUED}`);
    for (const { event } of sql.exec<{ event: string }>("SELECT event FROM site_outbox").toArray()) {
      const { id, time, collection } = JSON.parse(event) as { id: string; time: number; collection: string };
      add({ id, kind: "event", name: collection, since: time, target_card: null, record: event });
    }
    sql.exec("DELETE FROM site_outbox");
  }

  async #reopen({ seq, armed }: Extract<GoBackStep, { step: "reopen" }>): Promise<GoBackReply> {
    const marker = this.#marker;
    // The restore that seemed to fail did happen.
    if (marker.seq < seq && armed) return { step: "restored" };
    if (marker.seq > seq) return { step: "problem", problem: STALE };
    // Written also when nothing closed the app, so a late `close` of this change is refused.
    this.#mark({ seq, closed: false, floor: marker.floor, problem: armed ? NOT_RESTORED : NOT_CLOSED });
    await this.#host.wake();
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

  // ── The work that waited ───────────────────────────────────────────────────

  #hasWaiting(): boolean {
    return (
      this.#host.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'site_waiting'")
        .toArray().length > 0
    );
  }

  waiting(): WaitingWork[] {
    if (!this.#hasWaiting()) return [];
    return this.#host.storage.sql
      .exec<WaitingRow>("SELECT * FROM site_waiting ORDER BY since, id")
      .toArray()
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        name: row.name,
        since: row.since,
        targetCard: row.target_card,
        fate: JSON.parse(row.fate) as Fate,
      }));
  }

  /**
   * A person runs or drops one call. It leaves the list in the same transaction that queues it, so two clicks send it
   * once. A hook call keeps its id, so a target that got it before can tell.
   */
  async decide(id: string, action: "run" | "drop", full: () => boolean): Promise<"done" | "gone" | "full"> {
    if (!this.#hasWaiting()) return "gone";
    const { storage } = this.#host;
    const { sql } = storage;
    const outcome = storage.transactionSync(() => {
      const [row] = sql.exec<WaitingRow>("SELECT * FROM site_waiting WHERE id = ?", id).toArray();
      if (row === undefined) return "gone" as const;
      if (action === "run" && row.kind !== "event" && full()) return "full" as const;
      sql.exec("DELETE FROM site_waiting WHERE id = ?", id);
      if (action === "drop") return "done" as const;
      const now = Date.now();
      if (row.kind === "event") {
        sql.exec("INSERT INTO site_outbox (event, due) VALUES (?, ?)", row.record, now);
        return "done" as const;
      }
      const call = JSON.parse(row.record) as QueuedCall;
      // Its age counts from now, or a call for an offline machine would expire at once.
      sql.exec(
        `INSERT INTO hook_deliveries (id, site_id, hook, status, attempts, max_attempts, next_retry_at, hop, target_card,
           target_place, payload_json, envelope, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        call.id,
        call.site_id,
        call.hook,
        call.max_attempts,
        now,
        call.hop,
        call.target_card,
        call.target_place,
        call.payload_json,
        call.envelope,
        call.created_by,
        now,
        now,
      );
      return "done" as const;
    });
    if (outcome === "done") await this.#host.wake();
    return outcome;
  }
}
