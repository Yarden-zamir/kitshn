import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { accessToken, send, stubAccessCerts } from "./access.ts";
import type { LegacyCircle } from "../src/core/actors.ts";
import { ruleViolation } from "../src/core/changes.ts";
import {
  ADMIN_RESOURCE_ID,
  type Circle,
  OWNER_CIRCLE_ID,
  type Point,
  type Resource,
  type State,
  actorIdOf,
  circlesHolding,
  membershipsFromGeometry,
} from "../src/core/model.ts";
import {
  ACTORS_MIGRATION,
  EFFECTS_MIGRATION,
  MEMBERSHIP_MIGRATION,
  MIGRATIONS,
} from "../src/worker/migrations.ts";

/** K-1778, H1: migration 44 on a stored database of migration 43. */

type Instance = {
  migrateSchema(): void;
  load(): void;
  undo(actor: unknown, revisionId: number, source: null): unknown;
  state: State;
};

const owner = (members: LegacyCircle["members"]): LegacyCircle => ({
  id: "owner",
  name: "Owner",
  color: "#6C5CE7",
  level: "control",
  members,
  match: "any",
  needsPasskey: true,
  endsAt: null,
  x: 0,
  y: 0,
  r: 360,
});
const phone = { _tag: "device", tokenId: "t-phone", clientId: "phone.access", name: "Phone" } as const;

/** Puts the install `name` back at migration 43 with this Owner circle, then runs the start migrations. */
/** Migrations 47 (K-823), 48 and 49 (K-1302) come after both, so the tests take them away too. */
const dropLaterMigrations = (sql: SqlStorage) => {
  for (const trigger of ["deploy_cards_insert", "deploy_cards_update"]) sql.exec(`DROP TRIGGER ${trigger}`);
  sql.exec("DROP TABLE deploy_cards");
  sql.exec("DROP TABLE deploy_instances");
  sql.exec("ALTER TABLE deploys DROP COLUMN compose");
  sql.exec("ALTER TABLE backups DROP COLUMN repository");
  for (const index of [
    "forward_nonces_at",
    "notifications_state",
    "library_previous",
    "library_added",
    "repos_first_seen",
    "deploys_compose_live",
    "tunnel_objects_retry",
    "dns_objects_retry",
    "route_objects_retry",
  ])
    sql.exec(`DROP INDEX ${index}`);
};

const migrateFrom43 = (name: string, members: LegacyCircle["members"]) =>
  runInDurableObject(env.KITSHN.getByName(name), (object, durable) => {
    const instance = object as unknown as Instance;
    const sql = durable.storage.sql;
    const body = JSON.stringify(owner(members));
    // Migration 45 comes after it, so the test takes its column away too.
    sql.exec("DROP INDEX proposals_credential");
    sql.exec("ALTER TABLE proposals DROP COLUMN credential");
    sql.exec("DROP TABLE actors");
    sql.exec("DROP TABLE circles_before_actors");
    sql.exec("ALTER TABLE device_invites DROP COLUMN actor_id");
    sql.exec("DELETE FROM meta WHERE key = 'actors-undo-floor'");
    sql.exec("DELETE FROM circles WHERE id != 'owner'");
    sql.exec("UPDATE circles SET body = ? WHERE id = 'owner'", body);
    dropLaterMigrations(sql);
    sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(ACTORS_MIGRATION - 1));
    let error: unknown = null;
    try {
      instance.migrateSchema();
    } catch (thrown) {
      error = thrown;
    }
    // After a rollback the tables of migration 44 are gone, so only a done migration loads the map.
    if (error === null) instance.load();
    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name);
    return {
      error: error === null ? null : String(error),
      version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
      before: tables.includes("circles_before_actors")
        ? sql.exec<{ body: string }>("SELECT body FROM circles_before_actors WHERE id = 'owner'").one().body
        : null,
      owner: sql.exec<{ body: string }>("SELECT body FROM circles WHERE id = 'owner'").one().body,
      circles: error === null ? [...instance.state.circles.values()].map((circle) => circle.name) : [],
      devices:
        error === null
          ? [...instance.state.circles.values()].find((circle) => circle.name.endsWith("'s devices"))?.members
          : undefined,
      violation: error === null ? ruleViolation(instance.state) : null,
      undo: (() => {
        if (error !== null) return null;
        const floor = Number(
          sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'actors-undo-floor'").one().value,
        );
        try {
          instance.undo({ _tag: "person", email: "owner@example.com" }, floor, null);
          return "undone";
        } catch (thrown) {
          return String(thrown);
        }
      })(),
      body,
    };
  });

