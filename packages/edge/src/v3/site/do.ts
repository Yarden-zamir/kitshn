// The Cloudflare backend of an Active Site: one SQLite Durable Object per `site` card, named by the card id. The Worker
// (`site/router.ts`) and the `site` plugin reach it only after they checked access, so it trusts every call. It is
// lazy: nothing names it for a plain static site, so such a site has no object and no row.
import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_MAX_TOTAL_UPLOAD_BYTES,
  FIELD_PATTERN,
  MAX_EXPORT_BYTES,
  MAX_KEYS_PER_SCOPE,
  MAX_QUERY_ROWS,
  MAX_ROWS_PER_COLLECTION,
  MAX_CRONS,
  PatchDepthError,
  compileQuery,
  encodeValue,
  importProblem,
  meets,
  mergePatch,
  nextCronTime,
  receives,
  retryDelayMs,
  rowData,
  ruleAllows,
  viewOf,
  type ActiveSiteBackend,
  type CronFire,
  type CronSchedule,
  type DeliveryOutcome,
  type DeliveryStatus,
  type HookDelivery,
  type HookEnqueue,
  type HookResolution,
  type Json,
  type KvEntry,
  type KvWrite,
  type KvWriteResult,
  type LiveMessage,
  type LiveViewer,
  type QueryResult,
  type RowListQuery,
  type RowPage,
  type RowRule,
  type RowWrite,
  type RowWriteResult,
  type RuleCaller,
  type SiteImport,
  type SiteRow,
  type SiteSnapshot,
  type SiteUpload,
  type SnapshotKv,
  type SqlParam,
  type UploadDeleteResult,
} from "@kitshn/core/active-site";
import type { Level } from "@kitshn/core";
import { DELIVERY_ID_HEADER, deliver, type Fetch } from "./hooks.ts";

/** The proven viewer of a live upgrade, as JSON. Only the router sets it: the object is not reachable from outside. */
export const VIEWER_HEADER = "x-kitshn-site-viewer";

const SCHEMA = `CREATE TABLE IF NOT EXISTS kv (
  scope      TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (scope, key)
)`;

/**
 * The queued calls of `queue` hooks. The table is capped (`MAX_PENDING`, `KEEP_FINISHED`), so a scan stays small and
 * no index is needed.
 */
const HOOK_SCHEMA = `CREATE TABLE IF NOT EXISTS hook_deliveries (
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
  last_status   INTEGER,
  last_error    TEXT,
  created_by    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
)`;

/** Collection rows. A row's data is a JSON object; `created_by` is the principal that made it, server-stamped. */
const ROWS_SCHEMA = `CREATE TABLE IF NOT EXISTS rows (
  collection TEXT NOT NULL,
  id         TEXT NOT NULL,
  data_json  TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (collection, id)
)`;
const ROWS_INDEX =
  "CREATE INDEX IF NOT EXISTS idx_rows_col_created ON rows (collection, created_at DESC, id)";

/** The uploads of the site; the bytes live in R2. */
const UPLOADS_SCHEMA = `CREATE TABLE IF NOT EXISTS uploads (
  id           TEXT PRIMARY KEY,
  r2_key       TEXT NOT NULL,
  filename     TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  created_by   TEXT,
  created_at   INTEGER NOT NULL
)`;

/** The crons of the site (K-1302: their next run shares the one alarm with hook retries). */
const CRON_SCHEMA = `CREATE TABLE IF NOT EXISTS cron_state (
  name        TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL,
  schedule    TEXT NOT NULL,
  last_run_at INTEGER,
  next_run_at INTEGER
)`;

const SCHEMAS = [SCHEMA, HOOK_SCHEMA, ROWS_SCHEMA, ROWS_INDEX, UPLOADS_SCHEMA, CRON_SCHEMA];

type CronRow = {
  name: string;
  site_id: string;
  schedule: string;
  last_run_at: number | null;
  next_run_at: number | null;
};

/** A site holds at most this many uploads. */
export const MAX_UPLOADS = 10_000;
/** Per-page / per-query serialized byte budget to stay well below RPC and isolate memory limits. */
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const UTF8 = new TextEncoder();

