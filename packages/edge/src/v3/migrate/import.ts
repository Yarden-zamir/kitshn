// WP1.4: the in-place import of a v2 Durable Object into the v3 tables (docs/v3/architecture.md section 7).
// It runs inside the Durable Object, in one transaction. The v2 tables stay, so `diff.ts` can compare both models,
// and secrets that v3 has no table for yet (VAPID key, pass keys, sealed GitHub tokens) stay where they are. Push
// subscriptions also go to the `push` rows of `plugin_kv`, and the v2 pause to the v3 Pause mode.
import {
  EVERYONE_MEMBER_ID,
  EVERY_OP,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  type Level,
  type PauseMode,
  type Verifier,
  buildGraph,
  checkK105,
} from "@kitshn/core/client";
import type { Machine } from "@kitshn/core/machine";
import {
  type Actor,
  type Circle,
  type Credential,
  OWNER_CIRCLE_ID,
  type Point,
  type Resource,
  type Share,
  type ShareSetting,
  type Stack,
  type State,
  circlesHolding,
  credentialKey,
  isPublicCircle,
  machineActorId,
  membershipsFromGeometry,
  pauseModeOf,
  shareKey,
  sharesOf,
} from "./v2/model.ts";
import { Option, Schema } from "effect";
import { TABLES, migrateV3 } from "../db/schema.ts";
import { rowKey } from "../kernel/changes.ts";
import { PAUSE_MODE_KEY } from "../kernel/op.ts";
import { PUSH_DEVICES_MAX, PushDevice, writeDevices } from "../kernel/parity.ts";
import { legacyStoreCard, type LegacyCardRow } from "../db/legacy-cards.ts";
import { CfAppData } from "../plugins/cf-app.ts";
import { ACCESS_KIND } from "../kernel/kinds.ts";
import {
  type CfObject,
  type Json,
  type Member,
  type Room,
  type Wire,
  addMemberEdge,
  deleteWire,
  getMember,
  getMeta,
  putCard,
  putCfObject,
  putLayout,
  putMember,
  putMeta,
  putRoom,
  putWire,
} from "../db/store.ts";
import { readV3GraphInput } from "./graph.ts";

/**
 * The v2 secrets that stay in place, as the v2 state export leaves them out (K-1831). The list is the one of the
 * kitshn 2 Worker; that code is gone, so it cannot drift.
 */
const SECRET_ROWS: ReadonlyArray<{ readonly table: string } | { readonly metaPrefix: string }> = [
  { table: "pass_keys" },
  { table: "github_tokens" },
  { metaPrefix: "pass_key" },
  { metaPrefix: "push_vapid_jwk" },
  { table: "push_subscriptions" },
];

/** The `meta` key that marks a finished import, with its time. A second run sees it and changes nothing. */
export const IMPORTED_KEY = "v3_imported_from_v2";
/**
 * The `meta` key that marks native v3 kinds and unclamped levels on imported cards, with its time. An import of this
 * code sets it too, so only a store that an older import made runs `upgradeImportedV2`.
 */
export const NATIVE_UPGRADE_KEY = "v3_native_upgrade_v1";
/** The v2 tables that the plan reads. The import keeps them, so `upgradeImportedV2` can plan again from them. */
const V2_PLAN_TABLES = [
  "circles",
  "resources",
  "places",
  "share_settings",
  "card_ends",
  "stacks",
  "machines",
  "actors",
  "repos",
] as const;
/** The `meta` key of the v2 schema version; its presence means that the Durable Object holds v2 state. */
const V2_VERSION_KEY = "schema_version";
export { ACCESS_KIND };
/** The `ui_layout` scope of the map: card points, circle shapes and stacks. Security never reads it. */
export const LAYOUT_SCOPE = "map";

/** v2 rules that have no 1:1 v3 form. The importer reports each one; none of them widens access. */
export const UNMAPPED_RULES = [
  /** A circle that needs every member to match. No Wire is made, so its holders lose access. */
  "all-must-match",
  /** An email domain member. No leaf can name a whole domain. */
  "domain",
  /** A network member. No leaf can name an IP range. */
  "ip",
  /** An actor with attested-label conditions (an agent on a machine). No Member is made. */
  "actor-conditions",
  /** Effect rights on a chip (K-1730). The Wire gets the full level; v3 expresses these as `ops` or `asks` Wires. */
  "chip-rights",
  /** K-719. The Owner set gets a static Wire on the card; new provider cards get none until the kernel does it. */
  "owner-control",
  /** A public share with an end. `public` has no end, so the card stays private (fails closed). */
  "timed-public",
  /** K-1727. v3 has no proof-without-passkey approvals. */
  "approves-without-passkey",
  /** K-1907. A push subscription of an email with no person leaf, over the device cap, or with keys v3 refuses. */
  "push-subscription",
] as const;
export type UnmappedRule = (typeof UNMAPPED_RULES)[number];

