// One copy of the whole installation: a JSON document with everything that `db/moves.ts` says moves, its seal, and the
// way back into an empty database. Its secrets stay encrypted as they are stored. `copies.ts` decides when kitshn makes one.
//
//   {"form":1,"schema":19,"combinedApprovals":false,"address":…,"account":…,"tables":{"rooms":{"columns":[…],"rows":[…]},…},"at":…,"seal":…}
//
// `at` comes after everything else, so two copies of the same state are equal up to there. The seal covers each byte
// before it.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { GONE, PLACE_EDGE_ID, rulesOf, type CapabilityKey } from "@kitshn/core";
import { base64, parseWireRequirements, unbase64 } from "@kitshn/core/client";
import {
  fateOfKind,
  fateOfMeta,
  isCopied,
  KV_FATES,
  LEFT_TABLES,
  OLD_TABLE_FATES,
  TABLE_FATES,
  type Fate,
} from "../db/moves.ts";
import {
  IDENTITY_SCHEMA_VERSION,
  migrateV3,
  sqlList,
  OLDEST_SCHEMA_VERSION,
  V3_BASE_SCHEMA_VERSION,
  V3_VERSION_KEY,
  noteWasProxy,
} from "../db/schema.ts";
import * as store from "../db/store.ts";
import { signedOutAt, signOutEverybody } from "./content.ts";
import { loadGraph } from "./graph.ts";
import { syncSchedules } from "./schedules.ts";
import { copySealKey } from "./secrets.ts";
import { open, seal, storeKey } from "../plugins/stores.ts";
import { identitySwitchedOn } from "./identity-on.ts";
import { PLAN_JSON } from "./release-store.ts";

/**
 * The form of the document. A change of it needs a new number here and in `public/install`, and a stored copy of
 * the old one in the tests.
 * 2: the map holds views and a Screen (`access/view`). Every document says so, because an older kitshn would take the
 * rows and then read none of its map. A document of form 1 still comes back, and gets both as an update does.
 */
export const COPY_FORM = 2;
/** kitshn holds a copy in memory while it writes one. This stays far below the 128 MB of a Worker. */
export const COPY_MAX_BYTES = 40_000_000;

/** Why a copy does not come back, for the installer, which says it in words. The Worker logs the rest. */
export type CopyRefusal =
  | "storage"
  | "no-storage"
  | "no-key"
  | "no-owner"
  | "file-missing"
  | "too-large"
  | "not-a-copy"
  | "newer"
  | "not-changed-over"
  | "seal"
  | "not-empty"
  | "other-account"
  | "safety-copy"
  | "interrupted"
  | "failed";

/** An expected refusal, in words for a person. */
export class CopyError extends Error {
  override readonly name = "CopyError";
  constructor(
    message: string,
    readonly code: CopyRefusal = "failed",
  ) {
    super(message);
  }
}

/** Where a copy comes from. */
export interface CopyOrigin {
  readonly address: string;
  /** The Cloudflare account. */
  readonly account: string;
}

type Copied<T> = {
  [K in keyof T]: T[K] extends "moves" | "account" | "by kind" ? K : never;
}[keyof T];
export type CopiedTable = Copied<typeof TABLE_FATES> | Copied<typeof OLD_TABLE_FATES>;

/**
 * The tables of a copy with their primary keys: the order of the rows, so that equal states give equal copies.
 * `members` comes before what names a Member, and `wires` before their requirements, because each decides what stays out.
 */
const ORDER: Record<CopiedTable, string> = {
  meta: "key",
  members: "id",
  member_edges: "set_id, member_id",
  rooms: "id",
  cards: "id",
  card_icons: "id",
  card_capabilities: "card_id, capability",
  card_links: "from_card_id, relation, to_card_id",
  card_tags: "card_id, tag",
  wires: "id",
  wire_requirements: "wire_id",
  trust_settings: "id",
  event_subscriptions: "id",
  ui_layout: "scope",
  values: "card_id, key",
  site_heads: "card_id",
  site_releases: "revision",
  site_file_publications: "card_id",
  plugin_kv: "plugin_kind, scope_key",
  cf_objects: "kind, key",
  library: "id",
  // The newest address of a file is the one with the last row.
  library_addresses: "rowid",
};
const TABLES = Object.keys(ORDER) as readonly CopiedTable[];

