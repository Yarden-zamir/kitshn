import { APP_NOES, FIRST_NOES } from "./noes-schema.ts";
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
  AUTO_SETS,
  BUILT_IN_CAPABILITIES,
  FIRST_TILES,
  GONE,
  firstViewWire,
  MADE_VIEWS,
  CARD_TAGS,
  DEPLOY_SET_ID,
  DEPLOY_SET_NAME,
  EXTERNAL_PREFIX,
  KERNEL_SETS,
  LINK_RELATIONS,
} from "@kitshn/core/client";
import { CARD_ICON_TYPES, DELIVERY_STATES, EXPIRY_STAGES } from "@kitshn/core";
import {
  identityMigration,
  IMMUTABLE_REQUIREMENTS,
  IDENTITY_SWITCH_KEY,
  IDENTITY_TABLES,
  PRIVATE_IDENTITY_TABLES,
  PROJECTION_DRAIN_KEY,
  REQUEST_STANDING,
} from "./identity-migration.ts";
import { there } from "./there.ts";
import { GRAPH_TABLES, graphTriggers, repairGraphTriggers, tellLostTrust } from "./graph-revision.ts";
import { LOGIN_NAME } from "./identity-schema.ts";
import {
  PAST_REQUESTS_ADDITION,
  REQUEST_HISTORY_ADDITION,
  REQUEST_HISTORY_REPAIR,
} from "./request-schema.ts";
import { storageKey } from "./cost.ts";
import {
  APP_REQUESTS_OF_SEVERAL,
  appRequestsEnd,
  OAUTH_ADDITIONS,
  OAUTH_TABLES,
  OLD_OAUTH_TABLES,
} from "./oauth-schema.ts";

/**
 * The relational SQLite schema of the v3 Durable Object (docs/v3/architecture.md section 5).
 * SQLite itself keeps the graph invariants: foreign keys, Room depth <= 1, cycle-free Member sets,
 * Wire targets that exist, and a Private room without Wires. The kernel checks them first in `packages/core`;
 * these constraints are the backstop that makes a bug crash instead of storing a bad graph.
 */

export const LEVELS = ["view", "use", "control"] as const;
export const TARGET_KINDS = ["room", "card"] as const;
/** The `kind` column of `members`. An identity is a `set` row with `identity = 1`, so its leaves are edges. */
export const MEMBER_KINDS = ["leaf", "set"] as const;

export type Level = (typeof LEVELS)[number];
export type TargetKind = (typeof TARGET_KINDS)[number];

/** A SQL list of constant strings, for `IN (...)` checks. The values are our own constants, never input. */
export const sqlList = (values: ReadonlyArray<string>) => values.map((value) => `'${value}'`).join(", ");