export interface Unmapped {
  readonly rule: UnmappedRule;
  readonly detail: string;
  readonly circleId?: string;
  readonly actorId?: string;
  readonly cardId?: string;
  /** The principal that `diff.ts` shows as lost, so an owner can allow that diff. */
  readonly principal?: string;
}

/** One v2 row and the v3 row it became, as `table/id`. */
export interface Mapped {
  readonly from: string;
  readonly to: string;
}

/** A secret of `SECRET_ROWS` that stays in place, with how many rows or `meta` keys hold it. */
export interface Preserved {
  readonly secret: string;
  readonly rows: number;
}

export type MigrationReport =
  | { readonly status: "no-v2-state" }
  | { readonly status: "already-imported"; readonly importedAt: number }
  | {
      readonly status: "imported";
      readonly importedAt: number;
      readonly v2SchemaVersion: number;
      readonly renamedTables: ReadonlyArray<{ readonly from: string; readonly to: string }>;
      readonly mapped: ReadonlyArray<Mapped>;
      readonly unmapped: ReadonlyArray<Unmapped>;
      readonly preserved: ReadonlyArray<Preserved>;
    };

// ── v2 reads ──────────────────────────────────────────────────────────────────

/** The body of a v2 `memberships` row: the circle ids that hold one card. */
const MembershipBody = Schema.fromJsonString(Schema.Array(Schema.String));

/**
 * Migration 50 of kitshn 2 `main`: the explicit circles of each card. A database or backup from before it has no
 * `memberships` table, so callers fall back to `membershipsFromGeometry`.
 */
function readMemberships(sql: SqlStorage): ReadonlyMap<string, ReadonlyArray<string>> | undefined {
  const hasTable =
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memberships'").toArray().length >
    0;
  if (!hasTable) return undefined;
  const rows = sql
    .exec<{ id: string; body: string }>("SELECT id, body FROM memberships ORDER BY id")
    .toArray();
  // K-105 keeps admin in Owner, so a populated Migration 50 table is never empty; an empty table means SQL-only migrate.
  if (rows.length === 0) return undefined;
  return new Map(rows.map((row) => [row.id, Schema.decodeUnknownSync(MembershipBody)(row.body)]));
}

/** The v2 state, read the way the v2 Durable Object loads it (`Kitshn.load` in worker/kitshn.ts). */
export function readV2State(sql: SqlStorage): State {
  const json = <T>(table: string) =>
    new Map(
      sql
        .exec<{ id: string; body: string }>(`SELECT id, body FROM "${table}" ORDER BY id`)
        .toArray()
        .map((row) => [row.id, JSON.parse(row.body) as T]),
    );
  const circles = json<Circle>("circles");
  const places = new Map(
    sql
      .exec<{ id: string; x: number; y: number }>("SELECT id, x, y FROM places ORDER BY id")
      .toArray()
      .map((row): [string, Point] => [row.id, { x: row.x, y: row.y }]),
  );
  return {
    circles,
    resources: json<Resource>("resources"),
    places,
    memberships: readMemberships(sql) ?? membershipsFromGeometry(circles, places),
    shareSettings: json<ShareSetting>("share_settings"),
    ends: new Map(
      sql
        .exec<{ id: string; ends_at: number }>("SELECT id, ends_at FROM card_ends ORDER BY id")
        .toArray()
        .map((row) => [row.id, row.ends_at]),
    ),
    stacks: json<Stack>("stacks"),
    paused: pauseModeOf(getMeta(sql, "paused")),
    machines: json<Machine>("machines"),
    actors: json<Actor>("actors"),
  };
}

// ── principals (shared with diff.ts) ──────────────────────────────────────────

export interface LeafKey {
  readonly verifier: Verifier;
  readonly externalId: string;
}

/** The name of a leaf in a diff: `person:a@b.c`, `token:<client id>`, `place:<machine id>`, `repo:owner/name`. */
export const principalOf = (leaf: LeafKey) => `${leaf.verifier}:${leaf.externalId}`;

/** A v2 credential as the v3 leaf that the same proof verifies. */
export function credentialLeaf(credential: Credential): LeafKey {
  switch (credential._tag) {
    case "login":
      return { verifier: "person", externalId: credential.email.toLowerCase() };
    case "token":
      return { verifier: "token", externalId: credential.clientId };
    case "machine":
      return { verifier: "place", externalId: credential.machineId };
  }
}

/** The Access service token id of a v2 token credential. */
const tokenIdOf = (credential: Credential) => (credential._tag === "token" ? credential.tokenId : undefined);

/** Principals of v2 rules with no leaf. `diff.ts` names lost access with them. */
export const rulePrincipal = {
  domain: (domain: string) => `domain:${domain.toLowerCase()}`,
  ip: (range: string) => `ip:${range}`,
  all: (circleId: string) => `all:${circleId}`,
  conditions: (actorId: string) => `actor:${actorId}`,
  public: "public",
} as const;

