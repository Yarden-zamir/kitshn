import { KITSHN_ROOM_ID, buildGraph, checkK105, validateGraph } from "@kitshn/core/client";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Machine } from "@kitshn/core/machine";
import {
  ADMIN_RESOURCE_ID,
  type Actor,
  type Circle,
  EVERYONE_CIRCLE_ID,
  OWNER_CIRCLE_ID,
  type Resource,
  actorIdOf,
  machineActorId,
  membershipsFromGeometry,
} from "../src/v3/migrate/v2/model.ts";
import { seed } from "../src/v3/migrate/v2/seed.ts";
import { serviceTokenIds } from "../src/v3/kernel/cloudflare.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import {
  addChange,
  deleteWire,
  getCard,
  getCfObject,
  getMeta,
  getPluginKv,
  getWire,
  putCard,
  putWire,
  stateRows,
  wiresOn,
} from "../src/v3/db/store.ts";
import { type AllowedDiff, verifyImport } from "../src/v3/migrate/diff.ts";
import { readV3GraphInput } from "../src/v3/migrate/graph.ts";
import {
  ACCESS_KIND,
  type MigrationReport,
  NATIVE_UPGRADE_KEY,
  importV2,
  roomIdOf,
  upgradeImportedV2,
} from "../src/v3/migrate/import.ts";
import { migrate } from "../src/v3/migrate/v2/migrations.ts";
import type { V3Migrate } from "./v3-migrate-worker.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";

/** WP1.4: the in-place import of a v2 Durable Object, in a real SQLite Durable Object. */

const NOW = Date.UTC(2026, 11, 1);
const MINUTE = 60 * 1000;
const namespace = (env as unknown as { V3_MIGRATE: DurableObjectNamespace<V3Migrate> }).V3_MIGRATE;
const withDb = <R>(body: (storage: DurableObjectStorage) => R) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => body(state.storage));

const OWNER = "owner@example.com";
const FRIEND = "friend@example.com";
const VAPID = JSON.stringify({ kty: "EC", crv: "P-256", d: "secret" });

const machine: Machine = {
  id: "m1",
  name: "box",
  labels: [],
  order: 0,
  serviceTokenId: "st-m1",
  clientId: "cid-m1",
  tunnelId: "tun-m1",
};
const ownerActor: Actor = {
  id: actorIdOf({ _tag: "login", email: OWNER }),
  name: OWNER,
  credentials: [
    { _tag: "login", email: OWNER },
    { _tag: "token", tokenId: "tok-phone", clientId: "client-phone", name: "phone" },
  ],
};
const friend: Actor = {
  id: actorIdOf({ _tag: "login", email: FRIEND }),
  name: FRIEND,
  credentials: [{ _tag: "login", email: FRIEND }],
};
const ci: Actor = {
  id: "a-ci",
  name: "ci",
  credentials: [{ _tag: "token", tokenId: "tok-ci", clientId: "client-ci", name: "ci" }],
};
const box: Actor = {
  id: machineActorId(machine.id),
  name: "box",
  credentials: [{ _tag: "machine", machineId: machine.id }],
};
const agent: Actor = {
  id: "a-agent",
  name: "agent on box",
  credentials: [{ _tag: "machine", machineId: machine.id }],
  conditions: [{ key: "thread", values: ["t1"] }],
};

const circle = (id: string, at: Pick<Circle, "x" | "y" | "r">, rest: Partial<Circle>): Circle => ({
  id,
  name: id,
  color: "#000000",
  level: "view",
  members: [],
  match: "any",
  needsPasskey: false,
  endsAt: null,
  ...at,
  ...rest,
});
const actor = (id: string, rights?: Extract<Circle["members"][number], { _tag: "actor" }>["rights"]) =>
  ({ _tag: "actor", actorId: id, ...(rights ? { rights } : {}) }) as const;

