// The Active Site runtime of `kitshn try` (K-815): a local front server that answers `/_kitshn/*` like the Worker
// (`packages/edge/src/v3/shared/site-router.ts`) and passes every other path to `wrangler dev`. It calls no kitshn server and
// no Cloudflare API. Its storage is one SQLite file with the tables of `SiteDO`, so named queries run as they do there.
// The caller is always one signed-in person with control ("local-dev"): try has no Access, Wires or Members.
// Known limits, to revisit when a test of them matters: no rate limits, Turnstile, Pause or other callers; a hook, op
// button or notification is printed and answered, never sent.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DatabaseSync } from "node:sqlite";
import { CliError } from "../cli-error.ts";
import {
  ACTIVE_PREFIX,
  DEFAULT_HOOK_BODY_BYTES,
  DEFAULT_LIST_LIMIT,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_TOTAL_UPLOAD_BYTES,
  FIELD_PATTERN,
  HOP_HEADER,
  INBOUND_SECRET_HEADER,
  MAX_HOPS,
  MAX_KEYS_PER_SCOPE,
  MAX_LIST_LIMIT,
  MAX_QUERY_PARAM_CHARS,
  MAX_QUERY_ROWS,
  MAX_ROWS_PER_COLLECTION,
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES,
  MAX_VALUE_BYTES,
  MAX_WHERE_FILTERS,
  ME_PARAM,
  PatchDepthError,
  ROW_ID_PATTERN,
  SHARED_SCOPE,
  STATE_KEY,
  TURNSTILE_HEADER,
  byteRange,
  byteRangeHeaders,
  compileQuery,
  downloadsOnly,
  encodeValue,
  etagOf,
  hasActiveFeatures,
  hookBody,
  isJsonObject,
  keyProblem,
  meets,
  mergePatch,
  nextCronTime,
  cronPayload,
  notifyMessage,
  opButtonInput,
  parseHop,
  parseIfMatch,
  personalScope,
  readScope,
  receives,
  rowData,
  ruleAllows,
  rulesOf,
  safeContentType,
  safeFilename,
  sortBy,
  takeTurnstile,
  uploadRulesOf,
  viewOf,
  type ActiveConfig,
  type EntryView,
  type HookDelivery,
  type Json,
  type JsonObject,
  type KvEntry,
  type KvWrite,
  type KvWriteResult,
  type LiveMessage,
  type LiveViewer,
  type QueryResult,
  type RowChange,
  type RowListQuery,
  type RowPage,
  type RowRule,
  type RowWrite,
  type RowWriteResult,
  type RuleCaller,
  type SiteRow,
  type SiteUpload,
  type SqlParam,
} from "@kitshn/core/active-site";
import { SDK_SOURCE } from "../../../edge/src/v3/shared/site-sdk.ts";

/** The one caller of `kitshn try`: what `/_kitshn/me` answers. */
export const LOCAL_CALLER = {
  signedIn: true,
  principalId: "local-dev",
  leafId: "local-dev",
  name: "Local Dev",
  kind: "person",
  sets: [] as string[],
  level: "control",
} as const;
const caller: RuleCaller = { level: LOCAL_CALLER.level, principalId: LOCAL_CALLER.principalId };
const viewer: LiveViewer = {
  principalId: LOCAL_CALLER.principalId,
  name: LOCAL_CALLER.name,
  level: "control",
};

export const REQUESTED_HEADER = "x-kitshn-requested";
const MAX_BODY_BYTES = MAX_VALUE_BYTES + 1024;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const MUTATING: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...HEADERS, ...headers } });
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  json({ error: { code, message }, ...extra }, status);
const noContent = () => new Response(null, { status: 204, headers: HEADERS });
const featureOff = (feature: string) =>
  fail(404, "not-found", `This site does not turn on ${feature} (site.configure).`);

/** CSRF, as the Worker checks it: `X-Kitshn-Requested: 1`, and an `Origin` of the site or a same-origin fetch. */
export function sameSiteWrite(request: Request, url: URL): boolean {
  if (request.headers.get(REQUESTED_HEADER) !== "1") return false;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  const origin = request.headers.get("origin");
  return origin !== null ? origin === url.origin : fetchSite === "same-origin";
}

/** The same-origin path of a `next` parameter, or null for one that leaves the site. */
function safeNext(next: string | null, origin: string): string | null {
  if (next === null || next === "") return "/";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /\p{Cc}/u.test(next))
    return null;
  try {
    const target = new URL(next, origin);
    return target.origin === origin ? `${target.pathname}${target.search}${target.hash}` : null;
  } catch {
    return null;
  }
}

async function readBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<{ value: Json } | Response> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > maxBytes)
    return fail(413, "too-large", `A body holds at most ${maxBytes} bytes.`);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) return fail(413, "too-large", `A body holds at most ${maxBytes} bytes.`);
  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) as Json };
  } catch {
    return fail(400, "invalid", "The body is not JSON.");
  }
}

const own = <T>(record: Readonly<Record<string, T>> | undefined, name: string): T | undefined =>
  record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined;
const isScalar = (value: Json): value is SqlParam => value === null || typeof value !== "object";
const bindable = (value: SqlParam): string | number | null =>
  typeof value === "boolean" ? (value ? 1 : 0) : value;

// ── Storage: the tables of `SiteDO` in one SQLite file ───────────────────────

const SCHEMAS = [
  `CREATE TABLE IF NOT EXISTS kv (scope TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY (scope, key))`,
  `CREATE TABLE IF NOT EXISTS rows (collection TEXT NOT NULL, id TEXT NOT NULL, data_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (collection, id))`,
  `CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, filename TEXT NOT NULL,
    content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_by TEXT, created_at INTEGER NOT NULL)`,
];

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
  data: JSON.parse(record.data_json) as JsonObject,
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