const WHERE: Partial<Record<CopiedTable, string>> = {
  // A megabyte that nobody needs.
  meta: `WHERE key != '${store.GRAPH_SNAPSHOT_KEY}'`,
  plugin_kv: `WHERE plugin_kind IN (${sqlList(
    Object.entries(KV_FATES).flatMap(([kind, fate]) => (isCopied(fate) ? [kind] : [])),
  )})`,
  // The version that is live belongs to its row in `site_heads`, also while its routes are not confirmed yet. An older
  // one that is not confirmed counts only while it knows what its move left (`openMoves`).
  site_releases: `WHERE state = 'confirmed' OR current = 1
    OR (state IN ('routing', 'cleanup') AND json_extract(${PLAN_JSON}, '$.retire') IS NOT NULL)`,
};

type Row = Record<string, SqlStorageValue>;

/**
 * The Actions of a card without the random part of the token that starts each of them from outside. With it, a copy and
 * the recovery key would be enough to run them on a machine. After a return, an owner makes a new token for each.
 */
function withoutTokens(config: string): string {
  const actions = JSON.parse(config) as Record<string, Record<string, unknown>>;
  for (const action of Object.values(actions)) delete action["webhookNonce"];
  return JSON.stringify(actions);
}

/**
 * The rows of each table that a copy holds. It leaves out what may never come back: a Member that stands for an app
 * connection or a proxy token, and each Wire that it holds or approves. So an old copy cannot open again what somebody
 * disconnected.
 */
function reader(sql: SqlStorage, unknown: string[]) {
  const delegated = new Set<SqlStorageValue>();
  const isDelegated = (id: SqlStorageValue | undefined) => id !== undefined && delegated.has(id);
  const select = (table: CopiedTable) =>
    sql.exec<Row>(`SELECT * FROM "${table}" ${WHERE[table] ?? ""} ORDER BY ${ORDER[table]}`);
  /** Both `wires` and `wire_requirements` need these rows. */
  const requirements = store.hasTable(sql, "wire_requirements") ? select("wire_requirements").toArray() : [];
  const conditions = new Map<SqlStorageValue, string>(
    requirements.map((row) => [row["wire_id"]!, row["conditions"] as string]),
  );
  const combined = new Set<SqlStorageValue>();
  const asksDelegated = (wireId: SqlStorageValue) =>
    parseWireRequirements(JSON.parse(conditions.get(wireId)!)).some(
      (each) => each.kind === "approval" && isDelegated(each.memberId),
    );

  /** The row as the copy holds it, or null. */
  const keep = (table: CopiedTable, row: Row): Row | null => {
    switch (table) {
      case "meta": {
        const key = row["key"] as string;
        const fate = fateOfMeta(key);
        if (fate === null) unknown.push(`meta ${key}`);
        return isCopied(fate) ? row : null;
      }
      case "members":
        if (row["verifier"] !== "oauth" && row["verifier"] !== "proxy_token") return row;
        delegated.add(row["id"]!);
        return null;
      case "member_edges":
        return isDelegated(row["set_id"]) || isDelegated(row["member_id"]) ? null : row;
      case "wires": {
        if (isDelegated(row["who"]) || isDelegated(row["asks"])) return null;
        const id = row["requirements_id"] ?? null;
        if (id === null) return row;
        if (delegated.size > 0 && asksDelegated(id)) return null;
        combined.add(id);
        return row;
      }
      case "wire_requirements":
        return combined.has(row["wire_id"]!) ? row : null;
      case "card_capabilities": {
        const config =
          row["capability"] === "actions" ? withoutTokens(row["config"] as string) : row["config"]!;
        return { ...row, config, granted_by: isDelegated(row["granted_by"]) ? null : row["granted_by"]! };
      }
      case "event_subscriptions":
        return isDelegated(row["owner"]) ? null : row;
      case "site_releases":
        // Only the page of the next release needs the list. Without it, that page says that it cannot compare.
        return { ...row, files: null };
      case "site_file_publications":
        // An older version can have left a staged key. It names bytes that nobody checked.
        return { ...row, staging: null };
      default:
        return row;
    }
  };

  return (table: CopiedTable) => {
    const cursor = select(table);
    const { columnNames: columns } = cursor;
    // SQLite drops no table while a query is open, and a return clears the database right after it read a copy of it.
    const rows = table === "wire_requirements" ? (cursor.toArray(), requirements) : cursor;
    return {
      columns,
      *rows(): Generator<Row> {
        for (const row of rows) {
          const kept = keep(table, row);
          if (kept !== null) yield kept;
        }
      },
    };
  };
}