const initial = seed([OWNER], "kit.example.com");
const circles: Circle[] = [
  { ...initial.circles[0]!, members: [actor(ownerActor.id)] },
  initial.circles[1]!,
  circle(
    "friends",
    { x: -800, y: 0, r: 300 },
    { level: "use", members: [actor(friend.id), actor(box.id, { runs: { mode: "automatic" } })] },
  ),
  circle(
    "team",
    { x: -800, y: 0, r: 120 },
    {
      members: [
        { _tag: "domain", domain: "example.org" },
        { _tag: "ip", range: "192.168.0.0/16" },
        actor(ci.id),
      ],
    },
  ),
  circle(
    "lan",
    { x: 0, y: -900, r: 200 },
    { match: "all", members: [actor(friend.id), { _tag: "ip", range: "10.0.0.0/8" }] },
  ),
  circle(
    "guests",
    { x: 1600, y: 0, r: 200 },
    { endsAt: NOW + 60 * MINUTE, members: [{ _tag: "everyone" }, actor(friend.id)] },
  ),
  circle("agents", { x: 2400, y: 0, r: 100 }, { level: "use", members: [actor(agent.id)] }),
  circle("ops", { x: -1100, y: 200, r: 100 }, { level: "control", members: [actor(ci.id)] }),
];

const resource = (id: string, kind: Resource["kind"], rest: Partial<Resource> = {}): Resource => ({
  id,
  kind,
  name: id,
  addresses: [`${id}.example.com`],
  status: "running",
  group: null,
  machine: null,
  ...rest,
});
/** Each card with its point; the comment names the circles that hold it. */
const cards: Array<[Resource, { x: number; y: number }]> = [
  [initial.resources[0]!, initial.places[0]![1]], // owner
  [resource(machine.id, "machine", { name: "box", addresses: [], machine: machine.id }), { x: -1000, y: 0 }], // friends
  [resource("blog", "site.static"), { x: 760, y: 0 }], // everyone
  [resource("wiki", "site.static"), { x: -700, y: -150 }], // friends, share ends in 30 minutes
  [resource("both", "site.static"), { x: -800, y: 0 }], // friends and team
  [resource("kitshn-repo", "repo", { name: "Yarden-zamir/kitshn", addresses: [] }), { x: -600, y: 200 }], // friends
  [resource("demo", "site.live"), { x: 700, y: 50 }], // everyone, card ends in 2 hours
  [resource("party", "site.static"), { x: 1600, y: 0 }], // guests (timed and public)
  [resource("nas", "page"), { x: 0, y: -900 }], // lan (all must match)
  [resource("agentsite", "site.static"), { x: 2400, y: 0 }], // agents (actor with conditions)
  [
    resource("t3", "t3.app", {
      machine: machine.id,
      provider: {
        name: "t3",
        localId: "app",
        kindName: "T3 app",
        levels: { view: "view", use: "use", control: "control" },
        facts: [],
        stickers: [],
        lists: [],
        settings: [],
        ownerControl: true,
        site: null,
      },
    }),
    { x: -900, y: 150 },
  ], // friends, and Owner by K-719
  [resource("app", "site.compose", { machine: machine.id }), { x: -1050, y: 150 }], // ops (control) and friends (use)
  [resource("api", "site.worker"), { x: -650, y: 100 }], // friends (use), deployed as kitshn-api
  [resource("draft", "site.worker", { addresses: [] }), { x: -650, y: -50 }], // friends (use), never deployed
];

