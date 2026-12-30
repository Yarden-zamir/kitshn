// The data of one Active Site: KV keys, collection rows, named queries, upload records and the live events, over one
// SQLite database. The Cloudflare backend (`site/do.ts`, a `SiteDO` per card) and the machine backend (the daemon's
// `site` plugin, `bun:sqlite`) run this same code on their own SQLite, so both answer every call the same way. The
// caller has checked access already: this module trusts every call it gets. It needs no Worker runtime.
import {
  MAX_EXPORT_BYTES,
  MAX_KEYS_PER_SCOPE,
  MAX_QUERY_ROWS,
  MAX_ROWS_PER_COLLECTION,
  MAX_VALUE_BYTES,
  MAX_VALUE_DEPTH,
  PatchDepthError,
  compileQuery,
  depthProblem,
  encodeValue,
  importProblem,
  meets,
  mergePatch,
  nestsDeeper,
  personalScope,
  receives,
  rowData,
  rowShapeProblem,
  uploadKeyName,
  type RowShape,
  type ShapeChange,
  ruleAllows,
  viewOf,
  type ActiveSiteBackend,
  type Json,
  type JobCause,
  type KvEntry,
  type KvWrite,
  type KvWriteResult,
  type HookMessage,
  type LiveMessage,
  type LiveViewer,
  type QueryResult,
  type RowListQuery,
  type RowPage,
  type RowRule,
  type RowWrite,
  type ReceiptScope,
  type RowWriteResult,
  type RuleCaller,
  type SiteImport,
  type SiteRow,
  type SiteSnapshot,
  type SiteUpload,
  type SiteIndex,
  type SiteRequest,
  type UploadCommit,
  type UploadStage,
  type SnapshotKv,
  type SqlParam,
  type UploadDeleteResult,
} from "@kitshn/core/active-site";
import { compoundFilter, syncIndexes } from "./site-indexes.ts";
import { fieldSql, rowPagination } from "./site-pagination.ts";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { VISITOR_ID, canonicalJson } from "@kitshn/core/client";
import { utcDay } from "@kitshn/core/usage";
import { RECEIPT_SCHEMAS, actorKey, issueRequest, checkRequest, commitRequest } from "./site-receipts.ts";

export const KV_SCHEMA = `CREATE TABLE IF NOT EXISTS kv (
  scope      TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  revision   TEXT,
  PRIMARY KEY (scope, key)
)`;

/**
 * The queued calls of `queue` hooks. The table is capped (`MAX_PENDING`, `KEEP_FINISHED` in `site/do.ts`), so a scan
 * stays small and no index is needed.
 */
export const HOOK_SCHEMA = `CREATE TABLE IF NOT EXISTS hook_deliveries (
  id            TEXT PRIMARY KEY,
  site_id       TEXT NOT NULL,
  hook          TEXT NOT NULL,
  status        TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL,
  next_retry_at INTEGER,
  hop           INTEGER NOT NULL DEFAULT 0,
  target_card   TEXT,
  target_place  TEXT,
  payload_json  TEXT NOT NULL,
  envelope      TEXT,
  last_status   INTEGER,
  last_error    TEXT,
  created_by    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
)`;

/** Collection rows. A row's data is a JSON object; `created_by` is the principal that made it, server-stamped. */
export const ROWS_SCHEMA = `CREATE TABLE IF NOT EXISTS rows (
  collection TEXT NOT NULL,
  id         TEXT NOT NULL,
  data_json  TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision   TEXT,
  PRIMARY KEY (collection, id)
)`;
const ROWS_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_rows_col_created ON rows (collection, created_at DESC, id DESC)";

/** The uploads of the site; the bytes live in the upload bucket (R2, or a folder on a machine). */
export const UPLOADS_SCHEMA = `CREATE TABLE IF NOT EXISTS uploads (
  id           TEXT PRIMARY KEY,
  r2_key       TEXT NOT NULL,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  created_by   TEXT,
  created_at   INTEGER NOT NULL
)`;

// A collection slug is never empty. Reserve the empty scope for the site's upload quota.
// Only initialized scopes have a row. Triggers also cover a rollback to an older writer.
const USAGE_SCHEMAS = [
  `CREATE TABLE IF NOT EXISTS site_usage (
    scope TEXT PRIMARY KEY,
    items INTEGER NOT NULL CHECK(items >= 0),
    bytes INTEGER NOT NULL CHECK(bytes >= 0)
  ) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS site_row_added AFTER INSERT ON rows BEGIN
    UPDATE site_usage SET items = items + 1 WHERE scope = NEW.collection;
  END`,
  `CREATE TRIGGER IF NOT EXISTS site_row_removed AFTER DELETE ON rows BEGIN
    UPDATE site_usage SET items = items - 1 WHERE scope = OLD.collection;
  END`,
  `CREATE TRIGGER IF NOT EXISTS site_upload_added AFTER INSERT ON uploads BEGIN
    UPDATE site_usage SET items = items + 1, bytes = bytes + NEW.size_bytes WHERE scope = '';
  END`,
  `CREATE TRIGGER IF NOT EXISTS site_upload_removed AFTER DELETE ON uploads BEGIN
    UPDATE site_usage SET items = items - 1, bytes = bytes - OLD.size_bytes WHERE scope = '';
  END`,
];

/** The tables and triggers of every Active Site database, in order. */
export const DATA_SCHEMAS = [
  KV_SCHEMA,
  HOOK_SCHEMA,
  ROWS_SCHEMA,
  ROWS_INDEX,
  UPLOADS_SCHEMA,
  ...USAGE_SCHEMAS,
  "CREATE TABLE IF NOT EXISTS site_shapes (id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL)",
  ...RECEIPT_SCHEMAS,
  // Keep staging private even during rollback: older SQL guards already exclude site_receipts*.
  // `started` is 0 once an attempt is fenced: its object may exist until a bucket delete confirms it gone.
  // `actor` is the keyed visitor of a staged attempt, and null for a file removal. See `#open` for older tables.
  "CREATE TABLE IF NOT EXISTS site_receipts_uploads (object TEXT PRIMARY KEY, bytes INTEGER NOT NULL, started INTEGER NOT NULL, request TEXT, actor TEXT) WITHOUT ROWID",
  // An older daemon can open this database. Its unguarded DELETE must fail before it drops bytes.
  `CREATE TRIGGER IF NOT EXISTS site_upload_referenced BEFORE DELETE ON uploads
    WHEN NOT EXISTS (SELECT 1 FROM site_receipts_uploads WHERE object=OLD.r2_key AND started=0)
      AND EXISTS (SELECT 1 FROM rows WHERE id=OLD.id OR instr(data_json,OLD.id)>0)
    BEGIN SELECT RAISE(ABORT,'A row still references this upload'); END`,
  // `access/signed-in`: the one day counter. It must outlive the object, unlike the rate windows. The name keeps it from
  // the SQL of a named query, as the staging table. `people` (see `#open`) holds the writes of each caller in the same
  // row, so the share of a person costs no row of its own. Whoever did not sign in stands there as `dayName`.
  "CREATE TABLE IF NOT EXISTS site_receipts_signed_in (id INTEGER PRIMARY KEY CHECK(id = 1), day TEXT NOT NULL, writes INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS site_import_epoch (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL)",
  // The values that `flatten` looks for. Any other value has no entry, so a write costs nothing more.
  "CREATE INDEX IF NOT EXISTS site_deep_rows ON rows (id) WHERE NOT json_valid(data_json)",
  "CREATE INDEX IF NOT EXISTS site_deep_kv ON kv (key) WHERE NOT json_valid(value_json)",
] as const;

/** So many values one run of `flatten` changes. */
const FLATTEN_PART = 250;

/**
 * The JSON text of a value, with each part that stands below `MAX_VALUE_DEPTH` as the text of its JSON. Nothing else of
 * the value changes, also where the text of the whole gets larger than a value may be.
 */
function flatJson(value: Json): string {
  const flat = (cut?: number) => {
    const part = (each: Json, left: number): Json => {
      if (typeof each !== "object" || each === null) return each;
      if (left === 0) return JSON.stringify(each).slice(0, cut);
      return Array.isArray(each)
        ? each.map((one: Json) => part(one, left - 1))
        : Object.fromEntries(Object.entries(each).map(([name, one]) => [name, part(one as Json, left - 1)]));
    };
    return JSON.stringify(part(value, MAX_VALUE_DEPTH));
  };
  const fits = (json: string) => UTF8.encode(json).byteLength <= MAX_VALUE_BYTES;
  const whole = flat();
  if (fits(whole)) return whole;
  const short = flat(1000);
  return fits(short) ? short : whole;
}

const MAX_PENDING_UPLOADS = 32;
/**
 * Staged transfers use at most 24 of the 32 slots, so 8 always remain for the file removals of owners and authors.
 * One visitor stages at most 4 at a time: a page can still send a few files in parallel, and it takes six visitors
 * to fill the staging slots.
 */
