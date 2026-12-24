import { createHash } from "node:crypto";
import {
  ACTIVE_JOB_STATES,
  ASK_STATES,
  EVERYONE_MEMBER_ID,
  JOB_KINDS,
  JOB_STATES,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  type AskState,
  type JobKind,
  type JobState,
} from "@kitshn/core/client";

export { ACTIVE_JOB_STATES, ASK_STATES, JOB_KINDS, JOB_STATES, type AskState, type JobKind, type JobState };
import { ACCESS_KIND } from "../kernel/kinds.ts";
import { ICON_LIMIT, ICON_TYPES } from "kitshn/icon";
import { ACTION_TRIGGERS } from "../../../../kitshn/src/v3/recipe.ts";
import {
  BUILT_IN_CAPABILITIES,
  CARD_TAGS,
  DEPLOY_SET_ID,
  EXTERNAL_PREFIX,
  KERNEL_SETS,
  LINK_RELATIONS,
} from "@kitshn/core/client";
import { CARD_ICON_TYPES, DELIVERY_STATES, EXPIRY_STAGES } from "@kitshn/core";
import {
  identityMigration,
  IDENTITY_TABLES,
  PRIVATE_IDENTITY_TABLES,
  PROJECTION_DRAIN_KEY,
} from "./identity-migration.ts";
import { LOGIN_NAME } from "./identity-schema.ts";
import { storageKey } from "./cost.ts";
import { OAUTH_INDEXES, OAUTH_TABLES } from "./oauth-schema.ts";
import { migrateExecutions } from "../kernel/execution-schema.ts";
import { migrateCardsToCapabilities, migrateHistoryFileToSite } from "./migrate-capabilities.ts";
import { insertAutoSets, migratePlaceLabels } from "./migrate-sets.ts";

/**
 * The relational SQLite schema of the v3 Durable Object (docs/v3/architecture.md section 5).
 * SQLite itself keeps the graph invariants: foreign keys, Room depth <= 1, cycle-free Member sets,
 * Wire targets that exist, and a Private room without Wires. The kernel checks them first in `packages/core`;
 * these constraints are the backstop that makes a bug crash instead of storing a bad graph.
 */

export const LEVELS = ["view", "use", "control"] as const;
export const TARGET_KINDS = ["room", "card"] as const;
/** The `kind` column of `members`. An identity is a `set` row with `identity = 1` (schema 6), so its leaves are edges. */
export const MEMBER_KINDS = ["leaf", "set"] as const;

export type Level = (typeof LEVELS)[number];
export type TargetKind = (typeof TARGET_KINDS)[number];

/** A SQL list of constant strings, for `IN (...)` checks. The values are our own constants, never input. */
export const sqlList = (values: ReadonlyArray<string>) => values.map((value) => `'${value}'`).join(", ");

const bool = (column: string) => `${column} INTEGER NOT NULL DEFAULT 0 CHECK (${column} IN (0, 1))`;
const json = (column: string) => `${column} TEXT NOT NULL CHECK (json_valid(${column}))`;

/**
 * The `jobs` table under `name`, so the schema 3 migration can rebuild it with the current CHECK lists. `exit_code` and
 * `signal`: how its process ended (`exit_code` is null when a signal ended it). `notify`: push the caller at its end.
 */
const jobsTable = (name: string) => `CREATE TABLE ${name} (
    id TEXT PRIMARY KEY,
    place_id TEXT REFERENCES cards (id) ON DELETE SET NULL,
    card_id TEXT REFERENCES cards (id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(JOB_KINDS)})),
    caller TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (${sqlList(JOB_STATES)})),
    progress TEXT CHECK (progress IS NULL OR json_valid(progress)),
    summary TEXT,
    created_at INTEGER NOT NULL,
    exit_code INTEGER,
    signal TEXT,
    ended_at INTEGER,
    ${bool("notify")}
  ) STRICT`;

/** Schema 8 made `action_schedules` with a cron `schedule` on every row; schema 11 rebuilds it with `trigger`. */
const ACTION_SCHEDULES_V8 = `CREATE TABLE IF NOT EXISTS action_schedules (
    card_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    schedule TEXT NOT NULL,
    next_run_at INTEGER NOT NULL,
    last_run_at INTEGER,
    last_job_id TEXT,
    last_outcome TEXT,
    PRIMARY KEY (card_id, action_name)
  ) STRICT`;

/**
 * One row per Action that starts on its own: a cron `schedule` (with `next_run_at`), a `trigger`, or both, and the
 * built-in daily backup (`BACKUP_SCHEDULE` of schedules.ts). `last_*` is what the last such run did, for `concurrency`
 * and the map.
 */
const actionSchedulesTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
    card_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    schedule TEXT,
    next_run_at INTEGER,
    trigger TEXT CHECK (trigger IS NULL OR trigger IN (${sqlList(ACTION_TRIGGERS)})),
    last_run_at INTEGER,
    last_job_id TEXT,
    last_outcome TEXT,
    PRIMARY KEY (card_id, action_name),
    CHECK ((schedule IS NULL) = (next_run_at IS NULL)),
    CHECK (schedule IS NOT NULL OR trigger IS NOT NULL)
  ) STRICT`;

const cardCapabilitiesTable = (name: string) =>
  `CREATE TABLE IF NOT EXISTS ${name} (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    capability TEXT NOT NULL CHECK (capability IN (${sqlList(BUILT_IN_CAPABILITIES)})
      OR (capability LIKE '${EXTERNAL_PREFIX}_%')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    ${json("config")} CHECK (json_type(config) = 'object'),
    granted_by TEXT REFERENCES members (id) ON DELETE SET NULL,
    PRIMARY KEY (card_id, capability)
  ) STRICT`;

/** Each table of section 5 with its definition. `TABLE_FATES` (moves.ts) says what a copy of kitshn takes along. */
export const TABLES = {
  gateway_routes: `CREATE TABLE IF NOT EXISTS gateway_routes (
        gateway_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        place_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        routes TEXT NOT NULL CHECK(json_valid(routes) AND json_type(routes)='array'),
        serve_offline INTEGER NOT NULL CHECK(serve_offline IN (0,1)),
        PRIMARY KEY(gateway_id,card_id)
      ) STRICT`,
  ...OAUTH_TABLES,
  client_connections: `CREATE TABLE client_connections (
    id TEXT PRIMARY KEY, entry TEXT NOT NULL, initiator TEXT NOT NULL,
    expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','waiting','approved','denied','revoked')),
    body TEXT NOT NULL CHECK(json_valid(body))
  )`,
  // The same shape as the v2 `meta`, so both schemas can share it during the in-place import.
  meta: "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  // Schema 4 dropped the `public` column of `rooms` and `cards`: an `everyone` Wire took its place.
  rooms: `CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    parent_room_id TEXT REFERENCES rooms (id) ON DELETE RESTRICT CHECK (parent_room_id != id),
    name TEXT NOT NULL
  ) STRICT`,
  cards: `CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    place_id TEXT REFERENCES cards (id) ON DELETE RESTRICT,
    room_id TEXT NOT NULL DEFAULT '${PRIVATE_ROOM_ID}' REFERENCES rooms (id) ON DELETE RESTRICT,
    name TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    icon TEXT
  ) STRICT`,
  // Undo can restore a deleted card. Its images must outlive the card row.
  card_icons: `CREATE TABLE card_icons (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    staged_at INTEGER NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN (${sqlList(CARD_ICON_TYPES)})),
    bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND ${ICON_LIMIT})
  ) STRICT`,
  // Built-in and external (`external:<plugin>`) capabilities in one table. Only the op that owns a capability writes it.
  card_capabilities: cardCapabilitiesTable("card_capabilities"),
  card_links: `CREATE TABLE IF NOT EXISTS card_links (
    from_card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    relation TEXT NOT NULL CHECK (relation IN (${sqlList(LINK_RELATIONS)})),
    to_card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE RESTRICT,
    config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config) AND json_type(config) = 'object'),
    PRIMARY KEY (from_card_id, relation, to_card_id),
    CHECK (from_card_id != to_card_id)
  ) STRICT`,
  // Empty markers. Never read for access: public access is a Wire of `everyone`.
  card_tags: `CREATE TABLE IF NOT EXISTS card_tags (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    tag TEXT NOT NULL CHECK (tag IN (${sqlList(CARD_TAGS)})),
    PRIMARY KEY (card_id, tag)
  ) STRICT`,
  // What the effects outside the Durable Object of each capability with `externalSync` hold: `desired_version` is the
  // version that a commit wants (null: remove), `applied_version` the one that its reconciler applied.
  capability_sync: `CREATE TABLE IF NOT EXISTS capability_sync (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    capability TEXT NOT NULL,
    desired_version INTEGER,
    applied_version INTEGER,
    error TEXT,
    retry_at INTEGER,
    PRIMARY KEY (card_id, capability)
  ) STRICT`,
  members: `CREATE TABLE members (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(MEMBER_KINDS)})),
    verifier TEXT,
    external_id TEXT,
    ${json("body")},
    CHECK ((kind = 'leaf' AND verifier IS NOT NULL AND external_id IS NOT NULL)
      OR (kind = 'set' AND verifier IS NULL AND external_id IS NULL)),
    UNIQUE (verifier, external_id)
  ) STRICT`,
  member_edges: `CREATE TABLE member_edges (
    set_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    PRIMARY KEY (set_id, member_id),
    CHECK (set_id != member_id)
  ) STRICT`,
  wires: `CREATE TABLE wires (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN (${sqlList(TARGET_KINDS)})),
    target_id TEXT NOT NULL,
    who TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    level TEXT NOT NULL CHECK (level IN (${sqlList(LEVELS)})),
    ops TEXT CHECK (ops IS NULL OR (json_valid(ops) AND json_type(ops) = 'array')),
    ${bool("needs_passkey")},
    -- CASCADE, not SET NULL: a Wire that loses its approver must not turn into one that runs at once.
    asks TEXT REFERENCES members (id) ON DELETE CASCADE,
    ends_at INTEGER
  ) STRICT`,
  ui_layout: `CREATE TABLE ui_layout (scope TEXT PRIMARY KEY, ${json("body")}) STRICT`,
  changes: `CREATE TABLE changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    member TEXT NOT NULL,
    summary TEXT NOT NULL,
    ${json("patch")},
    undoes INTEGER REFERENCES changes (id) ON DELETE SET NULL
  ) STRICT`,
  jobs: jobsTable("jobs"),
  asks: `CREATE TABLE asks (
    id TEXT PRIMARY KEY,
    caller TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    shape TEXT NOT NULL,
    target TEXT NOT NULL,
    ${json("spec")},
    args_hash TEXT NOT NULL,
    approver TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN (${sqlList(ASK_STATES)})),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  cf_objects: `CREATE TABLE cf_objects (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    desired TEXT CHECK (desired IS NULL OR json_valid(desired)),
    applied TEXT CHECK (applied IS NULL OR json_valid(applied)),
    error TEXT,
    retry_at INTEGER,
    PRIMARY KEY (kind, key)
  ) STRICT`,
  values: `CREATE TABLE "values" (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    ${bool("encrypted")},
    PRIMARY KEY (card_id, key)
  ) STRICT`,
  plugin_kv: `CREATE TABLE plugin_kv (
    plugin_kind TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    blob BLOB NOT NULL,
    PRIMARY KEY (plugin_kind, scope_key)
  ) STRICT`,
  blobs: `CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    content_type TEXT NOT NULL CHECK (content_type IN (${sqlList(ICON_TYPES)})),
    bytes BLOB NOT NULL CHECK (length(bytes) <= ${ICON_LIMIT})
  ) STRICT`,
  // A Pass (K-1779): one Session of one Job for 60 s, keyed by the hash of its id, so the bearer id is never
  // stored. `spec` is the job spec with store references and no store values; it can hold the caller's own `env`, so
  // the table stays out of every copy. `context`: what the redeem checks again. `used_nonce`: the nonce of the
  // redeem that used it, so the same redeem gets its answer again when the first answer was lost.
  passes: `CREATE TABLE passes (
    hash TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    place_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    caller TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    op TEXT NOT NULL,
    key_thumbprint TEXT NOT NULL,
    ${json("spec")},
    spec_hash TEXT NOT NULL,
    ${json("context")},
    expires_at INTEGER NOT NULL,
    used_nonce TEXT
  ) STRICT`,
  // Kernel-only secrets (SSH CA key and session relay token, sealed with KITSHN_STORES_KEY) plus short-lived unsealed
  // `passkey-cli:*` handoff rows (swept on expiry and deleted on redeem).
  secrets: "CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  // `files.drop_offline` (plugins/drops.ts): one row per file that waits in R2 under `_drops/<place_id>/<id>` for the
  // daemon of its machine. No foreign key: the alarm deletes the rows of a deleted place card with their R2 objects.
  // `uploading` holds a quota slot while the bytes stream in; only `ready` reaches the daemon.
  offline_drops: `CREATE TABLE IF NOT EXISTS offline_drops (
    id TEXT PRIMARY KEY,
    place_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL,
    sender TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('uploading', 'ready')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  // Scheduled card Actions (kernel/schedules.ts): the run cursor of each Action with a `schedule` in a card body. The
  // kernel rebuilds the rows from the card bodies after every graph change, so no foreign key.
  action_schedules: actionSchedulesTable("action_schedules"),
  // Subscriptions to typed events (kernel/pubsub.ts). `owner` is the subscriber: each delivery runs under its Wires,
  // checked again at every delivery. `spec` is the `SubscriptionSpec` of `@kitshn/core`. WITHOUT ROWID: the text key
  // is the table itself, so a write touches no extra key index.
  event_subscriptions: `CREATE TABLE IF NOT EXISTS event_subscriptions (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN (${sqlList(TARGET_KINDS)})),
    subject_id TEXT NOT NULL,
    ${json("spec")} CHECK (json_type(spec) = 'object'),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`,
  // One row per event that one subscription takes (kernel/pubsub.ts). `(subscription_id, event_source, event_id)` is
  // the inbox of the subscriber, so an event reaches it once. `attempt` counts the leases and is the fencing token of
  // every heartbeat and end; `attempt_base` is `attempt` at the last replay and `snoozes` counts the leases that a
  // snooze gave back since then, so `attempt - attempt_base - snoozes` is what the retries spent. `place_id` is the
  // machine of the lease, or the one that `wait-for-place` waits for; `last_place_id` the machine whose lease ran out
  // under `retry-elsewhere`, which runs it again only when no other machine can. No foreign key on it: the card may go,
  // and the claim checks it again.
  deliveries: `CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES event_subscriptions (id) ON DELETE CASCADE,
    event_source TEXT NOT NULL,
    event_id TEXT NOT NULL,
    ${json("event")} CHECK (json_type(event) = 'object'),
    state TEXT NOT NULL CHECK (state IN (${sqlList(DELIVERY_STATES)})),
    attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    attempt_base INTEGER NOT NULL DEFAULT 0 CHECK (attempt_base >= 0 AND attempt_base <= attempt),
    snoozes INTEGER NOT NULL DEFAULT 0 CHECK (snoozes >= 0 AND attempt_base + snoozes <= attempt),
    place_id TEXT,
    last_place_id TEXT,
    lease_until INTEGER,
    next_at INTEGER,
    start_by INTEGER,
    checkpoint TEXT CHECK (checkpoint IS NULL OR json_valid(checkpoint)),
    causation_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
    concurrency_key TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (subscription_id, event_source, event_id),
    CHECK ((state = 'leased') = (lease_until IS NOT NULL)),
    CHECK (state != 'pending' OR next_at IS NOT NULL)
  ) STRICT, WITHOUT ROWID`,
  // The delivery of an `op` handler that started a Job (kernel/pubsub.ts K-2106): its `job.ended` carries the delivery
  // as `causationId` at `depth + 1`, so the loop guard sees an op handler that starts a Job that ends. Out of the state
  // export, as `deliveries` is.
  job_causes: `CREATE TABLE IF NOT EXISTS job_causes (
    job_id TEXT PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth >= 0)
  ) STRICT, WITHOUT ROWID`,
  // One row per accepted mutation. Do not persist the raw input, credentials or arbitrary driver output.
  // The active pointer survives Card deletion for Undo until the Site purge.
  site_drops: `CREATE TABLE IF NOT EXISTS site_drops (
    caller TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, request_id TEXT NOT NULL, card_id TEXT, room TEXT NOT NULL,
    audience TEXT NOT NULL, binding TEXT NOT NULL, principal TEXT NOT NULL, draft TEXT, ask_id TEXT, created INTEGER NOT NULL,
    PRIMARY KEY(caller,request_id)
  ) STRICT, WITHOUT ROWID`,
  public_pages: `CREATE TABLE IF NOT EXISTS public_pages (
    host TEXT PRIMARY KEY, card TEXT NOT NULL, stamp TEXT, id TEXT NOT NULL, until_ms INTEGER NOT NULL,
    prior TEXT NOT NULL DEFAULT '[]', keep_until INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK(state IN ('writing','live','closing','draining','closed')), due INTEGER
  ) STRICT, WITHOUT ROWID`,
  site_heads: "CREATE TABLE IF NOT EXISTS site_heads(card_id TEXT PRIMARY KEY, revision TEXT NOT NULL)",
  // Only an activated pointer can serve a verified single-file upload. Older Workers see no staged bytes.
  site_file_publications: `CREATE TABLE IF NOT EXISTS site_file_publications (
    card_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    staging TEXT,
    active TEXT,
    logical_key TEXT
  ) STRICT, WITHOUT ROWID`,
  /** The workflow runs that an approval starts again (kernel/run-restarts.ts). `request`: an Ask or a combined request. */
  run_restarts: `CREATE TABLE IF NOT EXISTS run_restarts (
    request TEXT PRIMARY KEY,
    run TEXT NOT NULL CHECK (json_valid(run)),
    restart TEXT NOT NULL CHECK (json_valid(restart)),
    due INTEGER GENERATED ALWAYS AS (json_extract(restart,'$.due')) VIRTUAL
  ) STRICT`,
  deploy_starts: `CREATE TABLE IF NOT EXISTS deploy_starts (
    card_id TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
    job TEXT NOT NULL, op TEXT NOT NULL, caller TEXT NOT NULL, plan TEXT NOT NULL, live TEXT, approval TEXT,
    state TEXT NOT NULL CHECK (state IN ('staging','activating')),
    upload TEXT, uploaded INTEGER NOT NULL DEFAULT 0, upload_ends INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
  ) STRICT`,
  site_releases: `CREATE TABLE IF NOT EXISTS site_releases (
    revision TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    caller TEXT NOT NULL, request_id TEXT NOT NULL, manifest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('staging','activating','routing','cleanup','confirmed')),
    current INTEGER NOT NULL DEFAULT 0,
    plan TEXT NOT NULL, files TEXT, activated TEXT, socket TEXT, routed_at INTEGER,data_ready INTEGER NOT NULL DEFAULT 0,
    UNIQUE(caller,card_id,request_id)
  )`,
  command_receipts: `CREATE TABLE IF NOT EXISTS command_receipts (
    scope TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    op TEXT NOT NULL,
    binding TEXT NOT NULL,
    accepted_at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('unknown','committed','confirmed')),
    result TEXT CHECK (result IS NULL OR json_valid(result))
  ) STRICT, WITHOUT ROWID`,
  // The last expiry stage that the alarm announced for a key with an `expiresAt` (kernel/expiry.ts), so each crossing
  // is announced once. A key with no row is `ok`, and the alarm derives it again.
  value_expiry_state: `CREATE TABLE IF NOT EXISTS value_expiry_state (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    last_warned_state TEXT NOT NULL CHECK (last_warned_state IN (${sqlList(EXPIRY_STAGES)})),
    PRIMARY KEY (card_id, key)
  ) STRICT, WITHOUT ROWID`,
} as const satisfies Record<string, string>;

export type TableName = keyof typeof TABLES;

const fail = (message: string) => `SELECT RAISE(ABORT, '${message}')`;

const wireTargetExists = `CASE NEW.target_kind
  WHEN 'room' THEN EXISTS (SELECT 1 FROM rooms WHERE id = NEW.target_id)
  ELSE EXISTS (SELECT 1 FROM cards WHERE id = NEW.target_id) END`;

/** Every member that `NEW.member_id` reaches through sets, itself included. */
const reachedFromNewMember = `WITH RECURSIVE reached (id) AS (
    SELECT NEW.member_id UNION SELECT e.member_id FROM member_edges e JOIN reached r ON e.set_id = r.id
  ) SELECT 1 FROM reached WHERE id = NEW.set_id`;

const TRIGGERS = [
  // Depth <= 1: a Folder's parent is a top-level Room, and a Room with Folders cannot become a Folder.
  `CREATE TRIGGER rooms_depth_insert BEFORE INSERT ON rooms
   WHEN NEW.parent_room_id IS NOT NULL
     AND (SELECT parent_room_id FROM rooms WHERE id = NEW.parent_room_id) IS NOT NULL
   BEGIN ${fail("room depth: the parent is a folder")}; END`,
  `CREATE TRIGGER rooms_depth_update BEFORE UPDATE OF parent_room_id ON rooms
   WHEN NEW.parent_room_id IS NOT NULL
   BEGIN
     SELECT RAISE(ABORT, 'room depth: the parent is a folder')
       WHERE (SELECT parent_room_id FROM rooms WHERE id = NEW.parent_room_id) IS NOT NULL;
     SELECT RAISE(ABORT, 'room depth: the room has folders')
       WHERE EXISTS (SELECT 1 FROM rooms WHERE parent_room_id = NEW.id);
   END`,
  `CREATE TRIGGER rooms_private_delete BEFORE DELETE ON rooms WHEN OLD.id = '${PRIVATE_ROOM_ID}'
   BEGIN ${fail("the private room stays")}; END`,
  // Wires point at a room or a card, so SQLite cannot hold a foreign key; these triggers act as one.
  `CREATE TRIGGER wires_target_insert BEFORE INSERT ON wires WHEN NOT (${wireTargetExists})
   BEGIN ${fail("wire target does not exist")}; END`,
  `CREATE TRIGGER wires_target_update BEFORE UPDATE OF target_kind, target_id ON wires
   WHEN NOT (${wireTargetExists})
   BEGIN ${fail("wire target does not exist")}; END`,
  `CREATE TRIGGER wires_private_insert BEFORE INSERT ON wires
   WHEN NEW.target_kind = 'room' AND NEW.target_id = '${PRIVATE_ROOM_ID}'
   BEGIN ${fail("the private room has no wires")}; END`,
  `CREATE TRIGGER wires_private_update BEFORE UPDATE OF target_kind, target_id ON wires
   WHEN NEW.target_kind = 'room' AND NEW.target_id = '${PRIVATE_ROOM_ID}'
   BEGIN ${fail("the private room has no wires")}; END`,
  `CREATE TRIGGER rooms_wires_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM wires WHERE target_kind = 'room' AND target_id = OLD.id; END`,
  `CREATE TRIGGER cards_wires_delete AFTER DELETE ON cards
   BEGIN DELETE FROM wires WHERE target_kind = 'card' AND target_id = OLD.id; END`,
  // Member sets: only a set holds members, the graph has no cycle, and a member keeps its kind.
  `CREATE TRIGGER member_edges_set_insert BEFORE INSERT ON member_edges
   WHEN (SELECT kind FROM members WHERE id = NEW.set_id) != 'set'
   BEGIN ${fail("member edge: the parent is not a set")}; END`,
  `CREATE TRIGGER member_edges_cycle_insert BEFORE INSERT ON member_edges
   WHEN EXISTS (${reachedFromNewMember})
   BEGIN ${fail("member edge: cycle")}; END`,
  `CREATE TRIGGER member_edges_no_update BEFORE UPDATE ON member_edges
   BEGIN ${fail("member edge: delete and insert instead")}; END`,
  `CREATE TRIGGER members_kind_update BEFORE UPDATE OF kind ON members WHEN NEW.kind != OLD.kind
   BEGIN ${fail("member kind does not change")}; END`,
];

const INDEXES = [
  // The DO alarm reads the next timed Wire to expire.
  "CREATE INDEX wires_ends_at ON wires (ends_at) WHERE ends_at IS NOT NULL",
  "CREATE INDEX wires_target ON wires (target_kind, target_id)",
  "CREATE INDEX wires_who ON wires (who)",
  "CREATE INDEX cards_room ON cards (room_id)",
  "CREATE INDEX rooms_parent ON rooms (parent_room_id)",
  "CREATE INDEX member_edges_member ON member_edges (member_id)",
  "CREATE INDEX changes_at ON changes (at)",
  "CREATE INDEX jobs_place_state ON jobs (place_id, state)",
  "CREATE INDEX jobs_created_at ON jobs (created_at)",
  "CREATE INDEX asks_state_expires ON asks (state, expires_at)",
  // Anti-spam (section 2.3): one pending Ask per caller, target, shape and arguments.
  "CREATE UNIQUE INDEX asks_pending_dedupe ON asks (caller, target, shape, args_hash) WHERE state = 'pending'",
];

/** The tables that a later version than 1 makes (`meta` comes before every version). */
const LATER_TABLES: ReadonlySet<string> = new Set([
  "meta",
  ...(Object.keys(OAUTH_TABLES) as (keyof typeof OAUTH_TABLES)[]),
  "client_connections",
  "card_icons",
  "passes",
  "secrets",
  "offline_drops",
  "action_schedules",
  "card_capabilities",
  "card_links",
  "card_tags",
  "capability_sync",
  "event_subscriptions",
  "deliveries",
  "job_causes",
  "value_expiry_state",
  "command_receipts",
  "gateway_routes",
  "site_drops",
  "site_releases",
  "site_heads",
  "site_file_publications",
  "public_pages",
] satisfies TableName[]);

/** `rooms` and `cards` as schema 1 made them, with the `public` column that schema 4 drops. */
const V1_TABLES: Partial<Record<TableName, string>> = {
  rooms: `CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    parent_room_id TEXT REFERENCES rooms (id) ON DELETE RESTRICT CHECK (parent_room_id != id),
    name TEXT NOT NULL,
    ${bool("public")}
  ) STRICT`,
  cards: `CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    place_id TEXT REFERENCES cards (id) ON DELETE RESTRICT,
    room_id TEXT NOT NULL DEFAULT '${PRIVATE_ROOM_ID}' REFERENCES rooms (id) ON DELETE RESTRICT,
    ${bool("public")},
    ${json("body")}
  ) STRICT`,
};

/**
 * The full-level `view` Wire of `everyone` that schema 4 writes for each Room or card of `table` that had
 * `public = 1`. Its id is fixed, so the migration test can find it. The Private room holds no Wire (and held no
 * `public`); a card in Private may hold both.
 */
const everyoneWireFor = (table: "rooms" | "cards", targetKind: TargetKind) =>
  `INSERT INTO wires (id, target_kind, target_id, who, level, ops, needs_passkey, asks, ends_at)
   SELECT 'everyone:${targetKind}:' || t.id, '${targetKind}', t.id, '${EVERYONE_MEMBER_ID}', 'view', NULL, 0, NULL, NULL
   FROM ${table} t
   WHERE t.public = 1 ${targetKind === "room" ? `AND t.id != '${PRIVATE_ROOM_ID}'` : ""} AND NOT EXISTS (
     SELECT 1 FROM wires w WHERE w.target_kind = '${targetKind}' AND w.target_id = t.id
       AND w.who = '${EVERYONE_MEMBER_ID}' AND w.level = 'view' AND w.ops IS NULL AND w.needs_passkey = 0
       AND w.asks IS NULL AND w.ends_at IS NULL)`;

/** The built-in `everyone` Member stays: no delete and no edit (`member.set` refuses it first). */
const EVERYONE_TRIGGERS = [
  `CREATE TRIGGER members_everyone_delete BEFORE DELETE ON members WHEN OLD.id = '${EVERYONE_MEMBER_ID}'
   BEGIN ${fail("the everyone member stays")}; END`,
  `CREATE TRIGGER members_everyone_update BEFORE UPDATE ON members WHEN OLD.id = '${EVERYONE_MEMBER_ID}'
   BEGIN ${fail("the everyone member does not change")}; END`,
  // Only the built-in Member has the `everyone` verifier. A set may hold `everyone` like any other Member.
  `CREATE TRIGGER members_everyone_verifier BEFORE INSERT ON members
   WHEN NEW.verifier = 'everyone' AND NEW.id != '${EVERYONE_MEMBER_ID}'
   BEGIN ${fail("only the everyone member has the everyone verifier")}; END`,
  `CREATE TRIGGER members_everyone_verifier_update BEFORE UPDATE OF verifier ON members
   WHEN NEW.verifier = 'everyone' AND NEW.id != '${EVERYONE_MEMBER_ID}'
   BEGIN ${fail("only the everyone member has the everyone verifier")}; END`,
];

/**
 * The built-in `place-edge` card stays a place of the edge: no delete, no loss of its `place` capability, and no other
 * card claims `kind: "edge"`.
 */
const PLACE_EDGE_CAPABILITY_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS card_capabilities_place_edge_delete BEFORE DELETE ON card_capabilities
   WHEN OLD.card_id = '${PLACE_EDGE_ID}' AND OLD.capability = 'place'
   BEGIN ${fail("the place-edge card stays a place")}; END`,
  `CREATE TRIGGER IF NOT EXISTS card_capabilities_place_edge_kind BEFORE UPDATE OF config ON card_capabilities
   WHEN NEW.capability = 'place' AND (NEW.card_id = '${PLACE_EDGE_ID}') != (json_extract(NEW.config, '$.kind') IS 'edge')
   BEGIN ${fail("only place-edge is a place of kind edge")}; END`,
  `CREATE TRIGGER IF NOT EXISTS card_capabilities_place_edge_kind_insert BEFORE INSERT ON card_capabilities
   WHEN NEW.capability = 'place' AND (NEW.card_id = '${PLACE_EDGE_ID}') != (json_extract(NEW.config, '$.kind') IS 'edge')
   BEGIN ${fail("only place-edge is a place of kind edge")}; END`,
];