const bool = (column: string) => `${column} INTEGER NOT NULL DEFAULT 0 CHECK (${column} IN (0, 1))`;
const json = (column: string) => `${column} TEXT NOT NULL CHECK (json_valid(${column}))`;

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
  // Approval is independent of card state. Copy and Undo can never recreate it.
  gateway_routes: `CREATE TABLE IF NOT EXISTS gateway_routes (
        gateway_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        place_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        routes TEXT NOT NULL CHECK(json_valid(routes) AND json_type(routes)='array'),
        serve_offline INTEGER NOT NULL CHECK(serve_offline IN (0,1)),
        PRIMARY KEY(gateway_id,card_id)
      ) STRICT`,
  ...OAUTH_TABLES,
  client_connections: `CREATE TABLE IF NOT EXISTS client_connections (
    id TEXT PRIMARY KEY, entry TEXT NOT NULL, initiator TEXT NOT NULL,
    expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending','waiting','approved','denied','revoked')),
    body TEXT NOT NULL CHECK(json_valid(body))
  )`,
  // The same shape as the v2 `meta`, so both schemas can share it during the in-place import.
  meta: "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  rooms: `CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    parent_room_id TEXT REFERENCES rooms (id) ON DELETE RESTRICT CHECK (parent_room_id != id),
    name TEXT NOT NULL
  ) STRICT`,
  cards: `CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    place_id TEXT REFERENCES cards (id) ON DELETE RESTRICT,
    room_id TEXT NOT NULL DEFAULT '${PRIVATE_ROOM_ID}' REFERENCES rooms (id) ON DELETE RESTRICT,
    name TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    icon TEXT
  ) STRICT`,
  // Undo can restore a deleted card. Its images must outlive the card row.
  card_icons: `CREATE TABLE IF NOT EXISTS card_icons (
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
    generation TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (card_id, capability)
  ) STRICT`,
  members: `CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (${sqlList(MEMBER_KINDS)})),
    verifier TEXT,
    external_id TEXT,
    ${json("body")},
    identity INTEGER NOT NULL DEFAULT 0 CHECK (identity IN (0, 1) AND (identity = 0 OR kind = 'set')),
    managed_by TEXT CHECK (managed_by IS NULL OR (kind = 'set' AND identity = 0 AND json_valid(managed_by))),
    CHECK ((kind = 'leaf' AND verifier IS NOT NULL AND external_id IS NOT NULL)
      OR (kind = 'set' AND verifier IS NULL AND external_id IS NULL)),
    UNIQUE (verifier, external_id)
  ) STRICT`,
  member_edges: `CREATE TABLE IF NOT EXISTS member_edges (
    set_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    PRIMARY KEY (set_id, member_id),
    CHECK (set_id != member_id)
  ) STRICT`,
  wires: `CREATE TABLE IF NOT EXISTS wires (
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
  ui_layout: `CREATE TABLE IF NOT EXISTS ui_layout (scope TEXT PRIMARY KEY, ${json("body")}) STRICT`,
  changes: `CREATE TABLE IF NOT EXISTS changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    member TEXT NOT NULL,
    summary TEXT NOT NULL,
    ${json("patch")},
    undoes INTEGER REFERENCES changes (id) ON DELETE SET NULL,
    undo_blocked TEXT
  ) STRICT`,
  // `exit_code` and `signal`: how its process ended (`exit_code` is null when a signal ended it). `notify`: push the
  // caller at its end.
  jobs: `CREATE TABLE IF NOT EXISTS jobs (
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
  ) STRICT`,
  asks: `CREATE TABLE IF NOT EXISTS asks (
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
  cf_objects: `CREATE TABLE IF NOT EXISTS cf_objects (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    desired TEXT CHECK (desired IS NULL OR json_valid(desired)),
    applied TEXT CHECK (applied IS NULL OR json_valid(applied)),
    error TEXT,
    retry_at INTEGER,
    PRIMARY KEY (kind, key)
  ) STRICT`,
  values: `CREATE TABLE IF NOT EXISTS "values" (
    card_id TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    ${bool("encrypted")},
    set_at INTEGER,
    PRIMARY KEY (card_id, key)
  ) STRICT`,
  plugin_kv: `CREATE TABLE IF NOT EXISTS plugin_kv (
    plugin_kind TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    blob BLOB NOT NULL,
    PRIMARY KEY (plugin_kind, scope_key)
  ) STRICT`,
  blobs: `CREATE TABLE IF NOT EXISTS blobs (
    id TEXT PRIMARY KEY,
    content_type TEXT NOT NULL CHECK (content_type IN (${sqlList(ICON_TYPES)})),
    bytes BLOB NOT NULL CHECK (length(bytes) <= ${ICON_LIMIT})
  ) STRICT`,
  // A Pass (K-1779): one Session of one Job for 60 s, keyed by the hash of its id, so the bearer id is never
  // stored. `spec` is the job spec with store references and no store values; it can hold the caller's own `env`, so
  // the table stays out of every copy. `context`: what the redeem checks again. `used_nonce`: the nonce of the
  // redeem that used it, so the same redeem gets its answer again when the first answer was lost.
  passes: `CREATE TABLE IF NOT EXISTS passes (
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
  secrets: "CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  // The files that somebody queued for a machine that was offline. None comes new since `kitshn send --offline` went, so
  // the table can go 14 days after that (kernel/drops.ts).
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
  // One row per Action that starts on its own (kernel/schedules.ts): a cron `schedule` (with `next_run_at`), a
  // `trigger`, or both, and the built-in daily backup (`BACKUP_SCHEDULE`). `last_*` is what the last such run did, for
  // `concurrency` and the map, and `consecutive_failures` its health. `told`: who heard of it since it last passed. The kernel rebuilds the rows from the cards after
  // every graph change, so no foreign key, and a run never bumps a capability version or lands in History.
  action_schedules: `CREATE TABLE IF NOT EXISTS action_schedules (
    card_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    schedule TEXT,
    next_run_at INTEGER,
    trigger TEXT CHECK (trigger IS NULL OR trigger IN (${sqlList(ACTION_TRIGGERS)})),
    last_run_at INTEGER,
    last_job_id TEXT,
    last_outcome TEXT,
    last_status TEXT CHECK (last_status IS NULL OR last_status IN ('ok', 'failing')),
    last_checked_at INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    last_error TEXT,
    told TEXT CHECK (told IS NULL OR json_valid(told)),
    PRIMARY KEY (card_id, action_name),
    CHECK ((schedule IS NULL) = (next_run_at IS NULL)),
    CHECK (schedule IS NOT NULL OR trigger IS NOT NULL)
  ) STRICT`,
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
    updated_at INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    retired_at INTEGER
  ) STRICT, WITHOUT ROWID`,
  // One row per event that one subscription takes (kernel/pubsub.ts). `(subscription_id, event_source, event_id)` is
  // the inbox of the subscriber, so an event reaches it once. `attempt` counts the leases and is the fencing token of
  // every heartbeat and end; `attempt_base` is `attempt` at the last replay and `snoozes` counts the leases that a
  // snooze gave back since then, so `attempt - attempt_base - snoozes` is what the retries spent. `place_id` is the
  // machine of the lease, or the one that `wait-for-place` waits for; `last_place_id` the machine whose lease ran out
  // under `retry-elsewhere`, which runs it again only when no other machine can. No foreign key on it: the card may go,
  // and the claim checks it again. `fallback = 1` runs the `fallback` op of the subscription in place of its handler, and
  // only `place-edge` claims it. A delivery owns its attempts: `attempts` is in the same row as the lease.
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
    fallback INTEGER NOT NULL DEFAULT 0 CHECK (fallback IN (0, 1)),
    subscription_version INTEGER NOT NULL DEFAULT 1 CHECK (subscription_version > 0),
    target TEXT NOT NULL DEFAULT 'machine' CHECK (target IN ('machine', 'edge-op', 'edge-fallback')),
    attempts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attempts) AND json_type(attempts) = 'array'),
    receipt TEXT,
    command_id TEXT,
    parent_execution_id TEXT,
    debounce_key TEXT,
    throttle_key TEXT,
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
  // What GitHub shows for a run (kernel/commit-checks.ts). No foreign key: the check of a run whose card went still ends.
  commit_checks: `CREATE TABLE IF NOT EXISTS commit_checks (
    run TEXT PRIMARY KEY,
    record TEXT NOT NULL CHECK (json_valid(record)),
    due INTEGER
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
  app_noes: APP_NOES,
  deploy_starts: `CREATE TABLE IF NOT EXISTS deploy_starts (
    card_id TEXT PRIMARY KEY, job TEXT NOT NULL, op TEXT NOT NULL, caller TEXT NOT NULL, plan TEXT NOT NULL, live TEXT, approval TEXT,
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
  `CREATE TRIGGER rooms_top_delete BEFORE DELETE ON rooms WHEN OLD.id = '${KITSHN_ROOM_ID}'
   BEGIN ${fail("the kitshn room stays")}; END`,
  // The built-in `everyone` Member stays: no delete and no edit (`member.set` refuses it first).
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
  `CREATE TRIGGER cards_place_edge_delete BEFORE DELETE ON cards WHEN OLD.id = '${PLACE_EDGE_ID}'
   BEGIN ${fail("the place-edge card stays")}; END`,
  ...PLACE_EDGE_CAPABILITY_TRIGGERS,
  // An automated set (`managed_by`) stays and keeps its owner.
  `CREATE TRIGGER members_managed_update BEFORE UPDATE OF managed_by ON members
   WHEN NEW.managed_by IS NOT OLD.managed_by
   BEGIN ${fail("an automated set keeps its owner")}; END`,
  `CREATE TRIGGER members_managed_delete BEFORE DELETE ON members WHEN OLD.managed_by IS NOT NULL
   BEGIN ${fail("an automated set stays")}; END`,
  // K-610: without Deploy machines no first deploy finds a machine, after the Undo window too.
  `CREATE TRIGGER members_deploy_set_delete BEFORE DELETE ON members WHEN OLD.id = '${DEPLOY_SET_ID}'
   BEGIN ${fail("the set Deploy machines stays")}; END`,
  // A subscription goes with the card or Room that it is about, as a Wire does.
  `CREATE TRIGGER cards_subscriptions_delete AFTER DELETE ON cards
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'card' AND subject_id = OLD.id; END`,
  `CREATE TRIGGER rooms_subscriptions_delete AFTER DELETE ON rooms
   BEGIN DELETE FROM event_subscriptions WHERE subject_kind = 'room' AND subject_id = OLD.id; END`,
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
  "CREATE INDEX passes_expires ON passes (expires_at)",
  "CREATE INDEX offline_drops_place ON offline_drops (place_id, state)",
  "CREATE INDEX offline_drops_expires ON offline_drops (expires_at)",
  "CREATE INDEX card_links_to ON card_links (to_card_id)",
  "CREATE INDEX card_capabilities_capability ON card_capabilities (capability)",
  "CREATE INDEX capability_sync_retry ON capability_sync (retry_at) WHERE retry_at IS NOT NULL",
  "CREATE INDEX capability_pending ON capability_sync (card_id, capability) WHERE desired_version IS NULL OR applied_version IS NULL OR applied_version != desired_version",
  "CREATE INDEX action_schedules_next ON action_schedules (next_run_at)",
  "CREATE INDEX action_schedules_trigger ON action_schedules (trigger) WHERE trigger IS NOT NULL",
  // The alarm reads the next due delivery and the next lease to end.
  "CREATE INDEX deliveries_next ON deliveries (next_at) WHERE state = 'pending'",
  "CREATE INDEX deliveries_lease ON deliveries (lease_until) WHERE state = 'leased'",
  "CREATE INDEX site_visible ON site_releases(card_id,revision DESC) WHERE current=1 OR state IN ('staging','activating')",
  "CREATE UNIQUE INDEX site_current ON site_releases(card_id) WHERE current=1",
  // Every machine renewal checks open Session gates. Completed Jobs never contribute to this scan.
  "CREATE INDEX live_session_jobs ON jobs (place_id,id) WHERE state IN ('queued','running') AND place_id IS NOT NULL AND json_type(progress, '$.sessions')='array'",
  "CREATE INDEX receipt_age ON command_receipts (accepted_at)",
  // Ordinary changes, successful Jobs and open deliveries need no entries in these indexes.
  "CREATE INDEX changes_undoes ON changes (undoes) WHERE undoes IS NOT NULL",
  "CREATE INDEX jobs_failed ON jobs (created_at DESC, id DESC) WHERE state = 'failed' OR state = 'lost'",
  "CREATE INDEX deliveries_retention ON deliveries (updated_at) WHERE state NOT IN ('pending', 'leased')",
  "CREATE INDEX card_icons_card ON card_icons (card_id)",
  "CREATE INDEX clients_state ON client_connections(state,expires_at)",
  "CREATE INDEX clients_initiator ON client_connections(initiator,entry,state)",
];

/**
 * The leaves that each kernel set holds, as an SQL condition on the row `row`. A machine's leaf names its place card;
 * an attested sub-identity (`<placeId>/<plugin>:<subject>`) is a `place` leaf too, but no machine.
 */
const isGuestRow = (row: string) => `(json_extract(${row}.body, '$.guest') IS 1)`;
const isAMember = (row: string) =>
  `(${row}.verifier IN ('person', 'token', 'place', 'repo') AND NOT ${isGuestRow(row)})`;
export const DEFAULT_SHARES_KEY = "default_shares";
const KERNEL_SET_RULES = [
  // `access/guest`: a guest gets nothing that nobody shared with them, so People leaves them out.
  [KERNEL_SETS.people.id, (row: string) => `${row}.verifier = 'person' AND NOT ${isGuestRow(row)}`],
  [
    KERNEL_SETS.machines.id,
    (row: string) => `${row}.verifier = 'place' AND instr(${row}.external_id, '/') = 0`,
  ],
  [KERNEL_SETS.repos.id, (row: string) => `${row}.verifier = 'repo'`],
  [KERNEL_SETS.members.id, isAMember],
] as const;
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
const addToKernelSets = KERNEL_SET_RULES.map(
  ([id, holds]) =>
    `INSERT INTO member_edges (set_id, member_id) SELECT '${id}', NEW.id
     WHERE ${holds("NEW")} AND EXISTS (SELECT 1 FROM members WHERE id = '${id}');`,
).join("\n");

/**
 * The kernel keeps the members of `all:*` with these triggers, so every path that makes or deletes a leaf (an op, a
 * join, an import, Undo) keeps them true. `access/guest`: People follows the mark of a guest, and no path puts a guest
 * in a set or an identity.
 */
const GUEST_ADDITIONS = [
  "DROP TRIGGER IF EXISTS members_kernel_sets_insert",
  `CREATE TRIGGER members_kernel_sets_insert AFTER INSERT ON members WHEN NEW.kind = 'leaf'
   BEGIN ${addToKernelSets} END`,
  "DROP TRIGGER IF EXISTS members_kernel_sets_update",
  `CREATE TRIGGER members_kernel_sets_update AFTER UPDATE OF verifier, external_id, body ON members
   WHEN NEW.kind = 'leaf' AND (NEW.verifier IS NOT OLD.verifier OR NEW.external_id IS NOT OLD.external_id
     OR ${isGuestRow("NEW")} IS NOT ${isGuestRow("OLD")})
   BEGIN
     DELETE FROM member_edges WHERE member_id = NEW.id AND set_id IN (${kernelSetIds});
     ${addToKernelSets}
   END`,
  `CREATE TRIGGER IF NOT EXISTS member_edges_no_guest BEFORE INSERT ON member_edges
   WHEN EXISTS (SELECT 1 FROM members m WHERE m.id = NEW.member_id AND ${isGuestRow("m")})
   BEGIN ${fail("a guest joins no set or identity")}; END`,
  `CREATE TRIGGER IF NOT EXISTS members_guest_is_person BEFORE INSERT ON members
   WHEN ${isGuestRow("NEW")} AND NEW.verifier IS NOT 'person'
   BEGIN ${fail("only a person is a guest")}; END`,
  // Only Undo of "make them a full Member" comes here, and it first refuses with the name of the set.
  // It names every kernel set, so it is made again with each new one.
  "DROP TRIGGER IF EXISTS members_guest_leaves_sets",
  `CREATE TRIGGER members_guest_leaves_sets BEFORE UPDATE OF body ON members
   WHEN ${isGuestRow("NEW")} AND NOT ${isGuestRow("OLD")}
     AND EXISTS (SELECT 1 FROM member_edges e WHERE e.member_id = NEW.id AND e.set_id NOT IN (${kernelSetIds}))
   BEGIN ${fail("a guest joins no set or identity")}; END`,
];

const anyGone = (value: string, before = "") =>
  `(${GONE.map((name) => `${value} GLOB '${before}${name}.*'`).join(" OR ")})`;
const goneOp = (value: string) => `(${anyGone(value)} OR ${anyGone(value, "event:")})`;
/** A list with at least one entry, and every one is gone. An empty list never turns into null, which names every op. */
const onlyGone = (ops: string) =>
  `(json_array_length(${ops})>0 AND NOT EXISTS (SELECT 1 FROM json_each(${ops}) e WHERE NOT ${goneOp("e.value")}))`;
const withoutGone = (table: string, ops: string) =>
  `UPDATE ${table} SET ${ops}=(SELECT json_group_array(e.value) FROM json_each(${ops}) e WHERE NOT ${goneOp("e.value")})
    WHERE EXISTS (SELECT 1 FROM json_each(${ops}) e WHERE ${goneOp("e.value")})`;

/**
 * The guests who lose their last Wire with accounts (`access/guest`), before those Wires go: afterwards nobody knows who
 * held one. A guest whom a Wire that stays asks for approval stays too, because that Wire would go with them.
 */
const guestsOfGone = (gone: string, asked = "") =>
  `DELETE FROM members WHERE json_extract(body,'$.guest')=1
    AND EXISTS (SELECT 1 FROM wires w WHERE w.who=members.id AND ${gone})
    AND NOT EXISTS (SELECT 1 FROM wires w WHERE members.id IN (w.who,w.asks) AND (${gone}) IS NOT 1)${asked}`;
const isIdentityTable = (table: string) => IDENTITY_TABLES.some((each) => each === table);
const COMBINED = `SELECT 1 WHERE ${there("wire_requirements")}`;

/** What a card says that was a proxy. It keeps the rest of its notes. */
const WAS_PROXY =
  "This card was a proxy. kitshn has no proxies any more, so it does nothing now. You can delete it.";
export const noteWasProxy = (cards: string) =>
  `UPDATE cards SET notes=trim(notes||char(10,10)||'${WAS_PROXY}',char(10))
    WHERE id IN (${cards}) AND instr(notes,'${WAS_PROXY}')=0`;

/**
 * What accounts (#909) and proxies left behind. A Wire that named only their rights goes. Another Wire keeps the rest of its list.
 * `card-issue` needs nothing here: the next report of the machine replaces it.
 */
const GONE_LEAVE: readonly Addition[] = [
  `DELETE FROM capability_sync WHERE capability IN (${sqlList(GONE)})`,
  "DELETE FROM card_links WHERE relation='uses'",
  "DELETE FROM members WHERE verifier='proxy_token'",
  "DROP TRIGGER IF EXISTS member_edges_no_proxy_token",
  "DROP TRIGGER IF EXISTS members_no_proxy_token_conversion",
  `DELETE FROM event_subscriptions WHERE ${anyGone("event_type")}`,
  `UPDATE asks SET state='expired' WHERE state='pending' AND ${anyGone("json_extract(spec,'$.op')")}`,
  `UPDATE meta SET value=(SELECT json_group_object(m.key,m.value) FROM json_each(meta.value) m
      WHERE NOT ${anyGone("m.key")})
    WHERE key GLOB 'notify_mutes:*' AND EXISTS (SELECT 1 FROM json_each(meta.value) m WHERE ${anyGone("m.key")})`,
  { when: `SELECT 1 WHERE NOT ${there("wire_requirements")}`, run: [guestsOfGone(onlyGone("w.ops"))] },
  {
    when: COMBINED,
    run: [
      guestsOfGone(
        `(${onlyGone("w.ops")} OR w.requirements_id IN (SELECT wire_id FROM wire_requirements WHERE ${onlyGone("scoped_ops")}))`,
        ` AND NOT EXISTS (SELECT 1 FROM wire_requirements q, json_each(q.conditions) c
          WHERE json_extract(c.value,'$.kind')='approval' AND json_extract(c.value,'$.memberId')=members.id
            AND ${onlyGone("q.scoped_ops")} IS NOT 1)`,
      ),
    ],
  },
  `DELETE FROM wires WHERE ${onlyGone("ops")}`,
  withoutGone("wires", "ops"),
  {
    when: COMBINED,
    run: [
      `DELETE FROM wires WHERE requirements_id IN (SELECT wire_id FROM wire_requirements WHERE ${onlyGone("scoped_ops")})`,
      "DROP TRIGGER immutable_requirements",
      withoutGone("wire_requirements", "scoped_ops"),
      IMMUTABLE_REQUIREMENTS,
      `DELETE FROM request_prompts WHERE parent IN (SELECT id FROM request_parents
        WHERE closed IS NULL AND ${anyGone("json_extract(frozen,'$.op')")})`,
      `UPDATE request_parents SET closed='stale',closed_at=CAST(unixepoch('subsec')*1000 AS INTEGER),attempt=NULL
        WHERE closed IS NULL AND ${anyGone("json_extract(frozen,'$.op')")}`,
    ],
  },
];

/**
 * Ends each open request that asks one person in the way from before combined approvals. Its end reads as one whose call
 * changed, so whoever asked is told to send the call again. The switch itself still asks that way.
 */
export const END_OLDER_REQUESTS = `UPDATE asks SET state='expired', spec=json_set(spec,'$.changed',json('true'))
  WHERE state='pending' AND json_extract(spec,'$.op') IS NOT 'identity.set'`;

const NO_SCREEN = "NOT EXISTS (SELECT 1 FROM card_capabilities WHERE capability='screen')";
/** `layout.set` was the right to place the tiles. Its name stays beside the new one, so that an update can go back. */
const withArrange = (update: string, ops: string, where: string) =>
  `${update} SET ${ops}=json_insert(${ops},'$[#]','screen.arrange') WHERE ${where}
    AND EXISTS (SELECT 1 FROM json_each(${ops}) e WHERE e.value IN ('layout.set','layout.*'))
    AND NOT EXISTS (SELECT 1 FROM json_each(${ops}) e WHERE e.value='screen.arrange')`;
const ON_TOP_ROOM = `target_kind='room' AND target_id='${KITSHN_ROOM_ID}'`;
/**
 * `access/view`: the first Screen, which takes over the tiles, and the views of kitshn with their Wires. What is there
 * says that this happened, so an older kitshn meets no setting that it does not know. A view gets its Wire with its
 * Member and never again, so one that an owner took away stays away. An older kitshn can delete the Screen or such a
 * Member, and then the next start makes it again. The ID of the Screen is random, so nothing can count on it.
 */
const FIRST_SCREEN: readonly Addition[] = [
  { when: `SELECT 1 WHERE ${NO_SCREEN}`, run: [withArrange("UPDATE wires", "ops", ON_TOP_ROOM)] },
  {
    when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='wire_requirements' AND ${NO_SCREEN}`,
    run: [
      "DROP TRIGGER immutable_requirements",
      withArrange(
        "UPDATE wire_requirements",
        "scoped_ops",
        `wire_id IN (SELECT requirements_id FROM wires WHERE ${ON_TOP_ROOM})`,
      ),
      IMMUTABLE_REQUIREMENTS,
    ],
  },
  ...MADE_VIEWS.map(({ id, externalId, name }): Addition => {
    const { targetKind, targetId, level } = firstViewWire(id);
    return {
      // Two Members cannot stand for one view, and an update that fails here would stop kitshn.
      when: `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM members
        WHERE id='${id}' OR (verifier='view' AND external_id='${externalId}'))`,
      run: [
        `INSERT INTO members (id, kind, verifier, external_id, body)
          VALUES ('${id}', 'leaf', 'view', '${externalId}', '${JSON.stringify({ name })}')`,
        `INSERT INTO wires (id, target_kind, target_id, who, level)
          VALUES ('${id}', '${targetKind}', '${targetId}', '${id}', '${level}')`,
      ],
    };
  }),
  {
    when: `SELECT 1 WHERE ${NO_SCREEN}`,
    run: [
      "INSERT INTO cards (id, name) VALUES ('screen-'||lower(hex(randomblob(6))), 'Screen')",
      `INSERT INTO card_capabilities (card_id, capability, config)
        SELECT id, 'screen', '${JSON.stringify({ tiles: FIRST_TILES, start: true })}' FROM cards WHERE rowid=last_insert_rowid()`,
    ],
  },
];