/** The end of one share: the earliest of its circle, its share setting (not for a K-719 Owner share) and its card. */
export function shareEnd(state: State, resource: Resource, share: Share): number | null {
  const ownerKept = resource.provider?.ownerControl === true && share.circle.id === OWNER_CIRCLE_ID;
  const ends = [
    share.circle.endsAt,
    ownerKept ? null : (state.shareSettings.get(shareKey(resource.id, share.circle.id))?.endsAt ?? null),
    state.ends.get(resource.id) ?? null,
  ].filter((end): end is number => end !== null);
  return ends.length === 0 ? null : Math.min(...ends);
}

/**
 * v2 kinds whose shares v2 clamped to `view` (`RESOURCE_KINDS`), because v2 had no `use` or `control` actions on them.
 * Their v3 kinds (`compose-app`, `cf-app`) have such ops, so a share keeps the level of its circle or share setting.
 */
const UNCLAMPED_KINDS: ReadonlySet<string> = new Set(["site.compose", "site.worker"]);

/** The level that the import gives one v2 share: the v2 level, or for `UNCLAMPED_KINDS` the unclamped level. */
export function importLevel(state: State, resource: Resource, share: Share): Share["level"] {
  if (!UNCLAMPED_KINDS.has(resource.kind)) return share.level;
  return state.shareSettings.get(shareKey(resource.id, share.circle.id))?.level ?? share.circle.level;
}

export const roomIdOf = (circleId: string) => `circle:${circleId}`;
const setIdOf = roomIdOf;

/** Plugin capability 1 of an imported v2 card (title, status, address), so the map draws it without the `v2` copy. */
const faceOf = (resource: Resource) => ({
  name: resource.name,
  title: resource.name,
  status: resource.status === "running" ? "online" : resource.status,
  ...(resource.addresses[0] === undefined ? {} : { address: resource.addresses[0] }),
});

/** Plain JSON of a typed v2 value, for a card or layout body. */
const asJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

const isCfApp = Schema.is(CfAppData);

/**
 * The v3 kind and body of a v2 resource that is no place. `script` is the newest deployed Worker script of the resource.
 * A `site.static` stays `site.static`: its address goes to its own origin (`serveHost`), and a v3 `site` card would
 * answer from R2 `files/<card id>/` instead.
 */
function nativeCard(
  resource: Resource,
  script: string | null,
): { readonly kind: string; readonly body: Json } {
  const v2 = asJson(resource);
  const face = faceOf(resource);
  switch (resource.kind) {
    case "kitshn.admin":
      // v3 has no admin card: the top Room holds what this card gave (`planImport`). The card stays as a plain card
      // that keeps the v2 record, and an owner can delete it.
      return { kind: KITSHN2_KIND, body: { ...face, type: resource.kind, v2 } };
    case "site.compose":
      // The v2 Compose project of an app is its card id, as the v3 `compose` plugin names it (`projectOf`).
      return { kind: "compose-app", body: { ...face, project: resource.id, v2 } };
    case "site.worker": {
      // Known limit: `hostnames` stays empty, so the reconciler makes no route, DNS record or Access app, and the v2
      // objects of the Worker stay as they are. Revisit when v3 adopts the v2 `route_objects` and `dns_objects`.
      const app = { ...face, script, hostnames: [], v2 };
      // A Worker with no deploy has no script to name, so it stays a v2 card until its first v3 deploy.
      return isCfApp(app)
        ? { kind: "cf-app", body: app }
        : { kind: KITSHN2_KIND, body: { ...face, type: resource.kind, v2 } };
    }
    default:
      return { kind: KITSHN2_KIND, body: { ...face, type: resource.kind, v2 } };
  }
}

/**
 * The legacy kind of an imported kitshn 2 card that v3 serves with no plugin, such as `kitshn.admin` or `site.static`:
 * it becomes the `external:kitshn2` capability, whose config keeps the v2 kind as `type` and the v2 record.
 */
const KITSHN2_KIND = "kitshn2";

/**
 * The newest deployed Worker script of a v2 resource, from the v2 `deploys` table that the import keeps. null: the
 * resource has no Worker deploy, or the store has no `deploys` table.
 */
export function latestWorkerScript(sql: SqlStorage, resourceId: string): string | null {
  const hasDeploys =
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deploys'").toArray().length > 0;
  if (!hasDeploys) return null;
  const [row] = sql
    .exec<{ script: string }>(
      "SELECT script FROM deploys WHERE resource_id = ? AND kind = 'deploy' AND app = 'worker' AND script != '' ORDER BY expires_at DESC LIMIT 1",
      resourceId,
    )
    .toArray();
  return row?.script ?? null;
}

/** The newest Worker script of each v2 `site.worker` resource that has one. */
const readWorkerScripts = (sql: SqlStorage, state: State): ReadonlyMap<string, string> =>
  new Map(
    [...state.resources.values()].flatMap((resource) => {
      const script = resource.kind === "site.worker" ? latestWorkerScript(sql, resource.id) : null;
      return script === null ? [] : [[resource.id, script] as const];
    }),
  );