const PLACE_EDGE_TRIGGERS = [
  `CREATE TRIGGER cards_place_edge_delete BEFORE DELETE ON cards WHEN OLD.id = '${PLACE_EDGE_ID}'
   BEGIN ${fail("the place-edge card stays")}; END`,
  ...PLACE_EDGE_CAPABILITY_TRIGGERS,
];

/**
 * The leaves that each kernel set holds, as an SQL condition on the row `row`. A machine's leaf names its place card;
 * an attested sub-identity (`<placeId>/<plugin>:<subject>`) is a `place` leaf too, but no machine.
 */
const OTHER_KERNEL_SETS = [
  [
    KERNEL_SETS.machines.id,
    (row: string) => `${row}.verifier = 'place' AND instr(${row}.external_id, '/') = 0`,
  ],
  [KERNEL_SETS.repos.id, (row: string) => `${row}.verifier = 'repo'`],
] as const;
const isGuestRow = (row: string) => `(json_extract(${row}.body, '$.guest') IS 1)`;
/** `access/guest`: a guest gets nothing that nobody shared with them, so People leaves them out. */
const KERNEL_SET_RULES = [
  [KERNEL_SETS.people.id, (row: string) => `${row}.verifier = 'person' AND NOT ${isGuestRow(row)}`],
  ...OTHER_KERNEL_SETS,
] as const;
/** The rules of schema 12, from before guests. `GUEST_ADDITIONS` replaces their triggers. */
const SHIPPED_SET_RULES = [
  [KERNEL_SETS.people.id, (row: string) => `${row}.verifier = 'person'`],
  ...OTHER_KERNEL_SETS,
] as const;
type SetRules = readonly (readonly [string, (row: string) => string])[];
// Approval previews and the membership triggers must select the same automatic sets.
const membershipQuery = KERNEL_SET_RULES.map(
  ([id, holds]) => `SELECT '${id}' AS id FROM subject WHERE ${holds("subject")}`,
).join(" UNION ALL ");
export const automaticMemberships = (sql: SqlStorage, verifier: string, externalId: string, guest: boolean) =>
  sql
    .exec<{ id: string }>(
      "WITH subject(verifier, external_id, body) AS (VALUES (?, ?, ?)) " + membershipQuery,
      verifier,
      externalId,
      JSON.stringify(guest ? { guest } : {}),
    )
    .toArray()
    .map((row) => row.id);