const CHUNK = 1_000_000;

/** UTF-8 text in chunks, so that no moment holds the document twice. */
class Chunks {
  private readonly full: Uint8Array<ArrayBuffer>[] = [];
  private last = new Uint8Array(CHUNK);
  private used = 0;
  private readonly encoder = new TextEncoder();

  add(text: string): this {
    for (let rest = text; ;) {
      const { read, written } = this.encoder.encodeInto(rest, this.last.subarray(this.used));
      this.used += written;
      if (read === rest.length) return this;
      rest = rest.slice(read);
      this.full.push(this.last.subarray(0, this.used));
      if ((this.full.length + 1) * CHUNK > COPY_MAX_BYTES)
        throw new CopyError(
          `This kitshn is too large for a copy of itself. A copy holds at most ${COPY_MAX_BYTES / 1_000_000} MB.`,
        );
      this.last = new Uint8Array(CHUNK);
      this.used = 0;
    }
  }

  get list(): readonly Uint8Array<ArrayBuffer>[] {
    return [...this.full, this.last.subarray(0, this.used)];
  }
}

/** A blob stands as `{"base64": …}`. */
const encodeValue = (value: SqlStorageValue) =>
  value instanceof ArrayBuffer ? { base64: base64(new Uint8Array(value)) } : value;

/** Everything of a copy but its time and its seal. */
export interface Captured {
  readonly chunks: readonly Uint8Array<ArrayBuffer>[];
  /** Equal for equal states. */
  readonly digest: string;
  /** Entries that this code does not know, so the copy does not hold them. An older version may have left them. */
  readonly unknown: readonly string[];
}

/** Each kind in `plugin_kv`, by one step in the index for each. */
const kindsOf = (sql: SqlStorage) =>
  sql
    .exec<{ kind: string }>(
      `WITH RECURSIVE kinds (kind) AS (
         SELECT min(plugin_kind) FROM plugin_kv
         UNION ALL
         SELECT (SELECT min(plugin_kind) FROM plugin_kv WHERE plugin_kind > kind) FROM kinds WHERE kind IS NOT NULL
       ) SELECT kind FROM kinds WHERE kind IS NOT NULL`,
    )
    .toArray()
    .map(({ kind }) => kind);

/**
 * Reads the installation. It never waits, so nothing changes between its first row and its last. The database can be
 * older than this code: a table or a column that it does not have yet stays out.
 */