const MAX_STAGED_UPLOADS = 24;
/** So many of them for the files of operations, so that visitors always have places left. */
export const MAX_STAGED_FILES = 12;
const MAX_STAGED_PER_VISITOR = 4;
/** Per-page / per-query serialized byte budget to stay well below RPC and isolate memory limits. */
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** How far ahead of the clock a burst of new rows may date itself (`#createdAt`). */
const MAX_CREATED_AHEAD_MS = 1000;
/**
 * The visitors of one day that a Site counts one by one. Each counted write reads and writes their row again, which this
 * keeps below 300 KB (`v3-visitor-limits.test.ts`), whatever `perDay` is.
 */
export const MAX_DAY_VISITORS = 5_000;
/**
 * The name of a visitor in the counter of a day. The ID of a login names nobody already. An address becomes a hash, and
 * the next day has another secret, so nobody can follow it from day to day.
 */
const dayName = (visitor: string, secret: string) =>
  VISITOR_ID.test(visitor)
    ? visitor
    : `ip-${createHmac("sha256", secret).update(visitor).digest("base64url").slice(0, 16)}`;

/** The in-memory rate windows of one site; past this, expired windows go, then the oldest. */
const MAX_RATE_WINDOWS = 10_000;
/** Abuse caps of the live sockets of one site: in all, per principal, and anonymous. */
const MAX_SOCKETS = 200;
const MAX_TABLE_SIZE = 24;
const MAX_SOCKETS_PER_PRINCIPAL = 10;
const MAX_ANONYMOUS_SOCKETS = 100;
const UTF8 = new TextEncoder();

/** A value that SQLite hands back. A blob is an `ArrayBuffer` in a Durable Object and a `Uint8Array` in Bun. */
export type SqlValue = string | number | null | ArrayBuffer | Uint8Array;
type Row = Record<string, SqlValue>;

/** The SQLite of one site. Each backend adapts its own: Durable Object storage, or `bun:sqlite`. */
export interface SiteSql {
  /** Runs one statement now and returns its rows. */
  all<T extends Row>(text: string, ...params: (string | number | null)[]): T[];
  /**
   * Runs one read and yields its rows one at a time. Read it to its end, and put a `LIMIT` into its text instead of a
   * `break` into the loop: at Cloudflare a statement that stops half way stays open, and then SQLite drops no index.
   * Only `runQuery` stops, because the text there is the one of an app.
   */
  iterate(text: string, ...params: (string | number | null)[]): Iterable<Row>;
  /** Runs `body` in one transaction; a throw rolls it back and goes on to the caller. */
  transaction(body: () => void): void;
}

/** One open live socket of the site and the viewer that the router proved when it opened. */
export interface LiveSocket {
  readonly viewer: LiveViewer;
  /** Hibernating sockets must persist changed viewer state before broadcasting it. */
  saveViewer?(viewer: LiveViewer): void;
  send(text: string): void;
  close(code: number, reason: string): void;
}

const revision = () => "r" + crypto.randomUUID().replaceAll("-", "");
// Existing records get a stable pre-upgrade token without rewriting the table.
const storedRevision = (token: string | null, ...fields: (string | number)[]) =>
  token?.startsWith("r")
    ? token
    : "r" +
      createHash("sha256")
        .update(JSON.stringify([token, ...fields]))
        .digest("hex")
        .slice(0, 32);