const kernelSetIds = sqlList(KERNEL_SET_RULES.map(([id]) => id));
const addToKernelSets = (rules: SetRules) =>
  rules
    .map(
      ([id, holds]) =>
        `INSERT INTO member_edges (set_id, member_id) SELECT '${id}', NEW.id
     WHERE ${holds("NEW")} AND EXISTS (SELECT 1 FROM members WHERE id = '${id}');`,
    )
    .join("\n");

/**
 * Automated sets (`managed_by`): the kernel keeps the members of `all:*` with these triggers, so every path that makes
 * or deletes a leaf (an op, a join, an import, Undo) keeps them true. An automated set stays and keeps its owner.
 */
const AUTO_SET_TRIGGERS = [
  `CREATE TRIGGER members_managed_update BEFORE UPDATE OF managed_by ON members
   WHEN NEW.managed_by IS NOT OLD.managed_by
   BEGIN ${fail("an automated set keeps its owner")}; END`,
  `CREATE TRIGGER members_managed_delete BEFORE DELETE ON members WHEN OLD.managed_by IS NOT NULL
   BEGIN ${fail("an automated set stays")}; END`,
  // K-610: without Deploy machines no first deploy finds a machine, after the Undo window too.
  `CREATE TRIGGER members_deploy_set_delete BEFORE DELETE ON members WHEN OLD.id = '${DEPLOY_SET_ID}'
   BEGIN ${fail("the set Deploy machines stays")}; END`,
  `CREATE TRIGGER members_kernel_sets_insert AFTER INSERT ON members WHEN NEW.kind = 'leaf'
   BEGIN ${addToKernelSets(SHIPPED_SET_RULES)} END`,
  `CREATE TRIGGER members_kernel_sets_update AFTER UPDATE OF verifier, external_id ON members
   WHEN NEW.kind = 'leaf' AND (NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id)
   BEGIN
     DELETE FROM member_edges WHERE member_id = NEW.id AND set_id IN (${kernelSetIds});
     ${addToKernelSets(SHIPPED_SET_RULES)}
   END`,
  ...SHIPPED_SET_RULES.map(
    ([id, holds]) =>
      `INSERT INTO member_edges (set_id, member_id) SELECT '${id}', m.id FROM members m
       WHERE m.kind = 'leaf' AND ${holds("m")}`,
  ),
];

/** `access/guest`: People follows the mark of a guest, and no path puts a guest in a set or an identity. */
const GUEST_ADDITIONS = [
  "DROP TRIGGER IF EXISTS members_kernel_sets_insert",
  `CREATE TRIGGER members_kernel_sets_insert AFTER INSERT ON members WHEN NEW.kind = 'leaf'
   BEGIN ${addToKernelSets(KERNEL_SET_RULES)} END`,
  "DROP TRIGGER IF EXISTS members_kernel_sets_update",
  `CREATE TRIGGER members_kernel_sets_update AFTER UPDATE OF verifier, external_id, body ON members
   WHEN NEW.kind = 'leaf' AND (NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id
     OR ${isGuestRow("NEW")} IS NOT ${isGuestRow("OLD")})
   BEGIN
     DELETE FROM member_edges WHERE member_id = NEW.id AND set_id IN (${kernelSetIds});
     ${addToKernelSets(KERNEL_SET_RULES)}
   END`,
  `CREATE TRIGGER IF NOT EXISTS member_edges_no_guest BEFORE INSERT ON member_edges
   WHEN EXISTS (SELECT 1 FROM members m WHERE m.id = NEW.member_id AND ${isGuestRow("m")})
   BEGIN ${fail("a guest joins no set or identity")}; END`,
  `CREATE TRIGGER IF NOT EXISTS members_guest_is_person BEFORE INSERT ON members
   WHEN ${isGuestRow("NEW")} AND NEW.verifier IS NOT 'person'
   BEGIN ${fail("only a person is a guest")}; END`,
  // Only Undo of "make them a full Member" comes here, and it first refuses with the name of the set.
  `CREATE TRIGGER IF NOT EXISTS members_guest_leaves_sets BEFORE UPDATE OF body ON members
   WHEN ${isGuestRow("NEW")} AND NOT ${isGuestRow("OLD")}
     AND EXISTS (SELECT 1 FROM member_edges e WHERE e.member_id = NEW.id AND e.set_id NOT IN (${kernelSetIds}))
   BEGIN ${fail("a guest joins no set or identity")}; END`,
];

/** A subscription goes with the card or Room that it is about, as a Wire does. */
const SUBSCRIPTION_TRIGGERS = [
  `CREATE TRIGGER cards_subscriptions_delete AFTER DELETE ON cards
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'card' AND subject_id = OLD.id; END`,
  `CREATE TRIGGER rooms_subscriptions_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'room' AND subject_id = OLD.id; END`,
];

// Invalidate every graph projection, including changes made by cascades and set-maintenance triggers.
// A counter would let a different transaction reuse the revision of a rolled-back write.
const graphTables = [
  "rooms",
  "cards",
  "card_capabilities",
  "card_links",
  "card_tags",
  "members",
  "member_edges",
  "wires",
] as const satisfies readonly TableName[];
const graphInvalidation = graphTables.flatMap((table) =>
  ["INSERT", "UPDATE", "DELETE"].map(
    (action) =>
      `CREATE TRIGGER IF NOT EXISTS graph_${table}_${action} AFTER ${action} ON ${table}
   BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END`,
  ),
);

/**
 * Each schema version as its statements. Append a version; never edit a shipped one.
 * The key `v3_schema_version` differs from the v2 `schema_version`, so the in-place importer (WP1.4) can run
 * both in one Durable Object.
 */
