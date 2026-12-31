import type { ChangeSummary } from "@kitshn/core/history";
import {
  CONNECTION_MARK,
  CARD_TAGS,
  FIRST_TILES,
  INITIAL_VERIFICATION_AGE_MS,
  ordinaryConditions,
  firstAsked,
  parseWireRequirements,
  type WireConditions,
  type WireRequirement,
  type MemberId,
  DEPLOY_SET_ID,
  EVERYONE_MEMBER_ID,
  LINK_RELATIONS,
  isCapabilityKey,
  isJsonObject,
  type CapabilityKey,
  type CardCapabilities,
  type CardCapability,
  type CardLink,
  type CardTag,
  type JsonObject,
  type LinkRelation,
  type ManagedBy,
  NEW_PAUSES_AN_HOUR,
  NEW_REQUESTS_AN_HOUR,
  OPEN_FOR_A_PAGE,
  type Refusal,
  decodeTiles,
  type ViewTiles,
} from "@kitshn/core/client";
import type { JobCause } from "@kitshn/core/active-site";
import { HISTORY_KEPT, HISTORY_KEPT_MIN_DAYS, type HistoryKept } from "@kitshn/core/history";
import type { KvKind, MetaKey } from "./moves.ts";
import { storageKey } from "./cost.ts";
import { type GraphTable, sameRows } from "./graph-revision.ts";
import { ICON_TYPES, type IconType } from "kitshn/icon";
import {
  ACTIVE_JOB_STATES,
  PLACEMENT_JOBS,
  ASK_STATES,
  type AskState,
  JOB_KINDS,
  JOB_STATES,
  type JobKind,
  type JobState,
  LEVELS,
  type Level,
  IDENTITY_SCHEMA_VERSION,
  V3_VERSION_KEY,
  wakeGraphSchema,
  TARGET_KINDS,
  type TargetKind,
  sqlList,
  startedActivated,
  NEWEST_FIRST,
} from "./schema.ts";

/**
 * Typed reads and writes over the v3 tables of `schema.ts`. Ids stay plain strings here; `packages/core` owns the
 * domain types and maps these rows. Writes use UPSERT, never `INSERT OR REPLACE`: a replace deletes the old row
 * first, and that delete would cascade to the Wires and set members of the row.
 */

export type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json };

const DAY = 24 * 60 * 60 * 1000;
/** Section 2.3: active pending Asks per caller. */
export const PENDING_ASKS_PER_CALLER = 10;

const bool = (value: SqlStorageValue): boolean => {
  if (value !== 0 && value !== 1)
    throw new Error(`expected 0 or 1, got ${value instanceof ArrayBuffer ? "binary data" : value}`);
  return value === 1;
};
const oneOf = <T extends string>(values: ReadonlyArray<T>, value: string): T => {
  if (!(values as ReadonlyArray<string>).includes(value)) throw new Error(`unexpected value "${value}"`);
  return value as T;
};
const parse = (text: string): Json => JSON.parse(text) as Json;
const parseOrNull = (text: string | null): Json | null => (text === null ? null : parse(text));
const first = <T>(rows: ReadonlyArray<T>): T | null => rows[0] ?? null;

// ── meta ──────────────────────────────────────────────────────────────────────

/** Changes with each write of a value, of any card. An approval that read values holds only while it stays. */
export const STORES_REVISION_KEY = "stores_revision";
/**
 * The same for each card, as a record by card ID. An open page reads the env of the apps again when a card that they take
 * keys from has another one, and not for each write anywhere (`storesRevision` in kernel/state.ts).
 */
export const STORE_REVISIONS_KEY = "store_revisions";
/** Last UTC day each source called a built-in operation on this installation. */
export const OPERATION_USAGE_KEY = "operation_usage";
/**
 * The free-plan usage row (kernel/usage.ts). It stays out of every copy: the counters, tiers and cooldowns of another
 * account would be stale, so kitshn starts counting afresh.
 */
export const USAGE_META_KEY = "usage_state";
/** The last count of the sign-in seats of the Cloudflare account (kernel/seats.ts). Another account has its own. */
export const SEATS_META_KEY = "access_seats";
export const ALARM_SETTINGS_KEY = "alarm_settings";
/** The waits of the service tokens that Cloudflare did not make (kernel/do.ts). Another installation makes its own. */
export const TOKEN_WAITS_KEY = "token_waits";
/** What GitHub last said about the App and its webhook, and the last day that it sent something (kernel/github-hook.ts). */
export const GITHUB_WEBHOOK_KEY = "github_webhook";
export const GITHUB_HEARD_KEY = "github_webhook_heard";
/** When each machine that is away last reported, and the version it ran then (kernel/connect.ts). */
export const LAST_REPORTS_KEY = "machine_last_reports";
/** When this installation last measured its R2 bucket (kernel/do.ts). Another one measures its own. */
export const BUCKET_MEASURED_KEY = "bucket_measured_at";

/**
 * budget/schema-probe: whether a table exists. `sqlite_master` has no index, so a lookup there reads every table,
 * index and trigger of the database (about 220 rows), on each wake. Preparing a statement on the table reads none.
 */