type RowRecord = {
  revision: string | null;
  collection: string;
  id: string;
  data_json: string;
  version: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

const rowOf = (record: RowRecord): SiteRow => ({
  revision: storedRevision(
    record.revision,
    "row",
    record.collection,
    record.id,
    record.version,
    record.updated_at,
  ),
  collection: record.collection,
  id: record.id,
  data: JSON.parse(record.data_json) as SiteRow["data"],
  version: record.version,
  createdBy: record.created_by,
  createdAt: record.created_at,
  updatedAt: record.updated_at,
});

type UploadRecord = {
  id: string;
  r2_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  created_by: string | null;
  created_at: number;
};

const uploadOf = (record: UploadRecord): SiteUpload => ({
  id: record.id,
  r2Key: record.r2_key,
  filename: record.filename,
  contentType: record.content_type,
  sizeBytes: record.size_bytes,
  createdBy: record.created_by,
  createdAt: record.created_at,
});

type KvRow = {
  revision: string | null;
  value_json: string;
  version: number;
  updated_at: number;
  updated_by: string | null;
};

function fieldIndex(field: string) {
  return "idx_rows_" + [...field].map((char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

const bindable = (value: SqlParam): string | number | null =>
  typeof value === "boolean" ? (value ? 1 : 0) : value;

/** Thrown inside a query transaction so that it always rolls back. */
const ROLLBACK = Symbol("rollback");

/** Sends one event; a socket that closed meanwhile misses it, and its client reads fresh values when it connects. */
function send(socket: LiveSocket, text: string, table?: string): void {
  if (socket.viewer.player?.table !== table) return;
  try {
    socket.send(text);
  } catch {
    // Already closed.
  }
}

export interface SiteVisitor {
  readonly id: string;
  readonly rows: number;
  readonly files: number;
  /** The writes that count for the day (UTC). */
  readonly today: number;
}
export interface SiteVisitors {
  readonly visitors: readonly SiteVisitor[];
  readonly blocked: readonly SiteVisitor[];
  /** There are more than `visitors` holds. */
  readonly more: boolean;
  /** The writes of this UTC day by all of them, also by people without a login. */
  readonly today: number;
}

export class SiteData {
  /** Calls of a rate-limited route per visitor key; memory only, so a limit costs no write. */
  readonly #windows = new Map<string, { start: number; ms: number; count: number }>();
  /** The fields whose expression index this instance made already, so a read costs no `CREATE INDEX`. */
  readonly #indexed = new Set<string>();
  /** The last attachment answer of each polled upload, keyed by the connection's change count. */
  readonly #attachments = new Map<string, { changes: number; answer: "attached" | "unattached" }>();
  #policy: ShapeChange | null = null;
  #deep = true;

  readonly sql: SiteSql;
  /** Open live sockets at the time of each event. */
  private readonly sockets: (table?: string) => readonly LiveSocket[];

  constructor(sql: SiteSql, sockets: (table?: string) => readonly LiveSocket[]) {
    this.sql = sql;
    this.sockets = sockets;
    this.#open();
    const stored = sql.all<{ policy: string }>("SELECT policy FROM site_shapes WHERE id=1")[0];
    if (stored) this.#policy = JSON.parse(stored.policy);
  }

  /** Forgets the memory of the instance, after its tables were dropped. */
  reset(): void {
    this.#windows.clear();
    this.#indexed.clear();
    this.#attachments.clear();
    this.#policy = null;
    this.#open();
  }

  #open() {
    for (const schema of DATA_SCHEMAS) this.sql.all(schema);
    // An earlier build of recoverable uploads made the staging table without these columns.
    const staging = this.sql.all("PRAGMA table_info(site_receipts_uploads)").map((field) => field["name"]);
    for (const column of ["request", "actor"])
      if (!staging.includes(column))
        this.sql.all(`ALTER TABLE site_receipts_uploads ADD COLUMN ${column} TEXT`);
    if (
      !this.sql.all("PRAGMA table_info(site_receipts_signed_in)").some((field) => field["name"] === "people")
    )
      this.sql.all("ALTER TABLE site_receipts_signed_in ADD COLUMN people TEXT NOT NULL DEFAULT '{}'");
    if (
      !this.sql.all("PRAGMA table_info(site_receipts_signed_in)").some((field) => field["name"] === "secret")
    )
      this.sql.all("ALTER TABLE site_receipts_signed_in ADD COLUMN secret TEXT");
    // K-414: a call queued before the body kind was kept has none, so it is sent as `raw`.
    if (!this.sql.all("PRAGMA table_info(hook_deliveries)").some((field) => field["name"] === "envelope"))
      this.sql.all("ALTER TABLE hook_deliveries ADD COLUMN envelope TEXT");
    for (const table of ["kv", "rows"]) {
      if (!this.sql.all("PRAGMA table_info(" + table + ")").some((field) => field["name"] === "revision"))
        // A table-specific seed distinguishes existing copies without a full rewrite.
        this.sql.all(`ALTER TABLE ${table} ADD COLUMN revision TEXT DEFAULT 'legacy-${crypto.randomUUID()}'`);
      // A rolled-back writer omits revision. Refresh it on insert or update in the same transaction.
      for (const [event, condition] of [
        ["INSERT", "NEW.revision IS NULL OR NEW.revision LIKE 'legacy-%'"],
        ["UPDATE OF version", "NEW.revision IS OLD.revision"],
      ] as const)
        this.sql.all(
          `CREATE TRIGGER IF NOT EXISTS site_${table}_revision_${event.split(" ")[0]} AFTER ${event} ON ${table} WHEN ${condition} BEGIN UPDATE ${table} SET revision='r'||lower(hex(randomblob(16))) WHERE rowid=NEW.rowid; END`,
        );
    }
  }

  /**
   * Values from before `MAX_VALUE_DEPTH`: the deep part of one becomes text, and its owner reads or deletes it as any
   * other. It takes `FLATTEN_PART` of them at a time, so a start ends however many there are. Whether more are left.
   */
  flatten(): boolean {
    let found = 0;
    let done = 0;
    this.sql.transaction(() => {
      for (const [table, column] of [
        ["rows", "data_json"],
        ["kv", "value_json"],
      ] as const) {
        // The numbers first, in one read: each changed value leaves this index.
        const deep = this.sql.all<{ at: number }>(
          `SELECT rowid AS at FROM ${table} INDEXED BY site_deep_${table} WHERE NOT json_valid(${column}) LIMIT ?`,
          FLATTEN_PART - found,
        );
        found += deep.length;
        for (const { at } of deep)
          try {
            this.#flattenOne(table, column, at);
            done++;
          } catch (error) {
            // The Site opens anyway.
            console.error(`v3 site: a value of ${table} stays as it was`, error);
          }
      }
    });
    // Without progress another part would only fail again. The next start tries once more.
    return (this.#deep = found === FLATTEN_PART && done > 0);
  }
  /** Whether `flatten` has more to do, or did not run yet. The owner of the database starts it. */
  get deep(): boolean {
    return this.#deep;
  }
  #flattenOne(table: string, column: string, at: number) {
    const [found] = this.sql.all<{ json: string }>(
      `SELECT ${column} AS json FROM ${table} WHERE rowid=?`,
      at,
    );
    const json = flatJson(JSON.parse(found!.json) as Json);
    const save = () =>
      this.sql.all(`UPDATE ${table} SET ${column}=?, version=version+1 WHERE rowid=?`, json, at);
    try {
      save();
    } catch {
      this.#dropFieldIndexes();
      save();
    }
  }

  /** An index is made again at its next use, and a compound one at the next configuration. */
  #dropFieldIndexes() {
    this.#indexed.clear();
    for (const { name } of this.sql.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='rows'
        AND (name GLOB 'site_compound_*' OR (name GLOB 'idx_rows_*' AND name<>'idx_rows_col_created'))`,
    ))
      this.sql.all("DROP INDEX " + name);
  }

  // ── KV ────────────────────────────────────────────────────────────────────

  read(scope: string, key: string): KvEntry | null {
    const [row] = this.sql.all<KvRow>(
      "SELECT value_json, version, revision, updated_at, updated_by FROM kv WHERE scope = ? AND key = ?",
      scope,
      key,
    );
    if (row === undefined) return null;
    return {
      revision: storedRevision(row.revision, "kv", scope, key, row.version, row.updated_at),
      value: JSON.parse(row.value_json) as Json,
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    };
  }

  /** One change, read and written with no await between, so two writers never interleave. */
  write(write: KvWrite): KvWriteResult {
    const { scope, key, change, ifMatch, by } = write;
    const current = this.read(scope, key);
    if (!meets(current, ifMatch)) return { ok: false, reason: "conflict", current: viewOf(current) };
    const now = Date.now();
    if (change.kind === "delete") {
      if (current === null) return { ok: false, reason: "missing" };
      this.sql.all("DELETE FROM kv WHERE scope = ? AND key = ?", scope, key);
      this.broadcast({ type: "kv", scope, key, value: null, version: 0, updatedAt: now, updatedBy: by });
      return { ok: true, entry: null };
    }
    if (current === null) {
      const [row] = this.sql.all<{ count: number }>(
        "SELECT COUNT(*) AS count FROM kv WHERE scope = ?",
        scope,
      );
      if ((row?.count ?? 0) >= MAX_KEYS_PER_SCOPE)
        return {
          ok: false,
          reason: "too-large",
          message: `This scope already holds the maximum of ${MAX_KEYS_PER_SCOPE} keys.`,
        };
    }
    if (change.kind === "patch" && nestsDeeper(change.patch, MAX_VALUE_DEPTH))
      return { ok: false, reason: "invalid", message: depthProblem() };
    let value: Json;
    try {
      value = change.kind === "put" ? change.value : mergePatch(current?.value, change.patch);
    } catch (error) {
      if (error instanceof PatchDepthError) return { ok: false, reason: "invalid", message: error.message };
      throw error;
    }
    // What a patch brings keeps its level, so a deeper part was there before and stays.
    const encoded = encodeValue(value, change.kind === "patch" ? Infinity : undefined);
    if ("problem" in encoded) return { ok: false, reason: encoded.reason, message: encoded.problem };
    const entry = {
      revision: revision(),
      value,
      version: (current?.version ?? 0) + 1,
      updatedAt: now,
      updatedBy: by,
    };
    this.sql.all(
      `INSERT INTO kv (scope, key, value_json, version, updated_at, updated_by, revision) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, key) DO UPDATE SET revision = excluded.revision, value_json = excluded.value_json, version = excluded.version,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      scope,
      key,
      encoded.json,
      entry.version,
      now,
      by,
      entry.revision,
    );
    this.broadcast({ type: "kv", scope, key, ...entry });
    return { ok: true, entry };
  }

  // ── Collections ────────────────────────────────────────────────────────────

  /** An existing database pays for one scan on first use. Seeding and counting are one statement. */
  #usage(scope: string) {
    type Usage = { items: number; bytes: number };
    const [known] = this.sql.all<Usage>("SELECT items, bytes FROM site_usage WHERE scope = ?", scope);
    if (known) return known;
    const [initial] =
      scope === ""
        ? this.sql.all<Usage>(
            `INSERT INTO site_usage SELECT '', COUNT(*), COALESCE(SUM(size_bytes), 0) FROM uploads
           RETURNING items, bytes`,
          )
        : this.sql.all<Usage>(
            `INSERT INTO site_usage SELECT ?, COUNT(*), 0 FROM rows WHERE collection = ?
           RETURNING items, bytes`,
            scope,
            scope,
          );
    if (!initial) throw new Error("Could not initialize Site usage.");
    return initial;
  }

  /**
   * One expression index per declared field, shared by every collection (`collection` leads it). Known limit: an index
   * that a config no longer declares stays until the site is purged; revisit if index storage matters.
   */
  #ensureIndexes(fields: readonly string[], required?: string): void {
    for (const field of fields) {
      // A surrounding write can roll back DDL without rolling back the in-memory cache.
      if (field !== required && this.#indexed.has(field)) continue;
      this.sql.all(
        `CREATE INDEX IF NOT EXISTS ${fieldIndex(field)} ON rows (collection, ${fieldSql(field)}, id)`,
      );
      this.#indexed.add(field);
    }
  }

  syncIndexes(indexes: readonly SiteIndex[]) {
    try {
      syncIndexes(this.sql, indexes);
      return true;
    } catch {
      // The committed policy is authoritative even on a storage-limited target.
      return false;
    }
  }

  /** Pin both policies until the authority confirms which one survived the switch. */
  prepareShapes(change: ShapeChange): string | null {
    // The deadline and the start of the next validation share the kernel clock.
    const observed = change.startedAt;
    const prior = this.#policy;
    if (
      prior?.deadline &&
      prior.deadline > observed &&
      canonicalJson(prior.after) !== canonicalJson(change.before) &&
      canonicalJson(prior.after) !== canonicalJson(change.after)
    )
      return "Another row policy change is in progress.";
    const changed = Object.fromEntries(
      Object.entries(change.after).filter(
        ([name, shape]) =>
          !Object.hasOwn(change.before, name) || canonicalJson(shape) !== canonicalJson(change.before[name]),
      ),
    );
    const problem = this.checkShapes(changed);
    if (problem) return problem;
    if (change.deadline <= observed) return "Row policy validation expired. Retry the change.";
    this.#savePolicy(change);
    return null;
  }

  #savePolicy(policy: ShapeChange) {
    this.sql.all("INSERT OR REPLACE INTO site_shapes VALUES(1,?)", JSON.stringify(policy));
    this.#policy = policy;
  }

  /** The settings of an app stay as they are when its data goes back, so the policy of the old data gives way. */
  adoptShapes(siteId: string, after: Record<string, RowShape>, observed: number) {
    this.#savePolicy({ siteId, after, before: {}, startedAt: observed, deadline: 0 });
  }

  get pendingShapes() {
    return this.#policy?.deadline ? this.#policy : null;
  }

  settleShapes(pending: ShapeChange, actual: Record<string, RowShape>, observed: number) {
    if (this.#policy !== pending) return;
    if (canonicalJson(actual) !== canonicalJson(pending.after) && observed < pending.deadline) return;
    this.#savePolicy({ siteId: pending.siteId, after: actual, before: {}, startedAt: observed, deadline: 0 });
  }

  #shapeProblem(collection: string, data: SiteRow["data"]): string | null {
    if (!this.#policy) return null;
    for (const shapes of [this.#policy.after, this.#policy.before]) {
      if (!Object.hasOwn(shapes, collection)) continue;
      const problem = rowShapeProblem(shapes[collection]!, data);
      if (problem) return problem;
    }
    return null;
  }

  /** Inspect existing rows one at a time before accepting a tighter collection policy. */
  checkShapes(shapes: Readonly<Record<string, RowShape>>): string | null {
    for (const [collection, shape] of Object.entries(shapes)) {
      let found: string | null = null;
      for (const stored of this.sql.iterate("SELECT data_json FROM rows WHERE collection = ?", collection)) {
        if (found !== null) continue;
        const data = stored["data_json"];
        if (typeof data !== "string") {
          found = `An existing row in ${collection} has no JSON text.`;
          continue;
        }
        const checked = rowData(JSON.parse(data), shape, Infinity);
        if ("problem" in checked)
          found = `An existing row in ${collection} does not match. ${checked.problem}`;
      }
      if (found !== null) return found;
    }
    return null;
  }

  getRow(collection: string, id: string): SiteRow | null {
    const [record] = this.sql.all<RowRecord>(
      "SELECT * FROM rows WHERE collection = ? AND id = ?",
      collection,
      id,
    );
    return record === undefined ? null : rowOf(record);
  }

  /** One page of a collection, filtered, sorted and limited in SQL. */
  listRows(query: RowListQuery): RowPage | { readonly problem: string } {
    if (!query.includeTotal) return this.#page(query);
    let answer: RowPage | { readonly problem: string };
    this.sql.transaction(() => {
      answer = this.#page(query);
    });
    return answer!;
  }

  #page(query: RowListQuery): RowPage | { readonly problem: string } {
    if (query.scope === "own" && query.principalId === null)
      return { rows: [], cursor: null, ...(query.includeTotal ? { total: 0 } : {}) };
    const page = rowPagination(query, {
      epoch: (issue) => {
        const current = this.sql.all<{ epoch: string }>(
          "SELECT epoch FROM site_import_epoch WHERE id = 1",
        )[0];
        if (current || !issue) return current?.epoch;
        this.sql.all("INSERT OR IGNORE INTO site_import_epoch VALUES(1, ?)", crypto.randomUUID());
        return this.sql.all<{ epoch: string }>("SELECT epoch FROM site_import_epoch WHERE id = 1")[0]!.epoch;
      },
      lookup: (id) => this.getRow(query.collection, id),
    });
    if ("problem" in page) return page;
    const by = query.sort.by;
    const required =
      query.cursor !== null && typeof by === "object" && query.indexes.includes(by.field)
        ? by.field
        : undefined;
    this.#ensureIndexes(query.indexes, required);
    const compound = compoundFilter(this.sql, query);
    const where = compound?.conditions ?? ["collection = ?"];
    const bindings: (string | number | null)[] = compound?.bindings ?? [query.collection];
    if (query.scope === "own") {
      where.push("created_by = ?");
      bindings.push(query.principalId);
    }
    for (const { field, value } of query.where) {
      if (value === null) where.push(`${fieldSql(field)} IS NULL`);
      else {
        where.push(`${fieldSql(field)} = ?`);
        bindings.push(bindable(value));
      }
    }
    // Count before applying the boundary. The same WHERE clause enforces the reader's scope on both.
    const summary = query.includeTotal
      ? {
          total:
            where.length === 1
              ? this.#usage(query.collection).items
              : this.sql.all<{ n: number }>(
                  `SELECT COUNT(*) AS n FROM rows WHERE ${where.join(" AND ")}`,
                  ...bindings,
                )[0]!.n,
        }
      : {};
    const rows: SiteRow[] = [];
    let pageBytes = 0;
    let more = false;
    // On older two-column expression indexes SQLite prefers an ID scan to sorting
    // the few equal keys. A second filter index can cause the same full-page rescan.
    const source = compound
      ? "rows INDEXED BY " + compound.name
      : required === undefined
        ? "rows"
        : `rows INDEXED BY ${fieldIndex(required)}`;
    for (const range of page.ranges) {
      if (more) break;
      const conditions = range.after ? [...where, range.after] : where;
      const records = this.sql.iterate(
        `SELECT * FROM ${source} WHERE ${conditions.join(" AND ")} ORDER BY ${range.orderBy} LIMIT ?`,
        ...bindings,
        ...range.bindings,
        query.limit + 1 - rows.length,
      );
      for (const item of records) {
        if (more) continue;
        const record = item as RowRecord;
        const entryBytes = UTF8.encode(record.data_json).byteLength + 208;
        if (rows.length === query.limit || (rows.length > 0 && pageBytes + entryBytes > MAX_PAGE_BYTES)) {
          more = true;
          continue;
        }
        pageBytes += entryBytes;
        rows.push(rowOf(record));
      }
    }
    return { rows, cursor: more ? page.cursorFor(rows.at(-1)!) : null, ...summary };
  }

  /**
   * A creation time that no recent row of the collection holds. Rows of one millisecond would list by id, which is
   * random, and an ascending cursor would skip a later row with a smaller id. A row dated further ahead, such as one
   * imported from a fast clock, does not count, so it never pulls new rows into the future.
   */
  #createdAt(collection: string, now: number): number {
    const [newest] = this.sql.all<{ created_at: number }>(
      `SELECT created_at FROM rows WHERE collection = ? AND created_at BETWEEN ? AND ?
       ORDER BY created_at DESC LIMIT 1`,
      collection,
      now,
      now + MAX_CREATED_AHEAD_MS,
    );
    return newest === undefined ? now : newest.created_at + 1;
  }

  /** Notify readers once the site transaction commits. */
  rowCreated(row: SiteRow, read: RowRule): void {
    this.#broadcastRow(
      { type: "row", collection: row.collection, id: row.id, action: "create", row },
      read,
      row.createdBy,
    );
  }

  issueRequest(scope: ReceiptScope) {
    return issueRequest(this.sql, scope, Date.now());
  }
  bindOp(request: SiteRequest, intent: string) {
    let accepted: boolean | "recovery-limit" = false;
    this.sql.transaction(() => {
      const proof = checkRequest(this.sql, request.scope, request.id, Date.now(), { intent }, request.quota);
      if (proof.status === "new") commitRequest(this.sql, request.id, proof, { kind: "op" });
      accepted =
        proof.status === "limit"
          ? "recovery-limit"
          : proof.status === "new" || (proof.status === "committed" && proof.result.kind === "op");
    });
    return accepted;
  }
  receipt(scope: ReceiptScope, id: string) {
    const proof = checkRequest(this.sql, scope, id, Date.now());
    return proof.status === "committed" ? proof.result : null;
  }
  createdRow(scope: ReceiptScope, id: string, collection: string) {
    const check = checkRequest(this.sql, scope, id, Date.now());
    return check.status === "committed" &&
      check.result.kind === "row" &&
      check.result.action === "create" &&
      check.result.collection === collection
      ? check.result.id
      : null;
  }

  /** The edge records a submission in its transaction and defers the live event until it commits. */
  writeRow(
    write: RowWrite,
    onCreate: (row: SiteRow) => void = (row) => this.rowCreated(row, write.guard.read),
  ): RowWriteResult {
    if (!write.request || write.change.kind === "create") return this.#applyRow(write, onCreate);
    // Publish only after both the change and the receipt are durable.
    let result!: RowWriteResult;
    let notify: (() => void) | undefined;
    this.sql.transaction(() => {
      result = this.#applyRow(write, onCreate, (event) => {
        notify = event;
      });
    });
    notify?.();
    return result;
  }

  #applyRow(
    write: RowWrite,
    onCreate: (row: SiteRow) => void,
    publish: (event: () => void) => void = (event) => event(),
  ): RowWriteResult {
    const { collection, change, ifMatch, guard } = write;
    this.#ensureIndexes(write.indexes);
    const now = Date.now();
    const by = guard.caller.principalId;
    if (change.kind === "create" && !ruleAllows(guard.allow, guard.caller, undefined))
      return { ok: false, reason: "refused" };
    const request = write.request;
    const receipt =
      request &&
      checkRequest(this.sql, request.scope, request.id, now, { collection, change, ifMatch }, request.quota);
    if (receipt?.status === "committed") {
      if (receipt.result.kind !== "row")
        return { ok: false, reason: "invalid", message: "Unexpected receipt." };
      return { ok: true, row: null, replayId: receipt.result.id };
    }
    if (receipt?.status === "full")
      return { ok: false, reason: "full", message: "No room for another recoverable action." };
    if (receipt?.status === "limit")
      return { ok: false, reason: "recovery-limit", message: "This actor holds its share of receipts." };
    if (receipt?.status === "unknown" || receipt?.status === "changed")
      return {
        ok: false,
        reason: "invalid",
        message:
          receipt.status === "unknown"
            ? "This action cannot be verified."
            : "This action ID was used for different input.",
      };
    if (change.kind === "create") {
      if (request?.limit && !this.rateLimit(request.limit.buckets, request.limit.windowSec))
        return { ok: false, reason: "rate-limited", windowSec: request.limit.windowSec };
      const id = change.id ?? crypto.randomUUID();
      if (this.getRow(collection, id) !== null) return { ok: false, reason: "exists" };
      if (this.#usage(collection).items >= MAX_ROWS_PER_COLLECTION)
        return {
          ok: false,
          reason: "full",
          message: `The collection ${collection} already holds the maximum of ${MAX_ROWS_PER_COLLECTION} rows.`,
        };
      const data = rowData(change.data, write.shape);
      if ("problem" in data) return { ok: false, reason: data.reason, message: data.problem };
      const invalid = this.#shapeProblem(collection, data.data);
      if (invalid) return { ok: false, reason: "invalid", message: invalid };
      const createdAt = this.#createdAt(collection, now);
      const row = {
        revision: revision(),
        collection,
        id,
        data: data.data,
        version: 1,
        createdBy: by,
        createdAt,
        updatedAt: createdAt,
      };
      this.sql.all(
        `INSERT INTO rows (collection, id, data_json, version, created_by, created_at, updated_at, revision)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
        collection,
        id,
        data.json,
        by,
        createdAt,
        createdAt,
        row.revision,
      );
      if (request && receipt?.status === "new")
        commitRequest(this.sql, request.id, receipt, { kind: "row", collection, id, action: "create" });
      onCreate(row);
      return { ok: true, row };
    }
    if (request && ifMatch?.kind !== "revision")
      return { ok: false, reason: "invalid", message: "Recoverable edits require the original revision." };
    const acknowledge = () => {
      if (request && receipt?.status === "new")
        commitRequest(this.sql, request.id, receipt, {
          kind: "row",
          collection,
          id: change.id,
          action: change.kind,
        });
    };
    const current = this.getRow(collection, change.id);
    // A caller who could not change a row of no author (an `author` rule) is refused whether the row exists or not,
    // so the answer never tells it which ids other Members hold.
    if (current === null)
      return { ok: false, reason: ruleAllows(guard.allow, guard.caller, null) ? "missing" : "refused" };
    if (!ruleAllows(guard.allow, guard.caller, current.createdBy)) return { ok: false, reason: "refused" };
    if (!meets(current, ifMatch))
      return {
        ok: false,
        reason: "conflict",
        // Only a caller who may read the row sees its current value.
        current: ruleAllows(guard.read, guard.caller, current.createdBy) ? current : null,
      };
    if (change.kind === "delete") {
      this.sql.all("DELETE FROM rows WHERE collection = ? AND id = ?", collection, change.id);
      acknowledge();
      publish(() =>
        this.#broadcastRow(
          { type: "row", collection, id: change.id, action: "delete", row: null },
          guard.read,
          current.createdBy,
        ),
      );
      return { ok: true, row: null };
    }
    if (nestsDeeper(change.patch, MAX_VALUE_DEPTH))
      return { ok: false, reason: "invalid", message: depthProblem() };
    let value: Json;
    try {
      value = mergePatch(current.data, change.patch);
    } catch (error) {
      if (error instanceof PatchDepthError) return { ok: false, reason: "invalid", message: error.message };
      throw error;
    }
    const data = rowData(value, write.shape, Infinity);
    if ("problem" in data) return { ok: false, reason: data.reason, message: data.problem };
    const invalid = this.#shapeProblem(collection, data.data);
    if (invalid) return { ok: false, reason: "invalid", message: invalid };
    this.sql.all(
      "UPDATE rows SET revision = ?, data_json = ?, version = ?, updated_at = MAX(?, created_at) WHERE collection = ? AND id = ?",
      revision(),
      data.json,
      current.version + 1,
      now,
      collection,
      change.id,
    );
    const row = this.getRow(collection, change.id) as SiteRow;
    acknowledge();
    publish(() =>
      this.#broadcastRow(
        { type: "row", collection, id: change.id, action: "update", row },
        guard.read,
        row.createdBy,
      ),
    );
    return { ok: true, row };
  }

  /** A `row` event goes only to the sockets whose viewer the read rule lets see that row. */
  #broadcastRow(
    message: Extract<LiveMessage, { type: "row" }>,
    read: RowRule,
    createdBy: string | null,
  ): void {
    const text = JSON.stringify(message);
    for (const socket of this.sockets()) if (ruleAllows(read, socket.viewer, createdBy)) send(socket, text);
  }

  // ── Named queries ──────────────────────────────────────────────────────────

  /**
   * One read-only query. It runs inside a transaction that always rolls back, so even a statement that slipped past
   * `sqlProblem` changes nothing. Known limit: a query that loops (a recursive CTE without a bound) runs until the
   * runtime ends it; only `control` declares queries.
   */
  runQuery(
    sql: string,
    params: Readonly<Record<string, SqlParam>>,
  ): QueryResult | { readonly problem: string } {
    const compiled = compileQuery(sql);
    if ("problem" in compiled) return compiled;
    const bindings = compiled.names.map((name) =>
      bindable(Object.hasOwn(params, name) ? params[name]! : null),
    );
    let result: QueryResult | null = null;
    try {
      this.sql.transaction(() => {
        const rows: Record<string, SqlParam>[] = [];
        let truncated = false;
        let queryBytes = 0;
        for (const record of this.sql.iterate(compiled.text, ...bindings)) {
          if (rows.length === MAX_QUERY_ROWS) {
            truncated = true;
            break;
          }
          // A blob has no JSON form; a query over these tables only makes one with a blob function.
          const row = Object.fromEntries(
            Object.entries(record).map(([column, value]) => [
              column,
              value instanceof ArrayBuffer || value instanceof Uint8Array ? null : value,
            ]),
          );
          const rowBytes = UTF8.encode(JSON.stringify(row)).byteLength;
          if (rows.length > 0 && queryBytes + rowBytes > MAX_PAGE_BYTES) {
            truncated = true;
            break;
          }
          queryBytes += rowBytes;
          rows.push(row);
        }
        result = { rows, truncated };
        throw ROLLBACK;
      });
    } catch (error) {
      if (error !== ROLLBACK) return { problem: error instanceof Error ? error.message : String(error) };
    }
    return result ?? { rows: [], truncated: false };
  }

  // ── Uploads ────────────────────────────────────────────────────────────────

  // Each attempt has a unique object. A concurrent loser can discard only its own key.
  stageUpload(request: SiteRequest, upload: SiteUpload, maxBytes: number): UploadStage {
    let result!: UploadStage;
    this.sql.transaction(() => {
      result = this.#reserveUpload(request, upload, maxBytes);
    });
    return result;
  }

  #reserveUpload(request: SiteRequest, upload: SiteUpload, maxBytes: number): UploadStage {
    // Only finishUpload knows the digest. A replay still drains and hashes the incoming bytes.
    if (this.receipt(request.scope, request.id)?.kind === "upload") return "replay";
    const proof = checkRequest(this.sql, request.scope, request.id, Date.now(), {}, request.quota);
    if (proof.status === "limit") return "recovery-limit";
    if (proof.status !== "new") return proof.status === "full" ? "full" : "invalid";
    const actor = proof.actor ?? null;
    const [pending] = this.sql.all<{ n: number; bytes: number; mine: number }>(
      `SELECT COUNT(*) n, coalesce(sum(CASE WHEN started=0 OR actor IS ? THEN bytes END),0) bytes,
        coalesce(sum(started>0 AND actor IS ?),0) mine FROM site_receipts_uploads`,
      actor,
      actor,
    );
    const blocked =
      pending!.mine >= MAX_STAGED_PER_VISITOR
        ? "busy"
        : pending!.n >= MAX_STAGED_UPLOADS ||
            pending!.bytes + this.uploadStats().totalBytes + upload.sizeBytes > maxBytes
          ? "full"
          : null;
    if (blocked) {
      // An earlier attempt of this handle may have ended without a reply. When it blocks this one, it can no longer
      // commit, and the caller sweeps its object before staging again. Concurrent duplicates that fit both proceed.
      this.sql.all("UPDATE site_receipts_uploads SET started=0 WHERE request=? AND started>0", request.id);
      return blocked;
    }
    this.sql.all(
      "INSERT INTO site_receipts_uploads (object,bytes,started,request,actor) VALUES (?,?,?,?,?)",
      upload.r2Key,
      upload.sizeBytes,
      Date.now(),
      request.id,
      actor,
    );
    return "ready";
  }

  abandonUpload(object: string, absent: boolean): void {
    // Only an attempt still in flight. A fenced one already waits for its bucket delete.
    if (absent) this.sql.all("DELETE FROM site_receipts_uploads WHERE object=? AND started>0", object);
    else this.sql.all("UPDATE site_receipts_uploads SET started=0 WHERE object=? AND started>0", object);
  }

  // Fence interrupted attempts before removing bytes. A failed bucket delete stays eligible for another sweep.
  retireUploads(removed: string[]): string[] {
    for (const key of removed)
      this.sql.all("DELETE FROM site_receipts_uploads WHERE object=? AND started=0", key);
    if (removed.length) return [];
    const due = this.sql.all<{ object: string; started: number }>(
      "SELECT object,started FROM site_receipts_uploads WHERE started <= ? LIMIT 4",
      Date.now() - 3600000,
    );
    for (const { object, started } of due)
      if (started) this.sql.all("UPDATE site_receipts_uploads SET started=0 WHERE object=?", object);
    return due.map((row) => row.object);
  }

  /** `recorded` runs in the transaction that records the upload, and never for a replay. */
  finishUpload(
    request: SiteRequest,
    upload: SiteUpload,
    digest: string,
    maxBytes: number,
    recorded?: () => void,
  ): UploadCommit {
    let result: UploadCommit = "invalid";
    this.sql.transaction(() => {
      const { contentType, sizeBytes } = upload;
      const filename = uploadKeyName(upload.r2Key);
      const proof = checkRequest(
        this.sql,
        request.scope,
        request.id,
        Date.now(),
        { filename, contentType, sizeBytes, digest },
        request.quota,
      );
      if (proof.status === "committed" && proof.result.kind === "upload")
        result = this.getUpload(proof.result.id) ?? "removed";
      const [pending] = this.sql.all<{ actor: string | null }>(
        "SELECT actor FROM site_receipts_uploads WHERE object=? AND started>0",
        upload.r2Key,
      );
      if (!pending) return;
      if (proof.status === "new") {
        const stored = this.#record(upload, maxBytes, pending.actor);
        if (stored === "ok") {
          commitRequest(this.sql, request.id, proof, { kind: "upload", id: upload.id });
          this.sql.all("DELETE FROM site_receipts_uploads WHERE object=?", upload.r2Key);
          recorded?.();
          result = upload;
          return;
        }
        result = stored;
      }
      this.sql.all("UPDATE site_receipts_uploads SET started=0 WHERE object=?", upload.r2Key);
    });
    return result;
  }

  /**
   * Reserves the object of a file that an operation stores (`site.upload_add`), or answers the upload that holds its
   * ID. Its bytes count for this attempt alone until it commits, so two calls with one file never refuse each other.
   */
  stageFile(upload: SiteUpload, maxBytes: number): SiteUpload | "ready" | "busy" | "quota" {
    const stored = this.getUpload(upload.id);
    if (stored !== null) return stored;
    if (this.#overLimit(upload, maxBytes, upload.r2Key)) return "quota";
    const [staged] = this.sql.all<{ n: number; files: number }>(
      "SELECT COUNT(*) n, COUNT(CASE WHEN actor=object THEN 1 END) files FROM site_receipts_uploads",
    );
    if (staged!.n >= MAX_STAGED_UPLOADS || staged!.files >= MAX_STAGED_FILES) return "busy";
    this.sql.all(
      "INSERT INTO site_receipts_uploads (object,bytes,started,actor) VALUES (?1,?2,?3,?1)",
      upload.r2Key,
      upload.sizeBytes,
      Date.now(),
    );
    return "ready";
  }

  /** Records a staged file and starts no work. The upload that took its ID first wins. */
  finishFile(upload: SiteUpload, maxBytes: number): SiteUpload | "ended" | "quota" {
    let result: SiteUpload | "ended" | "quota" = "ended";
    this.sql.transaction(() => {
      const stored = this.getUpload(upload.id);
      if (stored !== null) {
        result = stored;
        return;
      }
      const attempt = "FROM site_receipts_uploads WHERE object=? AND started>0";
      if (this.sql.all(`SELECT 1 ${attempt}`, upload.r2Key).length === 0) return;
      const recorded = this.#record(upload, maxBytes, upload.r2Key);
      if (recorded === "ok") this.sql.all(`DELETE ${attempt}`, upload.r2Key);
      result = recorded === "ok" ? upload : recorded;
    });
    return result;
  }

  /**
   * A status poll scans every row once, then reuses the answer until this connection writes anything. The one
   * connection of a Site is its only writer. Deletion and the trigger always scan again inside their transaction.
   */
  attachment(id: string) {
    if (!this.getUpload(id)) return "removed";
    const changes = this.sql.all<{ n: number }>("SELECT total_changes() n")[0]!.n;
    const seen = this.#attachments.get(id);
    if (seen?.changes === changes) return seen.answer;
    const answer = this.#attachment(id);
    if (this.#attachments.size >= 64) this.#attachments.clear();
    this.#attachments.set(id, { changes, answer });
    return answer;
  }

  #attachment(id: string) {
    // JSON is serialized by the writer. Conservatively protect IDs anywhere in nested data or URLs.
    return this.sql.all("SELECT 1 FROM rows WHERE id=? OR instr(data_json,?)>0 LIMIT 1", id, id).length
      ? "attached"
      : "unattached";
  }

  /**
   * Records an upload whose bytes are in the bucket already, or refuses it past `maxTotalBytes`. `quota` is the
   * uploading visitor, whose own unfinished transfers count against it.
   */
  recordUpload(upload: SiteUpload, maxTotalBytes = Infinity, quota?: string): "ok" | "quota" {
    return this.#record(upload, maxTotalBytes, quota === undefined ? null : actorKey(this.sql, quota));
  }

  #overLimit(upload: SiteUpload, maxTotalBytes: number, actor: string | null): boolean {
    // Charge every outstanding bucket delete, and the caller's own other unfinished transfers. Another visitor's
    // transfer is charged when it commits, so a stalled body cannot exhaust the quota of everyone else.
    const [pending] = this.sql.all<{ bytes: number }>(
      "SELECT coalesce(sum(bytes),0) bytes FROM site_receipts_uploads WHERE object<>? AND (started=0 OR actor IS ?)",
      upload.r2Key,
      actor,
    );
    return this.uploadStats().totalBytes + pending!.bytes + upload.sizeBytes > maxTotalBytes;
  }

  #record(upload: SiteUpload, maxTotalBytes: number, actor: string | null): "ok" | "quota" {
    if (this.#overLimit(upload, maxTotalBytes, actor)) return "quota";
    this.sql.all(
      `INSERT INTO uploads (id, r2_key, filename, content_type, size_bytes, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      upload.id,
      upload.r2Key,
      upload.filename,
      upload.contentType,
      upload.sizeBytes,
      upload.createdBy,
      upload.createdAt,
    );
    return "ok";
  }

  getUpload(id: string): SiteUpload | null {
    const [record] = this.sql.all<UploadRecord>("SELECT * FROM uploads WHERE id = ?", id);
    return record === undefined ? null : uploadOf(record);
  }

  /** Checks the delete rule against the stored upload and removes its row in one step. */
  deleteUpload(id: string, rule: RowRule, caller: RuleCaller): UploadDeleteResult {
    const upload = this.getUpload(id);
    // As `writeRow`: an author-only caller is refused whether the upload exists or not.
    if (upload === null) return { ok: false, reason: ruleAllows(rule, caller, null) ? "missing" : "refused" };
    if (!ruleAllows(rule, caller, upload.createdBy)) return { ok: false, reason: "refused" };
    let result: UploadDeleteResult = { ok: false, reason: "attached" };
    this.sql.transaction(() => {
      if (this.#attachment(id) !== "unattached") return;
      const [pending] = this.sql.all<{ n: number }>("SELECT COUNT(*) n FROM site_receipts_uploads");
      if (pending!.n >= MAX_PENDING_UPLOADS) {
        result = { ok: false, reason: "full" };
        return;
      }
      this.sql.all(
        "INSERT INTO site_receipts_uploads (object,bytes,started) VALUES (?,?,0)",
        upload.r2Key,
        upload.sizeBytes,
      );
      this.sql.all("DELETE FROM uploads WHERE id = ?", id);
      result = { ok: true, upload };
    });
    return result;
  }

  uploadStats(): { readonly count: number; readonly totalBytes: number } {
    const { items, bytes } = this.#usage("");
    return { count: items, totalBytes: bytes };
  }

  // ── Export and import ──────────────────────────────────────────────────────

  /**
   * What the login `from` made here belongs from now on to `to`, the person behind it. A personal key that the person
   * already has stays with them. The one of the login goes to a scope that nobody reads, so a key that the person
   * deletes does not come back.
   */
  adopt(from: string, to: string): void {
    this.sql.transaction(() => {
      for (const table of ["rows", "uploads"])
        this.sql.all(`UPDATE ${table} SET created_by=? WHERE created_by=?`, to, from);
      this.sql.all("UPDATE OR IGNORE kv SET scope=? WHERE scope=?", personalScope(to), personalScope(from));
      const aside = `aside:${crypto.randomUUID()}:${from}`;
      this.sql.all("UPDATE kv SET scope=? WHERE scope=?", aside, personalScope(from));
    });
  }

  /** About how many bytes `exportSite` holds. */
  exportSize(): number {
    const [size] = this.sql.all<{ total: number }>(
      `SELECT (SELECT COALESCE(SUM(length(CAST(value_json AS BLOB)) + length(CAST(key AS BLOB)) + 128), 0) FROM kv) +
              (SELECT COALESCE(SUM(length(CAST(data_json AS BLOB)) + length(CAST(id AS BLOB)) + 160), 0) FROM rows) +
              (SELECT COALESCE(SUM(length(CAST(id || filename || content_type || COALESCE(created_by, '') AS BLOB)) + 128), 0) FROM uploads) AS total`,
    );
    return size?.total ?? 0;
  }

  /** What a move takes along: as `exportSite`, with the key of each file. */
  exportMove(): MovingData | null {
    if (this.exportSize() > MAX_EXPORT_BYTES) return null;
    const uploads = this.sql.all<UploadRecord>("SELECT * FROM uploads ORDER BY created_at, id").map(uploadOf);
    return { ...this.#content(), uploads };
  }

  /** Every KV key, row and upload (without bucket keys), or null when UTF-8 size exceeds `MAX_EXPORT_BYTES`. */
  exportSite(): SiteSnapshot | null {
    const all = this.exportMove();
    return all && { ...all, uploads: all.uploads.map(({ r2Key: _r2Key, ...upload }) => upload) };
  }

  #content(): Omit<SiteSnapshot, "uploads"> {
    const kv = this.sql
      .all<{
        scope: string;
        key: string;
        value_json: string;
        version: number;
        updated_at: number;
        updated_by: string | null;
      }>("SELECT * FROM kv ORDER BY scope, key")
      .map((row): SnapshotKv => ({
        scope: row.scope,
        key: row.key,
        value: JSON.parse(row.value_json) as Json,
        version: row.version,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
      }));
    const rows = this.sql
      .all<RowRecord>("SELECT * FROM rows ORDER BY collection, created_at, id")
      .map((record) => {
        const { revision: _revision, ...row } = rowOf(record);
        return row;
      });
    return { version: 1, kv, rows };
  }

  /** Replaces the KV keys and the rows that the snapshot holds, all or nothing. Open pages read again. */
  importSite(snapshot: SiteImport, depth?: number): { readonly problem: string } | null {
    const problem = importProblem(snapshot, depth);
    if (problem !== null) return { problem };
    for (const row of snapshot.rows ?? []) {
      const problem = this.#shapeProblem(row.collection, row.data);
      if (problem) return { problem };
    }
    this.sql.transaction(() => {
      if (snapshot.kv !== undefined) {
        this.sql.all("DELETE FROM kv");
        for (const entry of snapshot.kv)
          this.sql.all(
            "INSERT INTO kv (scope, key, value_json, version, updated_at, updated_by, revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
            entry.scope,
            entry.key,
            JSON.stringify(entry.value),
            entry.version,
            entry.updatedAt,
            entry.updatedBy,
            revision(),
          );
      }
      if (snapshot.rows !== undefined) {
        this.sql.all("INSERT OR REPLACE INTO site_import_epoch VALUES(1, ?)", crypto.randomUUID());
        // Rebuild once per collection instead of charging one tally write per deleted and inserted row.
        this.sql.all("DELETE FROM site_usage WHERE scope <> ''");
        this.sql.all("DELETE FROM rows");
        for (const row of snapshot.rows)
          this.sql.all(
            `INSERT INTO rows (collection, id, data_json, version, created_by, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            row.collection,
            row.id,
            JSON.stringify(row.data),
            row.version,
            row.createdBy,
            row.createdAt,
            row.updatedAt,
            revision(),
          );
        this.sql.all("INSERT INTO site_usage SELECT collection, COUNT(*), 0 FROM rows GROUP BY collection");
      }
    });
    // Close open live sockets with Service Restart so pages reconnect and re-read the imported data.
    this.closeAll(1012, "site imported");
    return null;
  }

  // ── Rate limits ────────────────────────────────────────────────────────────

  /** One call against every bucket in its fixed window. False, and nothing counted, when any bucket is full. */
  rateLimit(buckets: readonly { readonly key: string; readonly max: number }[], windowSec: number): boolean {
    const now = Date.now();
    const current = (key: string) => {
      const seen = this.#windows.get(key);
      return seen !== undefined && now - seen.start < seen.ms ? seen : undefined;
    };
    if (buckets.some(({ key, max }) => (current(key)?.count ?? 0) >= max)) return false;
    for (const { key } of buckets) {
      const seen = current(key);
      if (seen !== undefined) seen.count++;
      else this.#startWindow(key, now, windowSec * 1000);
    }
    return true;
  }

  /** The writes of this UTC day by callers with no Member, in all and of each of them. */
  #visitorDay() {
    const day = utcDay(Date.now());
    const [row] = this.sql.all<{ writes: number; people: string; secret: string | null }>(
      "SELECT writes, people, secret FROM site_receipts_signed_in WHERE id = 1 AND day = ?",
      day,
    );
    const people = JSON.parse(row?.people ?? "{}") as Record<string, number>;
    return { day, writes: row?.writes ?? 0, people, secret: row?.secret ?? null };
  }

  visitorDay(visitor: string): { writes: number; own: number } {
    const { writes, people, secret } = this.#visitorDay();
    return { writes, own: people[dayName(visitor, secret ?? "")] ?? 0 };
  }

  countVisitorWrite(visitor: string): void {
    const { day, writes, people, secret: known } = this.#visitorDay();
    const secret = known ?? randomBytes(16).toString("base64url");
    const name = dayName(visitor, secret);
    // Past the limit a new visitor counts for the whole Site only, so the row stays small.
    if (name in people || Object.keys(people).length < MAX_DAY_VISITORS)
      people[name] = (people[name] ?? 0) + 1;
    this.sql.all(
      `INSERT INTO site_receipts_signed_in (id, day, writes, people, secret) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET day = excluded.day, writes = excluded.writes, people = excluded.people,
          secret = excluded.secret`,
      day,
      writes + 1,
      JSON.stringify(people),
      secret,
    );
  }

  /**
   * `access/signed-in`: what each caller with no Member left here, the busiest first, at most `limit` of them, and the
   * same of the `blocked` ones, whom that list leaves out. It reads every row and upload of the Site once.
   */
  visitors(blocked: readonly string[], limit: number): SiteVisitors {
    const seen = new Map<string, { id: string; rows: number; files: number; today: number }>();
    const of = (id: string) => {
      const known = seen.get(id) ?? { id, rows: 0, files: 0, today: 0 };
      seen.set(id, known);
      return known;
    };
    for (const [table, field] of [
      ["rows", "rows"],
      ["uploads", "files"],
    ] as const)
      for (const { id, n } of this.sql.all<{ id: string; n: number }>(
        `SELECT created_by AS id, COUNT(*) AS n FROM ${table} WHERE created_by GLOB 'visitor-*' GROUP BY created_by`,
      ))
        of(id)[field] = n;
    const day = this.#visitorDay();
    for (const [id, n] of Object.entries(day.people)) if (VISITOR_ID.test(id)) of(id).today = n;
    const kept = blocked.map(of);
    const shut = new Set(blocked);
    const weight = (each: SiteVisitor) => each.rows + each.files + each.today;
    const open = [...seen.values()]
      // An import can bring any author, also an address.
      .filter(({ id }) => VISITOR_ID.test(id) && !shut.has(id))
      .sort((a, b) => weight(b) - weight(a) || (a.id < b.id ? -1 : 1));
    return { visitors: open.slice(0, limit), blocked: kept, more: open.length > limit, today: day.writes };
  }

  #startWindow(key: string, now: number, ms: number): void {
    if (!this.#windows.has(key) && this.#windows.size >= MAX_RATE_WINDOWS) {
      for (const [each, window] of this.#windows)
        if (now - window.start >= window.ms) this.#windows.delete(each);
      // Every window is current: the oldest goes, so memory stays bounded and a flood forgets its oldest senders.
      for (const each of this.#windows.keys()) {
        if (this.#windows.size < MAX_RATE_WINDOWS) break;
        this.#windows.delete(each);
      }
    }
    this.#windows.set(key, { start: now, ms, count: 1 });
  }

  // ── Live ───────────────────────────────────────────────────────────────────

  /** Ordinary sockets can request presence. A table socket can only change its own pick. */
  message(socket: LiveSocket, message: unknown): void {
    const player = socket.viewer.player;
    if (typeof message !== "string" || message.length > (player ? 64 : 1024)) return;
    if (message === "ping") return send(socket, "pong", player?.table);
    let event: { type?: unknown; choice?: unknown };
    try {
      event = JSON.parse(message);
    } catch {
      return;
    }
    if (!player) {
      if (event?.type === "ping") this.sendPresence(undefined, [socket]);
      return;
    }
    if (event?.type !== "pick" || Object.keys(event).length !== 2) return;
    const choice = event.choice;
    if (
      typeof choice !== "number" ||
      !Number.isInteger(choice) ||
      choice < 0 ||
      choice > 255 ||
      choice === player.choice
    )
      return;
    const now = Date.now();
    if (now < player.windowStart || now - player.windowStart >= 1000) {
      player.windowStart = now;
      player.changes = 0;
    }
    if (player.changes >= 8) return;
    player.changes++;
    player.choice = choice;
    socket.saveViewer?.(socket.viewer);
    this.sendTable(player.table);
  }

  /** Why a new socket of `viewer` may not open now (a 429 text), or null. */
  admitProblem(viewer: LiveViewer): string | null {
    const open = this.sockets();
    if (open.length >= MAX_SOCKETS) return "Too many live connections on this site.";
    const table = viewer.player?.table;
    if (table && open.filter((socket) => socket.viewer.player?.table === table).length >= MAX_TABLE_SIZE)
      return "This table is full.";
    const same = open.filter((socket) => socket.viewer.principalId === viewer.principalId).length;
    const cap = viewer.principalId === null ? MAX_ANONYMOUS_SOCKETS : MAX_SOCKETS_PER_PRINCIPAL;
    return same >= cap ? "Too many live connections for this visitor." : null;
  }

  /**
   * The presence of `roster`: one row per signed-in principal with its number of sockets, and the anonymous count.
   * Each open socket counts; a closing one is left out by the caller.
   */
  presence(roster: readonly LiveSocket[]): Extract<LiveMessage, { type: "presence" }> {
    const members = new Map<string, { principalId: string; name: string; sockets: number }>();
    let anonymous = 0;
    for (const { viewer } of roster) {
      if (viewer.player) continue;
      if (viewer.principalId === null) {
        anonymous++;
        continue;
      }
      const seen = members.get(viewer.principalId);
      if (seen === undefined)
        members.set(viewer.principalId, {
          principalId: viewer.principalId,
          name: viewer.name ?? viewer.principalId,
          sockets: 1,
        });
      else seen.sockets++;
    }
    const sorted = [...members.values()].sort((a, b) => (a.principalId < b.principalId ? -1 : 1));
    return { type: "presence", members: sorted, anonymous };
  }

  /** A join or leave affects only the socket's own roster. */
  rosterChanged(viewer: LiveViewer, roster?: readonly LiveSocket[]): void {
    if (viewer.player) this.sendTable(viewer.player.table, roster);
    else this.sendPresence(roster);
  }

  private sendTable(table: string, roster: readonly LiveSocket[] = this.sockets(table)): void {
    const peers = roster.filter((socket) => socket.viewer.player?.table === table);
    const players = peers.map(({ viewer }) => {
      const { id, choice } = viewer.player!;
      return { id, choice };
    });
    const list = JSON.stringify(players);
    for (const socket of peers) {
      const self = JSON.stringify(socket.viewer.player!.id);
      send(socket, '{"type":"table","self":' + self + ',"players":' + list + "}", table);
    }
  }

  /** Sends the presence of `roster` to `targets`: every socket of the roster, or the one that pinged. */
  sendPresence(
    roster: readonly LiveSocket[] = this.sockets(),
    targets: readonly LiveSocket[] = roster,
  ): void {
    const text = JSON.stringify(this.presence(roster));
    for (const socket of targets) send(socket, text);
  }

  broadcastHook(message: HookMessage, principal: string | null): void {
    const sockets = this.sockets();
    if (sockets.length === 0) return;
    const text = JSON.stringify(message);
    for (const socket of sockets)
      if (
        socket.viewer.level === "control" ||
        (principal !== null && socket.viewer.principalId === principal)
      )
        send(socket, text);
  }

  /** Closes every socket, or those of `which`; the sockets that stay get the new presence. */
  closeSockets(which: (viewer: LiveViewer) => boolean = () => true): void {
    const kept: LiveSocket[] = [];
    const changed = new Map<string | undefined, LiveViewer>();
    for (const socket of this.sockets()) {
      if (!which(socket.viewer)) {
        kept.push(socket);
        continue;
      }
      changed.set(socket.viewer.player?.table, socket.viewer);
      socket.close(1008, "access changed");
    }
    if (kept.length) for (const viewer of changed.values()) this.rosterChanged(viewer, kept);
  }

  /** Closes every socket with `code`. */
  closeAll(code: number, reason: string): void {
    for (const socket of this.sockets()) socket.close(code, reason);
  }

  /**
   * A `kv` event goes to every socket that may see its scope: all for `shared`, only the owner's for a personal one.
   * Known limit: a socket keeps its viewer until it closes, so a revoked Wire stops its events only at the next
   * connect. Revisit when grant changes reach Active Sites.
   */
  broadcast(message: Extract<LiveMessage, { type: "kv" }>): void {
    const text = JSON.stringify(message);
    for (const socket of this.sockets()) if (receives(socket.viewer, message.scope)) send(socket, text);
  }
}

/** A Site on its way to a machine. A key names one stored file for good, so it stands for the bytes of the file. */
export type MovingData = Omit<SiteSnapshot, "uploads"> & { readonly uploads: readonly SiteUpload[] };
/** Two copies with the same digest hold the same keys, rows and uploads, with the same stored files. */
export const snapshotDigest = (snapshot: MovingData) =>
  createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");

/** Node and Bun both serve local SQLite. Each transport finishes its own WebSocket upgrade. */
export abstract class DiskSiteBackend implements ActiveSiteBackend {
  receipt: ActiveSiteBackend["receipt"] = async (scope, id) => this.data.receipt(scope, id);
  stageUpload: ActiveSiteBackend["stageUpload"] = async (request, upload, maxBytes) =>
    this.data.stageUpload(request, upload, maxBytes);
  finishUpload: ActiveSiteBackend["finishUpload"] = async (request, upload, digest, maxBytes) =>
    this.data.finishUpload(request, upload, digest, maxBytes, () => this.noteUpload(upload));
  retireUploads: ActiveSiteBackend["retireUploads"] = async (removed) => this.data.retireUploads(removed);
  abandonUpload: ActiveSiteBackend["abandonUpload"] = async (object, absent) =>
    this.data.abandonUpload(object, absent);
  attachment: ActiveSiteBackend["attachment"] = async (id) => this.data.attachment(id);
  bindOp: ActiveSiteBackend["bindOp"] = async (request, intent) => this.data.bindOp(request, intent);
  issueRequest: ActiveSiteBackend["issueRequest"] = async (scope) => this.data.issueRequest(scope);
  createdRow: ActiveSiteBackend["createdRow"] = async (scope, id, collection) =>
    this.data.createdRow(scope, id, collection);
  abstract readonly data: SiteData;
  abstract readonly live: ActiveSiteBackend["live"];
  read = async (scope: string, key: string) => this.data.read(scope, key);
  write: ActiveSiteBackend["write"] = async (write) => this.data.write(write);
  visitorDay: ActiveSiteBackend["visitorDay"] = async (visitor) => this.data.visitorDay(visitor);
  countVisitorWrite: ActiveSiteBackend["countVisitorWrite"] = async (visitor) =>
    this.data.countVisitorWrite(visitor);
  rateLimit: ActiveSiteBackend["rateLimit"] = async (buckets, windowSec) =>
    this.data.rateLimit(buckets, windowSec);
  getRow: ActiveSiteBackend["getRow"] = async (collection, id) => this.data.getRow(collection, id);
  listRows: ActiveSiteBackend["listRows"] = async (query) => this.data.listRows(query);
  /** Notes a new row or a finished file for its event, in the transaction that writes it. */
  protected noteRow(_row: SiteRow, _cause: JobCause | null): void {}
  protected noteUpload(_upload: SiteUpload): void {}
  writeRow = async (write: RowWrite, cause: JobCause | null = null): Promise<RowWriteResult> => {
    if (write.change.kind !== "create") return this.data.writeRow(write);
    let result!: RowWriteResult;
    this.data.sql.transaction(() => {
      result = this.data.writeRow(write, (row) => this.noteRow(row, cause));
    });
    if (result.ok && result.row) this.data.rowCreated(result.row, write.guard.read);
    return result;
  };
  runQuery: ActiveSiteBackend["runQuery"] = async (sql, params) => this.data.runQuery(sql, params);
  recordUpload: ActiveSiteBackend["recordUpload"] = async (upload, maxTotalBytes, quota) => {
    let result!: "ok" | "quota";
    this.data.sql.transaction(() => {
      result = this.data.recordUpload(upload, maxTotalBytes, quota);
      if (result === "ok") this.noteUpload(upload);
    });
    return result;
  };
  getUpload: ActiveSiteBackend["getUpload"] = async (id) => this.data.getUpload(id);
  deleteUpload: ActiveSiteBackend["deleteUpload"] = async (id, rule, caller) =>
    this.data.deleteUpload(id, rule, caller);
  uploadStats: ActiveSiteBackend["uploadStats"] = async () => this.data.uploadStats();
  exportSite: ActiveSiteBackend["exportSite"] = async () => this.data.exportSite();
  importSite: ActiveSiteBackend["importSite"] = async (snapshot) => this.data.importSite(snapshot);
  // kitshn queues the hooks of a Site on a disk, or nobody does.
  delivery: ActiveSiteBackend["delivery"] = async () => null;
  enqueue: ActiveSiteBackend["enqueue"] = async () => null;
  deliveries: ActiveSiteBackend["deliveries"] = async () => [];
  replay: ActiveSiteBackend["replay"] = async () => null;
}