const MIGRATIONS: ReadonlyArray<ReadonlyArray<string | ((sql: SqlStorage) => void)>> = [
  [
    ...Object.entries(TABLES)
      .filter(([name]) => !LATER_TABLES.has(name))
      .map(([name, statement]) => V1_TABLES[name as TableName] ?? statement),
    ...TRIGGERS,
    ...INDEXES,
    `INSERT INTO rooms (id, parent_room_id, name, public) VALUES ('${PRIVATE_ROOM_ID}', NULL, 'Private', 0)`,
  ],
  // The top Room. An object from before it gets the row here, with no Wire, so no access changes until an owner adds one.
  [
    `INSERT INTO rooms (id, parent_room_id, name, public) VALUES ('${KITSHN_ROOM_ID}', NULL, 'kitshn', 0)
     ON CONFLICT (id) DO NOTHING`,
    `CREATE TRIGGER rooms_top_delete BEFORE DELETE ON rooms WHEN OLD.id = '${KITSHN_ROOM_ID}'
     BEGIN ${fail("the kitshn room stays")}; END`,
  ],
  // The exec redesign (#401). It rolls forward only: an older Worker cannot read the new job kinds or `intent`.
  [
    // `jobs` takes the Session kinds, `lost`, and the end of a process. SQLite cannot change a CHECK: it is rebuilt.
    jobsTable("jobs_next"),
    `INSERT INTO jobs_next (id, place_id, card_id, kind, caller, state, progress, summary, created_at)
     SELECT id, place_id, card_id, kind, caller, state, progress, summary, created_at FROM jobs`,
    "DROP TABLE jobs",
    "ALTER TABLE jobs_next RENAME TO jobs",
    "CREATE INDEX jobs_place_state ON jobs (place_id, state)",
    "CREATE INDEX jobs_created_at ON jobs (created_at)",
    TABLES.passes,
    "CREATE INDEX passes_expires ON passes (expires_at)",
    TABLES.secrets,
    // B12: `reason` became `intent`. A row that has `intent` stays as it is.
    `UPDATE asks SET spec = json_set(json_remove(spec, '$.reason'), '$.intent', json_extract(spec, '$.reason'))
     WHERE json_type(spec, '$.intent') IS NULL`,
  ],
  // The built-in `everyone` Member replaces `public` (#446). It rolls forward only: an older Worker reads the dropped
  // `public` column. A plain INSERT: a row that already holds the id `everyone` fails the migration loudly.
  [
    `INSERT INTO members (id, kind, verifier, external_id, body)
     VALUES ('${EVERYONE_MEMBER_ID}', 'leaf', 'everyone', 'everyone', '{"name":"Everyone"}')`,
    ...EVERYONE_TRIGGERS,
    everyoneWireFor("rooms", "room"),
    everyoneWireFor("cards", "card"),
    "ALTER TABLE rooms DROP COLUMN public",
    "ALTER TABLE cards DROP COLUMN public",
  ],
  // Safe Compose deploys (#384): `jobs` takes the kinds `rollback` and `restart`. It rolls forward only: an older Worker
  // cannot read those kinds. SQLite cannot change a CHECK, so the table is rebuilt with every column.
  [
    jobsTable("jobs_next"),
    `INSERT INTO jobs_next (id, place_id, card_id, kind, caller, state, progress, summary, created_at, exit_code, signal,
       ended_at, notify)
     SELECT id, place_id, card_id, kind, caller, state, progress, summary, created_at, exit_code, signal, ended_at,
       notify FROM jobs`,
    "DROP TABLE jobs",
    "ALTER TABLE jobs_next RENAME TO jobs",
    "CREATE INDEX jobs_place_state ON jobs (place_id, state)",
    "CREATE INDEX jobs_created_at ON jobs (created_at)",
  ],
  // Identities. SQLite cannot widen the `kind` CHECK without a rebuild of `members`, and that rebuild would cascade
  // to every Wire and edge (foreign keys stay on in a Durable Object), so a flag marks the `set` rows that are identities.
  [
    `ALTER TABLE members ADD COLUMN identity INTEGER NOT NULL DEFAULT 0
       CHECK (identity IN (0, 1) AND (identity = 0 OR kind = 'set'))`,
    `CREATE TRIGGER members_identity_update BEFORE UPDATE OF identity ON members WHEN NEW.identity != OLD.identity
     BEGIN ${fail("member kind does not change")}; END`,
    `CREATE TRIGGER member_edges_identity_leaf BEFORE INSERT ON member_edges
     WHEN (SELECT identity FROM members WHERE id = NEW.set_id) = 1
       AND (NEW.member_id = '${EVERYONE_MEMBER_ID}' OR (SELECT kind FROM members WHERE id = NEW.member_id) != 'leaf')
     BEGIN ${fail("member edge: an identity holds only leaves")}; END`,
    `CREATE TRIGGER member_edges_one_identity BEFORE INSERT ON member_edges
     WHEN (SELECT identity FROM members WHERE id = NEW.set_id) = 1 AND EXISTS (
       SELECT 1 FROM member_edges e JOIN members m ON m.id = e.set_id WHERE e.member_id = NEW.member_id AND m.identity = 1)
     BEGIN ${fail("member edge: the leaf sits in another identity")}; END`,
  ],
  // Offline file drops (`files.drop_offline`). An older Worker ignores the table.
  [
    TABLES.offline_drops,
    "CREATE INDEX IF NOT EXISTS offline_drops_place ON offline_drops (place_id, state)",
    "CREATE INDEX IF NOT EXISTS offline_drops_expires ON offline_drops (expires_at)",
  ],
  // Scheduled card Actions. An older Worker ignores the table.
  [ACTION_SCHEDULES_V8, "CREATE INDEX IF NOT EXISTS action_schedules_next ON action_schedules (next_run_at)"],
  // Pure capabilities: `kind` and `body` of every card become capabilities, links and tags (legacy-cards.ts), the cards
  // in History too, and the store and endpoint ops in Wires become `secrets.*`, `values.*` and `proxy.*`. It rolls
  // forward only: an older Worker reads the dropped columns.
  [
    TABLES.card_capabilities,
    TABLES.card_links,
    TABLES.card_tags,
    TABLES.capability_sync,
    "ALTER TABLE cards ADD COLUMN name TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE cards ADD COLUMN icon TEXT REFERENCES blobs (id) ON DELETE SET NULL",
    "ALTER TABLE cards ADD COLUMN notes TEXT NOT NULL DEFAULT ''",
    migrateCardsToCapabilities,
    "ALTER TABLE cards DROP COLUMN kind",
    "ALTER TABLE cards DROP COLUMN body",
    "CREATE INDEX IF NOT EXISTS card_links_to ON card_links (to_card_id)",
    "CREATE INDEX IF NOT EXISTS card_capabilities_capability ON card_capabilities (capability)",
    "CREATE INDEX IF NOT EXISTS capability_sync_retry ON capability_sync (retry_at) WHERE retry_at IS NOT NULL",
  ],
  // The built-in `place-edge` card. Every edge workload (`site`, `cf-worker`) runs on it, and the `file` driver folds
  // into `site` (single-file mode). It rolls forward only: an older Worker reads a card on `place-edge` as a machine card.
  [
    `INSERT INTO cards (id, place_id, room_id, name, icon, notes)
     VALUES ('${PLACE_EDGE_ID}', NULL, '${PRIVATE_ROOM_ID}', 'Cloudflare edge', NULL, '')`,
    `INSERT INTO card_capabilities (card_id, capability, version, config, granted_by)
     VALUES ('${PLACE_EDGE_ID}', 'place', 1, '{"kind":"edge","ingress":"tunnel"}', NULL)`,
    `UPDATE card_capabilities SET config = json_set(config, '$.kind', 'machine'), version = version + 1
     WHERE capability = 'place' AND card_id != '${PLACE_EDGE_ID}'`,
    ...PLACE_EDGE_TRIGGERS,
    // A `file` card with no text `name` keeps no `file` key, as `fileAsSite` does for History; never `"file": null`.
    `UPDATE card_capabilities
     SET config = CASE WHEN json_type(config, '$.name') = 'text'
         THEN json_set(json_remove(config, '$.name'), '$.driver', 'site', '$.file', json_extract(config, '$.name'))
         ELSE json_set(json_remove(config, '$.name'), '$.driver', 'site') END,
       version = version + 1
     WHERE capability = 'workload' AND json_extract(config, '$.driver') = 'file'`,
    migrateHistoryFileToSite,
    `UPDATE cards SET place_id = '${PLACE_EDGE_ID}' WHERE place_id IS NULL AND id IN (
       SELECT card_id FROM card_capabilities WHERE capability = 'workload'
         AND json_extract(config, '$.driver') IN ('site', 'cf-worker'))`,
  ],
  // Triggered Actions (`login`, `wake`, `webhook`) and the daily backup share `action_schedules`, and the day of the
  // last daily backup moves from `meta` into its row. It rolls forward only: an older Worker reads no `trigger`.
  [
    actionSchedulesTable("action_schedules_v11"),
    `INSERT INTO action_schedules_v11 (card_id, action_name, schedule, next_run_at, last_run_at, last_job_id, last_outcome)
     SELECT card_id, action_name, schedule, next_run_at, last_run_at, last_job_id, last_outcome FROM action_schedules`,
    "DROP TABLE action_schedules",
    "ALTER TABLE action_schedules_v11 RENAME TO action_schedules",
    "CREATE INDEX IF NOT EXISTS action_schedules_next ON action_schedules (next_run_at)",
    "CREATE INDEX IF NOT EXISTS action_schedules_trigger ON action_schedules (trigger) WHERE trigger IS NOT NULL",
    "DELETE FROM meta WHERE key = 'backup_last_daily_date'",
  ],
  // Automated Member sets, machine labels as sets, and typed events. `members` takes a column with ALTER TABLE, never a
  // rebuild, which would cascade to every Wire and edge. It rolls forward only: an older Worker reads the labels.
  [
    `ALTER TABLE members ADD COLUMN managed_by TEXT
       CHECK (managed_by IS NULL OR (kind = 'set' AND identity = 0 AND json_valid(managed_by)))`,
    insertAutoSets,
    ...AUTO_SET_TRIGGERS,
    migratePlaceLabels,
    TABLES.event_subscriptions,
    TABLES.deliveries,
    ...SUBSCRIPTION_TRIGGERS,
    // The alarm reads the next due delivery and the next lease to end; the ops read a subscription's deliveries.
    "CREATE INDEX IF NOT EXISTS deliveries_next ON deliveries (next_at) WHERE state = 'pending'",
    "CREATE INDEX IF NOT EXISTS deliveries_lease ON deliveries (lease_until) WHERE state = 'leased'",
    "CREATE INDEX IF NOT EXISTS deliveries_subscription ON deliveries (subscription_id, state, concurrency_key)",
  ],
  // The `fallback` op of a subscription runs in kitshn in place of its handler (`fallback = 1`: only `place-edge` claims
  // it), and a Job that an `op` handler starts keeps its delivery for the loop guard. An older Worker ignores both.
  [
    "ALTER TABLE deliveries ADD COLUMN fallback INTEGER NOT NULL DEFAULT 0 CHECK (fallback IN (0, 1))",
    TABLES.job_causes,
  ],
  // The health of an Action that starts on its own: its last pass or failure, and how many failed in a row. It lives
  // outside `card_capabilities`, so a run never bumps a capability version or lands in History. An older Worker
  // ignores the columns.
  [
    "ALTER TABLE action_schedules ADD COLUMN last_status TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'failing'))",
    "ALTER TABLE action_schedules ADD COLUMN last_checked_at INTEGER",
    "ALTER TABLE action_schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0)",
    "ALTER TABLE action_schedules ADD COLUMN last_error TEXT",
  ],
  // The expiry stage that the alarm last announced for each key with an `expiresAt`. An older Worker ignores it.
  [TABLES.value_expiry_state],
  [
    "ALTER TABLE changes ADD COLUMN undo_blocked TEXT",
    TABLES.site_heads,
    TABLES.site_releases,
    "CREATE INDEX site_visible ON site_releases(card_id,revision DESC) WHERE current=1 OR state IN ('staging','activating')",
    "CREATE UNIQUE INDEX IF NOT EXISTS site_current ON site_releases(card_id) WHERE current=1",
    migrateExecutions,
    ...graphInvalidation,
    // Every machine renewal checks open Session gates. Completed Jobs never contribute to this scan.
    "CREATE INDEX IF NOT EXISTS live_session_jobs ON jobs (place_id,id) WHERE state IN ('queued','running') AND place_id IS NOT NULL AND json_type(progress, '$.sessions')='array'",
    "INSERT OR REPLACE INTO meta(key,value) VALUES ('graph_revision',hex(randomblob(16)))",
    TABLES.command_receipts,
    "CREATE INDEX IF NOT EXISTS receipt_age ON command_receipts (accepted_at)",
    "ALTER TABLE capability_sync ADD COLUMN generation TEXT NOT NULL DEFAULT ''",
    "CREATE INDEX IF NOT EXISTS capability_pending ON capability_sync (card_id, capability) WHERE desired_version IS NULL OR applied_version IS NULL OR applied_version != desired_version",
  ],
  [
    // Ordinary changes, successful Jobs and open deliveries need no entries in these indexes.
    "CREATE INDEX changes_undoes ON changes (undoes) WHERE undoes IS NOT NULL",
    "CREATE INDEX jobs_failed ON jobs (created_at DESC, id DESC) WHERE state = 'failed' OR state = 'lost'",
    "CREATE INDEX deliveries_retention ON deliveries (updated_at) WHERE state NOT IN ('pending', 'leased')",
  ],
  [
    // Text choices have no blob. Preserve legacy values while removing only the old icon foreign key.
    "ALTER TABLE cards RENAME COLUMN icon TO legacy_icon",
    "ALTER TABLE cards ADD COLUMN icon TEXT",
    "UPDATE cards SET icon = legacy_icon WHERE legacy_icon IS NOT NULL",
    "ALTER TABLE cards DROP COLUMN legacy_icon",
    // Move explicit shared map choices once. Never replace an existing card icon or read malformed entries.
    `UPDATE cards SET icon = CASE json_extract(d.value, '$.iconMode') WHEN 'type' THEN 'builtin' ELSE 'favicon' END
      FROM ui_layout l, json_each(l.body, '$.display') d
      WHERE l.scope = 'map' AND d.key = 'card:' || cards.id AND cards.icon IS NULL
        AND CASE WHEN d.type = 'object' THEN json_extract(d.value, '$.iconMode') IN ('type','favicon') ELSE 0 END`,
    TABLES.card_icons,
    "CREATE INDEX card_icons_card ON card_icons (card_id)",
  ],
  [
    TABLES.client_connections,
    "CREATE INDEX clients_state ON client_connections(state,expires_at)",
    "CREATE INDEX clients_initiator ON client_connections(initiator,entry,state)",
  ],
  // Version 20 is a minimum reader version. A Worker that ignores workload ingress must never serve these Cards.
  [],
];
export const V3_BASE_SCHEMA_VERSION = 19;
const WORKLOAD_LAN_VERSION = 20;