type RowRecord = {
  collection: string;
  id: string;
  data_json: string;
  version: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

const rowOf = (record: RowRecord): SiteRow => ({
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

/** The SQL of a JSON field of a row. Only a name that matches `FIELD_PATTERN` reaches it, so it cannot inject. */
function fieldSql(field: string): string {
  if (!FIELD_PATTERN.test(field)) throw new Error(`${JSON.stringify(field)} is not a field name.`);
  return `json_extract(data_json, '$.${field}')`;
}

const bindable = (value: SqlParam): string | number | null =>
  typeof value === "boolean" ? (value ? 1 : 0) : value;

/** A list cursor is the offset of the next page. Known limit: a write between pages can shift rows by one. */
const encodeCursor = (offset: number) => btoa(`o:${offset}`);
function decodeCursor(cursor: string | null): number | null {
  if (cursor === null) return 0;
  let text: string;
  try {
    text = atob(cursor);
  } catch {
    return null;
  }
  const digits = text.startsWith("o:") ? text.slice(2) : "";
  const offset = Number(digits);
  return digits !== "" && Number.isSafeInteger(offset) && offset >= 0 && String(offset) === digits
    ? offset
    : null;
}

/** Thrown inside a query transaction so that it always rolls back. */
const ROLLBACK = Symbol("rollback");

type KvRow = { value_json: string; version: number; updated_at: number; updated_by: string | null };

type DeliveryRow = {
  id: string;
  site_id: string;
  hook: string;
  status: DeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_retry_at: number | null;
  hop: number;
  target_card: string | null;
  target_place: string | null;
  payload_json: string;
  last_status: number | null;
  last_error: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

const PENDING = "status IN ('queued', 'retrying')";
/** A site holds at most this many calls that wait, and keeps this many finished ones for the log and Replay. */
export const MAX_PENDING = 200;
export const KEEP_FINISHED = 200;
/** One alarm tries at most this many calls, so one run stays inside the subrequest limit. */
const ATTEMPTS_PER_RUN = 20;
/**
 * A flush on reconnect makes the waiting calls due this long after the machine connects, so its tunnel can come up
 * first and the first try does not spend an attempt on a 502.
 */
export const FLUSH_DELAY_MS = 5_000;
/** While an attempt runs, an alarm stays planned this far ahead, so a restart in the middle of it strands no call. */
export const SAFETY_ALARM_MS = 60_000;
/** The columns of a delivery without its payload, so a listing never loads the bodies. */
const DELIVERY_COLUMNS = `id, site_id, hook, status, attempts, max_attempts, next_retry_at, hop, target_card,
  target_place, last_status, last_error, created_by, created_at, updated_at`;
const PRUNE_FINISHED = `DELETE FROM hook_deliveries WHERE status IN ('delivered', 'failed') AND id NOT IN (
  SELECT id FROM hook_deliveries WHERE status IN ('delivered', 'failed') ORDER BY updated_at DESC LIMIT ?)`;

/**
 * How long a call waits on a problem that spends no attempt (kitshn paused, the machine offline, the card's hook
 * token not made yet), or null for any other problem.
 * Offline waits longest: the machine's reconnect flushes the call anyway.
 */
export function holdMs(code: string): number | null {
  switch (code) {
    case "paused":
      return 15 * 60_000;
    case "offline":
      return 60 * 60_000;
    case "token-pending":
      return 5 * 60_000;
    default:
      return null;
  }
}
/** The in-memory rate windows of one site; past this, expired windows go, then the oldest. */
const MAX_RATE_WINDOWS = 10_000;

const deliveryOf = (row: Omit<DeliveryRow, "payload_json">): HookDelivery => ({
  id: row.id,
  hook: row.hook,
  status: row.status,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  nextRetryAt: row.next_retry_at,
  targetCard: row.target_card,
  targetPlace: row.target_place,
  lastStatus: row.last_status,
  lastError: row.last_error,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** The kernel calls of the alarm: where a hook goes now, and what a cron sends now, read fresh from the map. */
interface HookResolver {
  resolveHook(siteId: string, hook: string, withTurnstile: boolean): Promise<HookResolution>;
  resolveCron(siteId: string, name: string, scheduledAt: number): Promise<CronFire | "paused" | null>;
}

/** A socket attachment stays far below the 16 KiB limit: V8 may keep a string at 2 bytes per UTF-16 unit. */
const ATTACHMENT_MAX_BYTES = 8 * 1024;
const NAME_MAX_CHARS = 80;
/** A client message is a small command; anything larger is ignored. */
const MESSAGE_MAX_CHARS = 1024;
/** Abuse caps for an Active Site DO: sockets per site, per principal/anonymous, and keys per scope. */
const MAX_SOCKETS = 200;
const MAX_SOCKETS_PER_PRINCIPAL = 10;
const MAX_ANONYMOUS_SOCKETS = 100;

const LEVELS: readonly unknown[] = ["view", "use", "control"] satisfies Level[];
const levelOf = (value: unknown): Level | null => (LEVELS.includes(value) ? (value as Level) : null);

function boundedViewer(viewer: LiveViewer): LiveViewer {
  const bounded = {
    principalId: viewer.principalId,
    name: viewer.name?.slice(0, NAME_MAX_CHARS) ?? null,
    level: viewer.level,
  };
  return JSON.stringify(bounded).length * 2 <= ATTACHMENT_MAX_BYTES
    ? bounded
    : { principalId: null, name: null, level: null };
}

function viewerOf(socket: WebSocket): LiveViewer {
  const attached = socket.deserializeAttachment() as Partial<LiveViewer> | null;
  return {
    principalId: typeof attached?.principalId === "string" ? attached.principalId : null,
    name: typeof attached?.name === "string" ? attached.name : null,
    level: levelOf(attached?.level),
  };
}

function parseViewer(header: string | null): LiveViewer | null {
  if (header === null) return null;
  try {
    const parsed = JSON.parse(header) as Partial<LiveViewer>;
    if (parsed.principalId !== null && typeof parsed.principalId !== "string") return null;
    if (parsed.name !== null && typeof parsed.name !== "string") return null;
    if (parsed.level !== null && levelOf(parsed.level) === null) return null;
    return { principalId: parsed.principalId, name: parsed.name, level: parsed.level ?? null };
  } catch {
    return null;
  }
}

export class SiteDO extends DurableObject {
  /** Calls of a rate-limited hook per visitor key; memory only, so a limit costs no write. */
  private readonly windows = new Map<string, { start: number; ms: number; count: number }>();
  /** Queued calls with an attempt under way, so an alarm and a flush never send one twice at the same time. */
  private readonly inflight = new Set<string>();
  /** The fields whose expression index this instance made already, so a read costs no `CREATE INDEX`. */
  private readonly indexed = new Set<string>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    for (const schema of SCHEMAS) ctx.storage.sql.exec(schema);
    // Plain `"ping"` keepalives answer `"pong"` without waking a hibernated DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private entry(scope: string, key: string): KvEntry | null {
    const [row] = this.ctx.storage.sql
      .exec<KvRow>(
        "SELECT value_json, version, updated_at, updated_by FROM kv WHERE scope = ? AND key = ?",
        scope,
        key,
      )
      .toArray();
    if (row === undefined) return null;
    return {
      value: JSON.parse(row.value_json) as Json,
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    };
  }

  /** RPC: one key, or null. */
  async read(scope: string, key: string): Promise<KvEntry | null> {
    return this.entry(scope, key);
  }

  /** RPC: one change, read and written with no await between, so two writers never interleave. */
  async write(write: KvWrite): Promise<KvWriteResult> {
    const { scope, key, change, ifMatch, by } = write;
    const sql = this.ctx.storage.sql;
    const current = this.entry(scope, key);
    if (!meets(current, ifMatch)) return { ok: false, reason: "conflict", current: viewOf(current) };
    const now = Date.now();
    if (change.kind === "delete") {
      if (current === null) return { ok: false, reason: "missing" };
      sql.exec("DELETE FROM kv WHERE scope = ? AND key = ?", scope, key);
      this.broadcast({ type: "kv", scope, key, value: null, version: 0, updatedAt: now, updatedBy: by });
      return { ok: true, entry: null };
    }
    if (current === null) {
      const [row] = sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM kv WHERE scope = ?", scope)
        .toArray();
      if ((row?.count ?? 0) >= MAX_KEYS_PER_SCOPE)
        return {
          ok: false,
          reason: "too-large",
          message: `This scope already holds the maximum of ${MAX_KEYS_PER_SCOPE} keys.`,
        };
    }
    let value: Json;
    try {
      value = change.kind === "put" ? change.value : mergePatch(current?.value, change.patch);
    } catch (error) {
      if (error instanceof PatchDepthError) return { ok: false, reason: "invalid", message: error.message };
      throw error;
    }
    const encoded = encodeValue(value);
    if ("problem" in encoded) return { ok: false, reason: "too-large", message: encoded.problem };
    const entry: KvEntry = { value, version: (current?.version ?? 0) + 1, updatedAt: now, updatedBy: by };
    sql.exec(
      `INSERT INTO kv (scope, key, value_json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      scope,
      key,
      encoded.json,
      entry.version,
      now,
      by,
    );
    this.broadcast({ type: "kv", scope, key, ...entry });
    return { ok: true, entry };
  }

  // ── Collections ────────────────────────────────────────────────────────────

  /**
   * One expression index per declared field, shared by every collection (`collection` leads it). Known limit: an index
   * that a config no longer declares stays until the site is purged; revisit if index storage matters.
   */
  private ensureIndexes(fields: readonly string[]): void {
    for (const field of fields) {
      if (this.indexed.has(field)) continue;
      const name = [...field].map((char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
      this.ctx.storage.sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_rows_${name} ON rows (collection, ${fieldSql(field)})`,
      );
      this.indexed.add(field);
    }
  }

  private rowRecord(collection: string, id: string): SiteRow | null {
    const [record] = this.ctx.storage.sql
      .exec<RowRecord>("SELECT * FROM rows WHERE collection = ? AND id = ?", collection, id)
      .toArray();
    return record === undefined ? null : rowOf(record);
  }

  /** RPC: one row, or null. */
  async getRow(collection: string, id: string): Promise<SiteRow | null> {
    return this.rowRecord(collection, id);
  }

  /** RPC: one page of a collection, filtered, sorted and limited in SQL. */
  async listRows(query: RowListQuery): Promise<RowPage | { readonly problem: string }> {
    const offset = decodeCursor(query.cursor);
    if (offset === null) return { problem: "The cursor is not one that kitshn made." };
    if (query.scope === "own" && query.principalId === null) return { rows: [], cursor: null };
    this.ensureIndexes(query.indexes);
    const where = ["collection = ?"];
    const bindings: (string | number | null)[] = [query.collection];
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
    const { by, dir } = query.sort;
    const column = by === "createdAt" ? "created_at" : by === "updatedAt" ? "updated_at" : fieldSql(by.field);
    const order = dir === "asc" ? "ASC" : "DESC";
    const records = this.ctx.storage.sql
      .exec<RowRecord>(
        `SELECT * FROM rows WHERE ${where.join(" AND ")} ORDER BY ${column} ${order}, id ${order} LIMIT ? OFFSET ?`,
        ...bindings,
        query.limit + 1,
        offset,
      )
      .toArray();
    const pageRecords = records.slice(0, query.limit);
    const rows: SiteRow[] = [];
    let pageBytes = 0;
    let budgetHit = false;
    for (const record of pageRecords) {
      const entryBytes = UTF8.encode(record.data_json).byteLength + 160;
      if (rows.length > 0 && pageBytes + entryBytes > MAX_PAGE_BYTES) {
        budgetHit = true;
        break;
      }
      pageBytes += entryBytes;
      rows.push(rowOf(record));
    }
    const more = records.length > query.limit || budgetHit;
    return {
      rows,
      cursor: more ? encodeCursor(offset + rows.length) : null,
    };
  }

  /** RPC: one row write. The guard, the precondition and the write run with no await between them. */
  async writeRow(write: RowWrite): Promise<RowWriteResult> {
    const { collection, change, ifMatch, guard } = write;
    const sql = this.ctx.storage.sql;
    this.ensureIndexes(write.indexes);
    const now = Date.now();
    const by = guard.caller.principalId;
    if (change.kind === "create") {
      if (!ruleAllows(guard.allow, guard.caller, undefined)) return { ok: false, reason: "refused" };
      const id = change.id ?? crypto.randomUUID();
      if (this.rowRecord(collection, id) !== null) return { ok: false, reason: "exists" };
      const [count] = sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM rows WHERE collection = ?", collection)
        .toArray();
      if ((count?.count ?? 0) >= MAX_ROWS_PER_COLLECTION)
        return {
          ok: false,
          reason: "full",
          message: `The collection ${collection} already holds the maximum of ${MAX_ROWS_PER_COLLECTION} rows.`,
        };
      const data = rowData(change.data);
      if ("problem" in data) return { ok: false, reason: data.reason, message: data.problem };
      sql.exec(
        `INSERT INTO rows (collection, id, data_json, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
        collection,
        id,
        data.json,
        by,
        now,
        now,
      );
      const row = this.rowRecord(collection, id) as SiteRow;
      this.broadcastRow({ type: "row", collection, id, action: "create", row }, guard.read, row.createdBy);
      return { ok: true, row };
    }
    const current = this.rowRecord(collection, change.id);
    if (current === null) return { ok: false, reason: "missing" };
    if (!ruleAllows(guard.allow, guard.caller, current.createdBy)) return { ok: false, reason: "refused" };
    if (!meets(current, ifMatch))
      return {
        ok: false,
        reason: "conflict",
        // Only a caller who may read the row sees its current value.
        current: ruleAllows(guard.read, guard.caller, current.createdBy) ? current : null,
      };
    if (change.kind === "delete") {
      sql.exec("DELETE FROM rows WHERE collection = ? AND id = ?", collection, change.id);
      this.broadcastRow(
        { type: "row", collection, id: change.id, action: "delete", row: null },
        guard.read,
        current.createdBy,
      );
      return { ok: true, row: null };
    }
    let value: Json;
    try {
      value = mergePatch(current.data, change.patch);
    } catch (error) {
      if (error instanceof PatchDepthError) return { ok: false, reason: "invalid", message: error.message };
      throw error;
    }
    const data = rowData(value);
    if ("problem" in data) return { ok: false, reason: data.reason, message: data.problem };
    sql.exec(
      "UPDATE rows SET data_json = ?, version = ?, updated_at = ? WHERE collection = ? AND id = ?",
      data.json,
      current.version + 1,
      now,
      collection,
      change.id,
    );
    const row = this.rowRecord(collection, change.id) as SiteRow;
    this.broadcastRow(
      { type: "row", collection, id: change.id, action: "update", row },
      guard.read,
      row.createdBy,
    );
    return { ok: true, row };
  }

  /** A `row` event goes only to the sockets whose viewer the read rule lets see that row. */
  private broadcastRow(
    message: Extract<LiveMessage, { type: "row" }>,
    read: RowRule,
    createdBy: string | null,
  ): void {
    const text = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets())
      if (ruleAllows(read, viewerOf(socket), createdBy)) send(socket, text);
  }

  // ── Named queries ──────────────────────────────────────────────────────────

  /**
   * RPC: one read-only query. It runs inside a transaction that always rolls back, so even a statement that slipped
   * past `sqlProblem` changes nothing. Known limit: a query that loops (a recursive CTE without a bound) runs until the
   * Durable Object's CPU limit ends it; only `control` declares queries.
   */
  async runQuery(
    sql: string,
    params: Readonly<Record<string, SqlParam>>,
  ): Promise<QueryResult | { readonly problem: string }> {
    const compiled = compileQuery(sql);
    if ("problem" in compiled) return compiled;
    const bindings = compiled.names.map((name) =>
      bindable(Object.hasOwn(params, name) ? params[name]! : null),
    );
    let result: QueryResult | null = null;
    try {
      this.ctx.storage.transactionSync(() => {
        const rows: Record<string, SqlParam>[] = [];
        let truncated = false;
        let queryBytes = 0;
        for (const record of this.ctx.storage.sql.exec(compiled.text, ...bindings)) {
          if (rows.length === MAX_QUERY_ROWS) {
            truncated = true;
            break;
          }
          // A blob has no JSON form; a query over these tables only makes one with a blob function.
          const row = Object.fromEntries(
            Object.entries(record).map(([column, value]) => [
              column,
              value instanceof ArrayBuffer ? null : value,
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

  /** RPC: records an upload whose bytes are in R2 already; refuses when count or byte quota is exceeded. */
  async recordUpload(
    upload: SiteUpload,
    maxTotalBytes: number = DEFAULT_MAX_TOTAL_UPLOAD_BYTES,
  ): Promise<"ok" | "count" | "quota"> {
    const sql = this.ctx.storage.sql;
    const [stats] = sql
      .exec<{ count: number; total: number }>(
        "SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS total FROM uploads",
      )
      .toArray();
    if ((stats?.count ?? 0) >= MAX_UPLOADS) return "count";
    if ((stats?.total ?? 0) + upload.sizeBytes > maxTotalBytes) return "quota";
    sql.exec(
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

  /** RPC: one upload, or null. */
  async getUpload(id: string): Promise<SiteUpload | null> {
    const [record] = this.ctx.storage.sql
      .exec<UploadRecord>("SELECT * FROM uploads WHERE id = ?", id)
      .toArray();
    return record === undefined ? null : uploadOf(record);
  }

  /** RPC: checks the delete rule against the stored upload and removes its row in one step. */
  async deleteUpload(id: string, rule: RowRule, caller: RuleCaller): Promise<UploadDeleteResult> {
    const upload = await this.getUpload(id);
    if (upload === null) return { ok: false, reason: "missing" };
    if (!ruleAllows(rule, caller, upload.createdBy)) return { ok: false, reason: "refused" };
    this.ctx.storage.sql.exec("DELETE FROM uploads WHERE id = ?", id);
    return { ok: true, upload };
  }

  /** RPC: how many uploads and their bytes. */
  async uploadStats(): Promise<{ readonly count: number; readonly totalBytes: number }> {
    const [stats] = this.ctx.storage.sql
      .exec<{ count: number; total: number }>(
        "SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS total FROM uploads",
      )
      .toArray();
    return { count: stats?.count ?? 0, totalBytes: stats?.total ?? 0 };
  }

  // ── Export, import and purge ───────────────────────────────────────────────

  /** RPC: every KV key, row and upload (without R2 keys), or null when UTF-8 size exceeds `MAX_EXPORT_BYTES`. */
  async exportSite(): Promise<SiteSnapshot | null> {
    const sql = this.ctx.storage.sql;
    const [size] = sql
      .exec<{ total: number }>(
        `SELECT (SELECT COALESCE(SUM(length(CAST(value_json AS BLOB)) + length(CAST(key AS BLOB)) + 128), 0) FROM kv) +
                (SELECT COALESCE(SUM(length(CAST(data_json AS BLOB)) + length(CAST(id AS BLOB)) + 160), 0) FROM rows) AS total`,
      )
      .toArray();
    if ((size?.total ?? 0) > MAX_EXPORT_BYTES) return null;
    const kv = sql
      .exec<{
        scope: string;
        key: string;
        value_json: string;
        version: number;
        updated_at: number;
        updated_by: string | null;
      }>("SELECT * FROM kv ORDER BY scope, key")
      .toArray()
      .map((row): SnapshotKv => ({
        scope: row.scope,
        key: row.key,
        value: JSON.parse(row.value_json) as Json,
        version: row.version,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
      }));
    const rows = sql
      .exec<RowRecord>("SELECT * FROM rows ORDER BY collection, created_at, id")
      .toArray()
      .map(rowOf);
    const uploads = sql
      .exec<UploadRecord>("SELECT * FROM uploads ORDER BY created_at, id")
      .toArray()
      .map((record) => {
        const { r2Key: _r2Key, ...upload } = uploadOf(record);
        return upload;
      });
    return { version: 1, kv, rows, uploads };
  }

  /** RPC: replaces the KV keys and the rows that the snapshot holds, all or nothing. Open pages read again. */
  async importSite(snapshot: SiteImport): Promise<{ readonly problem: string } | null> {
    const problem = importProblem(snapshot);
    if (problem !== null) return { problem };
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      if (snapshot.kv !== undefined) {
        sql.exec("DELETE FROM kv");
        for (const entry of snapshot.kv)
          sql.exec(
            "INSERT INTO kv (scope, key, value_json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)",
            entry.scope,
            entry.key,
            JSON.stringify(entry.value),
            entry.version,
            entry.updatedAt,
            entry.updatedBy,
          );
      }
      if (snapshot.rows !== undefined) {
        sql.exec("DELETE FROM rows");
        for (const row of snapshot.rows)
          sql.exec(
            `INSERT INTO rows (collection, id, data_json, version, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            row.collection,
            row.id,
            JSON.stringify(row.data),
            row.version,
            row.createdBy,
            row.createdAt,
            row.updatedAt,
          );
      }
    });
    // Close open live sockets with Service Restart so pages reconnect and re-read the imported data.
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(1012, "site imported");
      } catch {
        // Already closed.
      }
    }
    return null;
  }

  /**
   * RPC of the kernel, once the Undo window of a deleted site card ended: closes every socket and deletes all storage
   * and the alarm. The tables come back empty, so a late call still finds them.
   */
  async purgeAll(): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(1001, "site deleted");
      } catch {
        // Already closed.
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.windows.clear();
    this.inflight.clear();
    this.indexed.clear();
    for (const schema of SCHEMAS) this.ctx.storage.sql.exec(schema);
  }

  // ── Hooks ──────────────────────────────────────────────────────────────────

  /** How the object reaches the kernel; tests replace it. */
  protected resolver(): HookResolver {
    const kernel = (this.env as { KITSHN?: DurableObjectNamespace }).KITSHN;
    if (kernel === undefined) throw new Error("SiteDO has no KITSHN binding.");
    return kernel.getByName("kitshn") as unknown as HookResolver;
  }

  /** The `fetch` of an attempt, looked up at each call so a test spy applies. */
  protected fetcher(): Fetch {
    return (input, init) => fetch(input, init);
  }

  /**
   * RPC: one call against every bucket in its fixed window. False, and nothing counted, when any bucket is full. A new
   * object starts with no windows.
   */
  async rateLimit(
    buckets: readonly { readonly key: string; readonly max: number }[],
    windowSec: number,
  ): Promise<boolean> {
    const now = Date.now();
    const current = (key: string) => {
      const seen = this.windows.get(key);
      return seen !== undefined && now - seen.start < seen.ms ? seen : undefined;
    };
    if (buckets.some(({ key, max }) => (current(key)?.count ?? 0) >= max)) return false;
    for (const { key } of buckets) {
      const seen = current(key);
      if (seen !== undefined) seen.count++;
      else this.startWindow(key, now, windowSec * 1000);
    }
    return true;
  }

  private startWindow(key: string, now: number, ms: number): void {
    if (!this.windows.has(key) && this.windows.size >= MAX_RATE_WINDOWS) {
      for (const [each, window] of this.windows)
        if (now - window.start >= window.ms) this.windows.delete(each);
      // Every window is current: the oldest goes, so memory stays bounded and a flood forgets its oldest senders.
      for (const each of this.windows.keys()) {
        if (this.windows.size < MAX_RATE_WINDOWS) break;
        this.windows.delete(each);
      }
    }
    this.windows.set(key, { start: now, ms, count: 1 });
  }

  private row(id: string): DeliveryRow | null {
    const [row] = this.ctx.storage.sql
      .exec<DeliveryRow>("SELECT * FROM hook_deliveries WHERE id = ?", id)
      .toArray();
    return row ?? null;
  }

  private queueFull(): boolean {
    const [pending] = this.ctx.storage.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM hook_deliveries WHERE ${PENDING}`)
      .toArray();
    return (pending?.count ?? 0) >= MAX_PENDING;
  }

  /** RPC: stores a queued call, due now, so the alarm tries it at once. Null when the queue is full. */
  async enqueue(call: HookEnqueue): Promise<HookDelivery | null> {
    const sql = this.ctx.storage.sql;
    if (this.queueFull()) return null;
    const id = crypto.randomUUID();
    const now = Date.now();
    sql.exec(
      `INSERT INTO hook_deliveries (id, site_id, hook, status, attempts, max_attempts, next_retry_at, hop, target_card,
         target_place, payload_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      call.siteId,
      call.hook,
      call.maxAttempts,
      now,
      call.hop,
      call.targetCard,
      call.targetPlace,
      call.body,
      call.createdBy,
      now,
      now,
    );
    sql.exec(PRUNE_FINISHED, KEEP_FINISHED);
    const row = this.row(id) as DeliveryRow;
    this.broadcastHook(row);
    await this.schedule();
    return deliveryOf(row);
  }

  /** RPC: the newest queued calls first. */
  async deliveries(filter: {
    readonly hook?: string;
    readonly status?: DeliveryStatus;
    readonly limit: number;
  }): Promise<readonly HookDelivery[]> {
    const where: string[] = [];
    const bindings: (string | number)[] = [];
    if (filter.hook !== undefined) {
      where.push("hook = ?");
      bindings.push(filter.hook);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      bindings.push(filter.status);
    }
    const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
    return this.ctx.storage.sql
      .exec<Omit<DeliveryRow, "payload_json">>(
        `SELECT ${DELIVERY_COLUMNS} FROM hook_deliveries ${clause} ORDER BY created_at DESC, id LIMIT ?`,
        ...bindings,
        filter.limit,
      )
      .toArray()
      .map(deliveryOf);
  }

  /** RPC: a delivered or failed call goes back in the queue with fresh attempts, due now; null when it cannot. */
  async replay(id: string): Promise<HookDelivery | null | "full"> {
    const row = this.row(id);
    if (row === null || this.inflight.has(id) || (row.status !== "delivered" && row.status !== "failed"))
      return null;
    if (this.queueFull()) return "full";
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE hook_deliveries SET status = 'queued', attempts = 0, next_retry_at = ?, last_status = NULL,
         last_error = NULL, updated_at = ? WHERE id = ?`,
      now,
      now,
      id,
    );
    const queued = this.row(id) as DeliveryRow;
    this.broadcastHook(queued);
    await this.schedule();
    return deliveryOf(queued);
  }

  /**
   * RPC of the kernel: the machine of `placeId` connected again, so every waiting call to one of its cards comes due
   * in `FLUSH_DELAY_MS` instead of at its next retry. Returns how many calls it moved.
   */
  async flushTargetPlace(placeId: string): Promise<number> {
    const due = Date.now() + FLUSH_DELAY_MS;
    const moved = this.ctx.storage.sql.exec(
      `UPDATE hook_deliveries SET next_retry_at = ? WHERE ${PENDING} AND target_place = ? AND next_retry_at > ?`,
      due,
      placeId,
      due,
    ).rowsWritten;
    if (moved > 0) await this.schedule();
    return moved;
  }

  /**
   * RPC of the kernel after `site.configure`: the crons of the site. A new or changed schedule counts from now; a
   * cron that the config no longer holds goes.
   */
  async syncCrons(siteId: string, crons: readonly CronSchedule[]): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const names = new Set(crons.slice(0, MAX_CRONS).map((cron) => cron.name));
    for (const { name } of sql.exec<{ name: string }>("SELECT name FROM cron_state").toArray())
      if (!names.has(name)) sql.exec("DELETE FROM cron_state WHERE name = ?", name);
    for (const cron of crons.slice(0, MAX_CRONS)) {
      const [current] = sql.exec<CronRow>("SELECT * FROM cron_state WHERE name = ?", cron.name).toArray();
      if (current?.schedule === cron.schedule && current.site_id === siteId) continue;
      sql.exec(
        `INSERT INTO cron_state (name, site_id, schedule, last_run_at, next_run_at) VALUES (?, ?, ?, NULL, ?)
         ON CONFLICT (name) DO UPDATE SET site_id = excluded.site_id, schedule = excluded.schedule,
           next_run_at = excluded.next_run_at`,
        cron.name,
        siteId,
        cron.schedule,
        nextCronTime(cron.schedule, now),
      );
    }
    await this.schedule();
  }

  /** RPC (tests and diagnostics): the crons and their next runs. */
  async crons(): Promise<
    readonly { name: string; schedule: string; lastRunAt: number | null; nextRunAt: number | null }[]
  > {
    return this.ctx.storage.sql
      .exec<CronRow>("SELECT * FROM cron_state ORDER BY name")
      .toArray()
      .map((row) => ({
        name: row.name,
        schedule: row.schedule,
        lastRunAt: row.last_run_at,
        nextRunAt: row.next_run_at,
      }));
  }

  /**
   * Runs every due cron once. Each one moves to its next run from now before it fires, so a crash or a failed run
   * never fires the same run twice, and a Pause or a long sleep skips the missed runs instead of sending a backlog.
   */
  private async runCrons(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due = sql
      .exec<CronRow>(
        "SELECT * FROM cron_state WHERE next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?",
        now,
        MAX_CRONS,
      )
      .toArray();
    for (const row of due)
      sql.exec(
        "UPDATE cron_state SET next_run_at = ?, last_run_at = ? WHERE name = ?",
        nextCronTime(row.schedule, now),
        now,
        row.name,
      );
    await Promise.all(
      due.map((row) =>
        this.fireCron(row, now).catch((error: unknown) => {
          console.error(`v3 site cron ${row.name} failed`, error);
        }),
      ),
    );
  }

  /** One cron run: the kernel resolves what it sends; a `queue` hook queues it, a `sync` hook sends it once now. */
  private async fireCron(row: CronRow, now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const fire = await this.resolver().resolveCron(row.site_id, row.name, row.next_run_at ?? now);
    if (fire === null) {
      sql.exec("DELETE FROM cron_state WHERE name = ?", row.name);
      return;
    }
    if (fire === "paused") return;
    if (fire.schedule !== row.schedule)
      sql.exec(
        "UPDATE cron_state SET schedule = ?, next_run_at = ? WHERE name = ?",
        fire.schedule,
        nextCronTime(fire.schedule, now),
        row.name,
      );
    if (fire.delivery === "queue") {
      const queued = await this.enqueue({
        siteId: row.site_id,
        hook: fire.hook,
        body: fire.body,
        hop: 0,
        maxAttempts: fire.maxAttempts,
        targetCard: null,
        targetPlace: null,
        createdBy: null,
      });
      if (queued === null) console.warn(`v3 site cron ${row.name} dropped: the hook queue is full`);
      return;
    }
    const resolution = await this.resolver().resolveHook(row.site_id, fire.hook, false);
    if (!resolution.ok) {
      console.warn(`v3 site cron ${row.name} not sent: ${resolution.code}`);
      return;
    }
    const outcome = await deliver(resolution.dispatch, fire.body, 0, this.fetcher());
    if (!outcome.ok) console.warn(`v3 site cron ${row.name} got ${outcome.status ?? outcome.error}`);
  }

  /** The alarm tries every due call (at most `ATTEMPTS_PER_RUN`) and runs every due cron, then plans the next one. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const due = this.ctx.storage.sql
      .exec<DeliveryRow>(
        `SELECT * FROM hook_deliveries WHERE ${PENDING} AND next_retry_at <= ? ORDER BY next_retry_at LIMIT ?`,
        now,
        ATTEMPTS_PER_RUN + this.inflight.size,
      )
      .toArray()
      .filter((row) => !this.inflight.has(row.id))
      .slice(0, ATTEMPTS_PER_RUN);
    await Promise.all([...due.map((row) => this.attempt(row)), this.runCrons(now)]);
    await this.schedule();
  }

  /**
   * K-1302: one alarm, for the next due call that no attempt holds or the next cron run, whichever comes first. A call
   * under way keeps its due time, so a restart in the middle of an attempt tries it again (at least once, never lost);
   * while one runs, a safety alarm stays.
   */
  private async schedule(): Promise<void> {
    const waiting = this.ctx.storage.sql
      .exec<{ id: string; next_retry_at: number | null }>(
        `SELECT id, next_retry_at FROM hook_deliveries WHERE ${PENDING}`,
      )
      .toArray()
      .filter((row) => !this.inflight.has(row.id) && row.next_retry_at !== null)
      .reduce<number | null>(
        (min, row) => (min === null || row.next_retry_at! < min ? row.next_retry_at : min),
        null,
      );
    const safety = this.inflight.size > 0 ? Date.now() + SAFETY_ALARM_MS : null;
    const [cron] = this.ctx.storage.sql
      .exec<{ next: number | null }>("SELECT MIN(next_run_at) AS next FROM cron_state")
      .toArray();
    const times = [waiting, safety, cron?.next ?? null].filter((time): time is number => time !== null);
    const next = times.length === 0 ? null : Math.min(...times);
    const current = await this.ctx.storage.getAlarm();
    if (next === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  /**
   * One attempt of a waiting call: resolve where it goes now, send it, and write the result. A held problem (Pause, an
   * offline machine, a token not made yet) waits without spending an attempt. Never throws.
   */
  private async attempt(row: DeliveryRow): Promise<void> {
    this.inflight.add(row.id);
    let outcome: Pick<DeliveryOutcome, "ok" | "retryable" | "status" | "error">;
    let target = { card: row.target_card, place: row.target_place };
    let hold: number | null = null;
    try {
      const resolution = await this.resolver().resolveHook(row.site_id, row.hook, false);
      if (resolution.ok) {
        target = { card: resolution.targetCard, place: resolution.targetPlace };
        const dispatch = {
          ...resolution.dispatch,
          // Each attempt names its call, so a target can drop a second copy (delivery is at least once).
          headers: { ...resolution.dispatch.headers, [DELIVERY_ID_HEADER]: row.id },
        };
        outcome = await deliver(dispatch, row.payload_json, row.hop, this.fetcher());
      } else {
        hold = holdMs(resolution.code);
        if (resolution.held !== undefined)
          target = { card: resolution.held.targetCard, place: resolution.held.targetPlace };
        outcome = { ok: false, retryable: !resolution.permanent, status: null, error: resolution.message };
      }
    } catch (error) {
      console.error(`v3 site hook ${row.hook} attempt failed`, error);
      outcome = { ok: false, retryable: true, status: null, error: "kitshn could not resolve the hook." };
    }
    try {
      // The row may have gone (pruned) or changed while the attempt ran.
      const current = this.row(row.id);
      if (current === null || current.attempts !== row.attempts || current.updated_at !== row.updated_at)
        return;
      const now = Date.now();
      // Held calls (paused / offline / token-pending) do not spend retry attempts, but expire after 7 days so a
      // permanently offline target cannot fill the site's pending queue forever.
      const MAX_HOLD_AGE_MS = 7 * 24 * 60 * 60 * 1000;
      if (hold !== null && now - row.created_at < MAX_HOLD_AGE_MS) {
        // The status and attempts stay; update target_card/target_place so a moved card still flushes on reconnect.
        this.ctx.storage.sql.exec(
          `UPDATE hook_deliveries SET next_retry_at = ?, last_error = ?, target_card = ?, target_place = ?,
             updated_at = ? WHERE id = ?`,
          now + hold,
          outcome.error,
          target.card,
          target.place,
          now,
          row.id,
        );
        return;
      }
      if (hold !== null) {
        this.ctx.storage.sql.exec(
          `UPDATE hook_deliveries SET status = 'failed', next_retry_at = NULL, last_error = ?,
             target_card = ?, target_place = ?, updated_at = ? WHERE id = ?`,
          "Held delivery expired.",
          target.card,
          target.place,
          now,
          row.id,
        );
        this.ctx.storage.sql.exec(PRUNE_FINISHED, KEEP_FINISHED);
        const expired = this.row(row.id);
        if (expired !== null) this.broadcastHook(expired);
        return;
      }
      const attempts = row.attempts + 1;
      const status: DeliveryStatus = outcome.ok
        ? "delivered"
        : !outcome.retryable || attempts >= row.max_attempts
          ? "failed"
          : "retrying";
      this.ctx.storage.sql.exec(
        `UPDATE hook_deliveries SET status = ?, attempts = ?, next_retry_at = ?, last_status = ?, last_error = ?,
           target_card = ?, target_place = ?, updated_at = ? WHERE id = ?`,
        status,
        attempts,
        status === "retrying" ? now + retryDelayMs(attempts) : null,
        outcome.status,
        outcome.error,
        target.card,
        target.place,
        now,
        row.id,
      );
      if (status !== "retrying") this.ctx.storage.sql.exec(PRUNE_FINISHED, KEEP_FINISHED);
      const written = this.row(row.id);
      if (written !== null) this.broadcastHook(written);
    } finally {
      this.inflight.delete(row.id);
    }
  }

  /** A `hook` event goes to every socket, without who sent the call or its error text. */
  private broadcastHook(row: Omit<DeliveryRow, "payload_json">): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const message: LiveMessage = {
      type: "hook",
      delivery: {
        id: row.id,
        hook: row.hook,
        status: row.status,
        attempts: row.attempts,
        lastStatus: row.last_status,
        updatedAt: row.updated_at,
      },
    };
    const text = JSON.stringify(message);
    for (const socket of sockets) send(socket, text);
  }

  /** RPC: disconnect open live sockets when Lockdown or a grant change revokes access. */
  async closeSockets(onlyAnonymous = false): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    const kept: WebSocket[] = [];
    let closedAny = false;
    for (const socket of sockets) {
      const viewer = viewerOf(socket);
      if (onlyAnonymous && viewer.principalId !== null) {
        kept.push(socket);
        continue;
      }
      closedAny = true;
      try {
        socket.close(1008, "access changed");
      } catch {
        // Already closed.
      }
    }
    if (closedAny && kept.length > 0) this.sendPresence(kept);
  }

  /** The live upgrade of a viewer that the router proved. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket.", { status: 426 });
    const viewer = parseViewer(request.headers.get(VIEWER_HEADER));
    if (viewer === null) return new Response("No viewer.", { status: 400 });
    const open = this.ctx.getWebSockets();
    if (open.length >= MAX_SOCKETS)
      return new Response("Too many live connections on this site.", { status: 429 });
    const sameViewer = open.filter((socket) => viewerOf(socket).principalId === viewer.principalId).length;
    const cap = viewer.principalId === null ? MAX_ANONYMOUS_SOCKETS : MAX_SOCKETS_PER_PRINCIPAL;
    if (sameViewer >= cap)
      return new Response("Too many live connections for this visitor.", { status: 429 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(boundedViewer(viewer));
    this.sendPresence(this.ctx.getWebSockets());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** `{"type":"ping"}` answers the sender with the presence; nothing else from a client counts. */
  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string" || data.length > MESSAGE_MAX_CHARS) return;
    let type: unknown;
    try {
      type = (JSON.parse(data) as { type?: unknown }).type;
    } catch {
      return;
    }
    if (type === "ping") this.sendPresence(this.ctx.getWebSockets(), [socket]);
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    this.left(socket);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.left(socket);
  }

  private left(socket: WebSocket): void {
    this.sendPresence(this.ctx.getWebSockets().filter((each) => each !== socket));
  }

  /**
   * Presence lives in the socket attachments only, so it costs no SQLite write and survives hibernation. Each open
   * socket counts; a closing one is left out by the caller.
   */
  private presence(sockets: readonly WebSocket[]): LiveMessage {
    const members = new Map<string, { principalId: string; name: string; sockets: number }>();
    let anonymous = 0;
    for (const socket of sockets) {
      const viewer = viewerOf(socket);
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

  /** Sends the presence of `roster` to `targets`: every socket of the roster, or the one that pinged. */
  private sendPresence(roster: readonly WebSocket[], targets: readonly WebSocket[] = roster): void {
    const text = JSON.stringify(this.presence(roster));
    for (const socket of targets) send(socket, text);
  }

  /**
   * A `kv` event goes to every socket that may see its scope: all for `shared`, only the owner's for a personal one.
   * Known limit: a socket keeps its viewer until it closes, so a revoked Wire stops its events only at the next
   * connect. Revisit when grant changes reach Active Sites.
   */
  private broadcast(message: Extract<LiveMessage, { type: "kv" }>): void {
    const text = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets())
      if (receives(viewerOf(socket), message.scope)) send(socket, text);
  }
}

function send(socket: WebSocket, text: string): void {
  try {
    socket.send(text);
  } catch {
    // A socket that closed meanwhile misses the event; the client reads fresh values when it connects again.
  }
}

/** The Cloudflare `ActiveSiteBackend` of one card. Naming the object creates nothing until the first call. */
export function cloudflareSiteBackend(
  namespace: DurableObjectNamespace<SiteDO>,
  cardId: string,
): ActiveSiteBackend {
  // The RPC stub types recurse through `Json`, which TypeScript cannot follow; the methods of `SiteDO` are the contract.
  const stub = namespace.getByName(cardId) as unknown as Pick<
    SiteDO,
    | "read"
    | "write"
    | "fetch"
    | "rateLimit"
    | "enqueue"
    | "deliveries"
    | "replay"
    | "getRow"
    | "listRows"
    | "writeRow"
    | "runQuery"
    | "recordUpload"
    | "getUpload"
    | "deleteUpload"
    | "uploadStats"
    | "exportSite"
    | "importSite"
  >;
  return {
    read: (scope, key) => stub.read(scope, key),
    write: (write) => stub.write(write),
    rateLimit: (buckets, windowSec) => stub.rateLimit(buckets, windowSec),
    enqueue: (call) => stub.enqueue(call),
    deliveries: (filter) => stub.deliveries(filter),
    replay: (id) => stub.replay(id),
    getRow: (collection, id) => stub.getRow(collection, id),
    listRows: (query) => stub.listRows(query),
    writeRow: (write) => stub.writeRow(write),
    runQuery: (sql, params) => stub.runQuery(sql, params),
    recordUpload: (upload, maxTotalBytes) => stub.recordUpload(upload, maxTotalBytes),
    getUpload: (id) => stub.getUpload(id),
    deleteUpload: (id, rule, caller) => stub.deleteUpload(id, rule, caller),
    uploadStats: () => stub.uploadStats(),
    exportSite: () => stub.exportSite(),
    importSite: (snapshot) => stub.importSite(snapshot),
    live: (request, viewer) => {
      // Only the upgrade headers pass: the object trusts the viewer header, so the client's headers stay behind.
      const headers = new Headers({ [VIEWER_HEADER]: JSON.stringify(viewer) });
      for (const name of [
        "upgrade",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
      ]) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      return stub.fetch(new Request(request.url, { headers }));
    },
  };
}