describe("migration 44 on a database of migration 43 (K-1778)", () => {
  it("moves the stored members to actors, keeps the bodies of before, and leaves a map that keeps every rule", async () => {
    const after = await migrateFrom43("m44-good", [{ _tag: "email", email: "owner@example.com" }, phone]);
    expect(after.error).toBeNull();
    expect(after.version).toBe(String(MIGRATIONS.length));
    expect(after.before).toBe(after.body);
    expect(JSON.parse(after.owner).members).toEqual([
      { _tag: "actor", actorId: actorIdOf({ _tag: "login", email: "owner@example.com" }) },
    ]);
    // M1: the devices circle holds only the token, so the login opens nothing new there without a passkey. The token
    // held the admin through Owner, so migration 46 gives it "shares" and "secrets" automatic (K-1730).
    expect(after.circles).toContain("Phone's devices");
    expect(after.devices).toEqual([
      {
        _tag: "actor",
        actorId: actorIdOf({ ...phone, _tag: "token" }),
        rights: {
          creates: { mode: "ask", circleId: "owner" },
          shares: { mode: "automatic" },
          secrets: { mode: "automatic" },
        },
      },
    ]);
    expect(after.violation).toBeNull();
    // L2: the refusal of an Undo from before it names the migration.
    expect(after.undo).toMatch(/before migration 44/);
  });

  it("throws on a map that breaks a rule after it, and the database stays at migration 43", async () => {
    // A token alone holds the admin: after the passkey line no person does (K-105).
    const after = await migrateFrom43("m44-bad", [phone]);
    expect(after.error).toMatch(/Migration 44 .* breaks a rule/);
    expect(after.version).toBe(String(ACTORS_MIGRATION - 1));
    expect(after.before).toBeNull();
    expect(after.owner).toBe(after.body);
  });
});

/** K-1730: puts the install `name` back at migration 45 with three jobs, then runs the start migrations. */
const migrateFrom45 = (name: string, broken: boolean) =>
  runInDurableObject(env.KITSHN.getByName(name), (object, durable) => {
    const sql = durable.storage.sql;
    const visitor = { email: null, clientId: "vps.access", ip: null };
    const approval = { machineId: "vps", key: "f 0", right: "runsCommands", person: true };
    const job = (id: number, state: string, stored: object) =>
      sql.exec(
        `INSERT OR REPLACE INTO jobs (id, machine_id, labels, command, state, created_at, expires_at, actor, visitor, exit_code, output, when_idle)
         VALUES (?, 'vps', '[]', '{"kind":"restart"}', ?, 0, ?, '{"_tag":"machine","machineId":"vps","name":"vps"}', ?, NULL, '', 0)`,
        id,
        state,
        Date.now() + 60_000,
        JSON.stringify(stored),
      );
    job(1, "queued", { ...visitor, ownerApproved: approval });
    job(2, "queued", visitor);
    job(3, "sent", { ...visitor, ownerApproved: approval });
    // A circle body that does not parse makes the code step throw.
    if (broken) sql.exec("INSERT OR REPLACE INTO circles (id, body) VALUES ('broken', 'not json')");
    dropLaterMigrations(sql);
    sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(EFFECTS_MIGRATION - 1));
    let error: unknown = null;
    try {
      (object as unknown as Instance).migrateSchema();
    } catch (thrown) {
      error = thrown;
    }
    return {
      error: error === null ? null : String(error),
      version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
      jobs: sql
        .exec<{ id: number; state: string; output: string }>("SELECT id, state, output FROM jobs ORDER BY id")
        .toArray(),
    };
  });

describe("migration 46 on a database of migration 45 (K-1730)", () => {
  it("fails each queued job that carries a stored approval, because its right names are of before", async () => {
    const after = await migrateFrom45("m46-jobs", false);
    expect(after.error).toBeNull();
    expect(after.version).toBe(String(MIGRATIONS.length));
    expect(after.jobs).toEqual([
      { id: 1, state: "failed", output: "kitshn moved to effects; send the job again (K-1730)" },
      { id: 2, state: "queued", output: "" },
      { id: 3, state: "sent", output: "" },
    ]);
  });

  it("rolls back when its code step throws, so the database stays at migration 45", async () => {
    const after = await migrateFrom45("m46-broken", true);
    expect(after.error).not.toBeNull();
    expect(after.version).toBe(String(EFFECTS_MIGRATION - 1));
    expect(after.jobs.map((row) => row.state)).toEqual(["queued", "queued", "sent"]);
  });
});