const automatedSet = ({ id, name, managedBy }: (typeof AUTO_SETS)[number]) =>
  `INSERT INTO members (id, kind, body, managed_by)
   VALUES ('${id}', 'set', '${JSON.stringify({ name })}', '${JSON.stringify(managedBy)}')`;

/** What every kitshn holds from the start. */
const FIRST_ROWS = [
  "INSERT INTO meta (key, value) VALUES ('apps_deleted', '0')",
  `INSERT INTO rooms (id, name) VALUES ('${PRIVATE_ROOM_ID}', 'Private'), ('${KITSHN_ROOM_ID}', 'kitshn')`,
  `INSERT INTO members (id, kind, verifier, external_id, body)
   VALUES ('${EVERYONE_MEMBER_ID}', 'leaf', 'everyone', 'everyone', '{"name":"Everyone"}')`,
  // Every edge workload (`site`, `cf-worker`) runs on this card.
  `INSERT INTO cards (id, name) VALUES ('${PLACE_EDGE_ID}', 'Cloudflare edge')`,
  `INSERT INTO card_capabilities (card_id, capability, config)
   VALUES ('${PLACE_EDGE_ID}', 'place', '{"kind":"edge","ingress":"tunnel"}')`,
  ...AUTO_SETS.map(automatedSet),
  // K-610: the consent set exists in every store, so an owner offers a machine to deploys by adding it.
  `INSERT INTO members (id, kind, body)
   VALUES ('${DEPLOY_SET_ID}', 'set', '${JSON.stringify({ name: DEPLOY_SET_NAME })}')`,
  "INSERT INTO meta(key,value) VALUES ('graph_revision',hex(randomblob(16)))",
];