function fieldSql(field: string): string {
  if (!FIELD_PATTERN.test(field)) throw new Error(`${JSON.stringify(field)} is not a field name.`);
  return `json_extract(data_json, '$.${field}')`;
}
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

/** One open live socket: who holds it and how to send it a message. */
interface LiveSocket {
  readonly viewer: LiveViewer;
  readonly send: (text: string) => void;
}

/** The store of one local site, with the calls of `ActiveSiteBackend` that the routes need. */
class LocalSite {
  readonly sockets = new Set<LiveSocket>();
  readonly deliveries: HookDelivery[] = [];
  private readonly db: DatabaseSync;
  readonly uploadsDir: string;

  constructor(db: DatabaseSync, uploadsDir: string) {
    this.db = db;
    this.uploadsDir = uploadsDir;
    for (const schema of SCHEMAS) db.exec(schema);
  }

  broadcast(message: LiveMessage, may: (viewer: LiveViewer) => boolean = () => true) {
    const text = JSON.stringify(message);
    for (const socket of this.sockets) if (may(socket.viewer)) socket.send(text);
  }

  presence() {
    const members = new Map<string, { principalId: string; name: string; sockets: number }>();
    let anonymous = 0;
    for (const { viewer: each } of this.sockets) {
      if (each.principalId === null) anonymous++;
      else {
        const member = members.get(each.principalId) ?? {
          principalId: each.principalId,
          name: each.name ?? each.principalId,
          sockets: 0,
        };
        member.sockets++;
        members.set(each.principalId, member);
      }
    }
    this.broadcast({ type: "presence", members: [...members.values()], anonymous });
  }

  read(scope: string, key: string): KvEntry | null {
    const row = this.db
      .prepare("SELECT value_json, version, updated_at, updated_by FROM kv WHERE scope = ? AND key = ?")
      .get(scope, key) as
      { value_json: string; version: number; updated_at: number; updated_by: string | null } | undefined;
    return row === undefined
      ? null
      : {
          value: JSON.parse(row.value_json) as Json,
          version: row.version,
          updatedAt: row.updated_at,
          updatedBy: row.updated_by,
        };
  }