const byId = <T extends { readonly id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ── the import ────────────────────────────────────────────────────────────────

/**
 * Imports the v2 state of this Durable Object into the v3 tables, in one transaction: it renames each v2 table that a v3
 * table replaces to `v2_<name>`, runs `migrateV3`, and writes the v3 rows. A failure rolls everything back.
 */
export function importV2(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  now: number,
): MigrationReport {
  const sql = storage.sql;
  const tables = new Set(
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name),
  );
  const imported = tables.has("meta") ? getMeta(sql, IMPORTED_KEY) : null;
  if (imported !== null) return { status: "already-imported", importedAt: Number(imported) };
  const v2Version = tables.has("meta") ? getMeta(sql, V2_VERSION_KEY) : null;
  if (v2Version === null) return { status: "no-v2-state" };

  return storage.transactionSync(() => {
    const renamedTables = Object.keys(TABLES)
      .filter((name) => name !== "meta" && tables.has(name))
      .map((name) => {
        const to = `v2_${name}`;
        if (tables.has(to)) throw new Error(`cannot keep the v2 table ${name}: ${to} exists`);
        sql.exec(`ALTER TABLE "${name}" RENAME TO "${to}"`);
        return { from: name, to };
      });
    migrateV3(storage);
    const state = readV2State(sql);
    const plan = planImport(
      state,
      readRepoNames(sql),
      readAccessRows(sql),
      now,
      readPushRows(sql),
      readWorkerScripts(sql, state),
    );
    write(sql, plan);
    // SQLite keeps most graph rules; @kitshn/core keeps the rest. A graph that the kernel would refuse rolls back.
    const k105 = checkK105(buildGraph(readV3GraphInput(sql)), now);
    if (!k105.ok) throw new Error(`the imported graph fails K-105: ${k105.reason}`);
    putMeta(sql, IMPORTED_KEY, String(now));
    putMeta(sql, NATIVE_UPGRADE_KEY, String(now));
    return {
      status: "imported",
      importedAt: now,
      v2SchemaVersion: Number(v2Version),
      renamedTables,
      mapped: plan.mapped,
      unmapped: plan.unmapped,
      preserved: preservedSecrets(sql),
    } as const;
  });
}

export type UpgradeReport =
  | { readonly status: "not-imported" | "already-upgraded" | "no-v2-tables" }
  | {
      readonly status: "upgraded";
      readonly upgradedAt: number;
      /** How many rows the plan wrote. */
      readonly written: number;
      /** Card Wires of the older import that the plan no longer has. */
      readonly removedWires: ReadonlyArray<string>;
      /** Rows that a v3 change touched, so the upgrade kept them as they are, as `table/id`. */
      readonly kept: ReadonlyArray<string>;
    };

/** The `table:id` key of every row that a v3 change wrote or deleted (`changes.ts`), so the upgrade leaves it alone. */
const touchedRows = (sql: SqlStorage): ReadonlySet<string> =>
  new Set(
    sql
      .exec<{ table_name: string; id: string }>(
        `SELECT DISTINCT json_extract(entry.value, '$.table') AS table_name, json_extract(entry.value, '$.id') AS id
         FROM changes, json_each(changes.patch) AS entry`,
      )
      .toArray()
      .map((row) => rowKey({ table: row.table_name as RowTable, id: row.id })),
  );
type RowTable = Parameters<typeof rowKey>[0]["table"];

/**
 * A one-shot upgrade of a store that an older `importV2` made: it plans the import again from the v2 tables that the
 * import kept, and writes the native kinds, faces and unclamped Wires of that plan, in one transaction. A v3 edit wins:
 * a room, card, member or Wire that a v3 change touched stays as it is, and so do the card Wires of such a card.
 * Rows that the plan does not make (cards, members and Wires of the v3 era, layout, Access objects, jobs, Asks, push
 * devices, the Pause mode) stay too. A graph that fails K-105 throws and rolls back.
 * Known limit: `changes` keeps 90 days (K-1503), so an edit older than that counts as untouched. Revisit only if a
 * store that an older import made first starts this code later than that.
 */