/** The oldest data that this code reads, and the version that a new database starts with. */
export const OLDEST_SCHEMA_VERSION = 19;

/**
 * A new database, then each later version as its statements. Append a version; never edit a shipped one. The first entry
 * runs only for a new database. `ADDITIONS` brings each new table to an older one too, but a new column, index or trigger
 * needs a version of its own or a line there.
 * The key `v3_schema_version` differs from the v2 `schema_version`, so both can live in one Durable Object.
 */
const MIGRATIONS: ReadonlyArray<ReadonlyArray<string | ((sql: SqlStorage) => void)>> = [
  [...Object.values(TABLES), ...TRIGGERS, ...INDEXES, ...FIRST_ROWS],
  // Version 20 is a minimum reader version. A Worker that ignores workload ingress must never serve these Cards.
  [],
];
/** How many of `MIGRATIONS` a database of this version went through. */
const steps = (version: number) => (version === 0 ? 0 : version - OLDEST_SCHEMA_VERSION + 1);

export const V3_BASE_SCHEMA_VERSION = 19;
const WORKLOAD_LAN_VERSION = 20;

export const V3_SCHEMA_VERSION = OLDEST_SCHEMA_VERSION + MIGRATIONS.length - 1;
// Identity follows the LAN workload compatibility gate.
export const IDENTITY_SCHEMA_VERSION = 21;
if (V3_SCHEMA_VERSION + 1 !== IDENTITY_SCHEMA_VERSION)
  throw new Error("Identity migration must follow schema 20");