export function captureCopy(sql: SqlStorage, { address, account }: CopyOrigin): Captured {
  const text = new Chunks().add(
    `{"form":${COPY_FORM},"schema":${Number(store.getMeta(sql, V3_VERSION_KEY))},"combinedApprovals":${identitySwitchedOn(sql)},"address":${JSON.stringify(address)},"account":${JSON.stringify(account)},"tables":{`,
  );
  const unknown = store.hasTable(sql, "plugin_kv")
    ? kindsOf(sql).flatMap((kind) => (fateOfKind(kind) === null ? [`plugin_kv ${kind}`] : []))
    : [];
  const read = reader(sql, unknown);
  let table = "";
  for (const name of TABLES) {
    if (!store.hasTable(sql, name)) continue;
    const source = read(name);
    const { columns } = source;
    text.add(`${table}\n${JSON.stringify(name)}:{"columns":${JSON.stringify(columns)},"rows":[`);
    table = ",";
    let row = "\n";
    for (const values of source.rows()) {
      text.add(row + JSON.stringify(columns.map((column) => encodeValue(values[column]!))));
      row = ",\n";
    }
    text.add("]}");
  }
  const chunks = text.add("}").list;
  const hash = createHash("sha256");
  for (const chunk of chunks) hash.update(chunk);
  return { chunks, digest: hash.digest("hex"), unknown };
}

const encoder = new TextEncoder();
const SEAL = /^,"seal":"([0-9a-f]{64})"\}\n$/;
const SEAL_BYTES = ',"seal":""}\n'.length + 64;

function sealOf(key: Uint8Array, content: readonly Uint8Array[]): string {
  const mac = createHmac("sha256", key);
  for (const chunk of content) mac.update(chunk);
  return mac.digest("hex");
}

/** The finished document, in the chunks of its content and one more. */
export async function sealCopy(
  { chunks }: Pick<Captured, "chunks">,
  masterKey: string,
  at: number,
): Promise<readonly Uint8Array<ArrayBuffer>[]> {
  const content = [...chunks, encoder.encode(`,"at":${JSON.stringify(new Date(at).toISOString())}`)];
  const seal = sealOf(await copySealKey(masterKey), content);
  return [...content, encoder.encode(`,"seal":"${seal}"}\n`)];
}

type Value = string | number | null | { readonly base64: string };
export interface Copy extends CopyOrigin {
  readonly form: number;
  readonly schema: number;
  readonly at: string;
  /** Whether kitshn had changed over to the approvals of 3.0. A copy from before 24 December 2026 does not say it. */
  readonly combinedApprovals?: boolean;
  readonly tables: Readonly<
    Record<string, { readonly columns: readonly string[]; readonly rows: readonly (readonly Value[])[] }>
  >;
}

const newer = () =>
  new CopyError(
    "This copy comes from a newer kitshn. Update this kitshn first, then bring the copy back.",
    "newer",
  );

/** Whether the seal fits: this key made it, and no byte of the copy changed since. */
export async function sealFits(bytes: Uint8Array, masterKey: string): Promise<boolean> {
  const end = bytes.length - SEAL_BYTES;
  const seal = end < 0 ? null : SEAL.exec(new TextDecoder().decode(bytes.subarray(end)));
  if (seal === null) return false;
  const expected = sealOf(await copySealKey(masterKey), [bytes.subarray(0, end)]);
  return timingSafeEqual(encoder.encode(expected), encoder.encode(seal[1]!));
}