export const V3_SCHEMA_VERSION = MIGRATIONS.length;
// Identity follows the LAN workload compatibility gate.
export const IDENTITY_SCHEMA_VERSION = 21;
if (V3_SCHEMA_VERSION + 1 !== IDENTITY_SCHEMA_VERSION)
  throw new Error("Identity migration must follow schema 20");
/**
 * What an update compares before it uploads (`public/install`): the newest data that this code reads, and the oldest
 * reader that still reads the data after this code started. Raise the second when an older Worker can no longer read
 * what this one writes: in this database, in the object of a Site or in R2. Then no update to it can go back.
 */
export const READS_DATA = IDENTITY_SCHEMA_VERSION;
export const NEEDS_READER = V3_BASE_SCHEMA_VERSION;
export const V3_VERSION_KEY = "v3_schema_version";

// Reuse the schema checks from this wake only for the revision observed with them.
// Graph writes and changes to either schema stamp invalidate that observation together.
const wakeSchemas = new WeakMap<SqlStorage, { revision: string; version: number }>();
export function wakeGraphSchema(sql: SqlStorage, revision: string) {
  const wake = wakeSchemas.get(storageKey(sql));
  return wake?.revision === revision ? { version: String(wake.version), additions: ADDITIONS_STAMP } : null;
}

function checkIdentitySchema(sql: SqlStorage) {
  // Prepare against the actual objects. EXPLAIN compiles the DROP without executing it,
  // so even a missing trigger after a partial restore is detected without a catalog scan.
  try {
    sql.exec("SELECT requirements_id FROM wires LIMIT 0");
    for (const table of [...IDENTITY_TABLES, ...PRIVATE_IDENTITY_TABLES, "member_generations"])
      sql.exec(`SELECT 1 FROM ${table} LIMIT 0`);
    for (const trigger of [
      "member_generation_change",
      "member_generation_insert",
      "request_command_retention",
      "extended_wire_update",
      "immutable_requirements",
      "extended_wire_cleanup",
      "extended_approver_cleanup",
      "graph_trust",
    ])
      // Drain the cursor before workerd commits its transaction.
      sql.exec("EXPLAIN DROP TRIGGER " + trigger).toArray();
  } catch (cause) {
    throw new Error("Identity schema is incomplete, not one this code knows", { cause });
  }
}

export const RUNNING_SERVICE =
  "state='running' AND ((kind='deploy' AND summary='service.apply') OR (kind='teardown' AND summary='service.remove'))";
export const PLACEMENT_JOBS = `(kind IN ('deploy','rollback','teardown') OR (kind='session' AND summary='service.publish'))
    AND summary IS NOT 'site.deploy_bundle' AND card_id IS NOT NULL AND state IN ('running','queued','succeeded')`;

// Both `card:domain/path` and adopted `app:card:domain/path` name an Access app.
// Share the expression with the lookup: SQLite matches expression indexes syntactically.
const app = `(CASE WHEN kind='access_app' THEN key WHEN kind='${ACCESS_KIND}' AND key GLOB 'app:*' THEN substr(key,5) END)`;
const domain = `substr(${app},instr(${app},':')+1)`;
export const ACCESS_HOST = `CASE WHEN instr(${app},':')>1 THEN lower(substr(${domain},1,instr(${domain}||'/','/')-1)) END`;
export const HAS_AUDIENCE = `kind IN ('access_app','${ACCESS_KIND}') AND json_type(applied,'$.aud')='text' AND json_extract(applied,'$.aud')!=''`;

/** An approval that its call can still use, or that made a page which waits for its first files (kernel/ask-keep.ts). */
export const WAITING_APPROVALS =
  "state='approved' AND (json_extract(spec,'$.usedAt') IS NULL OR json_extract(spec,'$.publish') IS NOT NULL)";
/** An approval of new versions of a page for a day. */
export const APPROVED_UNTIL = "json_extract(spec,'$.answer.until')";
export const VERSION_APPROVALS = `${APPROVED_UNTIL} IS NOT NULL`;

const BUDGET_INDEXES = [
  "cf_retry ON cf_objects(retry_at) WHERE retry_at IS NOT NULL",
  `cf_access_host ON cf_objects(${ACCESS_HOST}) WHERE ${HAS_AUDIENCE}`,
  `jobs_running_service ON jobs(id) WHERE ${RUNNING_SERVICE}`,
  "jobs_card_created ON jobs(card_id,created_at DESC)",
  "jobs_backup ON jobs(card_id,created_at DESC,id) WHERE kind='backup' AND state='succeeded' AND card_id IS NOT NULL",
  `jobs_active ON jobs(created_at DESC,id DESC) WHERE state IN (${sqlList(ACTIVE_JOB_STATES)})`,
  `jobs_placement ON jobs(card_id,COALESCE(ended_at,created_at)) WHERE ${PLACEMENT_JOBS}`,
  "changes_answers ON changes(summary) WHERE summary GLOB 'ask.answer *'",
  "passes_job ON passes(job_id)",
  // Asks stay for good. A publish finds its approval among the few of its own page (kernel/page.ts).
  "asks_page ON asks(json_extract(spec,'$.publish.cardId')) WHERE json_extract(spec,'$.publish.cardId') IS NOT NULL",
  // The clean-up of older versions reads the releases of one Site (kernel/site-prune.ts).
  "site_card ON site_releases(card_id)",
  "asks_release ON asks(json_extract(spec,'$.releaseRequest')) WHERE json_extract(spec,'$.releaseRequest') IS NOT NULL",
  // The requests for one new app of a repository, the requests of one run (kernel/first-deploy.ts),
  // and the restarts that wait (kernel/run-restarts.ts).
  "asks_app ON asks(json_extract(spec,'$.app'),created_at) WHERE json_extract(spec,'$.app') IS NOT NULL",
  "asks_run ON asks(json_extract(spec,'$.repoRun.runId')) WHERE json_extract(spec,'$.repoRun.runId') IS NOT NULL",
  `asks_waiting ON asks(expires_at) WHERE ${WAITING_APPROVALS}`,
  `asks_versions ON asks(${APPROVED_UNTIL}) WHERE ${VERSION_APPROVALS}`,
].map((index) => "CREATE INDEX IF NOT EXISTS " + index);