/**
 * What an update compares before it uploads (`public/install`): the newest data that this code reads, and the oldest
 * reader that still reads the data after this code started. Raise the second when an older Worker can no longer read
 * what this one writes: in this database, in the object of a Site or in R2. Then no update to it can go back.
 *
 * 22 is no version of the schema: since then kitshn reads a map with a view, or with a Wire that asks the person at the
 * page (`access/view`). An older one refuses such a whole map. The first version that writes one needs a reader of 22.
 */
const VIEWS_DATA: number = 22;
export const READS_DATA = Math.max(VIEWS_DATA, IDENTITY_SCHEMA_VERSION);
if (IDENTITY_SCHEMA_VERSION === VIEWS_DATA)
  throw new Error("22 names the data with views, so the next schema version is 23");
// Every kitshn has views since its first start with this code (`FIRST_SCREEN`).
export const NEEDS_READER = VIEWS_DATA;
export const V3_VERSION_KEY = "v3_schema_version";

// Reuse the schema checks from this wake only for the revision observed with them.
// Graph writes and changes to either schema stamp invalidate that observation together.
const wakeSchemas = new WeakMap<SqlStorage, { revision: string; version: number }>();
export function wakeGraphSchema(sql: SqlStorage, revision: string) {
  const wake = wakeSchemas.get(storageKey(sql));
  return wake?.revision === revision ? { version: String(wake.version), additions: ADDITIONS_STAMP } : null;
}

// A start that found the tables of combined approvals. Nothing takes them away while kitshn runs, so nobody has to ask
// again. An activation, an update or a return can still be taken back, so the first start after it says so here.
const activated = new WeakSet<SqlStorage>();
export const startedActivated = (sql: SqlStorage): boolean => activated.has(storageKey(sql));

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
      "request_history_close",
      "request_history_delete",
      "past_request_delete",
      "oauth_connection_ends_several",
      "oauth_connection_goes_several",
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

/** A change that touched a Member. */
export const CHANGES_MEMBERS = `patch GLOB '*"table":"members"*'`;

/**
 * True of every row. An index for a list that starts with the newest has it, and so has the query of that list. SQLite
 * takes such an index for no other query, where it can cost a look at every row: it prefers an index that saves a sort.
 */
export const NEWEST_FIRST = "created_at > 0";

/** The requests that nobody approved: what History shows as open or failed. The words of the index and of the query. */
export const UNAPPROVED_ASKS = "state IN ('pending', 'denied', 'expired')";

/** The request that approved a release, and the live releases of pages that have one (kernel/standing.ts). */
const inPlan = (name: string) => `CASE WHEN json_valid(plan) THEN json_extract(plan,'$.${name}') END`;
export const RELEASE_REQUEST = inPlan("combinedId");
export const APPROVED_PAGES = `current=1 AND ${inPlan("page")} AND ${RELEASE_REQUEST} IS NOT NULL`;
/** A move whose app from before is still there. Whoever finishes it needs its approval, also after weeks. */
export const APPROVED_MOVES = `state IN ('routing','cleanup') AND ${inPlan("retire")} IS NOT NULL AND ${RELEASE_REQUEST} IS NOT NULL`;
/** A machine that left the map took its app along, and that ends the move. */
export const OLD_MACHINE_STAYS = `ifnull(${inPlan("retire.placeId")} IN (SELECT id FROM cards), 1)`;

export const DELETED_SITES_KIND = "deleted-sites";
export const SITE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MARKER = "CASE WHEN json_valid(CAST(blob AS TEXT)) THEN CAST(blob AS TEXT) END";
/** When a deleted Site goes, or its next try (kernel/site-retention.ts). To change this, give the index another name. */
export const SITE_GOES_AT = `coalesce(json_extract(${MARKER},'$.retryAt'),json_extract(${MARKER},'$.deletedAt')+${SITE_RETENTION_MS})`;
/** The words of the index and of the query. */
export const DELETED_SITES = `plugin_kind='${DELETED_SITES_KIND}'`;

const BUDGET_INDEXES = [
  "cf_retry ON cf_objects(retry_at) WHERE retry_at IS NOT NULL",
  `cf_access_host ON cf_objects(${ACCESS_HOST}) WHERE ${HAS_AUDIENCE}`,
  `jobs_running_service ON jobs(id) WHERE ${RUNNING_SERVICE}`,
  "jobs_card_created ON jobs(card_id,created_at DESC)",
  "jobs_backup ON jobs(card_id,created_at DESC,id) WHERE kind='backup' AND state='succeeded' AND card_id IS NOT NULL",
  `jobs_active ON jobs(created_at DESC,id DESC) WHERE state IN (${sqlList(ACTIVE_JOB_STATES)})`,
  `jobs_placement ON jobs(card_id,COALESCE(ended_at,created_at)) WHERE ${PLACEMENT_JOBS}`,
  // Who came here on whose request (kernel/member-page.ts). Only a change of people writes to it.
  `changes_members ON changes(member) WHERE ${CHANGES_MEMBERS}`,
  "changes_answers ON changes(summary) WHERE summary GLOB 'ask.answer *'",
  "passes_job ON passes(job_id)",
  // A card that goes looks for the cards that run on it. Without this it reads all cards.
  "cards_place ON cards(place_id) WHERE place_id IS NOT NULL",
  // Requests stay as long as changes, and some longer. Without these History reads all of them for each step back
  // (kernel/history.ts), and a call that asks reads each approval of its caller (kernel/asks.ts).
  `asks_created ON asks(created_at DESC,id DESC) WHERE ${NEWEST_FIRST}`,
  `asks_unapproved ON asks(created_at DESC,id DESC) WHERE ${UNAPPROVED_ASKS}`,
  "asks_approved_call ON asks(caller,shape,args_hash) WHERE state='approved'",
  // A publish finds its approval among the few of its own page (kernel/page.ts).
  "asks_page ON asks(json_extract(spec,'$.publish.cardId')) WHERE json_extract(spec,'$.publish.cardId') IS NOT NULL",
  // The clean-up of older versions reads the releases of one Site (kernel/site-prune.ts).
  "site_card ON site_releases(card_id)",
  // Each alarm asks for the next deleted Site that goes. Without this it reads all of the last seven days.
  `site_goes ON plugin_kv(${SITE_GOES_AT}) WHERE ${DELETED_SITES}`,
  // Each plan of the alarm asks which requests stay. Without this it reads every live Site.
  `site_page_request ON site_releases(${RELEASE_REQUEST}) WHERE ${APPROVED_PAGES}`,
  `site_move_request ON site_releases(${RELEASE_REQUEST}) WHERE ${APPROVED_MOVES}`,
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
  };
  for (const [table, filter] of Object.entries(filters)) {
    for (const action of ["INSERT", "UPDATE", "DELETE"]) {
      const sides = action === "UPDATE" ? ["OLD", "NEW"] : [action === "INSERT" ? "NEW" : "OLD"];
      const when = filter
        ? "WHEN " + sides.map((side) => "(" + filter.replaceAll("row.", side + ".") + ")").join(" OR ")
        : "";
      statements.push(`CREATE TRIGGER IF NOT EXISTS policy_${table}_${action} AFTER ${action} ON ${table}
        ${when} BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END`);
    }
  }
  return statements;
}