/** The form of a document, which a newer kitshn may write in another way after its first field. */
function checkForm(bytes: Uint8Array): void {
  const form = /^\{"form":(\d+),/.exec(new TextDecoder().decode(bytes.subarray(0, 40)));
  if (form === null) throw new CopyError("This file is no copy of a kitshn.", "not-a-copy");
  if (Number(form[1]) > COPY_FORM) throw newer();
}

function parseCopy(bytes: Uint8Array): Copy {
  try {
    const copy = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Copy>;
    if (
      Number.isSafeInteger(copy.schema) &&
      // The installer refuses an older one first, and names the version that brings it back.
      copy.schema! >= OLDEST_SCHEMA_VERSION &&
      typeof copy.account === "string" &&
      typeof copy.address === "string" &&
      Number.isFinite(Date.parse(String(copy.at))) &&
      typeof copy.tables === "object" &&
      copy.tables !== null
    ) {
      if (copy.schema! > IDENTITY_SCHEMA_VERSION) throw newer();
      if (!copy.combinedApprovals)
        throw new CopyError(
          "This copy comes from a kitshn that had not changed over to the approvals of 3.0. Bring it back with kitshn 3.0 first, then update.",
          "not-changed-over",
        );
      return copy as Copy;
    }
  } catch (error) {
    if (error instanceof CopyError) throw error;
    // The same answer as for a document without these fields.
  }
  throw new CopyError("This file is no copy of a kitshn, or a part of it is missing.", "not-a-copy");
}

/**
 * Checks a copy and reads it. Everything that brings one back goes through here. A newer form is refused first, because
 * its seal can look different.
 */
export async function openCopy(bytes: Uint8Array, masterKey: string): Promise<Copy> {
  checkForm(bytes);
  if (!(await sealFits(bytes, masterKey)))
    throw new CopyError(
      "The seal of this copy does not fit. The file changed, or the recovery key belongs to another kitshn.",
      "seal",
    );
  return parseCopy(bytes);
}

/**
 * The copy with its secrets under the key `to`, so that a kitshn never needs the key of another one. A secret that `from`
 * does not open keeps its name and needs a new value, also when both keys are the same.
 */
export async function resealed(copy: Copy, from: string, to: string): Promise<Copy> {
  const values = copy.tables["values"];
  if (values === undefined) return copy;
  const [old, own] = await Promise.all([storeKey(from), storeKey(to)]);
  const at = (name: string) => values.columns.indexOf(name);
  const [card, key, value, encrypted] = [at("card_id"), at("key"), at("value"), at("encrypted")];
  const rows = await Promise.all(
    values.rows.map(async (row) => {
      const [cardId, name, sealed] = [row[card], row[key], row[value]];
      if (row[encrypted] !== 1 || typeof cardId !== "string" || typeof name !== "string") return row;
      if (typeof sealed !== "string" || sealed === "") return row;
      const again = await open(old, cardId, name, sealed).then(
        (plain) => seal(own, cardId, name, plain),
        () => "",
      );
      return row.with(value, again);
    }),
  );
  return { ...copy, tables: { ...copy.tables, values: { ...values, rows } } };
}

/** Reads a copy whose recovery key is lost. Nobody can say whether the file changed, and its secrets stay closed. */
export function openUnchecked(bytes: Uint8Array): Copy {
  checkForm(bytes);
  return parseCopy(bytes);
}

const decodeValue = (value: Value) =>
  typeof value === "object" && value !== null ? unbase64(value.base64).buffer : value;

const FATES: Readonly<Record<string, Fate | "by kind">> = { ...TABLE_FATES, ...OLD_TABLE_FATES };
/** What becomes of a row, by the name of its kind where the table has kinds. null: this code does not know it. */
function fateOf(table: string, kind: Value): Fate | null {
  const fate = Object.hasOwn(FATES, table) ? FATES[table]! : null;
  if (fate !== "by kind") return fate;
  if (typeof kind !== "string") return null;
  return table === "meta" ? fateOfMeta(kind) : fateOfKind(kind);
}

/** The rows that a new database starts with, each table before the ones that it points at. The copy has its own. */
const SEEDED = ["wires", "card_capabilities", "cards", "rooms", "member_edges", "members", "trust_settings"];

/**
 * Brings a copy back into an empty database, in one transaction: the database starts in the form that it had when the
 * copy was made, takes the rows, and then goes through the later changes as an update does. In another Cloudflare
 * account everything that belonged to the old one stays out. It changes nothing outside the database.
 */
export function bringBack(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  copy: Copy,
  { account, now }: { readonly account: string; readonly now: number },
): void {
  const { sql } = storage;
  if (store.hasTable(sql, "meta") && store.getMeta(sql, V3_VERSION_KEY) !== null)
    throw new CopyError("A copy comes back only into an empty kitshn, and this one holds data.", "not-empty");
  const sameAccount = copy.account === account;
  storage.transactionSync(() => {
    // Since the base version, `ADDITIONS` brings each compatible change, and all of them are safe to repeat after the rows.
    const current = copy.schema >= V3_BASE_SCHEMA_VERSION;
    migrateV3(storage, current ? undefined : copy.schema);
    if (copy.schema === IDENTITY_SCHEMA_VERSION) migrateV3(storage, "activate-identity");
    // The rows were valid together. Checked one by one, they would fail on their order, and the triggers would add
    // rows of their own.
    sql.exec("PRAGMA defer_foreign_keys = ON");
    const triggers = sql
      .exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
      .toArray();
    for (const { name } of triggers) sql.exec(`DROP TRIGGER "${name}"`);
    // The count of the copy counts. An older copy has none, and then some app can be gone (`appsDeleted`).
    sql.exec("DELETE FROM meta WHERE key = 'apps_deleted'");
    for (const table of SEEDED) if (Object.hasOwn(copy.tables, table)) sql.exec(`DELETE FROM "${table}"`);
    for (const [table, { columns, rows }] of Object.entries(copy.tables))
      if (!LEFT_TABLES.includes(table)) insertRows(sql, table, columns, rows, sameAccount);
    const held = copy.tables["card_capabilities"];
    for (const row of held?.rows ?? [])
      if (row[held!.columns.indexOf("capability")] === "proxy")
        sql.exec(noteWasProxy("?"), decodeValue(row[held!.columns.indexOf("card_id")]!));
    for (const trigger of triggers) sql.exec(trigger.sql);
    if (current) {
      sql.exec("UPDATE meta SET value = ? WHERE key = ?", String(copy.schema), V3_VERSION_KEY);
      store.deleteMeta(sql, "v3_additions");
    }
    migrateV3(storage);
    if (!sameAccount) leaveAccount(sql, now);
    makeAgain(sql, now);
  });
}

function insertRows(
  sql: SqlStorage,
  table: string,
  columns: readonly string[],
  rows: Copy["tables"][string]["rows"],
  sameAccount: boolean,
): void {
  if (Object.hasOwn(OLD_TABLE_FATES, table)) {
    // This code never made these tables, so they take the columns of the copy, also without a row: kitshn reads two of
    // them together.
    if (!columns.every((column) => /^[a-z_]+$/.test(column))) throw newer();
    sql.exec(`CREATE TABLE "${table}" (${columns.map((column) => `"${column}"`).join(", ")})`);
  } else {
    const known = Object.hasOwn(TABLE_FATES, table)
      ? new Set(
          sql
            .exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)
            .toArray()
            .map(({ name }) => name),
        )
      : new Set<string>();
    if (!columns.every((column) => known.has(column))) throw newer();
  }
  const insert = `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
  const kind = columns.indexOf(table === "meta" ? "key" : "plugin_kind");
  for (const values of rows) {
    const fate = fateOf(table, values[kind] ?? null);
    if (!isCopied(fate)) throw newer();
    if (fate === "account" && !sameAccount) continue;
    if (table === "card_capabilities") {
      const capability = values[columns.indexOf("capability")];
      if (typeof capability === "string" && GONE.includes(capability)) continue;
    }
    sql.exec(insert, ...values.map(decodeValue));
  }
}

/** A machine as after a cut off: its card, apps and access wait for "Connect again". Without `cardId`, every machine. */
export function machineWaits(sql: SqlStorage, now: number, cardId: string | null = null): void {
  sql.exec(
    `UPDATE card_capabilities SET config = json_set(
       json_remove(config, '$.machine.clientId', '$.machine.serviceTokenId', '$.machine.tunnelId'),
       '$.machine.key', json_object('kind', 'waiting', 'since', CAST(?1 AS INTEGER)))
     WHERE capability = 'place' AND json_type(config, '$.machine') = 'object' AND (?2 IS NULL OR card_id = ?2)`,
    now,
    cardId,
  );
}

/** Drops what named things of the old Cloudflare account and still stands inside rows that move. */
function leaveAccount(sql: SqlStorage, now: number): void {
  machineWaits(sql, now);
  sql.exec("UPDATE members SET body = json_remove(body, '$.serviceTokenId') WHERE verifier = 'token'");
  // A Worker app ran in the old account, so nothing runs now.
  const worker = "capability = 'workload' AND json_extract(config, '$.driver') = 'cf-worker'";
  sql.exec(
    `DELETE FROM plugin_kv WHERE plugin_kind = 'deploy-env-fp' AND scope_key IN (SELECT card_id FROM card_capabilities WHERE ${worker})`,
  );
  sql.exec(
    `UPDATE card_capabilities SET config = json_remove(config, '$.deploy', '$.configDrift') WHERE ${worker}`,
  );
  // The files of these Sites stayed in the old storage. `''` says that no file arrived yet.
  const edgeSites = `SELECT c.id FROM cards c JOIN card_capabilities w ON w.card_id = c.id AND w.capability = 'workload'
    WHERE c.place_id = '${PLACE_EDGE_ID}' AND json_extract(w.config, '$.driver') = 'site'`;
  sql.exec(`DELETE FROM site_releases WHERE card_id IN (${edgeSites})`);
  // A machine still has the files of its Sites, so their versions stay. The tunnel and the Worker that a version names
  // stayed in the old account, and no route there can confirm it any more.
  sql.exec(
    "UPDATE site_releases SET state = 'confirmed', plan = json_set(plan, '$.tunnelId', NULL, '$.retire', NULL)",
  );
  sql.exec("DELETE FROM site_file_publications");
  sql.exec(`INSERT OR REPLACE INTO site_heads (card_id, revision) ${edgeSites.replace("c.id", "c.id, ''")}`);
}

/** What a copy leaves out because it follows from the rest. The next alarm and the machines find out what is left. */
function makeAgain(sql: SqlStorage, now: number): void {
  if (store.identityEnabled(sql)) {
    sql.exec("DELETE FROM member_generations");
    sql.exec(
      "INSERT INTO member_generations SELECT id, hex(randomblob(16)) FROM members WHERE verifier = 'person'",
    );
    sql.exec("UPDATE trust_settings SET revision = hex(randomblob(16))");
  }
  // A daemon refuses rules with a lower number than its last ones. That number grows by a million for each connection.
  // This one grows by a million each second, so it is ahead of all of them, also after a second return.
  sql.exec(
    `INSERT INTO meta (key, value)
     SELECT 'machine-policy:' || card_id, CAST(CAST(? AS INTEGER) * 1000 AS TEXT) FROM card_capabilities
     WHERE capability = 'place' AND json_extract(config, '$.kind') = 'machine'
     ON CONFLICT (key) DO UPDATE SET value = excluded.value
     WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
    now,
  );
  for (const row of sql
    .exec<{ card_id: string; capability: CapabilityKey; version: number }>(
      "SELECT card_id, capability, version FROM card_capabilities",
    )
    .toArray())
    // No reconciler applies anything for the built-in edge itself.
    if (row.card_id !== PLACE_EDGE_ID && rulesOf(row.capability).externalSync)
      store.markCapabilityDesired(sql, row.card_id, row.capability, row.version);
  // Nobody knows which logins ended after the copy was made, so everybody signs in again.
  signOutEverybody(sql, Math.max(now, signedOutAt(sql)));
  // Rows came in without the triggers that tell the caches of a change.
  sql.exec("UPDATE meta SET value = hex(randomblob(16)) WHERE key IN ('graph_revision', 'policy_epoch')");
  // It throws on a map that this code would refuse, and then nothing of the copy stays.
  syncSchedules(sql, loadGraph(sql), now);
}