describe("migration 50 on a database of migration 49 (K-204)", () => {
  it("preserves exact per-card circle shares across 12 overlapping circles and 100+ cards with zero loss", async () => {
    const ownerActorId = actorIdOf({ _tag: "login", email: "owner@example.com" });
    const makeCircle = (
      id: string,
      x: number,
      y: number,
      r: number,
      extra: Partial<Circle> = {},
    ): Circle => ({
      id,
      name: id,
      color: "#6C5CE7",
      level: "view",
      members: [{ _tag: "actor", actorId: ownerActorId }],
      match: "any",
      needsPasskey: false,
      endsAt: null,
      x,
      y,
      r,
      ...extra,
    });
    // 12 circles with realistic overlaps: isolated, pairwise, and an 8-circle hub centered at (2000, 2000).
    const circles: ReadonlyArray<Circle> = [
      makeCircle(OWNER_CIRCLE_ID, 0, 0, 360, { level: "control", needsPasskey: true }),
      makeCircle("everyone", 900, 0, 300, { members: [{ _tag: "everyone" }] }),
      makeCircle("agents", 1050, 0, 300, { level: "control" }),
      makeCircle("hub-1", 2000, 2000, 500),
      makeCircle("hub-2", 2050, 2000, 500),
      makeCircle("hub-3", 1950, 2000, 500),
      makeCircle("hub-4", 2000, 2050, 500),
      makeCircle("hub-5", 2000, 1950, 500),
      makeCircle("hub-6", 2040, 2040, 500),
      makeCircle("hub-7", 1960, 1960, 500),
      makeCircle("hub-8", 2000, 2000, 250),
      makeCircle("edge", 2420, 2000, 200),
    ];
    const places = new Map<string, Point>([[ADMIN_RESOURCE_ID, { x: 0, y: 40 }]]);
    const resources: Array<Resource> = [];
    const addCard = (id: string, spot: Point | null) => {
      resources.push({
        id,
        kind: "site.static",
        name: id,
        addresses: [`${id}.example.com`],
        status: "running",
        group: null,
        machine: null,
      });
      if (spot) places.set(id, spot);
    };
    // 50 private/unshared cards (some in tray, some on canvas outside circles), 36 in agents+everyone,
    // 4 in all 8 hub circles, plus cards in single circles, pairwise overlaps, and partial hub overlaps.
    for (let i = 0; i < 25; i++) addCard(`tray-${i}`, null);
    for (let i = 0; i < 25; i++) addCard(`outside-${i}`, { x: -5000 - i * 10, y: -5000 });
    for (let i = 0; i < 36; i++) addCard(`pub-agent-${i}`, { x: 975, y: -50 + i * 3 });
    for (let i = 0; i < 4; i++) addCard(`hub8-${i}`, { x: 2000 + i * 5, y: 2000 });
    for (let i = 0; i < 6; i++) addCard(`owner-only-${i}`, { x: -100, y: i * 10 });
    for (let i = 0; i < 6; i++) addCard(`everyone-only-${i}`, { x: 680, y: i * 10 });
    for (let i = 0; i < 6; i++) addCard(`agents-only-${i}`, { x: 1280, y: i * 10 });
    for (let i = 0; i < 4; i++) addCard(`edge-overlap-${i}`, { x: 2400, y: 2000 + i * 5 });
    for (let i = 0; i < 4; i++) addCard(`edge-only-${i}`, { x: 2590, y: 2000 });

    const circleMap = new Map(circles.map((circle) => [circle.id, circle]));
    const expectedBefore = membershipsFromGeometry(circleMap, places);

    const result = await runInDurableObject(env.KITSHN.getByName("m50-lossless"), (object, durable) => {
      const instance = object as unknown as Instance;
      const sql = durable.storage.sql;
      sql.exec("DROP TABLE IF EXISTS memberships");
      sql.exec("DELETE FROM circles");
      sql.exec("DELETE FROM places WHERE id != ?", ADMIN_RESOURCE_ID);
      sql.exec("DELETE FROM resources WHERE id != ?", ADMIN_RESOURCE_ID);
      for (const circle of circles)
        sql.exec(
          "INSERT OR REPLACE INTO circles (id, body) VALUES (?, ?)",
          circle.id,
          JSON.stringify(circle),
        );
      for (const resource of resources)
        sql.exec(
          "INSERT OR REPLACE INTO resources (id, body) VALUES (?, ?)",
          resource.id,
          JSON.stringify(resource),
        );
      for (const [id, point] of places)
        sql.exec("INSERT OR REPLACE INTO places (id, x, y) VALUES (?, ?, ?)", id, point.x, point.y);
      sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(MEMBERSHIP_MIGRATION - 1));
      instance.migrateSchema();
      instance.load();
      const afterShares: Record<string, ReadonlyArray<string>> = {};
      for (const id of [ADMIN_RESOURCE_ID, ...resources.map((r) => r.id)]) {
        afterShares[id] = circlesHolding(instance.state, id)
          .map((c) => c.id)
          .sort();
      }
      const floor = Number(
        sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'actors-undo-floor'").one().value,
      );
      let undoError = "";
      try {
        instance.undo({ _tag: "person", email: "owner@example.com" }, floor, null);
      } catch (thrown) {
        undoError = String(thrown);
      }
      return {
        version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one()
          .value,
        violation: ruleViolation(instance.state),
        afterShares,
        undoError,
      };
    });

    expect(result.version).toBe(String(MIGRATIONS.length));
    expect(result.violation).toBeNull();
    expect(result.undoError).toMatch(/before migration 44, 46 or 50/);
    for (const id of [ADMIN_RESOURCE_ID, ...resources.map((r) => r.id)]) {
      expect(result.afterShares[id], `card ${id}`).toEqual(expectedBefore.get(id) ?? []);
    }
    // Verify we actually exercised unshared, 2-circle, and 8-circle overlaps.
    expect(result.afterShares["tray-0"]).toEqual([]);
    expect(result.afterShares["outside-0"]).toEqual([]);
    expect(result.afterShares["pub-agent-0"]).toEqual(["agents", "everyone"]);
    expect(result.afterShares["hub8-0"]).toHaveLength(8);
  });

  it("migration 51 creates map_layout and persists shared room and card layout edits with Undo (K-518)", async () => {
    stubAccessCerts();
    try {
      const token = await accessToken("admin-aud", { email: "owner@example.com" });
      const auth = { "cf-access-jwt-assertion": token };
      const initial = await send("/api/state", { headers: auth });
      expect(initial.status).toBe(200);

      const before = await runInDurableObject(env.KITSHN.getByName("main"), (object, durable) => {
        const instance = object as unknown as Instance;
        const sql = durable.storage.sql;
        const tables = sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'map_layout'",
          )
          .toArray();
        return {
          tables: tables.map((row) => row.name),
          version: sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one()
            .value,
          hasLayout: instance.state.layout instanceof Map,
        };
      });
      expect(before.tables).toEqual(["map_layout"]);
      expect(before.version).toBe(String(MIGRATIONS.length));
      expect(before.hasLayout).toBe(true);

      const applyRes = await send("/api/apply", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          edits: [
            {
              _tag: "layout",
              id: `room:${OWNER_CIRCLE_ID}`,
              after: { _tag: "room", x: 320, y: 140, cols: 5, rows: 3 },
            },
            {
              _tag: "layout",
              id: `card:${ADMIN_RESOURCE_ID}`,
              after: { _tag: "card", col: 1, row: 0, w: 2, h: 2 },
            },
          ],
        }),
      });
      expect(applyRes.status).toBe(200);
      const applied = (await applyRes.json()) as { revision: number };
      expect(applied.revision).toBeGreaterThan(0);

      const snapAfter = (await (await send("/api/state", { headers: auth })).json()) as {
        layout?: Record<string, unknown>;
      };
      expect(snapAfter.layout?.[`room:${OWNER_CIRCLE_ID}`]).toEqual({
        _tag: "room",
        x: 320,
        y: 140,
        cols: 5,
        rows: 3,
      });
      expect(snapAfter.layout?.[`card:${ADMIN_RESOURCE_ID}`]).toEqual({
        _tag: "card",
        col: 1,
        row: 0,
        w: 2,
        h: 2,
      });

      const undoRes = await send("/api/undo", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ revision: applied.revision }),
      });
      expect(undoRes.status).toBe(200);

      const snapUndone = (await (await send("/api/state", { headers: auth })).json()) as {
        layout?: Record<string, unknown>;
      };
      expect(snapUndone.layout?.[`room:${OWNER_CIRCLE_ID}`]).toBeUndefined();
      expect(snapUndone.layout?.[`card:${ADMIN_RESOURCE_ID}`]).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