/**
 * What a write to `meta` brings with it: another `policy_epoch`, the mark that the public pages are out of date, and
 * after a change of the schema another `graph_revision`, because ALTER TABLE fires no trigger of a table of the map.
 *
 * SQLite allows ten levels of triggers here (`v3-trigger-levels.test.ts`). It counts each one that a statement could
 * fire, whatever its WHEN says, and in the order in which they were made. Every table of the map writes to `meta`, so
 * these are at the end of each chain. As one trigger for each kind of write they take two levels, or three after a DELETE.
 * They have the name of the ones that an older kitshn makes again, so it finds its own when it comes back.
 */
const META_TRIGGERS: readonly string[] = [
  ...["public_pages_meta", "graph_schema"].flatMap((name) =>
    ["INSERT", "UPDATE", "DELETE"].map((action) => `DROP TRIGGER IF EXISTS ${name}_${action}`),
  ),
  ...["INSERT", "UPDATE"].map((action) => `DROP TRIGGER IF EXISTS public_signout_${action}`),
  ...["INSERT", "UPDATE", "DELETE"].flatMap((action) => {
    const rows = action === "UPDATE" ? ["OLD", "NEW"] : [action === "INSERT" ? "NEW" : "OLD"];
    const row = rows.at(-1)!;
    const either = (condition: (row: string) => string) => `(${rows.map(condition).join(" OR ")})`;
    const policy = either(
      (each) =>
        `${each}.key IN ('${PROJECTION_DRAIN_KEY}','${V3_VERSION_KEY}','${IDENTITY_SWITCH_KEY}','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR ${each}.key GLOB 'site-hook-client:*'`,
    );
    const schema = `${row}.key IN ('${V3_VERSION_KEY}','v3_additions')`;
    const signedOut =
      action === "DELETE" ? "" : ` OR (NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0)`;
    // A trigger does not fire itself, so a change of the schema says here what the new revision would say.
    const pages = `(${row}.key='graph_revision' OR ${schema}
      OR (${row}.key='pause_mode' AND ${either((each) => `${each}.value='lockdown'`)})${signedOut})`;
    return [
      `DROP TRIGGER IF EXISTS policy_meta_${action}`,
      `CREATE TRIGGER policy_meta_${action} AFTER ${action} ON meta WHEN ${policy} OR ${pages}
        BEGIN
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch' AND ${policy};
          UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision' AND ${schema};
          INSERT INTO meta(key,value) SELECT 'pages_dirty','1'
            WHERE ${pages} AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty');
        END`,
    ];
  }),
];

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
 * name or drop it first. A trigger that is dropped and made again right after stays if its text is the same
 * (`runAdditions`).
 */