export function upgradeImportedV2(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  now: number,
): UpgradeReport {
  const sql = storage.sql;
  const tables = new Set(
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name),
  );
  if (!tables.has("meta") || getMeta(sql, IMPORTED_KEY) === null) return { status: "not-imported" };
  if (getMeta(sql, NATIVE_UPGRADE_KEY) !== null) return { status: "already-upgraded" };
  if (!V2_PLAN_TABLES.every((table) => tables.has(table))) return { status: "no-v2-tables" };

  return storage.transactionSync(() => {
    const state = readV2State(sql);
    // Access objects, push devices and the Pause mode keep their v3 rows, so the plan reads none of them.
    const plan = planImport(state, readRepoNames(sql), [], now, [], readWorkerScripts(sql, state));
    const touched = touchedRows(sql);
    const kept: string[] = [];
    const isFree = (table: RowTable, id: string) => {
      if (!touched.has(rowKey({ table, id }))) return true;
      kept.push(`${table}/${id}`);
      return false;
    };
    let written = 0;
    for (const member of plan.members)
      if (isFree("members", member.id)) {
        putMember(sql, member);
        written++;
      }
    // An owner can have deleted a member of the plan since the import; an edge to it would name no member.
    for (const [setId, memberId] of plan.edges)
      if (
        !touched.has(rowKey({ table: "members", id: setId })) &&
        getMember(sql, setId) !== null &&
        getMember(sql, memberId) !== null
      )
        sql.exec(
          "INSERT INTO member_edges (set_id, member_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
          setId,
          memberId,
        );
    for (const room of plan.rooms)
      if (isFree("rooms", room.id)) {
        putRoom(sql, room);
        written++;
      }
    const keptCards = new Set<string>();
    for (const card of plan.cards)
      if (isFree("cards", card.id)) {
        putCard(sql, legacyStoreCard(card));
        written++;
      } else keptCards.add(card.id);
    const planned = new Set(plan.wires.map((each) => each.id));
    const isOnKeptCard = (each: Pick<Wire, "targetKind" | "targetId">) =>
      each.targetKind === "card" && keptCards.has(each.targetId);
    for (const each of plan.wires)
      if (!isOnKeptCard(each) && isFree("wires", each.id)) {
        putWire(sql, each);
        written++;
      }
    // The card Wires of the older import have the id `w:<card>:<circle>`; the plan drops those of a card that now
    // sits in the Room of that circle.
    const removedWires = sql
      .exec<{ id: string; target_id: string }>("SELECT id, target_id FROM wires WHERE target_kind = 'card'")
      .toArray()
      .filter(
        (row) =>
          state.resources.has(row.target_id) &&
          row.id.startsWith(`w:${row.target_id}:`) &&
          state.circles.has(row.id.slice(`w:${row.target_id}:`.length)) &&
          !planned.has(row.id) &&
          !keptCards.has(row.target_id) &&
          !touched.has(rowKey({ table: "wires", id: row.id })),
      )
      .map((row) => row.id);
    for (const id of removedWires) deleteWire(sql, id);
    const k105 = checkK105(buildGraph(readV3GraphInput(sql)), now);
    if (!k105.ok) throw new Error(`the upgraded graph fails K-105: ${k105.reason}`);
    putMeta(sql, NATIVE_UPGRADE_KEY, String(now));
    return { status: "upgraded", upgradedAt: now, written, removedWires, kept } as const;
  });
}

/** A row of the v2 `push_subscriptions` table: one browser of one email (K-1907). */
export interface V2PushRow {
  readonly id: number;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly email: string;
  readonly label: string;
  readonly created_at: number;
}
const readPushRows = (sql: SqlStorage) =>
  sql
    .exec<V2PushRow & Record<string, SqlStorageValue>>(
      "SELECT id, endpoint, p256dh, auth, email, label, created_at FROM push_subscriptions ORDER BY id",
    )
    .toArray();

/** K-1504: the v2 pause as the v3 Pause mode. v2 `keep-public` keeps public cards open, like v3 `pause`. */
const pauseModeOfV2 = (paused: State["paused"]): PauseMode =>
  paused === null ? "off" : paused === "keep-public" ? "pause" : "lockdown";

const readRepoNames = (sql: SqlStorage) =>
  sql
    .exec<{ name: string }>("SELECT name FROM repos ORDER BY repo_id")
    .toArray()
    .map((row) => row.name);

type AccessObjectRow = {
  key: string;
  cf_id: string;
  aud: string;
  body: string;
  error: string | null;
};
const readAccessRows = (sql: SqlStorage) =>
  sql.exec<AccessObjectRow>("SELECT key, cf_id, aud, body, error FROM access_objects ORDER BY key").toArray();

function preservedSecrets(sql: SqlStorage): Preserved[] {
  return SECRET_ROWS.map((secret) =>
    "table" in secret
      ? {
          secret: secret.table,
          rows: sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${secret.table}"`).one().n,
        }
      : {
          secret: `meta:${secret.metaPrefix}`,
          rows: sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM meta WHERE substr(key, 1, ?) = ?",
              secret.metaPrefix.length,
              secret.metaPrefix,
            )
            .one().n,
        },
  );
}

interface Plan {
  readonly members: Member[];
  readonly edges: Array<readonly [setId: string, memberId: string]>;
  readonly rooms: Room[];
  /** Place cards first, so the `place_id` foreign keys of the others hold. */
  readonly cards: LegacyCardRow[];
  readonly wires: Wire[];
  layout: Json;
  readonly cfObjects: CfObject[];
  /** The `push` devices of each person leaf (K-1907), in the `plugin_kv` form of parity.ts. */
  readonly pushDevices: Map<string, PushDevice[]>;
  readonly pauseMode: PauseMode;
  readonly mapped: Mapped[];
  readonly unmapped: Unmapped[];
}

