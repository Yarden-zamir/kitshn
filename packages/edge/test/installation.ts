import { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, PLACE_EDGE_ID, type JsonObject } from "@kitshn/core";
import {
  callerLeaves,
  cardTarget,
  evaluateRule,
  leavesOf,
  roomTarget,
  type MemberId,
  type WireRequirement,
} from "@kitshn/core/client";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { KV_FATES, META_FATES, type KvKind, type MetaKey } from "../src/v3/db/moves.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { combinedRequirements, loadGraph, reviewGraph } from "../src/v3/kernel/graph.ts";
import { seal, storeKey } from "../src/v3/plugins/stores.ts";
import { COPIED_AT, RECOVERY_KEY } from "./copy.ts";

/** An installation that holds every table, every kind of entry and every sort of Member, for the tests of a copy. */

/** Stands in each entry that a copy may never hold. */
export const LEAK = "must-not-leave";
/** Stands in each id that means something only in its Cloudflare account. */
export const OLD = "of-the-old-account";
export const SECRET = "s3cret-of-the-shop";

const DAY = 24 * 60 * 60 * 1000;
const NOW = COPIED_AT;
const text = (value: unknown) =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).buffer as ArrayBuffer;
const hash = (digit: string) => digit.repeat(64);

const wire = (id: string, fields: Partial<store.Wire>): store.Wire => ({
  id,
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

/** Rows of what people decided: Rooms, cards, Members, Wires and all that hangs on them. */
async function decisions(sql: SqlStorage) {
  store.putRoom(sql, { id: "team", name: "Team", parentRoomId: null });
  store.putRoom(sql, { id: "tools", name: "Tools", parentRoomId: "team" });
  const machine = (id: string) => ({
    place: {
      kind: "machine",
      ingress: "tunnel",
      machine: {
        joinedBy: "ana",
        joinedPasskey: true,
        clientId: `client-${id}-${OLD}`,
        serviceTokenId: `token-${id}-${OLD}`,
        tunnelId: `tunnel-${id}-${OLD}`,
        key: { kind: "public", publicKey: "pk", fingerprint: "fp", since: 1 },
      },
    },
  });
  store.putCard(sql, card("box", { roomId: "team", capabilities: machine("box") }));
  store.putCard(sql, card("nas", { roomId: "tools", capabilities: machine("nas") }));
  const shop = card("shop", {
    roomId: "team",
    placeId: "box",
    name: "Shop",
    notes: "Ask Ana first",
    capabilities: {
      workload: { driver: "compose", hostnames: ["shop.example.com"], deploy: { activeRelease: "v1" } },
      actions: {
        nightly: {
          title: "Nightly",
          level: "control",
          run: ["nightly.sh"],
          schedule: "0 3 * * *",
          grantedBy: "ana",
        },
        hook: {
          title: "Hook",
          level: "control",
          run: ["hook.sh"],
          trigger: "webhook",
          grantedBy: "ana",
          webhookNonce: LEAK,
        },
      },
    } as Record<string, JsonObject>,
    links: [{ relation: "uses", toCardId: "vault", config: {} }],
  });
  store.putCard(sql, card("vault", { roomId: "team", capabilities: { values_meta: {} } }));
  store.putCard(sql, { ...shop, tags: ["archived"] });
  store.putCard(
    sql,
    card("page", {
      roomId: "team",
      placeId: PLACE_EDGE_ID,
      capabilities: { workload: { driver: "site", hostname: "page.example.com" } },
    }),
  );
  store.putCard(
    sql,
    card("site", {
      roomId: "tools",
      placeId: "nas",
      capabilities: { workload: { driver: "site", hostname: "site.example.com" } },
    }),
  );
  store.putCard(
    sql,
    card("api", {
      roomId: "tools",
      placeId: PLACE_EDGE_ID,
      capabilities: { workload: { driver: "cf-worker", script: "api", deploy: { activeRelease: OLD } } },
    }),
  );
  store.putCard(sql, card("zone-card", { capabilities: { zone: {} } }));
  sql.exec(
    "INSERT INTO card_icons VALUES ('image:1','shop',1,'image/png',?)",
    new Uint8Array([1, 2, 255]).buffer,
  );

  const leaf = (id: string, verifier: string, externalId: string, body: store.Json = { name: id }) =>
    store.putMember(sql, { id, kind: "leaf", verifier, externalId, body });
  leaf("ana", "person", "ana@example.com");
  leaf("bob", "person", "bob@example.com");
  leaf("eve", "person", "eve@example.com");
  leaf("guest", "person", "guest@example.com", { name: "guest", guest: true });
  leaf("phone", "token", `phone-${OLD}`, {
    name: "phone",
    device: true,
    serviceTokenId: `token-phone-${OLD}`,
  });
  leaf("ci", "repo", "example/shop", { name: "ci", repoId: "7" });
  leaf("box-leaf", "place", "box");
  leaf("nas-leaf", "place", "nas");
  leaf("agent", "place", "box/t3:thread-1", { name: "agent", parentPlaceId: "box" });
  leaf("app-connection", "oauth", LEAK);
  leaf("ci-token", "proxy_token", `vault:${LEAK}`);
  store.putMember(sql, { id: "friends", kind: "set", body: { name: "Friends" } });
  store.putMember(sql, { id: "agents", kind: "set", body: { name: "Agents" } });
  store.putMember(sql, { id: "bobs", kind: "identity", body: { name: "Bob" } });
  for (const [set, member] of [
    ["friends", "bob"],
    ["friends", "eve"],
    ["agents", "agent"],
    ["bobs", "bob"],
  ] as const)
    store.addMemberEdge(sql, set, member);

  for (const each of [
    wire("w-owner", {}),
    wire("w-friends", { who: "friends", targetId: "team", level: "view" }),
    wire("w-bob", { who: "bob", targetKind: "card", targetId: "shop", level: "control", needsPasskey: true }),
    wire("w-agents", { who: "agents", targetId: "team", level: "control", asks: "ana" }),
    wire("w-agent-read", {
      who: "agent",
      targetKind: "card",
      targetId: "vault",
      ops: ["secrets.read.TOKEN"],
    }),
    wire("w-ci", { who: "ci", targetKind: "card", targetId: "shop", ops: ["compose.deploy"] }),
    wire("w-phone", { who: "phone", targetKind: "card", targetId: "box", level: "use" }),
    wire("w-nas", { who: "nas-leaf", targetKind: "card", targetId: "vault", level: "view" }),
    wire("w-guest", { who: "guest", targetKind: "card", targetId: "page", level: "view", endsAt: NOW + DAY }),
    wire("w-public", { who: EVERYONE_MEMBER_ID, targetKind: "card", targetId: "page", level: "view" }),
    wire("w-connection", {
      who: "app-connection",
      targetKind: "card",
      targetId: "shop",
      level: "view",
      ops: ["card.read"],
    }),
    wire("w-token", {
      who: "ci-token",
      targetKind: "card",
      targetId: "vault",
      level: "use",
      ops: ["proxy.call"],
      endsAt: NOW + DAY,
    }),
  ])
    store.putWire(sql, each);

  sql.exec("UPDATE card_capabilities SET granted_by = 'ana' WHERE card_id = 'shop'");
  const key = await storeKey(RECOVERY_KEY);
  store.putValue(sql, {
    cardId: "vault",
    key: "TOKEN",
    value: await seal(key, "vault", "TOKEN", SECRET),
    encrypted: true,
  });
  store.putValue(sql, { cardId: "vault", key: "PORT", value: "8080", encrypted: false });
  store.putLayout(sql, "map", { zoom: 2 });
  sql.exec("INSERT INTO gateway_routes VALUES ('nas','shop','box','[]',1)");
  for (const [id, owner] of [
    ["on-push", "ana"],
    ["of-connection", "app-connection"],
  ] as const)
    sql.exec(
      `INSERT INTO event_subscriptions (id, owner, event_type, subject_kind, subject_id, spec, created_at, updated_at)
       VALUES (?, ?, 'github.pushed', 'card', 'shop', '{}', 1, 1)`,
      id,
      owner,
    );
  for (const [revision, cardId, state, current, place] of [
    ["r-page", "page", "confirmed", 1, PLACE_EDGE_ID],
    ["r-site", "site", "routing", 1, "nas"],
    [LEAK, "site", "staging", 0, "nas"],
  ] as const)
    sql.exec(
      `INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, current, plan)
       VALUES (?, ?, 'ana', ?, '{}', ?, ?, ?)`,
      revision,
      cardId,
      revision,
      state,
      current,
      JSON.stringify(
        place === PLACE_EDGE_ID
          ? { placeId: place }
          : {
              placeId: place,
              tunnelId: `tunnel-nas-${OLD}`,
              retire: { kind: "cf-worker", accountId: `account-${OLD}`, script: "site" },
            },
      ),
    );
  sql.exec("INSERT INTO site_heads VALUES ('page','r-page'), ('site','r-site')");
  sql.exec(
    "INSERT INTO site_file_publications VALUES ('page', 3, ?, 'site-files/page/a', 'files/page/a.txt')",
    LEAK,
  );
}

/** Rows that end by themselves, that kitshn makes again, or that open something. */
function theRest(sql: SqlStorage) {
  sql.exec(
    "INSERT INTO cf_objects VALUES ('dns', 'shop.example.com', NULL, ?, NULL, NULL)",
    JSON.stringify({ id: `dns-${OLD}` }),
  );
  sql.exec(
    "INSERT INTO capability_sync (card_id, capability, desired_version, applied_version, error) VALUES ('shop', 'workload', 1, 1, ?)",
    LEAK,
  );
  sql.exec(
    "INSERT INTO action_schedules (card_id, action_name, schedule, next_run_at, last_error) VALUES ('shop', 'nightly', '0 3 * * *', 5, ?)",
    LEAK,
  );
  sql.exec("INSERT INTO value_expiry_state VALUES ('vault', ?, 'expired')", LEAK);
  sql.exec(
    "INSERT INTO public_pages (host, card, id, until_ms, state) VALUES (?, 'page', 'id', 1, 'live')",
    LEAK,
  );
  sql.exec("INSERT INTO blobs VALUES (?, 'image/png', ?)", LEAK, new Uint8Array([1]).buffer);
  sql.exec("INSERT INTO changes (at, member, summary, patch) VALUES (1, 'ana', ?, '[]')", LEAK);
  sql.exec(
    "INSERT INTO jobs (id, kind, caller, state, summary, created_at) VALUES ('job', 'deploy', 'ana', 'running', ?, 1)",
    LEAK,
  );
  sql.exec("INSERT INTO job_causes VALUES ('job', ?, 0)", LEAK);
  sql.exec("INSERT INTO commit_checks VALUES ('delivery', json_object('name', ?), NULL)", LEAK);
  sql.exec("INSERT INTO asks VALUES ('ask', 'agent', 'op', ?, '{}', 'h', 'ana', 'pending', 1, 2)", LEAK);
  sql.exec(
    "INSERT INTO run_restarts(request,run,restart) VALUES ('ask', json_object('repo', ?), '{}')",
    LEAK,
  );
  sql.exec(
    "INSERT INTO deploy_starts(card_id,job,op,caller,plan,state,upload,at) VALUES ('shop','job','op','ana','p','staging',?,1)",
    LEAK,
  );
  sql.exec("INSERT INTO passes VALUES (?, 'job', 'box', 'ana', 'op', 't', '{}', 'h', '{}', 2, NULL)", LEAK);
  sql.exec("INSERT INTO secrets VALUES ('ssh-ca', ?), ('passkey-cli:x', ?)", LEAK, LEAK);
  sql.exec("INSERT INTO offline_drops VALUES ('drop', 'box', ?, 1, 'sha', 'ana', 'ready', 1, 2)", LEAK);
  sql.exec("INSERT INTO site_drops VALUES ('ana', ?, 'page', 'team', '', '', '', NULL, NULL, 1)", LEAK);
  sql.exec(
    `INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, next_at, created_at, updated_at)
     VALUES ('delivery', 'on-push', 'github', ?, '{}', 'pending', 1, 1, 1)`,
    LEAK,
  );
  sql.exec("INSERT INTO command_receipts VALUES (?, 'id', 'op', 'b', 1, 'committed', NULL)", LEAK);
  sql.exec("INSERT INTO client_connections VALUES (?, 'mcp', 'ana', 2, 'approved', '{}')", LEAK);
  sql.exec(
    `INSERT INTO oauth_clients (client_id, kind, client_name, redirect_uris, token_endpoint_auth_method, allows_refresh, metadata, created_at, last_used_at)
     VALUES ('client', 'dcr', ?, '["https://app.example/cb"]', 'none', 1, '{}', 1, 1)`,
    LEAK,
  );
  const issuer = "'https://home.example','https://home.example/oauth/mcp'";
  sql.exec(
    `INSERT INTO oauth_connections (id, client_id, client_name, redirect_host, issuer, resource, scope, allows_refresh, card_ids, member_id, granted_by, state, created_at, expires_at)
     VALUES ('connection', 'client', ?, 'app.example', ${issuer}, 'mcp:read', 1, '["shop"]', 'app-connection', 'ana', 'connected', 1, 2)`,
    LEAK,
  );
  sql.exec(
    `INSERT INTO oauth_tokens (token_hash, connection_id, kind, family_id, generation, issuer, resource, issued_at, expires_at)
     VALUES (?, 'connection', 'access', ?, 1, ${issuer}, 1, 2)`,
    hash("b"),
    LEAK,
  );
  sql.exec(
    `INSERT INTO oauth_auth_requests (id, client_id, redirect_uri, redirect_host, state_param, browser_hash, issuer, resource, scope, allows_refresh, code_challenge, code_challenge_method, initiator_id, status, created_at, expires_at)
     VALUES ('request', 'client', 'https://app.example/cb', 'app.example', ?, ?, ${issuer}, 'mcp:read', 1, 'c', 'S256', 'ana', 'proposed', 1, 2)`,
    LEAK,
    hash("a"),
  );
}

/** Combined requirements, and the private tables of identity. */
function identity(storage: DurableObjectStorage) {
  const { sql } = storage;
  migrateV3(storage, "activate-identity");
  const combined = (id: string, who: string, requirements: readonly WireRequirement[]) => ({
    id,
    who: who as MemberId,
    targetKind: "card" as const,
    targetId: "shop" as never,
    level: "control" as const,
    ops: null,
    endsAt: null,
    requirements,
  });
  const approval = (memberId: string, self = true) =>
    ({ kind: "approval", memberId: memberId as MemberId, self }) as const;
  changeIdentity(
    storage,
    {
      revision: identitySnapshot(sql).revision,
      wires: [
        combined("w-both", "eve", [
          approval("ana", false),
          { kind: "verification", methods: ["access-passkey"], maxAgeMs: 60_000 },
        ]),
        combined("w-asks-connection", "eve", [approval("app-connection")]),
      ],
      trust: { defaultAgeMs: 120_000, providers: [] },
    },
    { extendedWrites: true, supported: () => true, authorize: () => true },
  );
  sql.exec(
    "INSERT INTO auth_sessions VALUES (?, 'hash', 'digest', 'ana', 'email', 'server', 1, 2, NULL, 1, 'Chrome on a Mac')",
    LEAK,
  );
  sql.exec("INSERT INTO auth_signouts VALUES (?, 2)", LEAK);
  sql.exec("INSERT INTO verification_keys VALUES (?, 'ana', 'server', 'native', 'material', 0, 0)", LEAK);
  sql.exec(
    "INSERT INTO verification_challenges VALUES (?, 'session', 'attempt', 'scope', 1, 2, 'action')",
    LEAK,
  );
  sql.exec(
    "INSERT INTO verification_proofs VALUES (?, 'session', 'attempt', 'scope', 'native', NULL, NULL, 1, 2, 0, NULL)",
    LEAK,
  );
  sql.exec(
    "INSERT INTO signed_check_receipts VALUES ('issuer', ?, 'id', 'ci', 'revision', 'binding', 1, 2)",
    LEAK,
  );
  sql.exec(
    "INSERT INTO request_parents VALUES (?1, 'ana', json_object('id', ?1, 'origin', json_object('caller', 'ana'), 'expiresAt', 2), NULL, 2, NULL, NULL)",
    LEAK,
  );
  sql.exec("INSERT INTO request_rows VALUES (?, 'row', '{}', 'nonce')", LEAK);
  sql.exec("INSERT INTO request_answers VALUES (?, 'row', 'ana', '{}')", LEAK);
  sql.exec("INSERT INTO request_receipts VALUES (?, 'committed')", LEAK);
  sql.exec("INSERT INTO request_operation_refs VALUES (?, '{}')", LEAK);
  sql.exec("INSERT INTO request_prompts VALUES (?, 'row', 'ana', 'nonce', '{}', NULL)", LEAK);
  sql.exec("INSERT INTO request_audiences VALUES ('ana', ?)", LEAK);
  sql.exec("INSERT INTO past_requests VALUES (?1, ?1, 2, 1, json_object('text', ?1))", LEAK);
  sql.exec("INSERT INTO request_history VALUES (?1, 2, ?1, 0)", LEAK);
  sql.exec("INSERT INTO sharing_receipts VALUES ('ana', ?, 'b', NULL, NULL, NULL, 2)", LEAK);
}

/** The entries of `meta` and `plugin_kv` that need a real value. Every other one gets a mark that says its fate. */
const META: Partial<Record<keyof typeof META_FATES, readonly [MetaKey, string]>> = {
  "notify_mutes:*": ["notify_mutes:ana", '{"job":null}'],
  "daemon-installation:*": ["daemon-installation:box", "installation-of-box"],
  "machine-policy:*": ["machine-policy:box", "7000000"],
  pause_mode: ["pause_mode", "off"],
  signed_out_at: ["signed_out_at", "1766000000000"],
  publishing_zones: ["publishing_zones", JSON.stringify([{ name: "example.org", id: `zone-${OLD}` }])],
};
const KV: Partial<Record<KvKind, readonly [string, unknown]>> = {
  "deploy-place": ["shop", "box"],
  "missing-app": ["shop", "nas"],
  "daemon-exposures": ["box/compose", "[]"],
  "deleted-sites": ["old-page", { deletedAt: NOW, hadLive: false }],
  // Site moved to its machine: Cloudflare still keeps what it had.
  "moved-sites": ["site", { until: 4102444800000, shows: null }],
  "join-retired": [`tunnel-lost-${OLD}`, { attempts: 0, retryAt: 1, kind: "tunnel" }],
  "join-orphan": [`token-lost-${OLD}`, { attempts: 0, retryAt: 1 }],
  "carried-ingress": [`tunnel-box-${OLD}`, { from: [`tunnel-before-${OLD}`], rules: [] }],
};

export async function fillInstallation(storage: DurableObjectStorage, withIdentity: boolean): Promise<void> {
  const { sql } = storage;
  migrateV3(storage);
  await decisions(sql);
  theRest(sql);
  if (withIdentity) identity(storage);
  // kitshn made these itself, and the schema and the caches read them.
  const own = [
    "v3_schema_version",
    "v3_additions",
    "graph_revision",
    "policy_epoch",
    "history_retention_due",
  ];
  for (const [name, fate] of Object.entries(META_FATES)) {
    if (own.includes(name)) continue;
    const mark = fate === "account" ? OLD : fate === "moves" ? `kept-${name}` : LEAK;
    const [key, value] = META[name as keyof typeof META_FATES] ?? [name.replace("*", "box"), mark];
    store.putMeta(sql, key as MetaKey, value);
  }
  for (const [kind, fate] of Object.entries(KV_FATES)) {
    const mark = fate === "account" ? OLD : fate === "moves" ? `kept-${kind}` : LEAK;
    const [scope, value] = KV[kind as KvKind] ?? ["shop", mark];
    store.putPluginKv(sql, kind as KvKind, scope, text(value));
  }
  const empty = tablesOf(sql).filter(
    (name) => sql.exec(`SELECT 1 FROM "${name}" LIMIT 1`).toArray().length === 0,
  );
  if (empty.length > 0) throw new Error(`The installation of the tests holds no row of ${empty.join(", ")}.`);
}

/** Every table that this database has, from the database itself. */
export const tablesOf = (sql: SqlStorage): string[] =>
  sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
    )
    .toArray()
    .map(({ name }) => name);

const OPS = [null, "secrets.read.TOKEN", "compose.deploy", "card.read", "proxy.call"];
/**
 * What everybody may do: for each person, agent, machine, repository, token and set, on each card and Room, at each
 * level, with and without a passkey, outright or after whose approval.
 */
export function rights(sql: SqlStorage, now = NOW): Record<string, string> {
  const ordinary = loadGraph(sql);
  // The Wires with combined requirements give nothing before identity is on. Here they count, with their requirements.
  const graph = reviewGraph(ordinary);
  const found: Record<string, string> = {};
  const targets = [...[...graph.rooms.keys()].map(roomTarget), ...[...graph.cards.keys()].map(cardTarget)];
  for (const member of graph.members.values()) {
    if (member.kind === "leaf" && ["oauth", "proxy_token"].includes(member.verifier)) continue;
    found[`leaves of ${member.id}`] = [...leavesOf(graph, member.id)].sort().join();
    if (member.kind !== "leaf") continue;
    found[`acts as ${member.id}`] = [...callerLeaves(graph, member.id)].sort().join();
    for (const target of targets)
      for (const level of ["view", "use", "control"] as const)
        for (const op of OPS)
          for (const passkey of [false, true]) {
            const verdict = evaluateRule(
              graph,
              { caller: member.id, passkey, requirements: [{ ...target, level, op }] },
              now,
            );
            if (verdict.verdict === "refuse") continue;
            found[
              `${member.id} ${level} ${op ?? "everything"} on ${target.targetId}${passkey ? " with a passkey" : ""}`
            ] =
              verdict.verdict === "run"
                ? "run"
                : `ask ${verdict.pending
                    .flatMap(({ approvers }) => approvers)
                    .sort()
                    .join()}`;
          }
  }
  for (const id of graph.wires.keys()) {
    const requirements = combinedRequirements(ordinary, id);
    // A Wire that only an app connection could approve gives nothing.
    if (requirements?.some((each) => each.kind === "approval" && each.memberId === "app-connection"))
      continue;
    if (requirements) found[`requirements of ${id}`] = JSON.stringify(requirements);
  }
  return found;
}