export const ADDITIONS: readonly Addition[] = [
  // First, because the statements below are compiled with the triggers that are there.
  ...META_TRIGGERS,
  OLD_OAUTH_TABLES,
  ...FIRST_NOES,
  ...Object.values(TABLES),
  // Nobody counted before, so some app can be gone.
  "INSERT OR IGNORE INTO meta (key, value) VALUES ('apps_deleted', '1')",
  `INSERT OR IGNORE INTO members (id, kind, verifier, external_id, identity, body, managed_by)
    VALUES ('${KERNEL_SETS.signedIn.id}', 'set', NULL, NULL, 0, '${JSON.stringify({ name: KERNEL_SETS.signedIn.name })}',
      '${JSON.stringify(KERNEL_SETS.signedIn.managedBy)}')`,
  `INSERT OR IGNORE INTO members (id, kind, verifier, external_id, identity, body, managed_by)
    VALUES ('${KERNEL_SETS.members.id}', 'set', NULL, NULL, 0, '${JSON.stringify({ name: KERNEL_SETS.members.name })}',
      '${JSON.stringify(KERNEL_SETS.members.managedBy)}')`,
  `INSERT OR IGNORE INTO member_edges (set_id, member_id)
    SELECT '${KERNEL_SETS.members.id}', m.id FROM members m WHERE m.kind = 'leaf' AND ${isAMember("m")}`,
  // A kitshn from before gets the default shares once (kernel/default-shares.ts). A new one gets them with its owners.
  `INSERT OR IGNORE INTO meta (key, value) SELECT '${DEFAULT_SHARES_KEY}', 'due'
    WHERE EXISTS (SELECT 1 FROM wires JOIN members ON members.id=wires.who WHERE members.verifier IS NOT 'view')`,
  "CREATE INDEX IF NOT EXISTS pending_drops ON site_drops(caller,created DESC) WHERE draft IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS run_restarts_due ON run_restarts(due) WHERE due IS NOT NULL",
  "DROP INDEX IF EXISTS asks_restart_due",
  // Exact receipts use UNIQUE(caller,card_id,request_id). Pending work uses site_visible.
  "DROP INDEX IF EXISTS caller_releases",
  // One ordered range for each subscription, target and machine, so a backlog costs a claim only the rows that it looks
  // at (kernel/pubsub.ts). It takes the place of an index with the same first columns, so a delivery writes no more rows.
  "CREATE INDEX IF NOT EXISTS deliveries_queue ON deliveries (subscription_id, state, target, place_id, next_at, created_at)",
  "DROP INDEX IF EXISTS deliveries_subscription",
  // The list of runs, newest first (kernel/pubsub.ts). Without it that reads and sorts all that ran in a week.
  `CREATE INDEX IF NOT EXISTS deliveries_newest ON deliveries (subscription_id, created_at DESC, id) WHERE ${NEWEST_FIRST}`,
  // Each policy with a key finds the runs of that key alone. Only a subscription with the policy writes to its index.
  {
    when: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info('deliveries') WHERE name = 'throttle_key')",
    run: [
      "ALTER TABLE deliveries ADD COLUMN debounce_key TEXT",
      "ALTER TABLE deliveries ADD COLUMN throttle_key TEXT",
    ],
  },
  // Whoever approves a change of a value reads which one goes. Another one in between asks again.
  {
    when: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info('values') WHERE name = 'set_at')",
    run: ['ALTER TABLE "values" ADD COLUMN set_at INTEGER'],
  },
  // Each person hears once that an Action fails, also one who could not hear its first failure.
  {
    when: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info('action_schedules') WHERE name = 'told')",
    run: ["ALTER TABLE action_schedules ADD COLUMN told TEXT CHECK (told IS NULL OR json_valid(told))"],
  },
  "CREATE INDEX IF NOT EXISTS deliveries_concurrency ON deliveries (subscription_id, concurrency_key) WHERE state IN ('pending', 'leased') AND concurrency_key != ''",
  "CREATE INDEX IF NOT EXISTS deliveries_debounce ON deliveries (subscription_id, debounce_key) WHERE state = 'pending' AND attempt = 0 AND debounce_key IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS deliveries_throttle ON deliveries (subscription_id, throttle_key, subscription_version, created_at) WHERE state != 'dropped' AND throttle_key IS NOT NULL",
  // Only a run that somebody stopped writes here, until its machine confirms the stop or its lease would have ended.
  "CREATE INDEX IF NOT EXISTS deliveries_stopping ON deliveries (next_at) WHERE state NOT IN ('pending', 'leased') AND next_at IS NOT NULL",
  // A card or a subscription that goes takes its deliveries with it. The Job of a run stays in the list of Jobs, so it ends.
  `CREATE TRIGGER IF NOT EXISTS deliveries_job_delete AFTER DELETE ON deliveries WHEN OLD.attempt > 0
    BEGIN UPDATE jobs SET state = 'canceled', ended_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
      WHERE id = OLD.id || '_' || OLD.attempt AND state = 'running'; END`,
  "CREATE INDEX IF NOT EXISTS commit_checks_due ON commit_checks (due) WHERE due IS NOT NULL",
  // In the transaction of the change, so nothing that changes a run can forget its commit.
  `CREATE TRIGGER IF NOT EXISTS commit_checks_change AFTER UPDATE OF state, target ON deliveries
    WHEN OLD.state != NEW.state OR OLD.target != NEW.target
    BEGIN UPDATE commit_checks SET due = 0 WHERE run = NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS commit_checks_delete AFTER DELETE ON deliveries
    BEGIN UPDATE commit_checks SET due = 0 WHERE run = OLD.id; END`,
  // Only a subscription with `startTimeout` or a fallback writes here.
  "CREATE INDEX IF NOT EXISTS deliveries_start_by ON deliveries (start_by) WHERE state = 'pending' AND start_by IS NOT NULL",
  ...OAUTH_ADDITIONS,
  // An app joins groups like every other Member. An older kitshn that comes back makes its trigger again by itself.
  "DROP TRIGGER IF EXISTS member_edges_no_oauth",
  `CREATE TRIGGER IF NOT EXISTS member_edges_no_oauth_account BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'oauth'
      AND (SELECT identity FROM members WHERE id = NEW.set_id) = 1
    BEGIN ${fail("OAuth Members cannot join an account")}; END`,
  // A trigger, because `member.delete`, the end of a connection, Undo and a copy that returns all delete rows on their
  // own way, and none of them may leave a token that works.
  `CREATE TRIGGER IF NOT EXISTS members_oauth_delete BEFORE DELETE ON members WHEN OLD.verifier = 'oauth'
    BEGIN
      UPDATE oauth_connections SET state = 'revoked', refresh_hash = NULL, ended_reason = 'disconnected',
          ended_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
        WHERE member_id = OLD.id AND state = 'connected';
    END`,
  // However a connection ends: nobody approves something for an app that is gone. Only a new sign-in of the same app goes
  // on with its Member, and so with its requests.
  `CREATE TRIGGER IF NOT EXISTS oauth_connection_ends AFTER UPDATE OF state ON oauth_connections
    WHEN OLD.state = 'connected' AND NEW.state != 'connected' AND NEW.ended_reason IS NOT 'signed in again'
      AND NEW.member_id IS NOT NULL
    BEGIN ${appRequestsEnd("NEW")} END`,
  `CREATE TRIGGER IF NOT EXISTS oauth_connection_goes AFTER DELETE ON oauth_connections
    WHEN OLD.state = 'connected' AND OLD.member_id IS NOT NULL
    BEGIN ${appRequestsEnd("OLD")} END`,
  `CREATE TRIGGER IF NOT EXISTS members_no_oauth_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'oauth' OR NEW.verifier = 'oauth')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN ${fail("OAuth Members cannot change identity")}; END`,
  // A view is nobody (`access/view`): it joins no set and no account, and nothing turns into one or back.
  `CREATE TRIGGER IF NOT EXISTS member_edges_no_view BEFORE INSERT ON member_edges
    WHEN (SELECT verifier FROM members WHERE id = NEW.member_id) = 'view'
    BEGIN ${fail("a view joins no set or identity")}; END`,
  `CREATE TRIGGER IF NOT EXISTS members_no_view_conversion BEFORE UPDATE OF verifier, external_id ON members
    WHEN (OLD.verifier = 'view' OR NEW.verifier = 'view')
      AND (OLD.verifier IS NOT NEW.verifier OR OLD.external_id IS NOT NEW.external_id)
    BEGIN ${fail("a view cannot change identity")}; END`,
  ...GUEST_ADDITIONS,
  // Accounts left kitshn (#909), and so did proxies. The table no longer takes them, as in a new kitshn, and their rows go. An
  // older kitshn that comes back finds the narrow table, so proxies stay gone there too. The table takes `screen` and `view` too, which came later.
  {
    when: `SELECT 1 FROM sqlite_master WHERE type='table' AND name='card_capabilities'
      AND (${GONE.map((name) => `instr(sql,'''${name}''')>0`).join(" OR ")} OR instr(sql,'''screen''')=0 OR instr(sql,'''view''')=0)`,
    run: [
      noteWasProxy("SELECT card_id FROM card_capabilities WHERE capability='proxy'"),
      cardCapabilitiesTable("card_capabilities_next"),
      `INSERT INTO card_capabilities_next (card_id, capability, version, config, granted_by)
       SELECT card_id, capability, version, config, granted_by FROM card_capabilities WHERE capability NOT IN (${sqlList(GONE)})`,
      // This guard on cards references the table being rebuilt. It comes back below, after the rename.
      "DROP TRIGGER IF EXISTS workload_lan_move_edge",
      "DROP TABLE card_capabilities",
      "ALTER TABLE card_capabilities_next RENAME TO card_capabilities",
      "CREATE INDEX IF NOT EXISTS card_capabilities_capability ON card_capabilities (capability)",
      ...PLACE_EDGE_CAPABILITY_TRIGGERS,
    ],
  },
  ...GONE_LEAVE,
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
  // The output that `deploy.job_status` read. A machine keeps the output of its Jobs.
  "DELETE FROM plugin_kv WHERE plugin_kind='job-output'",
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
  "CREATE INDEX IF NOT EXISTS page_alarm ON public_pages(due) WHERE due IS NOT NULL",
  // The event after a commit can be lost. Include cascading graph edits and file activation.
  ...["site_heads", "site_file_publications"].flatMap((table) =>
    ["INSERT", "UPDATE", "DELETE"].map(
      // If everyone has neither a Wire nor a parent set, no file switch can change public access.
      (action) => `CREATE TRIGGER IF NOT EXISTS public_pages_${table}_${action} AFTER ${action} ON ${table}
    WHEN (EXISTS(SELECT 1 FROM wires WHERE who='${EVERYONE_MEMBER_ID}') OR EXISTS(SELECT 1 FROM member_edges WHERE member_id='${EVERYONE_MEMBER_ID}'))
      AND NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty')
    BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END`,
    ),
  ),
  "INSERT OR IGNORE INTO meta(key,value) VALUES ('pages_dirty','1')",
  ...BUDGET_INDEXES,
  ...policyEpoch(),
  // The first pass removes the versions that piled up while kitshn kept them all (kernel/site-prune.ts).
  `INSERT OR IGNORE INTO plugin_kv(plugin_kind,scope_key,blob)
    SELECT 'site-prune', card_id, CAST('0' AS BLOB) FROM site_releases GROUP BY card_id`,
  // After everything above that builds a table again. The stamp of this update then makes the whole revision new.
  ...GRAPH_TABLES.flatMap((table): Addition[] =>
    isIdentityTable(table) ? [{ when: COMBINED, run: graphTriggers(table) }] : graphTriggers(table),
  ),
  ...FIRST_SCREEN,
  LOGIN_NAME,
  REQUEST_HISTORY_ADDITION,
  PAST_REQUESTS_ADDITION,
  {
    when: `SELECT 1 WHERE ${there("request_parents")}`,
    run: APP_REQUESTS_OF_SEVERAL,
  },
  REQUEST_HISTORY_REPAIR,
  REQUEST_STANDING,
  {
    when: `SELECT 1 FROM meta WHERE key='${IDENTITY_SWITCH_KEY}' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.state')='on' END`,
    run: [END_OLDER_REQUESTS],
  },
  // kitshn 2 kept the KV namespaces of an app in a table of its own. The first row of a name is the one that counts.
  {
    when: `SELECT 1 WHERE ${there("worker_storage")}`,
    run: [
      `INSERT OR IGNORE INTO plugin_kv(plugin_kind,scope_key,blob)
        SELECT 'cf-kv', card_id || '/' || name, CAST(cf_id AS BLOB) FROM worker_storage
        WHERE kind = 'kv' AND cf_id != '' AND card_id IN (SELECT id FROM cards) ORDER BY rowid`,
    ],
  },
];