/** The v3 rows of a v2 state. Pure, so the mapping reads as one function. */
export function planImport(
  state: State,
  repoNames: ReadonlyArray<string>,
  accessRows: ReadonlyArray<AccessObjectRow>,
  now: number,
  pushRows: ReadonlyArray<V2PushRow> = [],
  workerScripts: ReadonlyMap<string, string> = new Map(),
): Plan {
  const plan: Plan = {
    members: [],
    edges: [],
    rooms: [],
    cards: [],
    wires: [],
    layout: null,
    cfObjects: [],
    pushDevices: new Map(),
    pauseMode: pauseModeOfV2(state.paused),
    mapped: [],
    unmapped: [],
  };
  const map = (from: string, to: string) => plan.mapped.push({ from, to });
  const active = (end: number | null) => end === null || now < end;

  // Leaves: one per proof, whichever v2 actor, machine or repo names it first.
  const leafByPrincipal = new Map<string, string>();
  const addLeaf = (id: string, leaf: LeafKey, name: string, tokenId?: string): string => {
    const principal = principalOf(leaf);
    const seen = leafByPrincipal.get(principal);
    if (seen !== undefined) return seen;
    leafByPrincipal.set(principal, id);
    plan.members.push({
      id,
      kind: "leaf",
      verifier: leaf.verifier,
      externalId: leaf.externalId,
      // K-402: Access policies name a token by its id, so the reconciler reads it from the token leaf.
      body: tokenId === undefined ? { name } : { name, serviceTokenId: tokenId },
    });
    return id;
  };

  const memberOfActor = new Map<string, string>();
  for (const actor of [...state.actors.values()].sort(byId)) {
    if ((actor.conditions ?? []).length > 0) {
      plan.unmapped.push({
        rule: "actor-conditions",
        detail: `${actor.name} acts only with labels ${JSON.stringify(actor.conditions)}`,
        actorId: actor.id,
        principal: rulePrincipal.conditions(actor.id),
      });
      continue;
    }
    const [only, ...more] = actor.credentials;
    if (only === undefined) continue;
    if (more.length === 0) {
      memberOfActor.set(actor.id, addLeaf(actor.id, credentialLeaf(only), actor.name, tokenIdOf(only)));
    } else {
      plan.members.push({ id: actor.id, kind: "set", body: { name: actor.name } });
      for (const credential of actor.credentials)
        plan.edges.push([
          actor.id,
          addLeaf(
            `${actor.id}/${credentialKey(credential)}`,
            credentialLeaf(credential),
            actor.name,
            tokenIdOf(credential),
          ),
        ]);
      memberOfActor.set(actor.id, actor.id);
    }
    map(`actors/${actor.id}`, `members/${memberOfActor.get(actor.id)}`);
  }
  const machines = [...state.machines.values()].sort(byId);
  for (const machine of machines)
    map(
      `machines/${machine.id}`,
      `members/${addLeaf(machineActorId(machine.id), { verifier: "place", externalId: machine.id }, machine.name)}`,
    );
  // GitHub names ignore case, so a repo leaf holds the lower-case name; the OIDC verifier must compare it that way.
  const repos = new Map(
    [
      ...repoNames,
      ...[...state.resources.values()]
        .filter((resource) => resource.kind === "repo")
        .map((resource) => resource.name),
    ].map((name) => [name.toLowerCase(), name]),
  );
  for (const [repo, name] of repos)
    map(`repos/${name}`, `members/${addLeaf(`repo:${repo}`, { verifier: "repo", externalId: repo }, name)}`);

  // Circles: a top-level Room each, and a Member set with a Wire on the Room for "any" circles.
  const circles = [...state.circles.values()].sort(byId);
  const setOf = new Map<string, string>();
  for (const circle of circles) {
    const roomId = roomIdOf(circle.id);
    const isPublic = isPublicCircle(circle) && circle.match === "any";
    plan.rooms.push({ id: roomId, parentRoomId: null, name: circle.name });
    if (isPublic && circle.endsAt === null) plan.wires.push(everyoneWire("room", roomId));
    map(`circles/${circle.id}`, `rooms/${roomId}`);
    if (circle.approvesWithoutPasskey === true)
      plan.unmapped.push({
        rule: "approves-without-passkey",
        detail: `${circle.name} approves without a passkey`,
        circleId: circle.id,
      });
    if (circle.match === "all") {
      plan.unmapped.push({
        rule: "all-must-match",
        detail: `${circle.name} needs all of its ${circle.members.length} members to match`,
        circleId: circle.id,
        principal: rulePrincipal.all(circle.id),
      });
      continue;
    }
    const memberIds = new Set<string>();
    for (const member of circle.members) {
      switch (member._tag) {
        case "everyone":
          break;
        case "domain":
          plan.unmapped.push({
            rule: "domain",
            detail: `${circle.name} holds everyone at @${member.domain}`,
            circleId: circle.id,
            principal: rulePrincipal.domain(member.domain),
          });
          break;
        case "ip":
          plan.unmapped.push({
            rule: "ip",
            detail: `${circle.name} holds the network ${member.range}`,
            circleId: circle.id,
            principal: rulePrincipal.ip(member.range),
          });
          break;
        case "actor": {
          const memberId = memberOfActor.get(member.actorId);
          if (memberId === undefined) break;
          memberIds.add(memberId);
          const rights = Object.entries(member.rights ?? {}).filter(([, mode]) => mode !== undefined);
          if (rights.length > 0)
            plan.unmapped.push({
              rule: "chip-rights",
              detail: `${member.actorId} in ${circle.name}: ${rights.map(([effect, mode]) => `${effect}=${mode?.mode}`).join(", ")}`,
              circleId: circle.id,
              actorId: member.actorId,
            });
          break;
        }
      }
    }
    if (memberIds.size === 0) continue;
    const setId = setIdOf(circle.id);
    plan.members.push({ id: setId, kind: "set", body: { name: circle.name } });
    for (const memberId of memberIds) plan.edges.push([setId, memberId]);
    setOf.set(circle.id, setId);
    if (active(circle.endsAt))
      plan.wires.push(
        wire(`w:room:${circle.id}`, "room", roomId, setId, circle.level, circle, circle.endsAt),
      );
  }

  // Cards: place cards first, then the others, each in the Room of one circle that holds it exactly.
  const resources = [...state.resources.values()].sort(byId);
  const places = new Map<string, LegacyCardRow>();
  const placeIds = new Set([
    ...machines.map((machine) => machine.id),
    ...resources.filter((resource) => resource.kind === "machine").map((resource) => resource.id),
  ]);
  for (const id of [...placeIds].sort()) {
    const machine = state.machines.get(id);
    const resource = state.resources.get(id);
    if (resource !== undefined && resource.kind !== "machine")
      throw new Error(`machine ${id} shares its id with a ${resource.kind} card`);
    const name = resource?.name ?? machine?.name ?? id;
    places.set(id, {
      id,
      kind: "place",
      placeId: null,
      roomId: PRIVATE_ROOM_ID,
      body: {
        name,
        title: name,
        ...(resource === undefined ? {} : { ...faceOf(resource), v2: asJson(resource) }),
        ...(machine === undefined ? {} : { machine: asJson(machine) }),
      },
    });
  }

  const others: LegacyCardRow[] = [];
  for (const resource of resources) {
    const shares = sharesOf(state, resource).map((share) => ({
      ...share,
      level: importLevel(state, resource, share),
    }));
    const home = homeCircle(state, resource, shares, now);
    let isPublic = false;
    const ownerControl = resource.provider?.ownerControl === true;
    if (ownerControl)
      plan.unmapped.push({
        rule: "owner-control",
        detail: `${resource.name}: the Owner set holds it at its top level by a static Wire`,
        cardId: resource.id,
      });
    for (const share of shares) {
      const { circle } = share;
      const end = shareEnd(state, resource, share);
      if (!active(end) || circle.match === "all") continue;
      const isHome = home?.id === circle.id;
      const setId = setOf.get(circle.id);
      // `control` on the v2 admin card made an owner. In v3 that is `control` on the top Room: in full for the Owner
      // circle, so K-105 holds, and for every op but no site (`ops: ["*"]`) for the other circles. A share below
      // `control` gave no owner right, so it stays a Wire on the card.
      if (resource.kind === "kitshn.admin" && setId !== undefined && share.level === "control")
        plan.wires.push({
          ...wire(
            `w:room:${KITSHN_ROOM_ID}:${circle.id}`,
            "room",
            KITSHN_ROOM_ID,
            setId,
            "control",
            circle,
            end,
          ),
          ops: circle.id === OWNER_CIRCLE_ID ? null : [EVERY_OP],
        });
      if (!isHome && setId !== undefined)
        plan.wires.push(
          wire(`w:${resource.id}:${circle.id}`, "card", resource.id, setId, share.level, circle, end),
        );
      if (!isPublicCircle(circle)) continue;
      if (end === null) isPublic ||= !isHome;
      else
        plan.unmapped.push({
          rule: "timed-public",
          detail: `${resource.name} is public in ${circle.name} until ${new Date(end).toISOString()}`,
          circleId: circle.id,
          cardId: resource.id,
          principal: rulePrincipal.public,
        });
    }
    const roomId = home === null ? PRIVATE_ROOM_ID : roomIdOf(home.id);
    if (isPublic) plan.wires.push(everyoneWire("card", resource.id));
    const place = places.get(resource.id);
    if (place !== undefined) {
      places.set(resource.id, { ...place, roomId });
    } else {
      const placeId = resource.machine !== null && places.has(resource.machine) ? resource.machine : null;
      others.push({
        id: resource.id,
        ...nativeCard(resource, workerScripts.get(resource.id) ?? null),
        placeId,
        roomId,
      });
    }
    map(`resources/${resource.id}`, `cards/${resource.id}`);
  }
  for (const id of places.keys()) if (!state.resources.has(id)) map(`machines/${id}`, `cards/${id}`);
  plan.cards.push(...places.values(), ...others);

  if (state.paused !== null) map(`meta/paused`, `meta/${PAUSE_MODE_KEY}`);

  // K-1907: each browser of a person stays subscribed, under the person leaf of the same email. Newest first, so the
  // cap keeps the newest devices.
  const personLeaves = new Map(
    plan.members.flatMap((member) =>
      member.kind === "leaf" && member.verifier === "person" ? [[member.externalId, member.id] as const] : [],
    ),
  );
  for (const row of [...pushRows].sort((a, b) => b.created_at - a.created_at || b.id - a.id)) {
    const drop = (reason: string) =>
      plan.unmapped.push({ rule: "push-subscription", detail: `push device ${row.id}: ${reason}` });
    const memberId = personLeaves.get(row.email.toLowerCase());
    if (memberId === undefined) {
      drop(`no person member holds ${row.email}`);
      continue;
    }
    const devices = plan.pushDevices.get(memberId) ?? [];
    if (devices.length >= PUSH_DEVICES_MAX) {
      drop(`${row.email} has more than ${PUSH_DEVICES_MAX} devices`);
      continue;
    }
    const device = Schema.decodeUnknownOption(PushDevice)({
      id: `v2-${row.id}`,
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
      label: row.label === "" ? null : row.label,
      createdAt: row.created_at,
    });
    if (Option.isNone(device)) {
      drop("its keys are not base64url");
      continue;
    }
    plan.pushDevices.set(memberId, [...devices, device.value]);
    map(`push_subscriptions/${row.id}`, `plugin_kv/push/${memberId}`);
  }

  plan.layout = asJson({
    cards: Object.fromEntries(state.places),
    rooms: Object.fromEntries(
      circles.map((circle) => [
        roomIdOf(circle.id),
        { x: circle.x, y: circle.y, r: circle.r, color: circle.color },
      ]),
    ),
    stacks: [...state.stacks.values()].sort(byId),
  });

  // Access: adopt each object that exists in Cloudflare, with its id and audience tag. Desired equals applied, so the
  // reconciler (WP2.2) changes nothing until the kernel compiles the v3 audience.
  for (const row of accessRows) {
    if (row.cf_id === "") continue;
    const applied: Json = {
      id: row.cf_id,
      aud: row.aud,
      body: row.body === "" ? null : (JSON.parse(row.body) as Json),
    };
    plan.cfObjects.push({
      kind: ACCESS_KIND,
      key: row.key,
      desired: applied,
      applied,
      error: row.error,
      retryAt: null,
    });
    map(`access_objects/${row.key}`, `cf_objects/${ACCESS_KIND}/${row.key}`);
  }
  return plan;
}