/** A v2 database from the real v2 migrations, with every kind of row that the importer reads or must keep. */
function seedV2(storage: DurableObjectStorage) {
  const sql = storage.sql;
  storage.transactionSync(() => migrate((query) => void sql.exec(query), 0));
  const body = (table: string, id: string, value: unknown) =>
    sql.exec(`INSERT INTO ${table} (id, body) VALUES (?, ?)`, id, JSON.stringify(value));
  for (const each of [ownerActor, friend, ci, box, agent]) body("actors", each.id, each);
  body("machines", machine.id, machine);
  for (const each of circles) body("circles", each.id, each);
  for (const [card, point] of cards) {
    body("resources", card.id, card);
    sql.exec("INSERT INTO places (id, x, y) VALUES (?, ?, ?)", card.id, point.x, point.y);
  }
  body("share_settings", "wiki/friends", { level: null, endsAt: NOW + 30 * MINUTE });
  sql.exec(
    `INSERT INTO deploys (id, repo, environment, resource_id, address, script, kind, sha, state, expires_at, app)
     VALUES ('d1', 'o/api', 'prod', 'api', 'api.example.com', 'kitshn-api-old', 'deploy', 'a', 'done', 1, 'worker'),
            ('d2', 'o/api', 'prod', 'api', 'api.example.com', 'kitshn-api', 'deploy', 'b', 'done', 2, 'worker')`,
  );
  sql.exec("INSERT INTO card_ends (id, ends_at, set_by) VALUES ('demo', ?, NULL)", NOW + 120 * MINUTE);
  body("stacks", "s1", { id: "s1", name: "sites", members: ["blog", "demo"] });
  sql.exec(
    "INSERT INTO repos (repo_id, name, state, first_seen) VALUES ('1', 'Yarden-zamir/kitshn', 'allowed', 0)",
  );
  const access = (key: string, cfId: string, aud: string, value: unknown) =>
    sql.exec(
      "INSERT INTO access_objects (key, cf_id, aud, body, tried, error) VALUES (?, ?, ?, ?, '', NULL)",
      key,
      cfId,
      aud,
      JSON.stringify(value),
    );
  access(`app:${ADMIN_RESOURCE_ID}:kit.example.com`, "app-1", "aud-1", { name: "kitshn admin" });
  access(`policy:${OWNER_CIRCLE_ID}:people`, "pol-1", "", { name: "kitshn circle Owner" });
  access("app:blog:blog.example.com", "", "", { name: "kitshn blog" });
  sql.exec("INSERT INTO meta (key, value) VALUES ('push_vapid_jwk', ?)", VAPID);
  sql.exec(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, email, label, levels, created_at)
     VALUES ('https://push.example.com/1', 'p256', 'auth', ?, 'phone', '[]', 0)`,
    OWNER,
  );
  sql.exec(
    "INSERT INTO pass_keys (kid, private_jwk, public_jwk, created_at) VALUES ('k1', 'private', 'public', 0)",
  );
  sql.exec(
    "INSERT INTO github_tokens (id, machine_id, repo, right_name, expires_at, sealed) VALUES ('g1', 'm1', 'a/b', 'reads', 0, 'sealed-token')",
  );
  sql.exec(
    `INSERT INTO jobs (machine_id, labels, command, state, created_at, expires_at, actor, visitor, output)
     VALUES ('m1', '[]', '{}', 'done', 0, 0, '{}', '{}', '')`,
  );
}

const secrets = (sql: SqlStorage) => ({
  vapid: getMeta(sql, "push_vapid_jwk"),
  push: sql.exec("SELECT * FROM push_subscriptions").toArray(),
  passKeys: sql.exec("SELECT * FROM pass_keys").toArray(),
  githubTokens: sql.exec("SELECT * FROM github_tokens").toArray(),
});

const imported = (report: MigrationReport) => {
  if (report.status !== "imported") throw new Error(`expected an import, got ${report.status}`);
  return report;
};

/** The owner-approved diffs: each unmapped rule of the report. Machines keep their Access (K-107), so no diff. */
const allowedOf = (report: Extract<MigrationReport, { status: "imported" }>): AllowedDiff[] =>
  report.unmapped.flatMap((each) =>
    each.principal === undefined
      ? []
      : [{ principal: each.principal, ...(each.cardId === undefined ? {} : { cardId: each.cardId }) }],
  );

describe("importV2", () => {
  it("imports a v2 Durable Object into a valid v3 graph with the same audiences", async () => {
    await withDb((storage) => {
      seedV2(storage);
      const sql = storage.sql;
      const before = secrets(sql);
      const report = imported(importV2(storage, NOW));

      expect(report.renamedTables).toEqual([{ from: "jobs", to: "v2_jobs" }]);
      expect(sql.exec("SELECT count(*) AS n FROM v2_jobs").one().n).toBe(1);
      expect(sql.exec("SELECT count(*) AS n FROM jobs").one().n).toBe(0);

      const input = readV3GraphInput(sql);
      expect(validateGraph(input)).toEqual([]);
      const k105 = checkK105(buildGraph(input), NOW);
      expect(k105).toEqual({ ok: true, owners: [`${ownerActor.id}/login/${OWNER}`] });

      const result = verifyImport(sql, NOW, allowedOf(report));
      expect(result.unexpected).toEqual([]);
      // The boundaries of the timed share, circle and card are checked too.
      expect(result.times).toEqual([NOW, NOW + 30 * MINUTE, NOW + 60 * MINUTE, NOW + 120 * MINUTE]);
      // Each unmapped rule with a principal shows up as lost access. The owner gains every card through the top Room,
      // which the diff allows. Nothing else differs.
      const owner = `person:${OWNER}`;
      const principalOf = (diff: (typeof result.diffs)[number]) => diff.principal.replace(" +passkey", "");
      expect(new Set(result.diffs.map(principalOf))).toEqual(
        new Set(["domain:example.org", "ip:192.168.0.0/16", "all:lan", `actor:${agent.id}`, "public", owner]),
      );
      expect(
        result.diffs.filter((diff) => principalOf(diff) === owner).every((diff) => diff.before === null),
      ).toBe(true);
      // The Owner circle held the v2 admin card, so its set holds the top Room in full (K-105).
      expect(getWire(sql, `w:room:${KITSHN_ROOM_ID}:${OWNER_CIRCLE_ID}`)).toMatchObject({
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        who: roomIdOf(OWNER_CIRCLE_ID),
        level: "control",
        ops: null,
        asks: null,
        endsAt: null,
      });
      expect(new Set(report.unmapped.map((each) => each.rule))).toEqual(
        new Set([
          "actor-conditions",
          "chip-rights",
          "owner-control",
          "timed-public",
          "all-must-match",
          "domain",
          "ip",
        ]),
      );

      expect(secrets(sql)).toEqual(before);
      expect(report.preserved).toEqual([
        { secret: "pass_keys", rows: 1 },
        { secret: "github_tokens", rows: 1 },
        { secret: "meta:pass_key", rows: 0 },
        { secret: "meta:push_vapid_jwk", rows: 1 },
        { secret: "push_subscriptions", rows: 1 },
      ]);
      expect(getCfObject(sql, ACCESS_KIND, `app:${ADMIN_RESOURCE_ID}:kit.example.com`)?.applied).toEqual({
        id: "app-1",
        aud: "aud-1",
        body: { name: "kitshn admin" },
      });
      expect(getCfObject(sql, ACCESS_KIND, `policy:${OWNER_CIRCLE_ID}:people`)?.applied).toMatchObject({
        id: "pol-1",
      });
      // An object that never reached Cloudflare has no id to adopt.
      expect(getCfObject(sql, ACCESS_KIND, "app:blog:blog.example.com")).toBeNull();
    });
  });

  it("carries push devices to the person leaf of their email, and the v2 pause to the v3 Pause mode", async () => {
    await withDb((storage) => {
      seedV2(storage);
      const sql = storage.sql;
      sql.exec("INSERT INTO meta (key, value) VALUES ('paused', 'keep-public')");
      sql.exec(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, email, label, levels, created_at)
         VALUES ('https://push.example.com/2', 'p256', 'auth', 'gone@example.com', '', '[]', 0)`,
      );
      const report = imported(importV2(storage, NOW));
      const ownerLeaf = `${ownerActor.id}/login/${OWNER}`;
      const blob = getPluginKv(sql, "push", ownerLeaf);
      expect(JSON.parse(new TextDecoder().decode(blob ?? new ArrayBuffer(0)))).toEqual([
        {
          id: "v2-1",
          endpoint: "https://push.example.com/1",
          keys: { p256dh: "p256", auth: "auth" },
          label: "phone",
          createdAt: 0,
        },
      ]);
      expect(report.mapped).toContainEqual({
        from: "push_subscriptions/1",
        to: `plugin_kv/push/${ownerLeaf}`,
      });
      expect(report.unmapped).toContainEqual({
        rule: "push-subscription",
        detail: "push device 2: no person member holds gone@example.com",
      });
      expect(getMeta(sql, "pause_mode")).toBe("pause");
    });
    await withDb((storage) => {
      seedV2(storage);
      storage.sql.exec("INSERT INTO meta (key, value) VALUES ('paused', 'lockdown')");
      imported(importV2(storage, NOW));
      expect(getMeta(storage.sql, "pause_mode")).toBe("lockdown");
    });
  });

  it("keeps the Access service token id of each token, so the reconciler names it in policies", async () => {
    await withDb((storage) => {
      seedV2(storage);
      imported(importV2(storage, NOW));
      const resolve = serviceTokenIds(storage.sql, loadGraph(storage.sql));
      const token = (externalId: string) => resolve({ verifier: "token", externalId });
      // A token leaf of a one-credential actor, a token leaf of a set, and a machine by its client id and its place.
      expect(token("client-ci")).toBe("tok-ci");
      expect(token("client-phone")).toBe("tok-phone");
      expect(token(machine.clientId)).toBe(machine.serviceTokenId);
      expect(resolve({ verifier: "place", externalId: machine.id })).toBe(machine.serviceTokenId);
      expect(token("unknown")).toBeNull();
      expect(resolve({ verifier: "place", externalId: `${machine.id}/compose:web` })).toBeNull();
    });
  });

  it("puts each card in the Room of the circle that holds it exactly, else in Private with card Wires", async () => {
    await withDb((storage) => {
      seedV2(storage);
      imported(importV2(storage, NOW));
      const sql = storage.sql;
      const roomOf = (id: string) => getCard(sql, id)?.roomId;
      expect(roomOf(ADMIN_RESOURCE_ID)).toBe(roomIdOf(OWNER_CIRCLE_ID));
      expect(roomOf("blog")).toBe(roomIdOf(EVERYONE_CIRCLE_ID));
      expect(roomOf("both")).toBe(roomIdOf("team"));
      expect(roomOf(machine.id)).toBe(roomIdOf("friends"));
      // Kind levels below the circle level, a share end and a card end each keep the card out of a Room.
      expect(roomOf("wiki")).toBe("private");
      expect(roomOf("demo")).toBe("private");
      // A kind of kitshn 2 that v3 serves with no plugin keeps its kind as the type of `external:kitshn2`.
      expect(getCard(sql, "t3")).toMatchObject({
        capabilities: { "external:kitshn2": { config: { type: "t3.app" } } },
        placeId: machine.id,
        roomId: roomIdOf("friends"),
      });
      expect(getCard(sql, machine.id)?.capabilities.place).toBeDefined();
      expect(wiresOn(sql, "card", "wiki")).toMatchObject([{ level: "view", endsAt: NOW + 30 * MINUTE }]);
    });
  });

  it("imports Compose and Worker apps as native v3 cards at the real levels of their circles", async () => {
    await withDb((storage) => {
      seedV2(storage);
      imported(importV2(storage, NOW));
      const sql = storage.sql;
      const face = { status: "online", address: "app.example.com" };
      // v2 clamped both shares to `view`; v3 keeps `control` of ops (its Room) and `use` of friends (a card Wire).
      expect(getCard(sql, "app")).toMatchObject({
        name: "app",
        placeId: machine.id,
        roomId: roomIdOf("ops"),
        capabilities: {
          workload: {
            config: { driver: "compose", name: "app", ...face, project: "app", v2: { kind: "site.compose" } },
          },
        },
      });
      expect(wiresOn(sql, "room", roomIdOf("ops"))).toMatchObject([
        { who: roomIdOf("ops"), level: "control" },
      ]);
      expect(wiresOn(sql, "card", "app")).toMatchObject([{ who: roomIdOf("friends"), level: "use" }]);
      expect(getCard(sql, "api")).toMatchObject({
        name: "api",
        roomId: roomIdOf("friends"),
        capabilities: {
          workload: {
            config: {
              driver: "cf-worker",
              status: "online",
              address: "api.example.com",
              script: "kitshn-api",
              hostnames: [],
            },
          },
        },
      });
      // A Worker with no deploy has no script, so it stays a v2 card with its face.
      expect(getCard(sql, "draft")).toMatchObject({
        name: "draft",
        roomId: roomIdOf("friends"),
        capabilities: { "external:kitshn2": { config: { type: "site.worker", status: "online" } } },
      });
      // An origin-served static site keeps its kind, so R2 never answers its address.
      expect(getCard(sql, "blog")).toMatchObject({
        name: "blog",
        capabilities: {
          "external:kitshn2": { config: { type: "site.static", address: "blog.example.com" } },
        },
      });
      expect(getMeta(sql, NATIVE_UPGRADE_KEY)).toBe(String(NOW));
      expect(upgradeImportedV2(storage, NOW)).toEqual({ status: "already-upgraded" });
    });
  });

  it("upgrades a store of an older import once, by its v2 memberships, and keeps rows that v3 changed", async () => {
    await withDb((storage) => {
      seedV2(storage);
      const sql = storage.sql;
      imported(importV2(storage, NOW));
      // The older import: v2 kinds, a v2 copy only, and every share of a v2 app clamped to `view` in Private.
      sql.exec("DELETE FROM meta WHERE key = ?", NATIVE_UPGRADE_KEY);
      for (const [id, kind] of [
        ["app", "site.compose"],
        ["api", "site.worker"],
      ] as const) {
        const card = getCard(sql, id)!;
        putCard(sql, legacyCard({ ...card, kind, roomId: "private", body: { name: id, v2: { kind } } }));
        for (const circleId of id === "app" ? ["ops", "friends"] : ["friends"])
          putWire(sql, {
            id: `w:${id}:${circleId}`,
            targetKind: "card",
            targetId: id,
            who: roomIdOf(circleId),
            level: "view",
            ops: null,
            needsPasskey: false,
            asks: null,
            endsAt: null,
          });
      }
      // v3 edits since the import: `both` got a new title, and the friends Wire of `app` was deleted.
      const both = getCard(sql, "both")!;
      putCard(sql, { ...both, name: "edited" });
      deleteWire(sql, "w:app:friends");
      addChange(sql, {
        at: NOW,
        member: "owner",
        summary: "edits",
        patch: [
          { table: "cards", id: "both", before: null },
          { table: "wires", id: "w:app:friends", before: null },
        ],
        undoes: null,
      });
      // Migration 50 of kitshn 2: the explicit circles of each card. `draft` sits in friends, but its membership is ops.
      const v2Circles = new Map(circles.map((each) => [each.id, each]));
      const memberships = membershipsFromGeometry(
        v2Circles,
        new Map(cards.map(([card, point]) => [card.id, point])),
      );
      for (const [id, held] of memberships)
        sql.exec(
          "INSERT INTO memberships (id, body) VALUES (?, ?)",
          id,
          JSON.stringify(id === "draft" ? ["ops"] : held),
        );

      const report = upgradeImportedV2(storage, NOW + MINUTE);
      expect(report).toMatchObject({
        status: "upgraded",
        upgradedAt: NOW + MINUTE,
        removedWires: ["w:api:friends", "w:app:ops"],
        kept: ["cards/both", "wires/w:app:friends"],
      });
      expect(getCard(sql, "app")).toMatchObject({
        capabilities: { workload: { config: { driver: "compose" } } },
        roomId: roomIdOf("ops"),
      });
      expect(getCard(sql, "api")).toMatchObject({
        capabilities: { workload: { config: { driver: "cf-worker", script: "kitshn-api" } } },
      });
      expect(getCard(sql, "draft")?.roomId).toBe(roomIdOf("ops"));
      expect(getCard(sql, "both")?.name).toBe("edited");
      // A Wire that v3 deleted stays deleted.
      expect(wiresOn(sql, "card", "app")).toEqual([]);
      expect(wiresOn(sql, "card", "api")).toEqual([]);
      expect(checkK105(buildGraph(readV3GraphInput(sql)), NOW).ok).toBe(true);

      const rows = stateRows(sql);
      expect(upgradeImportedV2(storage, NOW + 2 * MINUTE)).toEqual({ status: "already-upgraded" });
      expect(stateRows(sql)).toEqual(rows);
    });
  });

  it("upgrades only a store that an import made", async () => {
    await withDb((storage) => {
      expect(upgradeImportedV2(storage, NOW)).toEqual({ status: "not-imported" });
    });
  });

  it("finds a v3 audience that differs from v2", async () => {
    await withDb((storage) => {
      seedV2(storage);
      const report = imported(importV2(storage, NOW));
      storage.sql.exec("UPDATE wires SET level = 'control' WHERE id = 'w:wiki:friends'");
      const unexpected = verifyImport(storage.sql, NOW, allowedOf(report)).unexpected;
      expect(unexpected).toContainEqual(
        expect.objectContaining({
          view: "audience",
          cardId: "wiki",
          principal: `person:${FRIEND}`,
          before: "view",
          after: "control",
        }),
      );
    });
  });

  it("changes nothing on a second run", async () => {
    await withDb((storage) => {
      seedV2(storage);
      imported(importV2(storage, NOW));
      const rows = stateRows(storage.sql);
      expect(importV2(storage, NOW + MINUTE)).toEqual({ status: "already-imported", importedAt: NOW });
      expect(stateRows(storage.sql)).toEqual(rows);
    });
  });

  it("leaves a Durable Object without v2 state alone", async () => {
    await withDb((storage) => {
      expect(importV2(storage, NOW)).toEqual({ status: "no-v2-state" });
      expect(storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()).toEqual([]);
    });
  });

  it("refuses a graph that locks the owner out (K-105)", async () => {
    await withDb((storage) => {
      seedV2(storage);
      storage.sql.exec(
        "UPDATE circles SET body = json_set(body, '$.members', json('[]')) WHERE id = ?",
        OWNER_CIRCLE_ID,
      );
      expect(() => importV2(storage, NOW)).toThrow("K-105: no-permanent-owner");
      expect(getMeta(storage.sql, "v3_imported_from_v2")).toBeNull();
    });
  });

  it("rolls the whole import back when one step fails", async () => {
    await withDb((storage) => {
      seedV2(storage);
      // A machine that shares its id with a site card has no v3 form; the import must crash, not guess.
      storage.sql.exec(
        "INSERT INTO machines (id, body) VALUES ('blog', ?)",
        JSON.stringify({ ...machine, id: "blog" }),
      );
      expect(() => importV2(storage, NOW)).toThrow("machine blog shares its id with a site.static card");
      const tables = storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name);
      expect(tables).toContain("jobs");
      expect(tables).not.toContain("rooms");
      expect(getMeta(storage.sql, "v3_imported_from_v2")).toBeNull();
    });
  });
});