export function hasTable(sql: SqlStorage, name: string): boolean {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Not a table name: ${name}`);
  try {
    sql.exec(`SELECT 1 FROM "${name}" LIMIT 0`);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such table")) return false;
    throw error;
  }
}

/** Connection-local mutation counter, including triggers. Only compare within one awake object. */
export const totalChanges = (sql: SqlStorage) =>
  sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;

export const getMeta = (sql: SqlStorage, key: string): string | null =>
  first(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray())?.value ?? null;

/** Each key says in `META_FATES` what becomes of it in a copy of the installation. */
export const putMeta = (sql: SqlStorage, key: MetaKey, value: string): void => {
  sql.exec(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    key,
    value,
  );
};

export const deleteMeta = (sql: SqlStorage, key: string): void => {
  sql.exec("DELETE FROM meta WHERE key = ?", key);
};

/** Writes `value` only when `key` has no value yet, and returns the value that the row holds after the write. */
export const putMetaIfAbsent = (sql: SqlStorage, key: MetaKey, value: string): string => {
  sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", key, value);
  const stored = getMeta(sql, key);
  if (stored === null) throw new Error(`The meta row ${key} is missing after its write.`);
  return stored;
};

// ── rooms ─────────────────────────────────────────────────────────────────────

export interface Room {
  readonly id: string;
  readonly parentRoomId: string | null;
  readonly name: string;
}
type RoomRow = { id: string; parent_room_id: string | null; name: string };
const room = (row: RoomRow): Room => ({
  id: row.id,
  parentRoomId: row.parent_room_id,
  name: row.name,
});

export const putRoom = (sql: SqlStorage, value: Room): void => {
  sql.exec(
    `INSERT INTO rooms (id, parent_room_id, name) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET parent_room_id = excluded.parent_room_id, name = excluded.name`,
    value.id,
    value.parentRoomId,
    value.name,
  );
};

export const getRoom = (sql: SqlStorage, id: string): Room | null => {
  const row = first(sql.exec<RoomRow>("SELECT * FROM rooms WHERE id = ?", id).toArray());
  return row === null ? null : room(row);
};

export const deleteRoom = (sql: SqlStorage, id: string): void => {
  sql.exec("DELETE FROM rooms WHERE id = ?", id);
};

// ── cards ─────────────────────────────────────────────────────────────────────

/** A card row with its capabilities, links and tags. The whole state that `putCard` writes. */
export interface Card {
  readonly id: string;
  readonly placeId: string | null;
  readonly roomId: string;
  readonly name: string;
  readonly icon: string | null;
  readonly notes: string;
  readonly capabilities: CardCapabilities;
  readonly links: ReadonlyArray<CardLink>;
  readonly tags: ReadonlyArray<CardTag>;
}
/** A card without its capabilities: what the `cards` row, `card_links` and `card_tags` hold. */
export type CardRowState = Omit<Card, "capabilities">;
type CardRow = {
  id: string;
  place_id: string | null;
  room_id: string;
  name: string;
  icon: string | null;
  notes: string;
};
type CapabilityRow = { capability: string; version: number; config: string; granted_by: string | null };
type LinkRow = { relation: string; to_card_id: string; config: string };

const jsonObject = (text: string): JsonObject => {
  const value = parse(text);
  if (!isJsonObject(value)) throw new Error(`expected a JSON object, got ${text}`);
  return value;
};

function capabilities(cardId: string, rows: readonly CapabilityRow[]): CardCapabilities {
  return Object.fromEntries(
    rows.map((row) => {
      if (!isCapabilityKey(row.capability))
        throw new Error(`card ${cardId} has the bad capability ${row.capability}`);
      return [
        row.capability,
        { version: row.version, config: jsonObject(row.config), grantedBy: row.granted_by },
      ];
    }),
  );
}
export const capabilitiesOf = (sql: SqlStorage, cardId: string): CardCapabilities =>
  capabilities(
    cardId,
    sql
      .exec<CapabilityRow>("SELECT * FROM card_capabilities WHERE card_id = ? ORDER BY capability", cardId)
      .toArray(),
  );

export function getCapability(sql: SqlStorage, cardId: string, key: CapabilityKey): CardCapability | null {
  const [row] = sql
    .exec<CapabilityRow>(
      "SELECT capability, version, config, granted_by FROM card_capabilities WHERE card_id = ? AND capability = ?",
      cardId,
      key,
    )
    .toArray();
  return row === undefined
    ? null
    : { version: row.version, config: jsonObject(row.config), grantedBy: row.granted_by };
}

type TagRow = { tag: string };
function card(
  row: CardRow,
  caps: readonly CapabilityRow[],
  links: readonly LinkRow[],
  tags: readonly TagRow[],
): Card {
  return {
    id: row.id,
    placeId: row.place_id,
    roomId: row.room_id,
    name: row.name,
    icon: row.icon,
    notes: row.notes,
    capabilities: capabilities(row.id, caps),
    links: links.map((link) => ({
      relation: oneOf(LINK_RELATIONS, link.relation),
      toCardId: link.to_card_id,
      config: jsonObject(link.config),
    })),
    tags: tags.map(({ tag }) => oneOf(CARD_TAGS, tag)),
  };
}
function loadCard(sql: SqlStorage, row: CardRow): Card {
  return card(
    row,
    sql
      .exec<CapabilityRow>("SELECT * FROM card_capabilities WHERE card_id = ? ORDER BY capability", row.id)
      .toArray(),
    sql
      .exec<LinkRow>("SELECT * FROM card_links WHERE from_card_id = ? ORDER BY relation, to_card_id", row.id)
      .toArray(),
    sql.exec<TagRow>("SELECT tag FROM card_tags WHERE card_id = ? ORDER BY tag", row.id).toArray(),
  );
}

/** Writes the `cards` row, its links and its tags; capabilities stay as they are (`putCapability`). */
export const putCardRow = (sql: SqlStorage, value: CardRowState): void => {
  sql.exec(
    `INSERT INTO cards (id, place_id, room_id, name, icon, notes) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET place_id = excluded.place_id, room_id = excluded.room_id,
       name = excluded.name, icon = excluded.icon, notes = excluded.notes`,
    value.id,
    value.placeId,
    value.roomId,
    value.name,
    value.icon,
    value.notes,
  );
  sql.exec("DELETE FROM card_links WHERE from_card_id = ?", value.id);
  for (const link of value.links)
    sql.exec(
      "INSERT INTO card_links (from_card_id, relation, to_card_id, config) VALUES (?, ?, ?, ?)",
      value.id,
      link.relation,
      link.toCardId,
      JSON.stringify(link.config),
    );
  sql.exec("DELETE FROM card_tags WHERE card_id = ?", value.id);
  for (const tag of value.tags) sql.exec("INSERT INTO card_tags (card_id, tag) VALUES (?, ?)", value.id, tag);
};

/** Writes one capability, or deletes it for null. The kernel writes through the Writer, which records it. */
export const putCapability = (
  sql: SqlStorage,
  cardId: string,
  key: CapabilityKey,
  value: CardCapability | null,
): void => {
  if (value === null) {
    sql.exec("DELETE FROM card_capabilities WHERE card_id = ? AND capability = ?", cardId, key);
    return;
  }
  sql.exec(
    `INSERT INTO card_capabilities (card_id, capability, version, config, granted_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (card_id, capability) DO UPDATE SET version = excluded.version, config = excluded.config,
       granted_by = excluded.granted_by`,
    cardId,
    key,
    value.version,
    JSON.stringify(value.config),
    value.grantedBy,
  );
};

/** Writes the whole state of a card: its row, links, tags and exactly these capabilities. */
export const putCard = (sql: SqlStorage, value: Card): void => {
  putCardRow(sql, value);
  const keep = new Set<string>(Object.keys(value.capabilities));
  for (const key of Object.keys(capabilitiesOf(sql, value.id)) as CapabilityKey[])
    if (!keep.has(key)) putCapability(sql, value.id, key, null);
  for (const [key, capability] of Object.entries(value.capabilities) as [CapabilityKey, CardCapability][])
    putCapability(sql, value.id, key, capability);
};

export const getCard = (sql: SqlStorage, id: string): Card | null => {
  const row = first(
    sql
      .exec<CardRow>("SELECT id, place_id, room_id, name, icon, notes FROM cards WHERE id = ?", id)
      .toArray(),
  );
  return row === null ? null : loadCard(sql, row);
};

function mapCards(rows: Pick<RawGraphRows, "cards" | "caps" | "links" | "tags">): readonly Card[] {
  const caps = Map.groupBy(rows.caps, (row) => row.card_id);
  const links = Map.groupBy(rows.links, (row) => row.from_card_id);
  const tags = Map.groupBy(rows.tags, (row) => row.card_id);
  return rows.cards.map((row) =>
    card(row, caps.get(row.id) ?? [], links.get(row.id) ?? [], tags.get(row.id) ?? []),
  );
}

/** Each relation by itself, because joining independent collections multiplies the rows. `of`: the tables it reads. */
const GRAPH_READS = {
  members: {
    of: ["members"],
    rows: (sql) => sql.exec<MemberRow>("SELECT * FROM members ORDER BY id").toArray(),
  },
  edges: {
    of: ["member_edges"],
    rows: (sql) =>
      sql
        .exec<{ set_id: string; member_id: string }>(
          "SELECT set_id, member_id FROM member_edges ORDER BY set_id, member_id",
        )
        .toArray(),
  },
  rooms: { of: ["rooms"], rows: (sql) => sql.exec<RoomRow>("SELECT * FROM rooms ORDER BY id").toArray() },
  caps: {
    of: ["card_capabilities"],
    rows: (sql) =>
      sql
        .exec<CapabilityRow & { card_id: string }>(
          "SELECT * FROM card_capabilities ORDER BY card_id, capability",
        )
        .toArray(),
  },
  links: {
    of: ["card_links"],
    rows: (sql) =>
      sql
        .exec<LinkRow & { from_card_id: string }>(
          "SELECT * FROM card_links ORDER BY from_card_id, relation, to_card_id",
        )
        .toArray(),
  },
  tags: {
    of: ["card_tags"],
    rows: (sql) =>
      sql.exec<TagRow & { card_id: string }>("SELECT * FROM card_tags ORDER BY card_id, tag").toArray(),
  },
  cards: { of: ["cards"], rows: (sql) => sql.exec<CardRow>("SELECT * FROM cards ORDER BY id").toArray() },
  wires: {
    of: ["wires", "wire_requirements"],
    rows: (sql, combined) =>
      sql
        .exec<PolicyRow>(
          (combined ? EXTENDED_WIRES : "SELECT * FROM wires") + " ORDER BY target_kind DESC, target_id, id",
        )
        .toArray(),
  },
  /** The inherited verification window; null while the schema has no requirements. */
  defaultAge: {
    of: ["trust_settings"],
    rows: (sql, combined) => (combined ? verificationAge(sql) : null),
  },
} as const satisfies Record<
  string,
  { readonly of: readonly GraphTable[]; readonly rows: (sql: SqlStorage, combined: boolean) => unknown }
>;
type GraphReads = typeof GRAPH_READS;
/** What a snapshot stores. */
type RawGraphRows = { readonly [K in keyof GraphReads]: Unchanged<ReturnType<GraphReads[K]["rows"]>> };
type Unchanged<T> = T extends readonly (infer Row)[] ? readonly Readonly<Row>[] : T;
interface GraphMoment {
  readonly revision: string;
  readonly raw: RawGraphRows;
}

/** The rows of the map now. What `prior` read from a table that did not change since then is not read again. */
function rawGraphRows(sql: SqlStorage, combined: boolean, revision?: string, prior?: GraphMoment) {
  const read = ([key, { of, rows }]: [string, GraphReads[keyof GraphReads]]) => [
    key,
    prior && revision !== undefined && of.every((table) => sameRows(table, prior.revision, revision))
      ? prior.raw[key as keyof GraphReads]
      : rows(sql, combined),
  ];
  return Object.fromEntries(
    (Object.entries(GRAPH_READS) as [string, GraphReads[keyof GraphReads]][]).map(read),
  ) as unknown as RawGraphRows;
}

function graphBase(rows: RawGraphRows) {
  return {
    members: rows.members.map(member),
    edges: Map.groupBy(rows.edges, (row) => row.set_id),
    rooms: rows.rooms.map(room),
    cards: mapCards(rows),
  };
}

export const GRAPH_SNAPSHOT_KEY = "graph_snapshot";

function readGraphSnapshot(sql: SqlStorage, revision: string) {
  const wake = wakeGraphSchema(sql, revision);
  if (wake) return { ...wake, stored: getMeta(sql, GRAPH_SNAPSHOT_KEY) };
  return sql
    .exec<{ version: string | null; additions: string | null; stored: string | null }>(
      `SELECT (SELECT value FROM meta WHERE key=?) AS version,
            (SELECT value FROM meta WHERE key='v3_additions') AS additions,
            (SELECT value FROM meta WHERE key=?) AS stored`,
      V3_VERSION_KEY,
      GRAPH_SNAPSHOT_KEY,
    )
    .one();
}

// budget/graph-snapshot: a wake reads the revision and one value instead of every graph row.
// Persist SQL inputs so the running Worker's mappers always enforce their own policy checks.
const SNAPSHOT_FORMAT = "raw-2";
// Stay below the 8 MB Durable Object SQLite value limit even for multibyte text.
const SNAPSHOT_MAX_CHARS = 1_000_000;
const readAt = new WeakMap<SqlStorage, GraphMoment>();

/**
 * The rows of the map at its present revision, for the ordinary rules and for combined approvals, so that both decide on
 * the same moment and one change is read once, and only the tables that it changed (`graph-revision.ts`). A transaction
 * that is taken back gives the old revision again. Nobody may change these rows.
 */
export function graphRowsAt(sql: SqlStorage, revision: string | null): RawGraphRows {
  if (revision === null) return rawGraphRows(sql, identityEnabled(sql));
  const prior = readAt.get(storageKey(sql));
  if (prior?.revision === revision) return prior.raw;
  const raw = storedGraphRows(sql, revision, prior);
  readAt.set(storageKey(sql), { revision, raw });
  return raw;
}

function storedGraphRows(sql: SqlStorage, revision: string, prior?: GraphMoment): RawGraphRows {
  const { version, additions, stored } = readGraphSnapshot(sql, revision);
  const schema = [SNAPSHOT_FORMAT, version, additions];
  const prefix = JSON.stringify([...schema, revision]) + "\n";
  // What is in memory is newer than an old snapshot, and reading that costs time.
  const kept = prior && !stored?.startsWith(prefix) ? prior : snapshotOf(stored, schema);
  if (kept?.revision === revision) return kept.raw;
  const raw = rawGraphRows(sql, version === String(IDENTITY_SCHEMA_VERSION), revision, kept);
  const snapshot = prefix + JSON.stringify(raw);
  if (snapshot.length <= SNAPSHOT_MAX_CHARS) {
    try {
      putMeta(sql, GRAPH_SNAPSHOT_KEY, snapshot);
    } catch {
      // Storage can be full while reads still work. The next wake can rebuild the snapshot.
    }
  }
  return raw;
}

/** The stored snapshot, also one from before the last changes. Another schema or an unreadable one counts for nothing. */
function snapshotOf(stored: string | null, schema: readonly (string | null)[]): GraphMoment | undefined {
  const prefix = JSON.stringify(schema).slice(0, -1) + ',"';
  if (!stored?.startsWith(prefix)) return undefined;
  const end = stored.indexOf('"]\n', prefix.length);
  try {
    const raw = JSON.parse(stored.slice(end + 3)) as RawGraphRows | null;
    // Refusals of the mappers propagate, because they run later.
    return isJsonObject(raw) ? { revision: stored.slice(prefix.length, end), raw } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The rows of the ordinary graph. A Wire with combined requirements comes back with the conditions that the ordinary
 * kernel enforces in full, or not at all, so it never grants more here than under the policy reader.
 */
export function graphRows(rows: RawGraphRows) {
  const { defaultAge } = rows;
  if (defaultAge === null) {
    const wires: Wire[] = rows.wires.map(wire);
    return { ...graphBase(rows), wires, recorded: wires as RecordedWire[] };
  }
  const stored = rows.wires.map(policyWire);
  return {
    ...graphBase(rows),
    wires: stored.flatMap(ordinaryWire(defaultAge)),
    /** Every Wire with all its requirements, only to show and to bind what a person reviews. */
    recorded: stored.map(describedWire),
  };
}

/** The cards that link to `cardId`, with the relation. */
export const linksTo = (
  sql: SqlStorage,
  cardId: string,
): ReadonlyArray<{ readonly fromCardId: string; readonly relation: LinkRelation }> =>
  sql
    .exec<{ from_card_id: string; relation: string }>(
      "SELECT from_card_id, relation FROM card_links WHERE to_card_id = ? ORDER BY from_card_id, relation",
      cardId,
    )
    .toArray()
    .map((row) => ({ fromCardId: row.from_card_id, relation: oneOf(LINK_RELATIONS, row.relation) }));

const APPS_DELETED = "apps_deleted";
/** How many apps were deleted here. Each ID that kitshn makes from the name of an app counts on it (kernel/placement.ts). */
export const appsDeleted = (sql: SqlStorage): string => getMeta(sql, APPS_DELETED) ?? "1";

/** The settings of each Screen, by the ID of its card. */
export const screenConfigs = (sql: SqlStorage): ReadonlyMap<string, JsonObject> =>
  new Map(
    sql
      .exec<{ card_id: string; config: string }>(
        "SELECT card_id, config FROM card_capabilities WHERE capability = 'screen' ORDER BY card_id",
      )
      .toArray()
      .map((row) => [row.card_id, JSON.parse(row.config) as JsonObject]),
  );

export const deleteCard = (sql: SqlStorage, id: string): void => {
  // The preview of a pull request has the ID of its app and its number, and comes back as the same one.
  if (id.startsWith("app-") && !/-pr-\d+$/.test(id))
    putMeta(sql, APPS_DELETED, String(Number(appsDeleted(sql)) + 1));
  sql.exec("DELETE FROM cards WHERE id = ?", id);
  // The change of this deletion comes after it. The removal of a preview is no change.
  sql.exec("INSERT OR REPLACE INTO gone_card_ids SELECT ?, coalesce(max(id), 0) FROM changes", id);
  forgetWaiting(sql);
  // A machine takes its last report with it, and a card with values their revision.
  sql.exec(
    `UPDATE meta SET value = (SELECT json_group_object(r.key, json(r.value)) FROM json_each(meta.value) r WHERE r.key <> ?1)
      WHERE key IN (?2, ?3) AND EXISTS (SELECT 1 FROM json_each(meta.value) r WHERE r.key = ?1)`,
    id,
    LAST_REPORTS_KEY,
    STORE_REVISIONS_KEY,
  );
};

export const storeRevisions = (sql: SqlStorage): Readonly<Record<string, string>> =>
  JSON.parse(getMeta(sql, STORE_REVISIONS_KEY) ?? "{}") as Record<string, string>;
/** Somebody wrote or deleted a value of a card. */
export const valueWritten = (sql: SqlStorage, cardId: string): void => {
  const revision = crypto.randomUUID();
  putMeta(sql, STORES_REVISION_KEY, revision);
  putMeta(sql, STORE_REVISIONS_KEY, JSON.stringify({ ...storeRevisions(sql), [cardId]: revision }));
};

// ── capability_sync ───────────────────────────────────────────────────────────

export interface CapabilitySync {
  readonly generation: string;
  readonly cardId: string;
  readonly capability: string;
  /** null: the capability went, so its effects go too. */
  readonly desiredVersion: number | null;
  readonly appliedVersion: number | null;
  readonly error: string | null;
  readonly retryAt: number | null;
}
type SyncRow = {
  generation: string;
  card_id: string;
  capability: string;
  desired_version: number | null;
  applied_version: number | null;
  error: string | null;
  retry_at: number | null;
};
const sync = (row: SyncRow): CapabilitySync => ({
  generation: row.generation,
  cardId: row.card_id,
  capability: row.capability,
  desiredVersion: row.desired_version,
  appliedVersion: row.applied_version,
  error: row.error,
  retryAt: row.retry_at,
});

/** A commit wants this version of a capability applied (null: removed). The error and retry of the last try go. */
export const markCapabilityDesired = (
  sql: SqlStorage,
  cardId: string,
  capability: string,
  version: number | null,
) => {
  sql.exec(
    `INSERT INTO capability_sync (card_id, capability, desired_version,generation) VALUES (?, ?, ?,?)
     ON CONFLICT (card_id, capability) DO UPDATE SET desired_version = excluded.desired_version,
       generation=excluded.generation, applied_version=CASE WHEN applied_version IS excluded.desired_version THEN NULL ELSE applied_version END, error = NULL,
       retry_at = NULL`,
    cardId,
    capability,
    version,
    crypto.randomUUID(),
  );
  forgetWaiting(sql);
};

/** The capabilities whose desired version is not applied yet. */
export const pendingCapabilitySync = (sql: SqlStorage): ReadonlyArray<CapabilitySync> =>
  sql
    .exec<SyncRow>(
      `SELECT * FROM capability_sync
       WHERE desired_version IS NULL OR applied_version IS NULL OR applied_version != desired_version
       ORDER BY card_id, capability`,
    )
    .toArray()
    .map(sync);

const waiting = new WeakMap<SqlStorage, readonly CapabilitySync[]>();
/** Every writer of `capability_sync` calls it. */
export const forgetWaiting = (sql: SqlStorage) => void waiting.delete(storageKey(sql));
/**
 * The settings that the storage of a Site still misses. Each map and each plan of the alarm asks, so it reads only after a
 * write. Never ask in a transaction, which can go back.
 */
export function waitingSettings(sql: SqlStorage): readonly CapabilitySync[] {
  const key = storageKey(sql);
  const rows = waiting.get(key) ?? pendingCapabilitySync(sql).filter((row) => row.capability === "data");
  waiting.set(key, rows);
  return rows;
}

export const capabilitySyncOf = (sql: SqlStorage, cardId: string): ReadonlyArray<CapabilitySync> =>
  sql
    .exec<SyncRow>("SELECT * FROM capability_sync WHERE card_id = ? ORDER BY capability", cardId)
    .toArray()
    .map(sync);

// ── members and member sets ───────────────────────────────────────────────────

export type Member =
  | {
      readonly id: string;
      readonly kind: "leaf";
      /** The identity verifier, for example `cf-access` or `github`. */
      readonly verifier: string;
      readonly externalId: string;
      readonly body: Json;
    }
  | { readonly id: string; readonly kind: "identity"; readonly body: Json }
  | {
      readonly id: string;
      readonly kind: "set";
      readonly body: Json;
      /** An automated set. `putMember` never writes it: only the schema makes such a set. */
      readonly managedBy?: ManagedBy;
    };
type MemberRow = {
  id: string;
  kind: string;
  verifier: string | null;
  external_id: string | null;
  /** 1 on the `set` rows that are identities. */
  identity: number;
  body: string;
  /** JSON `{ plugin, key }` on an automated set. */
  managed_by: string | null;
};
const managedByOf = (text: string): ManagedBy => {
  const value = parse(text);
  if (!isJsonObject(value) || typeof value["plugin"] !== "string" || typeof value["key"] !== "string")
    throw new Error(`managed_by ${text} has a bad shape`);
  return { plugin: value["plugin"], key: value["key"] };
};
const member = (row: MemberRow): Member => {
  const body = parse(row.body);
  if (row.kind === "set" && row.identity === 1) return { id: row.id, kind: "identity", body };
  if (row.kind === "set")
    return row.managed_by === null
      ? { id: row.id, kind: "set", body }
      : { id: row.id, kind: "set", body, managedBy: managedByOf(row.managed_by) };
  if (row.kind === "leaf" && row.verifier !== null && row.external_id !== null)
    return { id: row.id, kind: "leaf", verifier: row.verifier, externalId: row.external_id, body };
  throw new Error(`member ${row.id} has a bad shape`);
};

export const putMember = (sql: SqlStorage, value: Member): void => {
  const [verifier, externalId] = value.kind === "leaf" ? [value.verifier, value.externalId] : [null, null];
  sql.exec(
    `INSERT INTO members (id, kind, verifier, external_id, identity, body) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, verifier = excluded.verifier,
       external_id = excluded.external_id, identity = excluded.identity, body = excluded.body`,
    value.id,
    value.kind === "leaf" ? "leaf" : "set",
    verifier,
    externalId,
    value.kind === "identity" ? 1 : 0,
    JSON.stringify(value.body),
  );
};

/** Whether a leaf body marks a guest: a person whom sharing created (`access/guest`). */
export const isGuestBody = (body: Json): boolean =>
  typeof body === "object" && body !== null && "guest" in body && body.guest === true;

/**
 * The guests among `losers`, the Members that lost a Wire in this write, who hold none any more. Each costs two rows by
 * key, so a change that ends no share pays nothing for guests. A guest that a Wire asks for approval stays, because its
 * row would take that Wire along: only an older version writes such a Wire.
 */
export const guestsWithoutShare = (sql: SqlStorage, losers: Iterable<string>): string[] =>
  [...new Set(losers)].filter(
    (id) =>
      sql
        .exec(
          `SELECT 1 FROM members m WHERE id = ? AND json_extract(body, '$.guest') = 1
             AND NOT EXISTS (SELECT 1 FROM wires w WHERE w.who = m.id)`,
          id,
        )
        .toArray().length > 0 && !approves(sql, id),
  );

/**
 * `access/guest`: removes the guests whose last Wire went, for a write that History does not record. A recorded change
 * ends with `Writer.dropWithoutShare`, so that Undo brings them back.
 */
export const dropGuestsWithoutShare = (sql: SqlStorage, losers: Iterable<string>): void => {
  for (const id of guestsWithoutShare(sql, losers)) deleteMember(sql, id);
};

/**
 * The connections of apps through a machine among `losers`, the Members that lost a Wire in this write, that hold none any
 * more. One in a group stays, because somebody put it there. The groups that kitshn keeps itself do not count.
 */
export const connectionsWithoutShare = (sql: SqlStorage, losers: Iterable<string>): string[] =>
  [...new Set(losers)].filter(
    (id) =>
      sql
        .exec(
          `SELECT 1 FROM members m WHERE id = ? AND verifier = 'place' AND instr(external_id, '${CONNECTION_MARK}') > 0
             AND NOT EXISTS (SELECT 1 FROM wires w WHERE w.who = m.id)
             AND NOT EXISTS (SELECT 1 FROM member_edges e JOIN members s ON s.id = e.set_id
               WHERE e.member_id = m.id AND s.managed_by IS NULL)`,
          id,
        )
        .toArray().length > 0 && !approves(sql, id),
  );

/** Who holds a Wire on this Card itself. */
export const holdersOfCard = (sql: SqlStorage, cardId: string): string[] =>
  sql
    .exec<{ who: string }>("SELECT who FROM wires WHERE target_kind = 'card' AND target_id = ?", cardId)
    .toArray()
    .map((row) => row.who);

/** The id of the leaf that holds `verifier` `externalId` (UNIQUE in the schema), or null. */
export const leafIdOf = (sql: SqlStorage, verifier: string, externalId: string): string | null =>
  sql
    .exec<{ id: string }>(
      "SELECT id FROM members WHERE verifier = ? AND external_id = ?",
      verifier,
      externalId,
    )
    .toArray()[0]?.id ?? null;

export const getMember = (sql: SqlStorage, id: string): Member | null => {
  const row = first(sql.exec<MemberRow>("SELECT * FROM members WHERE id = ?", id).toArray());
  return row === null ? null : member(row);
};

/**
 * Whether the store holds a Member that someone made: besides the built-in `everyone`, the automated sets, the set
 * Deploy machines and the views, which every store holds.
 */
export const holdsMembers = (sql: SqlStorage): boolean =>
  sql
    .exec(
      "SELECT id FROM members WHERE id != ? AND id != ? AND managed_by IS NULL AND verifier IS NOT 'view' LIMIT 1",
      EVERYONE_MEMBER_ID,
      DEPLOY_SET_ID,
    )
    .toArray().length > 0;

export const deleteMember = (sql: SqlStorage, id: string): void => {
  sql.exec("DELETE FROM members WHERE id = ?", id);
};

/**
 * Throws when `setId` is no identity or set, when the edge is a self-loop or closes a cycle, or when an identity takes
 * a non-leaf or a leaf of another identity (schema triggers).
 */
export const addMemberEdge = (sql: SqlStorage, setId: string, memberId: string): void => {
  sql.exec("INSERT INTO member_edges (set_id, member_id) VALUES (?, ?)", setId, memberId);
};

export const removeMemberEdge = (sql: SqlStorage, setId: string, memberId: string): void => {
  sql.exec("DELETE FROM member_edges WHERE set_id = ? AND member_id = ?", setId, memberId);
};

/** The direct members of an identity or a set. */
export const membersOf = (sql: SqlStorage, setId: string): ReadonlyArray<string> =>
  sql
    .exec<{ member_id: string }>(
      "SELECT member_id FROM member_edges WHERE set_id = ? ORDER BY member_id",
      setId,
    )
    .toArray()
    .map((row) => row.member_id);

/** The names of the sets and identities that somebody put this Member in. An automated set is none of them. */
export const setsHolding = (sql: SqlStorage, memberId: string): string[] =>
  sql
    .exec<{ id: string }>(
      "SELECT m.id FROM member_edges e JOIN members m ON m.id = e.set_id WHERE e.member_id = ? AND m.managed_by IS NULL ORDER BY m.id",
      memberId,
    )
    .toArray()
    .map(({ id }) => labelOf(getMember(sql, id)!));

/** The name in the body of a Member, or its id. */
export const labelOf = ({ id, body }: Pick<Member, "id" | "body">): string =>
  typeof body === "object" && body !== null && "name" in body && typeof body.name === "string"
    ? body.name
    : id;

/** Whether some Wire asks this Member itself for approval. */
export const approves = (sql: SqlStorage, memberId: string): boolean =>
  sql.exec("SELECT 1 FROM wires WHERE asks = ? LIMIT 1", memberId).toArray().length > 0 ||
  extendedWires(sql).some((wire) => wire.approvals.some((each) => each.memberId === memberId));

/** The identity that holds the leaf `leafId`, or null. */
export const identityHolding = (sql: SqlStorage, leafId: string): string | null =>
  sql
    .exec<{ set_id: string }>(
      "SELECT e.set_id FROM member_edges e JOIN members m ON m.id = e.set_id WHERE e.member_id = ? AND m.identity = 1",
      leafId,
    )
    .toArray()[0]?.set_id ?? null;

// ── wires ─────────────────────────────────────────────────────────────────────

export interface Wire {
  readonly id: string;
  readonly targetKind: TargetKind;
  readonly targetId: string;
  readonly who: string;
  readonly level: Level;
  /** null = the full level. */
  readonly ops: ReadonlyArray<string> | null;
  readonly needsPasskey: boolean;
  /** null = run at once; else the Member that answers the Ask. */
  readonly asks: string | null;
  /** false: the person who asks may not give that approval. Only combined requirements can say so. */
  readonly self?: false;
  /** Epoch ms; null = permanent. */
  readonly endsAt: number | null;
}
type WireRow = {
  requirements_id?: string | null;
  id: string;
  target_kind: string;
  target_id: string;
  who: string;
  level: string;
  ops: string | null;
  needs_passkey: number;
  asks: string | null;
  ends_at: number | null;
};
const ops = (text: string | null): ReadonlyArray<string> | null => {
  if (text === null) return null;
  const value = parse(text);
  if (!Array.isArray(value) || !value.every((op) => typeof op === "string"))
    throw new Error(`wire ops are not a list of strings: ${text}`);
  return value as ReadonlyArray<string>;
};
const scope = (row: WireRow) => ({
  id: row.id,
  targetKind: oneOf(TARGET_KINDS, row.target_kind),
  targetId: row.target_id,
  who: row.who,
  level: oneOf(LEVELS, row.level),
  ops: ops(row.ops),
  endsAt: row.ends_at,
});

function wire(row: WireRow): Wire {
  if (row.requirements_id != null) throw new Error("Extended Wire requires policy reader");
  return { ...scope(row), needsPasskey: bool(row.needs_passkey), asks: row.asks };
}

// A reader without the live verification policy cannot enforce a changed inherited window.
function verificationAge(sql: SqlStorage) {
  return sql.exec<{ default_age_ms: number }>("SELECT default_age_ms FROM trust_settings WHERE id=1").one()
    .default_age_ms;
}

function legacyReader(defaultAge: () => number | null) {
  let checked = false;
  return (row: WireRow) => {
    const value = wire(row);
    if (!checked && "requirements_id" in row && value.needsPasskey) {
      if (defaultAge() !== INITIAL_VERIFICATION_AGE_MS)
        throw new Error("Changed verification default requires policy reader");
      checked = true;
    }
    return value;
  };
}

/** Reads a stored Wire for the ordinary kernel; an empty answer grants nothing. */
export const ordinaryWire =
  (defaultAgeMs: number) =>
  (row: StoredPolicyWire): Wire[] => {
    const conditions = ordinaryConditions(row, defaultAgeMs);
    const { requirements: _, ...scope } = row;
    return conditions === null ? [] : [{ ...scope, ...conditions }];
  };

/** Whether a Wire holds combined requirements, which only a reviewed identity change may edit. */
export const isExtendedWire = (sql: SqlStorage, id: string): boolean =>
  identityEnabled(sql) &&
  sql.exec("SELECT 1 FROM wires WHERE id=? AND requirements_id IS NOT NULL", id).toArray().length > 0;

/** A Wire for History: with combined requirements it keeps them all, and `asks` and `needsPasskey` only describe them. */
export type RecordedWire = Wire & { readonly requirements?: readonly WireRequirement[] };

const recorded = (row: PolicyRow) => describedWire(policyWire(row));

export function describedWire(wire: StoredPolicyWire): RecordedWire {
  if (!("requirements" in wire) || wire.requirements === undefined) return wire;
  return {
    ...wire,
    asks: firstAsked(wire.requirements),
    needsPasskey: wire.requirements.some((each) => each.kind === "verification"),
  };
}

export const recordedWire = (sql: SqlStorage, id: string): RecordedWire | null => {
  if (!identityEnabled(sql)) return getWire(sql, id);
  const row = first(sql.exec<PolicyRow>(EXTENDED_WIRES + " WHERE w.id = ?", id).toArray());
  return row === null ? null : recorded(row);
};

/** The Wires with combined requirements. The ordinary graph leaves out those that it cannot enforce. */
export const extendedWires = (sql: SqlStorage) =>
  identityEnabled(sql)
    ? sql
        .exec<PolicyRow>(`${EXTENDED_WIRES} WHERE w.requirements_id IS NOT NULL ORDER BY w.id`)
        .toArray()
        .map((row) => {
          const wire = recorded(row);
          const approvals = (wire.requirements ?? []).filter((each) => each.kind === "approval");
          return { ...wire, approvals };
        })
    : [];

/**
 * Every Wire that goes when this Room, Card or Member goes, those with combined requirements too. The only list to use
 * before such a removal: the ordinary graph leaves out the Wires that it cannot enforce.
 */
export function wiresOfRow(sql: SqlStorage, table: "rooms" | "cards" | "members", id: string): string[] {
  const own =
    table === "members"
      ? sql.exec<{ id: string }>("SELECT id FROM wires WHERE who=?1 OR asks=?1 ORDER BY id", id)
      : sql.exec<{ id: string }>(
          "SELECT id FROM wires WHERE target_kind=? AND target_id=? ORDER BY id",
          table === "rooms" ? "room" : "card",
          id,
        );
  const ids = new Set(own.toArray().map((row) => row.id));
  if (table === "members")
    for (const wire of extendedWires(sql))
      if (wire.approvals.some((each) => each.memberId === id)) ids.add(wire.id);
  return [...ids];
}

/** Adds a Wire with combined requirements, which must be reviewed or come from History. */
export function insertExtendedWire(
  sql: SqlStorage,
  wire: Omit<Wire, "needsPasskey" | "asks">,
  requirements: readonly WireRequirement[],
): void {
  sql.exec(
    "INSERT INTO wire_requirements VALUES (?,?,?)",
    wire.id,
    wire.ops === null ? null : JSON.stringify(wire.ops),
    JSON.stringify(requirements),
  );
  sql.exec(
    `INSERT INTO wires(id,target_kind,target_id,who,level,ops,needs_passkey,asks,ends_at,requirements_id)
    VALUES (?,?,?,?,?,'[]',0,NULL,?,?)`,
    wire.id,
    wire.targetKind,
    wire.targetId,
    wire.who,
    wire.level,
    wire.endsAt,
    wire.id,
  );
}

/** Only for the deletion of its target or holder, which lowers access. The trigger removes the requirements. */
export const dropExtendedWire = (sql: SqlStorage, id: string): void => {
  sql.exec("DELETE FROM wires WHERE id=? AND requirements_id IS NOT NULL", id);
};

export type StoredPolicyWire = Omit<Wire, "needsPasskey" | "asks"> & WireConditions;

/**
 * For a change that the rules of a machine rest on and that no trigger sees (`policyEpoch` of schema.ts): each machine
 * then gets its whole policy with its next renewal, also when the push of the change got lost.
 */
export const renewPolicyEpoch = (sql: SqlStorage): void =>
  void sql.exec("UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'");

/** Whether combined approvals are installed. Whether an owner turned them on is `identitySwitchedOn`. */
export function identityEnabled(sql: SqlStorage) {
  return startedActivated(sql) || getMeta(sql, V3_VERSION_KEY) === String(IDENTITY_SCHEMA_VERSION);
}

type PolicyRow = WireRow & { conditions?: string | null; scoped_ops?: string | null };
const EXTENDED_WIRES =
  "SELECT w.*, r.conditions,r.scoped_ops FROM wires w LEFT JOIN wire_requirements r ON r.wire_id=w.id";

function policyWire(row: PolicyRow): StoredPolicyWire {
  if (row.requirements_id == null && row.conditions == null) {
    const value = wire(row);
    return { ...value, asks: value.asks as MemberId | null };
  }
  if (
    row.requirements_id !== row.id ||
    row.conditions == null ||
    row.scoped_ops === undefined ||
    row.ops !== "[]" ||
    row.asks !== null ||
    row.needs_passkey !== 0
  )
    throw new Error("Incomplete extended Wire");
  return {
    ...scope({ ...row, ops: row.scoped_ops }),
    requirements: parseWireRequirements(parse(row.conditions)),
  };
}

export function policyGraphRows(sql: SqlStorage) {
  const revision = getMeta(sql, "graph_revision");
  if (!revision) throw new Error("Missing graph revision");
  const raw = graphRowsAt(sql, revision);
  return { ...graphBase(raw), wires: raw.wires.map(policyWire), revision };
}

export const putWire = (sql: SqlStorage, value: Wire): void => {
  if ("requirements" in value) throw new Error("Extended Wire requires revision");
  sql.exec(
    `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET target_kind = excluded.target_kind, target_id = excluded.target_id,
       who = excluded.who, level = excluded.level, ops = excluded.ops, needs_passkey = excluded.needs_passkey,
       asks = excluded.asks, ends_at = excluded.ends_at`,
    value.id,
    value.targetKind,
    value.targetId,
    value.who,
    value.level,
    value.ops === null ? null : JSON.stringify(value.ops),
    Number(value.needsPasskey),
    value.asks,
    value.endsAt,
  );
};

export const getWire = (sql: SqlStorage, id: string): Wire | null => {
  if (identityEnabled(sql)) {
    const row = first(sql.exec<PolicyRow>(EXTENDED_WIRES + " WHERE w.id = ?", id).toArray());
    return row === null ? null : (ordinaryWire(verificationAge(sql))(policyWire(row))[0] ?? null);
  }
  const row = first(sql.exec<WireRow>("SELECT * FROM wires WHERE id = ?", id).toArray());
  return row === null ? null : wire(row);
};

/** Every Wire on a target, those with combined requirements too. */
export const wireCount = (sql: SqlStorage, targetKind: TargetKind, targetId: string): number =>
  Number(
    sql
      .exec("SELECT count(*) AS n FROM wires WHERE target_kind = ? AND target_id = ?", targetKind, targetId)
      .one()["n"],
  );

export const deleteWire = (sql: SqlStorage, id: string): void => {
  if (isExtendedWire(sql, id)) throw new Error("Extended Wire requires revision");
  sql.exec("DELETE FROM wires WHERE id = ?", id);
};

/** The earliest `ends_at` of any timed Wire, also one already past, so the DO alarm fires at once for it. */
export const nextWireExpiry = (sql: SqlStorage): number | null =>
  first(
    sql
      .exec<{ ends_at: number }>(
        "SELECT ends_at FROM wires WHERE ends_at IS NOT NULL ORDER BY ends_at LIMIT 1",
      )
      .toArray(),
  )?.ends_at ?? null;

/** Wires that no longer hold at `now`: a Wire holds while `now < endsAt`. */
export const expiredWires = (sql: SqlStorage, now: number): ReadonlyArray<Wire> =>
  sql
    .exec<WireRow>("SELECT * FROM wires WHERE ends_at IS NOT NULL AND ends_at <= ? ORDER BY ends_at, id", now)
    .toArray()
    .map(legacyReader(() => verificationAge(sql)));

// ── ui_layout (never read by security) ────────────────────────────────────────

export const getLayout = (sql: SqlStorage, scope: string): Json | null =>
  parseOrNull(
    first(sql.exec<{ body: string }>("SELECT body FROM ui_layout WHERE scope = ?", scope).toArray())?.body ??
      null,
  );

/**
 * The tiles of a deleted Screen stay as long as History can bring it back. Those of the first one always stay. A move
 * names each Screen too (`places` of a patch), and that brings none back.
 */
const forgetLayouts = (sql: SqlStorage) =>
  sql.exec(
    `DELETE FROM ui_layout WHERE scope <> ? AND scope NOT IN (SELECT id FROM cards)
      AND NOT EXISTS (SELECT 1 FROM changes WHERE instr(patch, '"table":"cards","id":"' || scope || '"') > 0)`,
    FIRST_TILES,
  );

export const putLayout = (sql: SqlStorage, scope: string, body: Json): void => {
  sql.exec(
    "INSERT INTO ui_layout (scope, body) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET body = excluded.body",
    scope,
    JSON.stringify(body),
  );
};

/** The cards and the Folders of a Room. */
export const contentsOf = (sql: SqlStorage, roomId: string) =>
  sql
    .exec<{ kind: "cards" | "rooms"; id: string }>(
      "SELECT 'cards' AS kind, id FROM cards WHERE room_id = ? UNION ALL SELECT 'rooms', id FROM rooms WHERE parent_room_id = ?",
      roomId,
      roomId,
    )
    .toArray();

/** The places of every Screen that has some, that of the first one before the others. */
export const allTiles = (sql: SqlStorage): Map<string, ViewTiles> =>
  new Map(
    sql
      .exec<{ scope: string; body: string }>(
        "SELECT scope, body FROM ui_layout ORDER BY scope <> ?, scope",
        FIRST_TILES,
      )
      .toArray()
      .map(({ scope, body }) => [scope, decodeTiles(parse(body))]),
  );

// ── changes (Undo and History) ────────────────────────────────────────────────

export interface Change {
  readonly id: number;
  readonly at: number;
  readonly member: string;
  readonly summary: string;
  readonly patch: Json;
  readonly undoes: number | null;
}
type ChangeRow = {
  id: number;
  at: number;
  member: string;
  summary: string;
  patch: string;
  undoes: number | null;
};
const change = (row: ChangeRow): Change => ({ ...row, patch: parse(row.patch) });

/** Returns the id of the new change. */
export const addChange = (
  sql: SqlStorage,
  value: Omit<Change, "id" | "summary"> & {
    readonly summary: ChangeSummary;
    readonly undoBlocked?: string | null;
    /** What it touched (`placesOf`). Without it, only an owner and `member` read the change. */
    readonly places?: readonly (readonly string[])[] | null;
  },
): number => {
  const row = sql
    .exec<{ id: number }>(
      "INSERT INTO changes (at, member, summary, patch, undoes, undo_blocked, places) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
      value.at,
      value.member,
      typeof value.summary === "string" ? value.summary : value.summary.says,
      JSON.stringify(value.patch),
      value.undoes,
      value.undoBlocked ?? null,
      value.places ? JSON.stringify(value.places) : null,
    )
    .one();
  return row.id;
};

/** The newest changes first. */
export const recentChanges = (sql: SqlStorage, limit: number): ReadonlyArray<Change> =>
  sql
    .exec<ChangeRow>("SELECT id,at,member,summary,patch,undoes FROM changes ORDER BY id DESC LIMIT ?", limit)
    .toArray()
    .map(change);

export const HISTORY_KEPT_KEY = "history_kept";
/** How long kitshn keeps what is over (`diagnostics.set_history`). */
export function historyKept(sql: SqlStorage): HistoryKept {
  const value = getMeta(sql, HISTORY_KEPT_KEY);
  return value === null ? HISTORY_KEPT : { ...HISTORY_KEPT, ...(JSON.parse(value) as Partial<HistoryKept>) };
}

const BATCH = 250;
const RETENTION = "history_retention_due";
export const nextRetention = (sql: SqlStorage, now: number) => Number(getMeta(sql, RETENTION) ?? now + DAY);

/** A failed transaction rolls back its deadline too. Back off outside that transaction. */
export function deferRetention(sql: SqlStorage, now: number) {
  putMeta(sql, RETENTION, String(now + DAY / 4));
}

/**
 * Run inside the alarm transaction. At most four batches per rolling day, including across restarts. `also`: another
 * clean-up at the same time, which says whether it left something. `lost`: hears of each open Job that it gave up.
 */
export function pruneHistory(
  sql: SqlStorage,
  now: number,
  also?: () => boolean,
  lost?: (jobId: string) => void,
) {
  if (Number(getMeta(sql, RETENTION)) > now) return;
  const more = also?.() === true;
  // A Pass lives for minutes, so a Job that did not start within a day never starts. Nobody else ends it.
  // The list of states is the condition of the index `jobs_active`, so SQLite reads only the open Jobs.
  const never = sql.exec<{ id: string }>(
    // It stays unknown whether one of them started after all.
    `UPDATE jobs SET state='lost', ended_at=?, progress=json_set(coalesce(progress,'{}'),'$.unconfirmed',json('true'))
     WHERE state IN (${sqlList(ACTIVE_JOB_STATES)}) AND state='queued' AND created_at < ?
     RETURNING id`,
    now,
    now - DAY,
  );
  // A command whose machine never reported its end, a day after its caller gave up on it.
  const silent = sql.exec<{ id: string }>(
    `UPDATE jobs SET state='lost', ended_at=?
     WHERE state IN (${sqlList(ACTIVE_JOB_STATES)}) AND state='running'
       AND json_extract(progress,'$.unreported') < ?
     RETURNING id`,
    now,
    now - DAY,
  );
  for (const { id } of [...never.toArray(), ...silent.toArray()]) lost?.(id);
  const kept = historyKept(sql);
  const jobs = pruneJobs(sql, now, kept);
  const changes = pruneChanges(sql, now, kept);
  if (changes > 0) {
    forgetLayouts(sql);
    sql.exec("DELETE FROM gone_card_ids WHERE change_id < (SELECT min(id) FROM changes)");
  }
  const requests = identityEnabled(sql) ? prunePastRequests(sql, now, kept) : 0;
  if (more || jobs === BATCH || changes === BATCH || requests === BATCH) deferRetention(sql, now);
  else putMeta(sql, RETENTION, String(now + DAY));
  return { jobs, changes };
}

/** The people of requests that kitshn forgot (`requests/history-index.ts`). */
export const forgetAudiences = (sql: SqlStorage) =>
  sql.exec(
    `DELETE FROM request_audiences WHERE NOT EXISTS
      (SELECT 1 FROM request_history h WHERE h.audience=request_audiences.audience)`,
  );
/** The pages of requests of several people go as old changes do (`requests/past.ts`). */
const prunePastRequests = (sql: SqlStorage, now: number, { days }: HistoryKept): number => {
  const gone = sql
    .exec(
      `DELETE FROM past_requests WHERE id IN
        (SELECT id FROM past_requests WHERE closed_at < ? ORDER BY closed_at LIMIT ?) RETURNING 1`,
      now - days * DAY,
      BATCH,
    )
    .toArray().length;
  if (gone > 0) forgetAudiences(sql);
  return gone;
};

/**
 * K-1503: deletes changes that are too old, and those beyond the newest ones that stay; returns how many went. The last
 * days always stay, for the number too: the same call can come back, and nobody hides what they just did.
 */
export const pruneChanges = (sql: SqlStorage, now: number, { days, changes } = historyKept(sql)): number =>
  sql
    .exec(
      `DELETE FROM changes WHERE id IN (
         SELECT id FROM changes WHERE at < ?1
         OR (at < ?2 AND id <= (SELECT id FROM changes ORDER BY id DESC LIMIT 1 OFFSET ?3))
         ORDER BY id LIMIT ${BATCH}) RETURNING id`,
      now - days * DAY,
      now - HISTORY_KEPT_MIN_DAYS * DAY,
      changes,
    )
    .toArray().length;

// ── jobs ──────────────────────────────────────────────────────────────────────

export interface Job {
  readonly id: string;
  readonly placeId: string | null;
  readonly cardId: string | null;
  readonly kind: JobKind;
  readonly caller: string;
  readonly state: JobState;
  readonly progress: Json | null;
  readonly summary: string | null;
  readonly createdAt: number;
  /** How the process of the Job ended: its exit code, or the signal that ended it (`exitCode` null then). */
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly endedAt?: number | null;
  /** Push the caller when the Job ends (`exec.run` with `notify`). */
  readonly notify?: boolean;
}
export type JobRow = {
  id: string;
  place_id: string | null;
  card_id: string | null;
  kind: string;
  caller: string;
  state: string;
  progress: string | null;
  summary: string | null;
  created_at: number;
  exit_code: number | null;
  signal: string | null;
  ended_at: number | null;
  notify: number;
};
export const job = (row: JobRow): Job => ({
  id: row.id,
  placeId: row.place_id,
  cardId: row.card_id,
  kind: oneOf(JOB_KINDS, row.kind),
  caller: row.caller,
  state: oneOf(JOB_STATES, row.state),
  progress: parseOrNull(row.progress),
  summary: row.summary,
  createdAt: row.created_at,
  exitCode: row.exit_code,
  signal: row.signal,
  endedAt: row.ended_at,
  notify: bool(row.notify),
});

export const putJob = (sql: SqlStorage, value: Job): void => {
  sql.exec(
    `INSERT INTO jobs (id, place_id, card_id, kind, caller, state, progress, summary, created_at, exit_code, signal,
       ended_at, notify)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET place_id = excluded.place_id, card_id = excluded.card_id,
       kind = excluded.kind, caller = excluded.caller, state = excluded.state, progress = excluded.progress,
       summary = excluded.summary, created_at = excluded.created_at, exit_code = excluded.exit_code,
       signal = excluded.signal, ended_at = excluded.ended_at, notify = excluded.notify`,
    value.id,
    value.placeId,
    value.cardId,
    value.kind,
    value.caller,
    value.state,
    value.progress === null ? null : JSON.stringify(value.progress),
    value.summary,
    value.createdAt,
    value.exitCode ?? null,
    value.signal ?? null,
    value.endedAt ?? null,
    Number(value.notify ?? false),
  );
};

export const getJob = (sql: SqlStorage, id: string): Job | null => {
  const row = first(sql.exec<JobRow>("SELECT * FROM jobs WHERE id = ?", id).toArray());
  return row === null ? null : job(row);
};

export type { JobCause };

export const putJobCause = (sql: SqlStorage, jobId: string, cause: JobCause): void => {
  sql.exec(
    "INSERT INTO job_causes (job_id, delivery_id, depth) VALUES (?, ?, ?) ON CONFLICT (job_id) DO NOTHING",
    jobId,
    cause.deliveryId,
    cause.depth,
  );
};

export const getJobCause = (sql: SqlStorage, jobId: string): JobCause | null => {
  const row = first(
    sql
      .exec<{ delivery_id: string; depth: number }>(
        "SELECT delivery_id, depth FROM job_causes WHERE job_id = ?",
        jobId,
      )
      .toArray(),
  );
  return row === null ? null : { deliveryId: row.delivery_id, depth: row.depth };
};

/** The jobs of one card and of these kinds, newest first. */
export const jobsOfCard = (
  sql: SqlStorage,
  cardId: string,
  kinds: ReadonlyArray<JobKind>,
): ReadonlyArray<Job> =>
  sql
    .exec<JobRow>(
      `SELECT * FROM jobs WHERE card_id = ? AND kind IN (${sqlList(kinds)}) ORDER BY created_at DESC, id`,
      cardId,
    )
    .toArray()
    .map(job);

/** Keep the last deployment and the last service publish separately (a driver can change).
 * Keep the last teardown per place too. A newer teardown on another machine must never
 * resurrect a removed release. Job causes cascade, and live Passes keep their parent.
 * Use the creation index to skip recent Jobs, then age completed Sessions from their end.
 * Match restorePoints' ordering to retain the newest successful backup per Card, and each one that its storage still has:
 * without the Job nobody finds it to restore it. */
export const pruneJobs = (sql: SqlStorage, now: number, { jobDays } = historyKept(sql)): number =>
  sql
    .exec(
      `DELETE FROM jobs WHERE rowid IN (
         SELECT rowid FROM jobs WHERE created_at < ?1 AND COALESCE(ended_at,created_at) < ?1
         AND state NOT IN (${sqlList(ACTIVE_JOB_STATES)})
         AND (kind!='backup' OR state!='succeeded' OR card_id IS NULL OR rowid != (
           SELECT b.rowid FROM jobs b WHERE b.kind='backup' AND b.state='succeeded'
             AND b.card_id=jobs.card_id ORDER BY b.created_at DESC,b.id LIMIT 1
         ) AND NOT EXISTS (
           SELECT 1 FROM json_each((SELECT json_extract(b.progress,'$.kept') FROM jobs b WHERE b.kind='backup' AND b.state='succeeded'
             AND b.card_id=jobs.card_id AND json_type(b.progress,'$.kept')='array' ORDER BY b.created_at DESC,b.id LIMIT 1))
           WHERE value=json_extract(jobs.progress,'$.runId')
         ))
         AND NOT EXISTS (SELECT 1 FROM passes WHERE job_id=jobs.id)
         AND rowid NOT IN (
           SELECT evidence FROM (
             SELECT rowid AS evidence, row_number() OVER (
               PARTITION BY card_id,kind='session',kind='teardown',CASE WHEN kind='teardown' THEN place_id END
               ORDER BY COALESCE(ended_at,created_at) DESC,rowid DESC
             ) AS rank FROM jobs WHERE ${PLACEMENT_JOBS} AND state='succeeded'
           ) WHERE rank=1
         ) ORDER BY created_at LIMIT ${BATCH}
       ) RETURNING id`,
      now - jobDays * DAY,
    )
    .toArray().length;

// ── asks ──────────────────────────────────────────────────────────────────────

export interface Ask {
  readonly id: string;
  readonly caller: string;
  readonly shape: string;
  readonly target: string;
  readonly spec: Json;
  readonly argsHash: string;
  readonly approver: string;
  readonly state: AskState;
  readonly createdAt: number;
  readonly expiresAt: number;
}
export type AskRow = {
  id: string;
  caller: string;
  shape: string;
  target: string;
  spec: string;
  args_hash: string;
  approver: string;
  state: string;
  created_at: number;
  expires_at: number;
};
export const ask = (row: AskRow): Ask => ({
  id: row.id,
  caller: row.caller,
  shape: row.shape,
  target: row.target,
  spec: parse(row.spec),
  argsHash: row.args_hash,
  approver: row.approver,
  state: oneOf(ASK_STATES, row.state),
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export type NewAsk = Omit<Ask, "state" | "createdAt">;
export type CreateAskResult =
  | { readonly kind: "created"; readonly ask: Ask }
  | { readonly kind: "duplicate"; readonly ask: Ask }
  | { readonly kind: "capped" };

export const getAsk = (sql: SqlStorage, id: string): Ask | null => {
  const row = first(sql.exec<AskRow>("SELECT * FROM asks WHERE id = ?", id).toArray());
  return row === null ? null : ask(row);
};

/** The pending Ask of the same caller, target, shape and arguments that still holds at `now`. */
export const findPendingAsk = (
  sql: SqlStorage,
  key: Pick<Ask, "caller" | "target" | "shape" | "argsHash">,
  now: number,
): Ask | null => {
  const row = first(
    sql
      .exec<AskRow>(
        `SELECT * FROM asks WHERE state = 'pending' AND caller = ? AND target = ? AND shape = ? AND args_hash = ?
           AND expires_at > ?`,
        key.caller,
        key.target,
        key.shape,
        key.argsHash,
        now,
      )
      .toArray(),
  );
  return row === null ? null : ask(row);
};

/** Marks pending Asks whose time is over as expired; returns them. */
export const expireAsks = (sql: SqlStorage, now: number): ReadonlyArray<Ask> =>
  sql
    .exec<AskRow>(
      "UPDATE asks SET state = 'expired' WHERE state = 'pending' AND expires_at <= ? RETURNING *",
      now,
    )
    .toArray()
    .map(ask);

/** How many requests of this page wait for people now, for this visitor. */
function openOfPage(sql: SqlStorage, caller: string, page: string, now: number): number {
  const count = (query: string) => sql.exec<{ n: number }>(query, caller, now, page).one().n;
  return (
    count(
      "SELECT count(*) AS n FROM asks WHERE state='pending' AND caller=? AND expires_at>? AND json_extract(spec,'$.page')=?",
    ) +
    (identityEnabled(sql)
      ? count(
          `SELECT count(*) AS n FROM request_parents WHERE closed IS NULL AND caller=? AND expires_at>? AND json_extract(frozen,'$.page')=?`,
        )
      : 0)
  );
}

const HOUR = 60 * 60 * 1000;
/** Each request to several people waits this long, so its end says when somebody made it. */
const WAITS = 24 * HOUR;
/**
 * Why this caller can make no new request now, or null. It counts the ones of the last hour, of one person and of
 * several, also those that were taken back. The ones for a Pause count apart, and so do the ones that a page made for its
 * visitor (`page`), which can also have only a few open at once. The rows are there anyway, so a call writes nothing for this. It reads the open ones of the caller and
 * what everybody asked or ended in that hour.
 */
export function askedTooOften(
  sql: SqlStorage,
  { caller, op, page }: { readonly caller: string; readonly op: string; readonly page?: string | undefined },
  now: number,
): Refusal | null {
  if (page !== undefined && openOfPage(sql, caller, page, now) >= OPEN_FOR_A_PAGE)
    return { reason: "page-asked-enough" };
  const pause = op === "pause.set";
  const same = pause ? "=" : "<>";
  const since = now - HOUR;
  const several = `caller=?2 AND expires_at>?1+?3 AND json_extract(frozen,'$.op')${same}'pause.set'
    AND json_extract(frozen,'$.page') IS ?4`;
  const times = [
    // SQLite searches by the first bound of the two, so the hour stands first. The `+` keeps it on that index: a caller
    // has many older requests.
    ...sql.exec<{ at: number }>(
      `SELECT created_at AS at FROM asks WHERE created_at>? AND ${NEWEST_FIRST} AND +caller=? AND shape${same}'pause.set'
        AND json_extract(spec,'$.page') IS ?`,
      since,
      caller,
      page ?? null,
    ),
    ...(identityEnabled(sql)
      ? sql.exec<{ at: number }>(
          `SELECT expires_at-?1 AS at FROM request_parents WHERE closed IS NULL AND ${several}
           UNION ALL SELECT expires_at-?1 FROM request_parents WHERE closed_at>?3 AND ${several}`,
          WAITS,
          caller,
          since,
          page ?? null,
        )
      : []),
  ].map(({ at }) => at);
  const most = pause ? NEW_PAUSES_AN_HOUR : NEW_REQUESTS_AN_HOUR;
  if (times.length < most) return null;
  const until = times.sort((a, b) => b - a)[most - 1]! + HOUR;
  return { reason: "asked-too-often", until, by: pause ? "pause" : page === undefined ? "you" : "page" };
}

/**
 * Section 2.3 anti-spam: returns the pending duplicate instead of a second Ask, and refuses an eleventh pending
 * Ask of one caller. It expires stale Asks first, so an expired one neither counts nor blocks the dedupe index.
 */
export const createAsk = (sql: SqlStorage, value: NewAsk, now: number): CreateAskResult => {
  expireAsks(sql, now);
  const duplicate = findPendingAsk(sql, value, now);
  if (duplicate !== null) return { kind: "duplicate", ask: duplicate };
  const { pending } = sql
    .exec<{ pending: number }>(
      "SELECT count(*) AS pending FROM asks WHERE state = 'pending' AND caller = ? AND json_extract(spec,'$.page') IS NULL",
      value.caller,
    )
    .one();
  // Nobody's other requests keep them from asking for a Pause.
  const places = PENDING_ASKS_PER_CALLER + (value.shape === "pause.set" ? 1 : 0);
  // `askedTooOften` counts the ones of a page.
  const ofPage = isJsonObject(value.spec) && value.spec["page"] !== undefined;
  if (!ofPage && pending >= places) return { kind: "capped" };
  const row = sql
    .exec<AskRow>(
      `INSERT INTO asks (id, caller, shape, target, spec, args_hash, approver, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) RETURNING *`,
      value.id,
      value.caller,
      value.shape,
      value.target,
      JSON.stringify(value.spec),
      value.argsHash,
      value.approver,
      now,
      value.expiresAt,
    )
    .one();
  return { kind: "created", ask: ask(row) };
};

/** Answers a pending Ask; returns null when it is not pending (answered, expired or unknown). */
export const decideAsk = (sql: SqlStorage, id: string, state: "approved" | "denied"): Ask | null => {
  const row = first(
    sql
      .exec<AskRow>("UPDATE asks SET state = ? WHERE id = ? AND state = 'pending' RETURNING *", state, id)
      .toArray(),
  );
  return row === null ? null : ask(row);
};

// ── cf_objects (single Cloudflare reconciler) ─────────────────────────────────

export interface CfObject {
  readonly kind: string;
  readonly key: string;
  /** null = the object must go. */
  readonly desired: Json | null;
  readonly applied: Json | null;
  readonly error: string | null;
  readonly retryAt: number | null;
}
type CfObjectRow = {
  kind: string;
  key: string;
  desired: string | null;
  applied: string | null;
  error: string | null;
  retry_at: number | null;
};
const cfObject = (row: CfObjectRow): CfObject => ({
  kind: row.kind,
  key: row.key,
  desired: parseOrNull(row.desired),
  applied: parseOrNull(row.applied),
  error: row.error,
  retryAt: row.retry_at,
});
const jsonOrNull = (value: Json | null) => (value === null ? null : JSON.stringify(value));

export const putCfObject = (sql: SqlStorage, value: CfObject): void => {
  sql.exec(
    `INSERT INTO cf_objects (kind, key, desired, applied, error, retry_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (kind, key) DO UPDATE SET desired = excluded.desired, applied = excluded.applied,
       error = excluded.error, retry_at = excluded.retry_at`,
    value.kind,
    value.key,
    jsonOrNull(value.desired),
    jsonOrNull(value.applied),
    value.error,
    value.retryAt,
  );
};

export const getCfObject = (sql: SqlStorage, kind: string, key: string): CfObject | null => {
  const row = first(
    sql.exec<CfObjectRow>("SELECT * FROM cf_objects WHERE kind = ? AND key = ?", kind, key).toArray(),
  );
  return row === null ? null : cfObject(row);
};

export const cfObjectsOfKind = (sql: SqlStorage, kind: string): ReadonlyArray<CfObject> =>
  sql.exec<CfObjectRow>("SELECT * FROM cf_objects WHERE kind = ? ORDER BY key", kind).toArray().map(cfObject);

/** Whether an object of this card has an error. A record or a route has its host as the key, an Access object its id. */
export const cfObjectFails = (sql: SqlStorage, cardId: string, hosts: readonly string[]): boolean =>
  sql
    .exec(
      `SELECT 1 FROM cf_objects WHERE kind IN ('dns','worker_route','page_worker')
         AND key IN (SELECT value FROM json_each(?)) AND error IS NOT NULL
       UNION ALL SELECT 1 FROM cf_objects WHERE kind IN ('access_app','access_policy')
         AND key > ? || ':' AND key < ? || ';' AND error IS NOT NULL LIMIT 1`,
      JSON.stringify(hosts),
      cardId,
      cardId,
    )
    .toArray().length > 0;

export const deleteCfObject = (sql: SqlStorage, kind: string, key: string): void => {
  sql.exec("DELETE FROM cf_objects WHERE kind = ? AND key = ?", kind, key);
};

// ── values (secret and plain stores) ─────────────────────────────────────────

export interface StoreValue {
  readonly cardId: string;
  readonly key: string;
  /** Ciphertext when `encrypted`; the master key lives outside the Durable Object. */
  readonly value: string;
  readonly encrypted: boolean;
}
type ValueRow = { card_id: string; key: string; value: string; encrypted: number; set_at: number | null };

export const putValue = (sql: SqlStorage, value: StoreValue): void => {
  sql.exec(
    // Two writes in one moment are two values, so the time always moves on.
    `INSERT INTO "values" (card_id, key, value, encrypted, set_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (card_id, key) DO UPDATE SET value = excluded.value, encrypted = excluded.encrypted,
       set_at = max(excluded.set_at, coalesce("values".set_at, 0) + 1)`,
    value.cardId,
    value.key,
    value.value,
    Number(value.encrypted),
    Date.now(),
  );
};

export const getValue = (
  sql: SqlStorage,
  cardId: string,
  key: string,
): (StoreValue & { readonly setAt: number | null }) | null => {
  const row = first(
    sql.exec<ValueRow>(`SELECT * FROM "values" WHERE card_id = ? AND key = ?`, cardId, key).toArray(),
  );
  return row === null
    ? null
    : {
        cardId: row.card_id,
        key: row.key,
        value: row.value,
        encrypted: bool(row.encrypted),
        setAt: row.set_at,
      };
};

/** Both kinds and their preview overrides. Validation needs the stored bytes as well as key presence. */
export function* valuesForCards(sql: SqlStorage, cardIds: readonly string[]): Iterable<StoreValue> {
  for (const row of sql.exec<ValueRow>(
    'SELECT * FROM "values" WHERE card_id IN (SELECT value FROM json_each(?))',
    JSON.stringify(cardIds),
  ))
    yield { cardId: row.card_id, key: row.key, value: row.value, encrypted: bool(row.encrypted) };
}

export const valueKeys = (sql: SqlStorage, cardId: string): ReadonlyArray<string> =>
  sql
    .exec<{ key: string }>(`SELECT key FROM "values" WHERE card_id = ? ORDER BY key`, cardId)
    .toArray()
    .map((row) => row.key);

export const valueKeyKinds = (sql: SqlStorage, cardId: string) =>
  sql
    .exec<{ key: string; encrypted: number }>(
      `SELECT key, encrypted FROM "values" WHERE card_id = ? ORDER BY key`,
      cardId,
    )
    .toArray()
    .map(({ key, encrypted }) => ({ key, encrypted: bool(encrypted) }));

/** The names of the values of every card, without the values. */
export const keyKindsOfAll = (sql: SqlStorage) =>
  sql
    .exec<{ card_id: string; key: string; encrypted: number }>(
      `SELECT card_id, key, encrypted FROM "values" ORDER BY card_id, key`,
    )
    .toArray()
    .map(({ card_id, key, encrypted }) => ({ cardId: card_id, key, encrypted: bool(encrypted) }));

export const deleteValue = (sql: SqlStorage, cardId: string, key: string): void => {
  sql.exec(`DELETE FROM "values" WHERE card_id = ? AND key = ?`, cardId, key);
};

// ── plugin_kv (opaque provider desired state) ─────────────────────────────────

export const getPluginKv = (sql: SqlStorage, pluginKind: string, scopeKey: string): ArrayBuffer | null =>
  first(
    sql
      .exec<{ blob: ArrayBuffer }>(
        "SELECT blob FROM plugin_kv WHERE plugin_kind = ? AND scope_key = ?",
        pluginKind,
        scopeKey,
      )
      .toArray(),
  )?.blob ?? null;

/** Each kind says in `KV_FATES` what becomes of it in a copy of the installation. */
export const putPluginKv = (
  sql: SqlStorage,
  pluginKind: KvKind,
  scopeKey: string,
  blob: ArrayBuffer,
): void => {
  sql.exec(
    `INSERT INTO plugin_kv (plugin_kind, scope_key, blob) VALUES (?, ?, ?)
     ON CONFLICT (plugin_kind, scope_key) DO UPDATE SET blob = excluded.blob`,
    pluginKind,
    scopeKey,
    blob,
  );
};

export const deletePluginKv = (sql: SqlStorage, pluginKind: string, scopeKey: string): void => {
  sql.exec("DELETE FROM plugin_kv WHERE plugin_kind = ? AND scope_key = ?", pluginKind, scopeKey);
};

// ── blobs (small icons and thumbnails) ────────────────────────────────────────

export interface StoredBlob {
  readonly id: string;
  readonly contentType: IconType;
  readonly bytes: ArrayBuffer;
}
type BlobRow = { id: string; content_type: string; bytes: ArrayBuffer };

export const putBlob = (sql: SqlStorage, value: StoredBlob): void => {
  sql.exec(
    `INSERT INTO blobs (id, content_type, bytes) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET content_type = excluded.content_type, bytes = excluded.bytes`,
    value.id,
    value.contentType,
    value.bytes,
  );
};

export const getBlob = (sql: SqlStorage, id: string): StoredBlob | null => {
  const row = first(sql.exec<BlobRow>("SELECT * FROM blobs WHERE id = ?", id).toArray());
  return row === null
    ? null
    : { id: row.id, contentType: oneOf(ICON_TYPES, row.content_type), bytes: row.bytes };
};

export const deleteBlob = (sql: SqlStorage, id: string): void => {
  sql.exec("DELETE FROM blobs WHERE id = ?", id);
};

// ── passes (one Session each) ────────────────────────────────────────────────

export interface StoredPass {
  readonly hash: string;
  readonly jobId: string;
  readonly placeId: string;
  readonly caller: string;
  readonly op: string;
  readonly keyThumbprint: string;
  readonly spec: Json;
  readonly specHash: string;
  readonly context: Json;
  readonly expiresAt: number;
  readonly usedNonce: string | null;
}
type PassRow = {
  hash: string;
  job_id: string;
  place_id: string;
  caller: string;
  op: string;
  key_thumbprint: string;
  spec: string;
  spec_hash: string;
  context: string;
  expires_at: number;
  used_nonce: string | null;
};

export const putPass = (sql: SqlStorage, pass: Omit<StoredPass, "usedNonce">): void => {
  sql.exec(
    `INSERT INTO passes (hash, job_id, place_id, caller, op, key_thumbprint, spec, spec_hash, context, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    pass.hash,
    pass.jobId,
    pass.placeId,
    pass.caller,
    pass.op,
    pass.keyThumbprint,
    JSON.stringify(pass.spec),
    pass.specHash,
    JSON.stringify(pass.context),
    pass.expiresAt,
  );
};

export const getPass = (sql: SqlStorage, hash: string): StoredPass | null => {
  const row = first(sql.exec<PassRow>("SELECT * FROM passes WHERE hash = ?", hash).toArray());
  return row === null
    ? null
    : {
        hash: row.hash,
        jobId: row.job_id,
        placeId: row.place_id,
        caller: row.caller,
        op: row.op,
        keyThumbprint: row.key_thumbprint,
        spec: parse(row.spec),
        specHash: row.spec_hash,
        context: parse(row.context),
        expiresAt: row.expires_at,
        usedNonce: row.used_nonce,
      };
};

/** Marks a Pass used by the redeem of `nonce`. False when a redeem used it already. */
export const usePass = (sql: SqlStorage, hash: string, nonce: string): boolean =>
  sql
    .exec(
      "UPDATE passes SET used_nonce = ? WHERE hash = ? AND used_nonce IS NULL RETURNING hash",
      nonce,
      hash,
    )
    .toArray().length === 1;

/** Deletes the Passes that expired before `now`, so their specs leave the object. Returns the Jobs of those unredeemed. */
export const prunePasses = (sql: SqlStorage, now: number): string[] =>
  sql
    .exec<{ job_id: string; used_nonce: string | null }>(
      "DELETE FROM passes WHERE expires_at <= ? RETURNING job_id, used_nonce",
      now,
    )
    .toArray()
    .flatMap((row) => (row.used_nonce === null ? [row.job_id] : []));

/** When the next Pass expires, or null when none is stored. */
export const nextPassExpiry = (sql: SqlStorage): number | null =>
  first(sql.exec<{ at: number | null }>("SELECT min(expires_at) AS at FROM passes").toArray())?.at ?? null;

// ── secrets (of the kernel itself; never in a copy) ──────────────────────────

export const getSecret = (sql: SqlStorage, name: string): string | null =>
  first(sql.exec<{ value: string }>("SELECT value FROM secrets WHERE name = ?", name).toArray())?.value ??
  null;

/** Stores a secret unless one of that name exists, and returns the stored one: the first writer wins. */
export const putSecretIfAbsent = (sql: SqlStorage, name: string, value: string): string => {
  sql.exec("INSERT INTO secrets (name, value) VALUES (?, ?) ON CONFLICT (name) DO NOTHING", name, value);
  const stored = getSecret(sql, name);
  if (stored === null) throw new Error(`the secret ${name} went away`);
  return stored;
};

/**
 * Rewrites the config of one capability in place, at the same version and outside History: for the state that a
 * reconciler or a Job reports back (the release that runs, config drift), never for what a caller wants. Returns
 * whether the config changed.
 */
export const patchCapabilityConfig = (
  sql: SqlStorage,
  cardId: string,
  key: CapabilityKey,
  patch: (config: JsonObject) => JsonObject,
): boolean => {
  const current = getCapability(sql, cardId, key);
  if (current === null) return false;
  const config = patch(current.config);
  if (JSON.stringify(config) === JSON.stringify(current.config)) return false;
  putCapability(sql, cardId, key, { ...current, config });
  return true;
};