/** A v2 public share: the full-level `view` Wire of `everyone`, with the id that schema 4 gives such a Wire. */
const everyoneWire = (targetKind: "room" | "card", targetId: string): Wire => ({
  id: `everyone:${targetKind}:${targetId}`,
  targetKind,
  targetId,
  who: EVERYONE_MEMBER_ID,
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
});

function wire(
  id: string,
  targetKind: "room" | "card",
  targetId: string,
  who: string,
  level: Level,
  circle: Circle,
  endsAt: number | null,
): Wire {
  return {
    id,
    targetKind,
    targetId,
    who,
    level,
    ops: null,
    needsPasskey: circle.needsPasskey,
    asks: null,
    endsAt,
  };
}

/**
 * The circle whose Room a card moves into: one that holds the card (by membership or position), at its own level, with no
 * share or card end, so the Room's Wire says exactly what the share said. The innermost one wins; null means Private.
 */
function homeCircle(
  state: State,
  resource: Resource,
  shares: ReadonlyArray<Share>,
  now: number,
): Circle | null {
  if (state.ends.has(resource.id)) return null;
  const held = new Set(circlesHolding(state, resource.id).map((circle) => circle.id));
  const candidates = shares
    .filter(
      ({ circle, level }) =>
        held.has(circle.id) &&
        level === circle.level &&
        (circle.endsAt === null || now < circle.endsAt) &&
        (state.shareSettings.get(shareKey(resource.id, circle.id))?.endsAt ?? null) === null &&
        // The Owner share of K-719 holds a card by rule, not by membership or position.
        !(resource.provider?.ownerControl === true && circle.id === OWNER_CIRCLE_ID),
    )
    .map((share) => share.circle)
    .sort((a, b) => a.r - b.r || (a.id < b.id ? -1 : 1));
  return candidates[0] ?? null;
}

function write(sql: SqlStorage, plan: Plan) {
  for (const member of plan.members) putMember(sql, member);
  for (const [setId, memberId] of plan.edges) addMemberEdge(sql, setId, memberId);
  for (const room of plan.rooms) putRoom(sql, room);
  for (const card of plan.cards) putCard(sql, legacyStoreCard(card));
  for (const each of plan.wires) putWire(sql, each);
  putLayout(sql, LAYOUT_SCOPE, plan.layout);
  for (const object of plan.cfObjects) putCfObject(sql, object);
  for (const [memberId, devices] of plan.pushDevices) writeDevices(sql, memberId, devices);
  if (plan.pauseMode !== "off") putMeta(sql, PAUSE_MODE_KEY, plan.pauseMode);
}