// A random epoch, like graph_revision, cannot be reused after a rollback. Watch both sides of
// updates so moving a row out of a protected scope invalidates the old projection too.
function policyEpoch(): string[] {
  const statements = ["INSERT OR REPLACE INTO meta(key,value) VALUES ('policy_epoch',hex(randomblob(16)))"];
  const filters = {
    cf_objects: "",
    gateway_routes: "",
    client_connections: "",
    event_subscriptions: "",
    capability_sync: "",
    plugin_kv: "row.plugin_kind='daemon-exposures'",
    jobs: "row.state IN ('queued','running') AND row.place_id IS NOT NULL AND json_type(row.progress,'$.sessions')='array'",
    meta: `row.key IN ('${PROJECTION_DRAIN_KEY}','${V3_VERSION_KEY}','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR row.key GLOB 'site-hook-client:*'`,
  };
  for (const [table, filter] of Object.entries(filters)) {
    for (const action of ["INSERT", "UPDATE", "DELETE"]) {
      const sides = action === "UPDATE" ? ["OLD", "NEW"] : [action === "INSERT" ? "NEW" : "OLD"];
      const when = filter
        ? "WHEN " + sides.map((side) => "(" + filter.replaceAll("row.", side + ".") + ")").join(" OR ")
        : "";
      if (table === "meta") statements.push(`DROP TRIGGER IF EXISTS policy_meta_${action}`);
      statements.push(`CREATE TRIGGER IF NOT EXISTS policy_${table}_${action} AFTER ${action} ON ${table}
        ${when} BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END`);
    }
  }
  return statements;
}

const ownLan = (card: string) =>
  `EXISTS (SELECT 1 FROM card_capabilities w WHERE w.card_id=${card} AND w.capability='workload'
    AND json_extract(w.config,'$.ingress') IS 'lan')`;

/** SQL as data, so that the stamp covers all of it: a statement, one that binds a time from now, or some with a condition. */
export type Addition =
  | string
  | { readonly sql: string; readonly inMs: number }
  | { readonly when: string; readonly run: readonly string[] };

/**
 * Compatible changes outside the numbered versions, in order. They all run again whenever this list changes, so each
 * one must be safe to repeat. `IF NOT EXISTS` keeps an object that has the name already: to change one, give it a new
 * name or drop it first.
 */