/** The stamp of a list of additions. It follows from the list, so no two lists share one and nobody has to raise it. */
export const additionsStamp = (additions: readonly Addition[]) =>
  "additions-" + createHash("sha256").update(JSON.stringify(additions)).digest("hex").slice(0, 32);
const ADDITIONS_STAMP = additionsStamp(ADDITIONS);

const NEW_TRIGGER = /^\s*CREATE TRIGGER (?:IF NOT EXISTS )?(\w+)\s/;
const OLD_TRIGGER = /^\s*DROP TRIGGER (?:IF EXISTS )?(\w+)\s*$/;
/** Only these are known to leave every trigger as it is. */
const NO_TRIGGER = /^\s*(?:CREATE TABLE|CREATE (?:UNIQUE )?INDEX|DROP INDEX|INSERT|UPDATE|DELETE)\b/;
/** Another change of the schema behind the start of a statement. */
const SECOND_CHANGE = /\S\s*\b(?:CREATE|DROP|ALTER)\s/i;

/**
 * Runs the additions in order. The list drops many triggers and makes each one again right after, so that a changed text
 * takes the place of the old one. Each drop reads the whole of `sqlite_master`, so a trigger that stands there word for
 * word as it would be made again stays. Anything else runs: another text, a missing trigger, and one that a statement
 * before touched or may have touched.
 */
export function runAdditions(sql: SqlStorage, additions: readonly Addition[]): void {
  /** The triggers as SQLite keeps them. null: not read yet, or a table changed since, which can take or rewrite some. */
  let triggers: Map<string, string> | null = null;
  const stands = (drop: string, make: string | undefined): boolean => {
    const name = OLD_TRIGGER.exec(drop)?.[1];
    if (name === undefined || make === undefined || NEW_TRIGGER.exec(make)?.[1] !== name) return false;
    triggers ??= new Map(
      sql
        .exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type='trigger'")
        .toArray()
        .map((each) => [each.name, each.sql]),
    );
    // SQLite keeps the text from the name on, and nothing around it.
    return (
      triggers.get(name) === make.trim().replace(/^CREATE TRIGGER (?:IF NOT EXISTS )?/, "CREATE TRIGGER ")
    );
  };
  const run = (statement: string, ...values: string[]) => {
    sql.exec(statement, ...values);
    const name = (NEW_TRIGGER.exec(statement) ?? OLD_TRIGGER.exec(statement))?.[1];
    if (SECOND_CHANGE.test(statement) || (name === undefined && !NO_TRIGGER.test(statement))) triggers = null;
    else if (name !== undefined) triggers?.delete(name);
  };
  const runAll = (statements: readonly string[]) => {
    for (let at = 0; at < statements.length; at++)
      if (stands(statements[at]!, statements[at + 1])) at++;
      else run(statements[at]!);
  };
  /** Plain statements that follow each other, so that a drop finds what makes the trigger again. */
  let plain: string[] = [];
  const flush = () => {
    runAll(plain);
    plain = [];
  };
  for (const addition of additions) {
    if (typeof addition === "string") {
      plain.push(addition);
      continue;
    }
    flush();
    if ("sql" in addition) run(addition.sql, String(Date.now() + addition.inMs));
    else if (sql.exec(addition.when).toArray().length > 0) runAll(addition.run);
  }
  flush();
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
  const target = requested === "activate-identity" ? V3_SCHEMA_VERSION : (requested ?? V3_SCHEMA_VERSION);
  if (!Number.isInteger(from) || from < 0 || (!active && from > V3_SCHEMA_VERSION))
    throw new Error(`v3 schema version ${row?.value} is not one this code knows`);
  if (from > 0 && from < OLDEST_SCHEMA_VERSION)
    throw new Error(
      `v3 schema version ${from} is older than ${OLDEST_SCHEMA_VERSION}, the oldest one that this code reads`,
    );
  if (
    !Number.isInteger(target) ||
    (!active && target < Math.max(from, OLDEST_SCHEMA_VERSION)) ||
    target > V3_SCHEMA_VERSION
  )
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
      if (active) {
        checkIdentitySchema(sql);
        activated.add(storageKey(sql));
      }
      const tables = active ? GRAPH_TABLES : GRAPH_TABLES.filter((table) => !isIdentityTable(table));
      // A repair gives another revision, so the next reader looks for itself.
      if (!repairGraphTriggers(storage, tables))
        wakeSchemas.set(storageKey(sql), { revision: stamp.revision, version: from });
      return from;
    }
  }
  if (from > 0) before?.();
  if (active) tellLostTrust(sql);
  let installed = active ? from : target;
  storage.transactionSync(() => {
    for (const statements of MIGRATIONS.slice(steps(from), steps(target)))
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
      runAdditions(sql, ADDITIONS);
      sql.exec("INSERT OR REPLACE INTO meta (key,value) VALUES ('v3_additions',?)", ADDITIONS_STAMP);
      // Only now, because an addition can bring what the check looks for. If it fails, nothing of this update stays.
      if (active) checkIdentitySchema(sql);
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