  write({ scope, key, change, ifMatch, by }: KvWrite): KvWriteResult {
    const current = this.read(scope, key);
    if (!meets(current, ifMatch)) return { ok: false, reason: "conflict", current: viewOf(current) };
    const now = Date.now();
    const may = (each: LiveViewer) => receives(each, scope);
    if (change.kind === "delete") {
      if (current === null) return { ok: false, reason: "missing" };
      this.db.prepare("DELETE FROM kv WHERE scope = ? AND key = ?").run(scope, key);
      this.broadcast({ type: "kv", scope, key, value: null, version: 0, updatedAt: now, updatedBy: by }, may);
      return { ok: true, entry: null };
    }
    if (current === null) {
      const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM kv WHERE scope = ?").get(scope) as {
        count: number;
      };
      if (count >= MAX_KEYS_PER_SCOPE)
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
    this.db
      .prepare(
        `INSERT INTO kv (scope, key, value_json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope, key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(scope, key, encoded.json, entry.version, now, by);
    this.broadcast({ type: "kv", scope, key, ...entry }, may);
    return { ok: true, entry };
  }

  getRow(collection: string, id: string): SiteRow | null {
    const record = this.db
      .prepare("SELECT * FROM rows WHERE collection = ? AND id = ?")
      .get(collection, id) as RowRecord | undefined;
    return record === undefined ? null : rowOf(record);
  }

  listRows(query: RowListQuery): RowPage | { readonly problem: string } {
    const offset = decodeCursor(query.cursor);
    if (offset === null) return { problem: "The cursor is not one that kitshn made." };
    if (query.scope === "own" && query.principalId === null) return { rows: [], cursor: null };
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
    const records = this.db
      .prepare(
        `SELECT * FROM rows WHERE ${where.join(" AND ")} ORDER BY ${column} ${order}, id ${order} LIMIT ? OFFSET ?`,
      )
      .all(...bindings, query.limit + 1, offset) as RowRecord[];
    const rows = records.slice(0, query.limit).map(rowOf);
    return { rows, cursor: records.length > query.limit ? encodeCursor(offset + rows.length) : null };
  }

  private broadcastRow(
    message: Extract<LiveMessage, { type: "row" }>,
    read: RowRule,
    createdBy: string | null,
  ) {
    this.broadcast(message, (each) => ruleAllows(read, each, createdBy));
  }

  writeRow({ collection, change, ifMatch, guard }: RowWrite): RowWriteResult {
    const now = Date.now();
    const by = guard.caller.principalId;
    if (change.kind === "create") {
      if (!ruleAllows(guard.allow, guard.caller, undefined)) return { ok: false, reason: "refused" };
      const id = change.id ?? randomUUID();
      if (this.getRow(collection, id) !== null) return { ok: false, reason: "exists" };
      const { count } = this.db
        .prepare("SELECT COUNT(*) AS count FROM rows WHERE collection = ?")
        .get(collection) as { count: number };
      if (count >= MAX_ROWS_PER_COLLECTION)
        return {
          ok: false,
          reason: "full",
          message: `The collection ${collection} already holds the maximum of ${MAX_ROWS_PER_COLLECTION} rows.`,
        };
      const data = rowData(change.data);
      if ("problem" in data) return { ok: false, reason: data.reason, message: data.problem };
      this.db
        .prepare(
          `INSERT INTO rows (collection, id, data_json, version, created_by, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(collection, id, data.json, by, now, now);
      const row = this.getRow(collection, id)!;
      this.broadcastRow({ type: "row", collection, id, action: "create", row }, guard.read, row.createdBy);
      return { ok: true, row };
    }
    const current = this.getRow(collection, change.id);
    if (current === null) return { ok: false, reason: "missing" };
    if (!ruleAllows(guard.allow, guard.caller, current.createdBy)) return { ok: false, reason: "refused" };
    if (!meets(current, ifMatch))
      return {
        ok: false,
        reason: "conflict",
        current: ruleAllows(guard.read, guard.caller, current.createdBy) ? current : null,
      };
    if (change.kind === "delete") {
      this.db.prepare("DELETE FROM rows WHERE collection = ? AND id = ?").run(collection, change.id);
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
    this.db
      .prepare("UPDATE rows SET data_json = ?, version = ?, updated_at = ? WHERE collection = ? AND id = ?")
      .run(data.json, current.version + 1, now, collection, change.id);
    const row = this.getRow(collection, change.id)!;
    this.broadcastRow(
      { type: "row", collection, id: change.id, action: "update", row },
      guard.read,
      row.createdBy,
    );
    return { ok: true, row };
  }

  /** One read-only query in a transaction that always rolls back, as `SiteDO` runs it. */
  runQuery(
    sql: string,
    params: Readonly<Record<string, SqlParam>>,
  ): QueryResult | { readonly problem: string } {
    const compiled = compileQuery(sql);
    if ("problem" in compiled) return compiled;
    const bindings = compiled.names.map((name) =>
      bindable(Object.hasOwn(params, name) ? params[name]! : null),
    );
    this.db.exec("BEGIN");
    try {
      const rows: Record<string, SqlParam>[] = [];
      let truncated = false;
      for (const record of this.db.prepare(compiled.text).iterate(...bindings)) {
        if (rows.length === MAX_QUERY_ROWS) {
          truncated = true;
          break;
        }
        rows.push(
          Object.fromEntries(
            Object.entries(record as Record<string, unknown>).map(([column, value]) => [
              column,
              value instanceof Uint8Array ? null : (value as SqlParam),
            ]),
          ),
        );
      }
      return { rows, truncated };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : String(error) };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  recordUpload(upload: SiteUpload, maxTotalBytes: number): "ok" | "quota" {
    const { total } = this.db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM uploads").get() as {
      total: number;
    };
    if (total + upload.sizeBytes > maxTotalBytes) return "quota";
    this.db
      .prepare(
        `INSERT INTO uploads (id, r2_key, filename, content_type, size_bytes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
    const record = this.db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as UploadRecord | undefined;
    return record === undefined ? null : uploadOf(record);
  }

  deleteUpload(id: string, rule: RowRule): "ok" | "refused" | "missing" {
    const upload = this.getUpload(id);
    if (upload === null) return "missing";
    if (!ruleAllows(rule, caller, upload.createdBy)) return "refused";
    this.db.prepare("DELETE FROM uploads WHERE id = ?").run(id);
    rmSync(join(this.uploadsDir, id), { recursive: true, force: true });
    return "ok";
  }

  /** A queued hook call: it waits, then counts as delivered, since try sends it nowhere. */
  enqueue(hook: string, maxAttempts: number): HookDelivery {
    const now = Date.now();
    const delivery: HookDelivery = {
      id: randomUUID(),
      hook,
      status: "queued",
      attempts: 0,
      maxAttempts,
      nextRetryAt: now,
      targetCard: null,
      targetPlace: null,
      lastStatus: null,
      lastError: null,
      createdBy: LOCAL_CALLER.principalId,
      createdAt: now,
      updatedAt: now,
    };
    this.deliveries.push(delivery);
    setTimeout(() => {
      const done = {
        ...delivery,
        status: "delivered" as const,
        attempts: 1,
        lastStatus: 200,
        updatedAt: Date.now(),
      };
      this.deliveries[this.deliveries.indexOf(delivery)] = done;
      const { id, status, attempts, lastStatus, updatedAt } = done;
      this.broadcast({ type: "hook", delivery: { id, hook, status, attempts, lastStatus, updatedAt } });
    }, 50).unref();
    return delivery;
  }
}

// ── Routes ───────────────────────────────────────────────────────────────────

export interface ActiveTryOptions {
  readonly config: ActiveConfig;
  /** The card of the app, for the hook envelope. */
  readonly cardId: string;
  /** Where the SQLite file and the uploads live. */
  readonly dataDir: string;
  /** The values of `.env.local` and `--env`: the secrets of inbound webhooks, by key. */
  readonly secrets: Readonly<Record<string, string>>;
  readonly log: (line: string) => void;
}

const preview = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

/** The `/_kitshn/*` routes of one local site, as Web `Request` to `Response`. */
export class ActiveTrySite {
  readonly site: LocalSite;
  private readonly config: ActiveConfig;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly options: ActiveTryOptions;

  constructor(options: ActiveTryOptions, db: DatabaseSync) {
    this.options = options;
    this.config = options.config;
    this.site = new LocalSite(db, join(options.dataDir, "uploads"));
    mkdirSync(this.site.uploadsDir, { recursive: true });
  }

  /** Starts each cron on its schedule (UTC); each run calls its hook as the Worker does. */
  startCrons() {
    for (const [name, cron] of Object.entries(this.config.crons ?? {})) {
      const arm = (after: number) => {
        const at = nextCronTime(cron.schedule, after);
        if (at === null) return;
        const timer = setTimeout(() => {
          this.callHook(cron.hook, cronPayload(name, at, cron.payload), 0, `cron ${name}`);
          arm(at);
        }, at - Date.now());
        timer.unref();
        this.timers.push(timer);
      };
      arm(Date.now());
      this.options.log(`cron ${name}: "${cron.schedule}" (UTC) calls the hook ${cron.hook}.`);
    }
  }

  stop() {
    for (const timer of this.timers) clearTimeout(timer);
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.slice(ACTIVE_PREFIX.length);
    const config = this.config;
    if (path === "me") return request.method === "GET" ? this.me() : fail(405, "invalid", "Use GET.");
    if (path === "sdk.js") {
      if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "invalid", "Use GET.");
      return new Response(request.method === "HEAD" ? null : SDK_SOURCE, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "x-content-type-options": "nosniff",
        },
      });
    }
    // try has no Access session, so a logout just goes home.
    if (path === "logout")
      return request.method === "GET"
        ? new Response(null, { status: 302, headers: { ...HEADERS, location: "/" } })
        : fail(405, "invalid", "Use GET.");
    if (path === "login" || path === "login/passkey") {
      if (request.method !== "GET") return fail(405, "invalid", "Use GET.");
      const next = safeNext(url.searchParams.get("next"), url.origin);
      if (next === null) return fail(400, "invalid", "next is a path of this site.");
      return new Response(null, { status: 302, headers: { ...HEADERS, location: next } });
    }
    if (path.startsWith("op/")) return this.opButton(request, url, path.slice("op/".length));
    if (path.startsWith("ask/"))
      return request.method === "GET"
        ? fail(404, "not-found", "No such Ask of yours: kitshn try never asks.")
        : fail(405, "invalid", "Use GET.");
    if (path.startsWith("in/")) return this.inbound(request, url, path.slice("in/".length));
    if (path === "notify") return this.notify(request, url);
    if (path.startsWith("hook/")) return this.hook(request, url, path.slice("hook/".length));
    if (path.startsWith("data/")) return this.data(request, url, path.slice("data/".length));
    if (path.startsWith("query/")) return this.query(request, url, path.slice("query/".length));
    if (path === "uploads" || path.startsWith("uploads/"))
      return this.uploads(request, url, path.slice("uploads/".length));
    if (path === "live")
      return config.live === true ? fail(426, "invalid", "Expected a WebSocket.") : featureOff("live");
    if (path === "state")
      return config.state === true
        ? this.kv(request, url, { personal: false, key: STATE_KEY, state: true })
        : featureOff("state");
    for (const [prefix, personal] of [
      ["kv/me/", true],
      ["kv/", false],
    ] as const) {
      if (!path.startsWith(prefix)) continue;
      if (config.kv !== true) return featureOff("kv");
      let key: string;
      try {
        key = decodeURIComponent(path.slice(prefix.length));
      } catch {
        return fail(400, "invalid", "The key is not valid URL encoding.");
      }
      return this.kv(request, url, { personal, key, state: false });
    }
    return fail(404, "not-found", `No route ${url.pathname}.`);
  }

  private me(): Response {
    return json({ ...LOCAL_CALLER, canView: true, canUse: true, canControl: true, passkey: true });
  }

  private writeGuard(request: Request, url: URL): Response | null {
    return sameSiteWrite(request, url)
      ? null
      : fail(403, "csrf", `A write comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
  }

  private async kv(
    request: Request,
    url: URL,
    target: { readonly personal: boolean; readonly key: string; readonly state: boolean },
  ): Promise<Response> {
    const method = request.method;
    const allowed = target.state ? ["GET", "PUT", "PATCH"] : ["GET", "PUT", "PATCH", "DELETE"];
    if (!allowed.includes(method)) return fail(405, "invalid", `Use ${allowed.join(", ")}.`);
    const problem = target.state ? null : keyProblem(target.key, target.personal ? "me" : "shared");
    if (problem !== null) return fail(400, "invalid", problem);
    if (MUTATING.has(method)) {
      const refused = this.writeGuard(request, url);
      if (refused !== null) return refused;
    }
    const scope = target.personal ? personalScope(LOCAL_CALLER.principalId) : SHARED_SCOPE;
    const entryResponse = (entry: EntryView) => json(entry, 200, { etag: etagOf(entry.version) });
    if (method === "GET") {
      const entry = this.site.read(scope, target.key);
      if (entry === null && !target.state) return fail(404, "not-found", `No key ${target.key}.`);
      return entryResponse(viewOf(entry));
    }
    const ifMatch = parseIfMatch(request.headers.get("if-match"));
    if (ifMatch === "invalid") return fail(400, "invalid", 'If-Match takes "v<version>" or *.');
    let change: KvWrite["change"];
    if (method === "DELETE") change = { kind: "delete" };
    else {
      const body = await readBody(request);
      if (body instanceof Response) return body;
      change = method === "PUT" ? { kind: "put", value: body.value } : { kind: "patch", patch: body.value };
    }
    const result = this.site.write({ scope, key: target.key, change, ifMatch, by: LOCAL_CALLER.principalId });
    if (result.ok) return result.entry === null ? noContent() : entryResponse(result.entry);
    switch (result.reason) {
      case "conflict":
        return fail(409, "conflict", "The key changed since that version.", { current: result.current });
      case "missing":
        return fail(404, "not-found", `No key ${target.key}.`);
      case "too-large":
        return fail(413, "too-large", result.message);
      case "invalid":
        return fail(400, "invalid", result.message);
    }
  }

  private async data(request: Request, url: URL, rest: string): Promise<Response> {
    const slash = rest.indexOf("/");
    const name = slash === -1 ? rest : rest.slice(0, slash);
    const id = slash === -1 ? null : rest.slice(slash + 1);
    const collection = own(this.config.collections, name);
    if (collection === undefined)
      return fail(404, "not-found", `This site has no collection ${name} (site.configure).`);
    if (id !== null && !ROW_ID_PATTERN.test(id))
      return fail(400, "invalid", "A row id has 1 to 64 letters, digits, _ or -.");
    const method = request.method;
    const allowed = id === null ? ["GET", "POST"] : ["GET", "PATCH", "DELETE"];
    if (!allowed.includes(method)) return fail(405, "invalid", `Use ${allowed.join(", ")}.`);
    if (MUTATING.has(method)) {
      const refused = this.writeGuard(request, url);
      if (refused !== null) return refused;
    }
    const rules = rulesOf(collection);
    const indexes = collection.indexes ?? [];
    const rowResponse = (row: SiteRow, status = 200) => json(row, status, { etag: etagOf(row.version) });
    const refuseRule = (what: string) =>
      fail(403, "refused", `The rules of this site do not let you ${what}.`);
    if (method === "GET" && id === null) {
      const scope = readScope(rules.read, caller);
      if (scope === "none") return refuseRule(`read ${name}`);
      const query = listQuery(url);
      if (query instanceof Response) return query;
      const page = this.site.listRows({
        ...query,
        collection: name,
        scope,
        principalId: caller.principalId,
        indexes,
      });
      return "problem" in page ? fail(400, "invalid", page.problem) : json(page);
    }
    if (method === "GET") {
      const row = this.site.getRow(name, id!);
      if (row === null) return fail(404, "not-found", `No row ${id} in ${name}.`);
      return ruleAllows(rules.read, caller, row.createdBy) ? rowResponse(row) : refuseRule(`read ${name}`);
    }
    const ifMatch = parseIfMatch(request.headers.get("if-match"));
    if (ifMatch === "invalid") return fail(400, "invalid", 'If-Match takes "v<version>" or *.');
    let change: RowChange;
    let action: string;
    let allow: RowRule;
    if (method === "DELETE") {
      change = { kind: "delete", id: id! };
      action = `delete this row of ${name}`;
      allow = rules.delete;
    } else {
      const body = await readBody(request);
      if (body instanceof Response) return body;
      if (method === "PATCH") {
        change = { kind: "patch", id: id!, patch: body.value };
        action = `change this row of ${name}`;
        allow = rules.update;
      } else {
        const chosen = url.searchParams.get("id");
        if (chosen !== null && !ROW_ID_PATTERN.test(chosen))
          return fail(400, "invalid", "A row id has 1 to 64 letters, digits, _ or -.");
        if (!isJsonObject(body.value)) return fail(400, "invalid", "A row is a JSON object.");
        change = { kind: "create", id: chosen, data: body.value };
        action = `add rows to ${name}`;
        allow = rules.create;
      }
    }
    const result = this.site.writeRow({
      collection: name,
      change,
      ifMatch,
      guard: { caller, allow, read: rules.read },
      indexes,
    });
    if (result.ok)
      return result.row === null
        ? noContent()
        : rowResponse(result.row, change.kind === "create" ? 201 : 200);
    switch (result.reason) {
      case "refused":
        return refuseRule(action);
      case "missing":
        return fail(404, "not-found", `No row ${id} in ${name}.`);
      case "exists":
        return fail(409, "exists", `${name} already holds a row with that id.`);
      case "conflict":
        return fail(409, "conflict", "The row changed since that version.", { current: result.current });
      case "full":
        return fail(409, "full", result.message);
      case "too-large":
        return fail(413, "too-large", result.message);
      case "invalid":
        return fail(400, "invalid", result.message);
    }
  }

  private async query(request: Request, url: URL, name: string): Promise<Response> {
    const config = own(this.config.queries, name);
    if (config === undefined)
      return fail(404, "not-found", `This site has no query ${name} (site.configure).`);
    if (request.method !== "GET" && request.method !== "POST")
      return fail(405, "invalid", "Use GET or POST.");
    if (request.method === "POST" && !sameSiteWrite(request, url))
      return fail(403, "csrf", `A POST comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
    let given: [string, Json][];
    if (request.method === "GET") given = [...url.searchParams.entries()];
    else {
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const params = isJsonObject(body.value) ? (body.value["params"] ?? {}) : null;
      if (params === null || !isJsonObject(params))
        return fail(400, "invalid", 'The body is {"params": {...}}.');
      given = Object.entries(params);
    }
    const declared = new Set(config.params ?? []);
    const params: Record<string, SqlParam> = {};
    for (const [param, value] of given) {
      if (!declared.has(param)) return fail(400, "invalid", `The query ${name} takes no parameter ${param}.`);
      if (!isScalar(value)) return fail(400, "invalid", `${param} is a string, number, boolean or null.`);
      if (typeof value === "string" && value.length > MAX_QUERY_PARAM_CHARS)
        return fail(400, "invalid", `${param} has at most ${MAX_QUERY_PARAM_CHARS} characters.`);
      params[param] = value;
    }
    params[ME_PARAM] = caller.principalId;
    const result = this.site.runQuery(config.sql, params);
    return "problem" in result
      ? fail(500, "query", `The query ${name} failed: ${result.problem}`)
      : json(result);
  }

  private async uploads(request: Request, url: URL, rest: string): Promise<Response> {
    const config = this.config.uploads;
    if (config?.enabled !== true)
      return fail(404, "not-found", "This site does not turn on uploads (site.configure).");
    const method = request.method;
    const allowed = rest === "" ? ["POST"] : ["GET", "HEAD", "DELETE"];
    if (!allowed.includes(method)) return fail(405, "invalid", `Use ${allowed.join(", ")}.`);
    if (rest !== "" && !ROW_ID_PATTERN.test(rest)) return fail(404, "not-found", "No such upload.");
    if (MUTATING.has(method)) {
      const refused = this.writeGuard(request, url);
      if (refused !== null) return refused;
    }
    const rules = uploadRulesOf(config);
    if (method === "DELETE") {
      const result = this.site.deleteUpload(rest, rules.delete);
      if (result === "missing") return fail(404, "not-found", "No such upload.");
      if (result === "refused")
        return fail(403, "refused", "The rules of this site do not let you delete this upload.");
      return noContent();
    }
    if (method === "GET" || method === "HEAD") {
      const record = this.site.getUpload(rest);
      if (record === null) return fail(404, "not-found", "No such upload.");
      const file = join(this.site.uploadsDir, record.r2Key);
      const size = statSync(file).size;
      const range = byteRange(request.headers, size);
      if (range.status === 416)
        return new Response(null, { status: 416, headers: { ...HEADERS, ...byteRangeHeaders(range, size) } });
      const disposition = downloadsOnly(record.contentType) ? "attachment" : "inline";
      const slice = range.status === 206 ? { start: range.offset, end: range.offset + range.length - 1 } : {};
      const body = method === "HEAD" ? null : Readable.toWeb(createReadStream(file, slice));
      return new Response(body as ReadableStream<Uint8Array> | null, {
        status: range.status,
        headers: {
          ...byteRangeHeaders(range, size),
          "content-type": record.contentType,
          "content-disposition": `${disposition}; filename="${record.filename}"`,
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    }
    const cap = Math.min(config.maxBytes ?? MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES);
    const lengthText = request.headers.get("content-length");
    const length = Number(lengthText);
    if (lengthText === null || !Number.isSafeInteger(length) || length < 0)
      return fail(411, "invalid", "An upload sends a Content-Length.");
    if (length > cap) return fail(413, "too-large", `An upload holds at most ${cap} bytes.`);
    if (request.body === null || length === 0) return fail(400, "invalid", "An upload has a body.");
    const header = request.headers.get("x-kitshn-filename");
    let filename: string;
    try {
      filename = safeFilename(
        header === null ? url.searchParams.get("filename") : decodeURIComponent(header),
      );
    } catch {
      filename = safeFilename(header);
    }
    const id = randomUUID();
    const key = join(id, filename);
    mkdirSync(join(this.site.uploadsDir, id));
    let seen = 0;
    try {
      await pipeline(
        Readable.fromWeb(request.body as import("node:stream/web").ReadableStream<Uint8Array>),
        async function* (chunks: AsyncIterable<Uint8Array>) {
          for await (const chunk of chunks) {
            seen += chunk.byteLength;
            if (seen > length) throw new Error("longer than its Content-Length");
            yield chunk;
          }
        },
        createWriteStream(join(this.site.uploadsDir, key)),
      );
    } catch {
      seen = -1;
    }
    const drop = () => rmSync(join(this.site.uploadsDir, id), { recursive: true, force: true });
    if (seen !== length) {
      drop();
      return fail(400, "invalid", "The body does not match its Content-Length.");
    }
    const record: SiteUpload = {
      id,
      r2Key: key,
      filename,
      contentType: safeContentType(request.headers.get("content-type")),
      sizeBytes: length,
      createdBy: caller.principalId,
      createdAt: Date.now(),
    };
    const maxTotal = Math.min(config.maxTotalBytes ?? DEFAULT_MAX_TOTAL_UPLOAD_BYTES, MAX_TOTAL_UPLOAD_BYTES);
    if (this.site.recordUpload(record, maxTotal) === "quota") {
      drop();
      return fail(413, "too-large", "This site reached its upload storage quota.");
    }
    const { r2Key: _key, ...view } = record;
    return json({ ...view, url: `${ACTIVE_PREFIX}uploads/${id}` }, 201);
  }

  /** The body that a hook target would get, printed; a `queue` hook also goes through the local queue. */
  private callHook(name: string, payload: Json, hop: number, from: string): HookDelivery | "sync" {
    const config = own(this.config.hooks, name)!;
    const body = hookBody(config.envelope, {
      actor: {
        principalId: LOCAL_CALLER.principalId,
        name: LOCAL_CALLER.name,
        kind: LOCAL_CALLER.kind,
        sets: LOCAL_CALLER.sets,
      },
      cardId: this.options.cardId,
      hook: name,
      at: Date.now(),
      payload,
    });
    const target =
      config.target.kind === "card"
        ? `${config.target.method ?? "POST"} ${config.target.cardId}${config.target.path}`
        : `${config.target.method ?? "POST"} the URL in ${config.target.urlStore.storeId}/${config.target.urlStore.key}`;
    this.options.log(`hook ${name} (${from}, hop ${hop}) → ${target}: ${preview(body)}`);
    if (config.delivery !== "queue") return "sync";
    return this.site.enqueue(name, config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  }

  private async hook(request: Request, url: URL, name: string): Promise<Response> {
    const config = own(this.config.hooks, name);
    if (config === undefined)
      return fail(404, "not-found", `This site has no hook ${name} (site.configure).`);
    if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
    if (!sameSiteWrite(request, url))
      return fail(403, "csrf", `A hook call comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
    const hop = parseHop(request.headers.get(HOP_HEADER));
    if (hop === "invalid") return fail(400, "invalid", `${HOP_HEADER} is a whole number.`);
    if (hop >= MAX_HOPS)
      return fail(508, "loop", `This call already passed ${hop} hooks; the limit is ${MAX_HOPS}.`);
    const body = await readBody(request, config.maxBodyBytes ?? DEFAULT_HOOK_BODY_BYTES);
    if (body instanceof Response) return body;
    const turnstile = config.turnstile !== undefined && config.turnstile !== false;
    const { payload } = turnstile
      ? takeTurnstile(request.headers.get(TURNSTILE_HEADER), body.value)
      : { payload: body.value };
    const result = this.callHook(name, payload, hop, "page");
    if (result === "sync") return json({ status: "delivered", upstreamStatus: 200, body: "" });
    return json({ deliveryId: result.id, status: result.status }, 202);
  }

  private async opButton(request: Request, url: URL, name: string): Promise<Response> {
    const config = own(this.config.ops, name);
    if (config === undefined)
      return fail(404, "not-found", `This site has no op button ${name} (site.configure).`);
    if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
    const refused = this.writeGuard(request, url);
    if (refused !== null) return refused;
    const body = await readBody(request);
    if (body instanceof Response) return body;
    if (!isJsonObject(body.value)) return fail(400, "invalid", "The input of an op button is a JSON object.");
    const input = opButtonInput(config, body.value);
    this.options.log(`op button ${name} → ${config.op} ${preview(input)} (not run in try)`);
    return json({ status: "ok", data: { try: true, op: config.op, input } });
  }

  private async inbound(request: Request, url: URL, name: string): Promise<Response> {
    const config = own(this.config.inbound, name);
    if (config === undefined)
      return fail(404, "not-found", `This site has no inbound webhook ${name} (site.configure).`);
    if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== url.origin)
      return fail(403, "csrf", "An inbound webhook takes calls from servers, not from other sites.");
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
      return fail(415, "invalid", "An inbound webhook takes Content-Type: application/json.");
    let by: string | null = caller.principalId;
    if (config.auth !== "wire") {
      const { key } = config.auth.secretStore;
      const header = request.headers.get("authorization") ?? "";
      const token = header.toLowerCase().startsWith("bearer ")
        ? header.slice("bearer ".length).trim()
        : (request.headers.get(INBOUND_SECRET_HEADER)?.trim() ?? "");
      const expected = this.options.secrets[key];
      if (expected === undefined) {
        this.options.log(`inbound ${name}: set ${key} in .env.local or with --env to test its secret.`);
        return fail(401, "secret", "This webhook needs its secret as a bearer token.");
      }
      if (token === "" || token !== expected)
        return fail(401, "secret", "This webhook needs its secret as a bearer token.");
      by = null;
    }
    const body = await readBody(request, config.maxBodyBytes ?? DEFAULT_HOOK_BODY_BYTES);
    if (body instanceof Response) return body;
    this.options.log(`inbound ${name}: ${preview(body.value)}`);
    const { target } = config;
    if (target.kind === "kv") {
      if (this.config.kv !== true) return featureOff("kv");
      const change: KvWrite["change"] =
        target.mode === "patch" ? { kind: "patch", patch: body.value } : { kind: "put", value: body.value };
      const result = this.site.write({ scope: SHARED_SCOPE, key: target.key, change, ifMatch: null, by });
      if (result.ok && result.entry !== null)
        return json(result.entry, 200, { etag: etagOf(result.entry.version) });
      return !result.ok && result.reason === "too-large"
        ? fail(413, "too-large", result.message)
        : fail(
            400,
            "invalid",
            !result.ok && "message" in result ? result.message : "The write did not apply.",
          );
    }
    const collection = own(this.config.collections, target.collection);
    if (collection === undefined)
      return fail(
        500,
        "config",
        `The collection ${target.collection} of this webhook is gone (site.configure).`,
      );
    if (!isJsonObject(body.value)) return fail(400, "invalid", "A row is a JSON object.");
    const result = this.site.writeRow({
      collection: target.collection,
      change: { kind: "create", id: null, data: body.value },
      ifMatch: null,
      guard: {
        caller: { level: "control", principalId: by },
        allow: "control",
        read: rulesOf(collection).read,
      },
      indexes: collection.indexes ?? [],
    });
    if (result.ok && result.row !== null) return json(result.row, 201, { etag: etagOf(result.row.version) });
    if (
      !result.ok &&
      (result.reason === "full" || result.reason === "too-large" || result.reason === "invalid")
    )
      return fail(
        result.reason === "too-large" ? 413 : result.reason === "full" ? 409 : 400,
        result.reason,
        result.message,
      );
    return fail(500, "internal", "The row was not written.");
  }

  private async notify(request: Request, url: URL): Promise<Response> {
    const config = this.config.notify;
    if (config?.enabled !== true)
      return fail(404, "not-found", "This site does not turn on notify (site.configure).");
    if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
    const refused = this.writeGuard(request, url);
    if (refused !== null) return refused;
    const body = await readBody(request, 4096);
    if (body instanceof Response) return body;
    const message = notifyMessage(body.value);
    if ("problem" in message) return fail(400, "invalid", message.problem);
    this.options.log(
      `notify ${config.recipients.join(", ") || "nobody"}: ${message.title} — ${message.body} (${message.path}); try sends no Web Push.`,
    );
    return json({ sent: 0 });
  }
}

/** The list query of `GET /_kitshn/data/<name>`, checked as the Worker checks it. */
function listQuery(
  url: URL,
): Omit<RowListQuery, "collection" | "scope" | "principalId" | "indexes"> | Response {
  const params = url.searchParams;
  const where: { field: string; value: SqlParam }[] = [];
  const whereText = params.get("where");
  if (whereText !== null) {
    let parsed: Json;
    try {
      parsed = JSON.parse(whereText) as Json;
    } catch {
      return fail(400, "invalid", "where is a JSON object of field values.");
    }
    if (!isJsonObject(parsed)) return fail(400, "invalid", "where is a JSON object of field values.");
    for (const [field, value] of Object.entries(parsed)) {
      if (!FIELD_PATTERN.test(field)) return fail(400, "invalid", `where: ${field} is not a field name.`);
      if (!isScalar(value))
        return fail(400, "invalid", `where: ${field} matches a string, number, boolean or null.`);
      where.push({ field, value });
    }
    if (where.length > MAX_WHERE_FILTERS)
      return fail(400, "invalid", `where holds at most ${MAX_WHERE_FILTERS} fields.`);
  }
  const by = sortBy(params.get("sort") ?? "createdAt");
  if (by === null) return fail(400, "invalid", "sort is createdAt, updatedAt or data.<field>.");
  const dir = params.get("dir") ?? "desc";
  if (dir !== "asc" && dir !== "desc") return fail(400, "invalid", "dir is asc or desc.");
  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_LIST_LIMIT : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)
    return fail(400, "invalid", `limit is a whole number from 1 to ${MAX_LIST_LIMIT}.`);
  return { where, sort: { by, dir }, limit, cursor: params.get("cursor") };
}

// ── The front server: `/_kitshn/*` here, every other path to wrangler ────────

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** One WebSocket text frame from the server: no mask, as RFC 6455 wants. */
function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.byteLength;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65_536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : Buffer.concat([
            Buffer.from([0x80 | opcode, 127]),
            (() => {
              const size = Buffer.alloc(8);
              size.writeBigUInt64BE(BigInt(length));
              return size;
            })(),
          ]);
  return Buffer.concat([head, payload]);
}

/**
 * Serves a WebSocket on `socket` for the live events of the site. It reads the client frames (masked, unfragmented:
 * the SDK sends only short `ping` texts) and answers `ping` with `pong`, as the Durable Object does.
 */
function serveLive(site: LocalSite, socket: Socket, key: string, head: Buffer) {
  const accept = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const live: LiveSocket = {
    viewer,
    send: (text) => {
      if (socket.writable) socket.write(frame(0x1, Buffer.from(text)));
    },
  };
  site.sockets.add(live);
  site.presence();
  let pending = Buffer.from(head);
  const read = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 2) return;
      const opcode = pending[0]! & 0x0f;
      let length = pending[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (pending[1]! & 0x80) !== 0;
      const end = offset + (masked ? 4 : 0) + length;
      if (pending.length < end) return;
      const mask = masked ? pending.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(pending.subarray(end - length, end));
      if (mask !== null) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      pending = pending.subarray(end);
      if (opcode === 0x8) {
        socket.end(frame(0x8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 0x9) socket.write(frame(0xa, payload));
      if (opcode === 0x1 && payload.toString() === "ping") live.send("pong");
    }
  };
  socket.on("data", read);
  if (pending.length > 0) read(Buffer.alloc(0));
  const gone = () => {
    if (!site.sockets.delete(live)) return;
    site.presence();
  };
  socket.on("close", gone);
  socket.on("error", gone);
}

/** A Web `Request` of a Node request, with its body as a stream. */
function webRequest(req: IncomingMessage, origin: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", origin).href, {
    method: req.method ?? "GET",
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" } : {}),
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body === null) res.end();
  else
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
      res,
    );
}

/** Passes a request to wrangler. While wrangler starts, the connection closes, so the route check of try waits. */
function proxy(req: IncomingMessage, res: ServerResponse, upstream: URL) {
  const out = httpRequest(
    { host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    },
  );
  out.on("error", () => {
    if (!res.headersSent) res.socket?.destroy();
    else res.destroy();
  });
  req.on("close", () => {
    if (!req.complete) out.destroy();
  });
  req.pipe(out);
}

export interface ActiveTryServer {
  readonly port: number;
  readonly site: ActiveTrySite;
  readonly close: () => Promise<void>;
}

/**
 * Starts the front server of an Active Site on `port` (0: any free port). `upstream` serves the static files
 * (`wrangler dev`). Needs `node:sqlite` (Node 22.13 or later).
 */
export async function startActiveTry(
  options: ActiveTryOptions & { readonly port: number; readonly upstream: string },
): Promise<ActiveTryServer> {
  if (!hasActiveFeatures(options.config)) throw new CliError("The site turns on no Active Site feature.");
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    throw new CliError("kitshn try runs an Active Site with node:sqlite: use Node 22.13 or later.");
  }
  mkdirSync(options.dataDir, { recursive: true });
  const db = new sqlite.DatabaseSync(join(options.dataDir, "site.sqlite"));
  const site = new ActiveTrySite(options, db);
  const upstream = new URL(options.upstream);
  const server: Server = createServer((req, res) => {
    const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
    if (!(req.url ?? "/").startsWith(ACTIVE_PREFIX)) return proxy(req, res, upstream);
    site
      .route(webRequest(req, origin))
      .then((response) => send(res, response))
      .catch((error: unknown) => {
        options.log(`${req.method} ${req.url}: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) res.writeHead(500, HEADERS);
        res.end();
      });
  });
  const upgraded = new Set<Socket>();
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    // Always absorb socket errors (e.g. client resets during a refused upgrade) so kitshn try never crashes.
    socket.on("error", () => {});
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const refuse = (status: number, text: string) =>
      socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    if (url.pathname !== `${ACTIVE_PREFIX}live`) return refuse(404, "Not Found");
    if (options.config.live !== true) return refuse(404, "Not Found");
    if (req.headers.origin !== url.origin) return refuse(403, "Forbidden");
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket")
      return refuse(426, "Upgrade Required");
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    serveLive(site.site, socket, key, head);
  });
  try {
    await new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(options.port, "127.0.0.1", () => done());
    });
  } catch (error) {
    db.close();
    throw new CliError(
      `Could not listen on 127.0.0.1:${options.port}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  site.startCrons();
  return {
    port: (server.address() as AddressInfo).port,
    site,
    close: async () => {
      site.stop();
      server.closeAllConnections();
      for (const socket of upgraded) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
    },
  };
}