export const ADDITIONS: readonly Addition[] = [
  `INSERT OR IGNORE INTO members (id, kind, verifier, external_id, identity, body, managed_by)
    VALUES ('${KERNEL_SETS.signedIn.id}', 'set', NULL, NULL, 0, '${JSON.stringify({ name: KERNEL_SETS.signedIn.name })}',
      '${JSON.stringify(KERNEL_SETS.signedIn.managedBy)}')`,
  TABLES.site_drops,
  TABLES.site_file_publications,
  "CREATE INDEX IF NOT EXISTS pending_drops ON site_drops(caller,created DESC) WHERE draft IS NOT NULL",
  TABLES.run_restarts,
  TABLES.deploy_starts,
  "CREATE INDEX IF NOT EXISTS run_restarts_due ON run_restarts(due) WHERE due IS NOT NULL",
  "DROP INDEX IF EXISTS asks_restart_due",
  // Exact receipts use UNIQUE(caller,card_id,request_id). Pending work uses site_visible.
  "DROP INDEX IF EXISTS caller_releases",
  // One ordered range for each subscription, target and machine, so a backlog costs a claim only the rows that it looks
  // at (kernel/pubsub.ts). It takes the place of an index with the same first columns, so a delivery writes no more rows.
  "CREATE INDEX IF NOT EXISTS deliveries_queue ON deliveries (subscription_id, state, target, place_id, next_at, created_at)",
  "DROP INDEX IF EXISTS deliveries_subscription",
  // Each policy with a key finds the runs of that key alone. Only a subscription with the policy writes to its index.
  {
    when: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'throttle_key')",
    run: [
      "ALTER TABLE deliveries ADD COLUMN debounce_key TEXT",
      "ALTER TABLE deliveries ADD COLUMN throttle_key TEXT",
    ],
  },
  "CREATE INDEX IF NOT EXISTS deliveries_concurrency ON deliveries (subscription_id, concurrency_key) WHERE state IN ('pending', 'leased') AND concurrency_key != ''",
  "CREATE INDEX IF NOT EXISTS deliveries_debounce ON deliveries (subscription_id, debounce_key) WHERE state = 'pending' AND attempt = 0 AND debounce_key IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS deliveries_throttle ON deliveries (subscription_id, throttle_key, subscription_version, created_at) WHERE state != 'dropped' AND throttle_key IS NOT NULL",
  // Only a subscription with `startTimeout` writes here.
  "CREATE INDEX IF NOT EXISTS deliveries_start_by ON deliveries (start_by) WHERE state = 'pending' AND start_by IS NOT NULL",
  ...Object.values(OAUTH_TABLES),
  ...OAUTH_INDEXES,
  `CREATE TRIGGER IF NOT EXISTS member_edges_no_oauth BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'oauth'
    BEGIN ${fail("OAuth Members cannot join sets or identities")}; END`,
  `CREATE TRIGGER IF NOT EXISTS members_no_oauth_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'oauth' OR NEW.verifier = 'oauth')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN ${fail("OAuth Members cannot change identity")}; END`,
  `CREATE TRIGGER IF NOT EXISTS member_edges_no_proxy_token BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'proxy_token'
    BEGIN ${fail("Proxy token Members cannot join sets or identities")}; END`,
  `CREATE TRIGGER IF NOT EXISTS members_no_proxy_token_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'proxy_token' OR NEW.verifier = 'proxy_token')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN ${fail("Proxy token Members cannot change identity")}; END`,
  ...GUEST_ADDITIONS,
  // Widen `card_capabilities` CHECK on existing Schema 17 databases to accept `accounts` without bumping
  // V3_SCHEMA_VERSION, preserving rollback compatibility on DBs that have not written `accounts` rows.
  {
    when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='card_capabilities' AND instr(sql,'''accounts''')=0`,
    run: [
      cardCapabilitiesTable("card_capabilities_next"),
      `INSERT INTO card_capabilities_next (card_id, capability, version, config, granted_by)
       SELECT card_id, capability, version, config, granted_by FROM card_capabilities`,
      // This guard on cards references the table being rebuilt. It comes back below, after the rename.
      "DROP TRIGGER IF EXISTS workload_lan_move_edge",
      "DROP TABLE card_capabilities",
      "ALTER TABLE card_capabilities_next RENAME TO card_capabilities",
      "CREATE INDEX IF NOT EXISTS card_capabilities_capability ON card_capabilities (capability)",
      ...PLACE_EDGE_CAPABILITY_TRIGGERS,
      ...["INSERT", "UPDATE", "DELETE"].map(
        (
          action,
        ) => `CREATE TRIGGER IF NOT EXISTS graph_card_capabilities_${action} AFTER ${action} ON card_capabilities
         BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END`,
      ),
    ],
  },
  // Approval is independent of card state. Copy and Undo can never recreate it.
  TABLES.gateway_routes,
  // Earlier preview databases have route cleanup triggers without review invalidation.
  // Replace them once, in the same transaction that installs the new guards.
  {
    when: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='gateway_review_delete')",
    run: ["routes_move", "routes_preview", "routes_DELETE", "routes_UPDATE"].map(
      (name) => `DROP TRIGGER IF EXISTS ${name}`,
    ),
  },
  `CREATE TRIGGER IF NOT EXISTS gateway_review_delete AFTER DELETE ON cards
    BEGIN DELETE FROM meta WHERE key='gateway-review:'||OLD.id; END`,
  `CREATE TRIGGER IF NOT EXISTS routes_move AFTER UPDATE OF place_id ON cards
    WHEN OLD.place_id IS NOT NEW.place_id BEGIN
      DELETE FROM gateway_routes WHERE card_id=OLD.id;
      DELETE FROM meta WHERE key='gateway-review:'||OLD.id; END`,
  `CREATE TRIGGER IF NOT EXISTS routes_preview AFTER INSERT ON card_links
    WHEN NEW.relation='preview_of' BEGIN
      DELETE FROM gateway_routes WHERE card_id=NEW.from_card_id;
      DELETE FROM meta WHERE key='gateway-review:'||NEW.from_card_id; END`,
  `CREATE TRIGGER IF NOT EXISTS routes_DELETE AFTER DELETE ON card_capabilities
      WHEN OLD.capability IN ('workload','place')
      BEGIN DELETE FROM gateway_routes WHERE OLD.card_id IN (card_id,place_id,gateway_id);
      DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END`,
  // A LAN workload of a machine with tunnel ingress keeps its binding when that machine's config changes, also when
  // another computer takes its place: only an approval that nobody used yet ends then. A gateway that leaves LAN
  // ingress drops every binding. `routeSource` still checks each delivery.
  "DROP TRIGGER IF EXISTS routes_UPDATE",
  "DROP TRIGGER IF EXISTS routes_place_config",
  `CREATE TRIGGER IF NOT EXISTS routes_workload_config AFTER UPDATE OF config ON card_capabilities
      WHEN OLD.capability='workload'
        AND (json_extract(OLD.config,'$.driver') IS NOT json_extract(NEW.config,'$.driver')
          OR (json_extract(OLD.config,'$.ingress') IS 'lan' AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'))
      BEGIN DELETE FROM gateway_routes WHERE OLD.card_id IN (card_id,place_id,gateway_id);
      DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END`,
  `CREATE TRIGGER IF NOT EXISTS routes_place_ingress AFTER UPDATE OF config ON card_capabilities
      WHEN OLD.capability='place' AND json_extract(OLD.config,'$.ingress') IS 'lan' AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'
      BEGIN DELETE FROM gateway_routes WHERE OLD.card_id IN (card_id,gateway_id)
        OR (place_id=OLD.card_id AND NOT EXISTS (SELECT 1 FROM card_capabilities w
          WHERE w.card_id=gateway_routes.card_id AND w.capability='workload'
            AND json_extract(w.config,'$.ingress') IS 'lan'));
      DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END`,
  `CREATE TRIGGER IF NOT EXISTS routes_place_client AFTER UPDATE OF config ON card_capabilities
      WHEN OLD.capability='place' AND json_extract(OLD.config,'$.machine.clientId') IS NOT json_extract(NEW.config,'$.machine.clientId')
      BEGIN DELETE FROM meta WHERE key='gateway-review:'||OLD.card_id; END`,
  // `missing-app` says that another computer took over the machine of an app (`markMissing`).
  `CREATE TRIGGER IF NOT EXISTS missing_app_delete AFTER DELETE ON cards
      BEGIN DELETE FROM plugin_kv WHERE plugin_kind='missing-app' AND scope_key=OLD.id; END`,
  // The codes of Reset key, which Connect again replaced.
  "DELETE FROM plugin_kv WHERE plugin_kind='rekey'",
  // A LAN workload never loses its ingress by a write and never runs on the edge (`dropsWorkloadLan`, `moveProblem`).
  ...["INSERT", "UPDATE OF config"].map(
    (
      action,
    ) => `CREATE TRIGGER IF NOT EXISTS workload_lan_version_${action.split(" ")[0]} AFTER ${action} ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress')='lan'
      BEGIN UPDATE meta SET value='${WORKLOAD_LAN_VERSION}' WHERE key='${V3_VERSION_KEY}' AND CAST(value AS INTEGER)<${WORKLOAD_LAN_VERSION}; END`,
  ),
  `CREATE TRIGGER IF NOT EXISTS workload_lan_remove BEFORE DELETE ON card_capabilities
      WHEN OLD.capability='workload' AND json_extract(OLD.config,'$.ingress')='lan'
        AND EXISTS (SELECT 1 FROM cards WHERE id=OLD.card_id)
      BEGIN ${fail("a LAN workload keeps its LAN ingress")}; END`,
  `CREATE TRIGGER IF NOT EXISTS workload_lan_kept BEFORE UPDATE OF config ON card_capabilities
      WHEN OLD.capability='workload' AND json_extract(OLD.config,'$.ingress') IS 'lan'
        AND json_extract(NEW.config,'$.ingress') IS NOT 'lan'
      BEGIN ${fail("a LAN workload keeps its LAN ingress")}; END`,
  ...["INSERT", "UPDATE OF config"].map(
    (
      action,
    ) => `CREATE TRIGGER IF NOT EXISTS workload_lan_not_edge_${action.split(" ")[0]} BEFORE ${action} ON card_capabilities
      WHEN NEW.capability='workload' AND json_extract(NEW.config,'$.ingress') IS 'lan'
        AND (SELECT place_id FROM cards WHERE id=NEW.card_id) IS '${PLACE_EDGE_ID}'
      BEGIN ${fail("a LAN workload runs only on a machine")}; END`,
  ),
  `CREATE TRIGGER IF NOT EXISTS workload_lan_move_edge BEFORE UPDATE OF place_id ON cards
      WHEN NEW.place_id IS '${PLACE_EDGE_ID}' AND ${ownLan("NEW.id")}
      BEGIN ${fail("a LAN workload runs only on a machine")}; END`,
  { sql: "INSERT OR IGNORE INTO meta(key,value) VALUES ('history_retention_due',?)", inMs: 86_400_000 },
  TABLES.public_pages,
  "CREATE INDEX IF NOT EXISTS page_alarm ON public_pages(due) WHERE due IS NOT NULL",
  // The event after a commit can be lost. Include cascading graph edits and file activation.
  ...["meta", "site_heads", "site_file_publications"].flatMap((table) =>
    ["INSERT", "UPDATE", "DELETE"].map((action) => {
      const row = action === "DELETE" ? "OLD" : "NEW";
      const lockdown =
        action === "UPDATE" ? "OLD.value='lockdown' OR NEW.value='lockdown'" : row + ".value='lockdown'";
      // If everyone has neither a Wire nor a parent set, no file switch can change public access.
      const relevant =
        table === "meta"
          ? `${row}.key='graph_revision' OR (${row}.key='pause_mode' AND (${lockdown}))`
          : `EXISTS(SELECT 1 FROM wires WHERE who='${EVERYONE_MEMBER_ID}') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='${EVERYONE_MEMBER_ID}')`;
      return `CREATE TRIGGER IF NOT EXISTS public_pages_${table}_${action} AFTER ${action} ON ${table}
    WHEN (${relevant}) AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END`;
    }),
  ),
  ...["INSERT", "UPDATE"].map(
    (action) => `CREATE TRIGGER IF NOT EXISTS public_signout_${action} AFTER ${action} ON meta
  WHEN NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0 AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
  BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END`,
  ),
  "INSERT OR IGNORE INTO meta(key,value) VALUES ('pages_dirty','1')",
  ...BUDGET_INDEXES,
  ...policyEpoch(),
  // The first pass removes the versions that piled up while kitshn kept them all (kernel/site-prune.ts).
  `INSERT OR IGNORE INTO plugin_kv(plugin_kind,scope_key,blob)
    SELECT 'site-prune', card_id, CAST('0' AS BLOB) FROM site_releases GROUP BY card_id`,
  // ALTER TABLE does not fire graph row triggers. Invalidate both caches on a schema change.
  ...["INSERT", "UPDATE", "DELETE"].map(
    (action) => `CREATE TRIGGER IF NOT EXISTS graph_schema_${action} AFTER ${action} ON meta
      WHEN ${action === "DELETE" ? "OLD" : "NEW"}.key IN ('${V3_VERSION_KEY}','v3_additions')
      BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END`,
  ),
  LOGIN_NAME,
];

/** The stamp of a list of additions. It follows from the list, so no two lists share one and nobody has to raise it. */
export const additionsStamp = (additions: readonly Addition[]) =>
  "additions-" + createHash("sha256").update(JSON.stringify(additions)).digest("hex").slice(0, 32);
const ADDITIONS_STAMP = additionsStamp(ADDITIONS);

function add(sql: SqlStorage, addition: Addition) {
  if (typeof addition === "string") sql.exec(addition);
  else if ("sql" in addition) sql.exec(addition.sql, String(Date.now() + addition.inMs));
  else if (sql.exec(addition.when).toArray().length)
    for (const statement of addition.run) sql.exec(statement);
}

/**
 * Install migrations and the minimum compatible reader version in one transaction.
 * Preserve 19 until LAN workloads require 20. Only explicit Identity activation advances
 * to 21. A numeric target constructs an older fixture and never downgrades live data.
 * `before` runs just before the form of stored data changes, and never for a new database.
 */
export function migrateV3(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  requested?: number | "activate-identity",
  before?: () => void,
): number {
  const sql = storage.sql;
  // Connection setting, and a no-op inside a transaction, so it runs first on every start.
  sql.exec("PRAGMA foreign_keys = ON");
  sql.exec(TABLES.meta);
  const [row] = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", V3_VERSION_KEY).toArray();
  const from = row === undefined ? 0 : Number(row.value);
  if (row && String(from) !== row.value) throw new Error("Malformed schema version");
  const active =
    from === IDENTITY_SCHEMA_VERSION && (requested === undefined || requested === "activate-identity");
  if (active) checkIdentitySchema(sql);
  const target = requested === "activate-identity" ? V3_SCHEMA_VERSION : (requested ?? V3_SCHEMA_VERSION);
  if (!Number.isInteger(from) || from < 0 || (!active && from > V3_SCHEMA_VERSION))
    throw new Error(`v3 schema version ${row?.value} is not one this code knows`);
  if (!Number.isInteger(target) || (!active && target < from) || target > V3_SCHEMA_VERSION)
    throw new Error(`v3 schema version ${target} is no step forward from ${from}`);
  if (
    (active || requested !== "activate-identity") &&
    target === V3_SCHEMA_VERSION &&
    from >= V3_BASE_SCHEMA_VERSION
  ) {
    const [stamp] = sql
      .exec<{ value: string; revision: string }>(
        "SELECT value, (SELECT value FROM meta WHERE key='graph_revision') AS revision FROM meta WHERE key='v3_additions'",
      )
      .toArray();
    if (stamp?.value === ADDITIONS_STAMP) {
      wakeSchemas.set(storageKey(sql), { revision: stamp.revision, version: from });
      return from;
    }
  }
  if (from > 0) before?.();
  let installed = active ? from : target;
  storage.transactionSync(() => {
    for (const statements of MIGRATIONS.slice(from, target))
      for (const statement of statements) {
        if (typeof statement === "string") sql.exec(statement);
        else statement(sql);
      }
    // These additions are safe for the previous Worker until the first per-workload LAN opt-in.
    if (target === V3_SCHEMA_VERSION) {
      // Nothing else may change the schema here: `ADDITIONS` makes the stamp, and a test compares the two.
      // Preserve rollback on installations that never opted in. The first opt-in advances
      // the version in the Card transaction. Never lower it on deletion or a later restart.
      if (
        target === WORKLOAD_LAN_VERSION &&
        from < WORKLOAD_LAN_VERSION &&
        !sql
          .exec(
            "SELECT 1 FROM card_capabilities WHERE capability='workload' AND json_extract(config,'$.ingress')='lan' LIMIT 1",
          )
          .toArray().length
      )
        installed = V3_BASE_SCHEMA_VERSION;
      for (const addition of ADDITIONS) add(sql, addition);
      sql.exec("INSERT OR REPLACE INTO meta (key,value) VALUES ('v3_additions',?)", ADDITIONS_STAMP);
    }
    if (!active && requested === "activate-identity") {
      for (const statement of identityMigration) sql.exec(statement);
      installed = IDENTITY_SCHEMA_VERSION;
    }
    if (from !== installed)
      sql.exec(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        V3_VERSION_KEY,
        String(installed),
      );
  });
  return installed;
}
