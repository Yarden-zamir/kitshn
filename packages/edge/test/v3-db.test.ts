import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { KITSHN_ROOM_ID, PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { TABLES, V3_SCHEMA_VERSION, migrateV3 } from "../src/v3/db/schema.ts";
import {
  CHANGES_KEPT_COUNT,
  type Member,
  PENDING_ASKS_PER_CALLER,
  type Wire,
  addChange,
  addMemberEdge,
  createAsk,
  decideAsk,
  deleteCard,
  deleteMember,
  deleteRoom,
  expiredWires,
  getCard,
  getJob,
  getMember,
  getMeta,
  getRoom,
  getValue,
  getWire,
  nextWireExpiry,
  pruneChanges,
  pruneJobs,
  putCard,
  putJob,
  putMember,
  putMetaIfAbsent,
  putRoom,
  putValue,
  putWire,
  recentChanges,
  stateRows,
  wiresOn,
} from "../src/v3/db/store.ts";
import type { V3Db } from "./v3-db-worker.ts";

/** WP1.3: the v3 relational schema and its store, in a real SQLite Durable Object. */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 1);
const namespace = (env as unknown as { V3_DB: DurableObjectNamespace<V3Db> }).V3_DB;

/** Runs `body` on a fresh, migrated database. */
const withDb = <R>(body: (sql: SqlStorage, storage: DurableObjectStorage) => R) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => {
    migrateV3(state.storage);
    return body(state.storage.sql, state.storage);
  });

const leaf = (id: string): Member => ({ id, kind: "leaf", verifier: "cf-access", externalId: id, body: {} });
const set = (id: string): Member => ({ id, kind: "set", body: {} });
const room = (id: string, parentRoomId: string | null = null) => ({
  id,
  parentRoomId,
  name: id,
  public: false,
});
const card = (id: string, roomId: string) => ({
  id,
  kind: "compose-app",
  placeId: null,
  roomId,
  public: false,
  body: {},
});
const wire = (id: string, overrides: Partial<Wire> = {}): Wire => ({
  id,
  targetKind: "room",
  targetId: "team",
  who: "ana",
  level: "use",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...overrides,
});

describe("migrateV3", () => {
  it("creates every table once, records its version, and turns foreign keys on", () =>
    withDb((sql, storage) => {
      expect(migrateV3(storage)).toBe(V3_SCHEMA_VERSION);
      expect(putMetaIfAbsent(sql, "once", "first")).toBe("first");
      expect(putMetaIfAbsent(sql, "once", "second")).toBe("first");
      expect(getMeta(sql, "once")).toBe("first");
      const tables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
        )
        .toArray()
        .map((row) => row.name)
        .filter((name) => name !== "sqlite_sequence");
      expect(tables.toSorted()).toEqual(Object.keys(TABLES).toSorted());
      expect(tables).toHaveLength(16);
      expect(getMeta(sql, "v3_schema_version")).toBe(String(V3_SCHEMA_VERSION));
      expect(sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);
      expect(sql.exec("SELECT id FROM rooms ORDER BY id").toArray()).toEqual([
        { id: KITSHN_ROOM_ID },
        { id: PRIVATE_ROOM_ID },
      ]);
      expect(() => deleteRoom(sql, KITSHN_ROOM_ID)).toThrow("the kitshn room stays");
    }));

  it("adds the top Room to an object from before it and leaves its rows as they are", () =>
    withDb((sql, storage) => {
      // The store as schema version 1 left it.
      sql.exec("DROP TABLE passes");
      sql.exec("DROP TABLE secrets");
      sql.exec("DROP TRIGGER rooms_top_delete");
      sql.exec("DELETE FROM rooms WHERE id = ?", KITSHN_ROOM_ID);
      sql.exec("UPDATE meta SET value = '1' WHERE key = 'v3_schema_version'");
      putMember(sql, leaf("ana"));
      putRoom(sql, room("team"));
      putCard(sql, card("app", "team"));
      putWire(sql, wire("w-ana"));
      const rows = () =>
        ["cards", "wires", "members"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray());
      const before = rows();

      expect(migrateV3(storage)).toBe(V3_SCHEMA_VERSION);
      expect(getRoom(sql, KITSHN_ROOM_ID)).toEqual({
        id: KITSHN_ROOM_ID,
        parentRoomId: null,
        name: "kitshn",
        public: false,
      });
      expect(rows()).toEqual(before);
      expect(
        sql
          .exec("SELECT id FROM rooms ORDER BY id")
          .toArray()
          .map((row) => row["id"]),
      ).toEqual([KITSHN_ROOM_ID, PRIVATE_ROOM_ID, "team"]);
      expect(wiresOn(sql, "room", KITSHN_ROOM_ID)).toEqual([]);
    }));

  it("takes a version 2 store with rows in the live shape to version 3, once", () =>
    withDb((sql, storage) => {
      // The store as schema version 2 left it: the jobs table of migration 1, no passes or secrets, and Asks that hold
      // `reason`.
      sql.exec("DROP TABLE passes");
      sql.exec("DROP TABLE secrets");
      sql.exec("DROP TABLE jobs");
      sql.exec(`CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        place_id TEXT REFERENCES cards (id) ON DELETE SET NULL,
        card_id TEXT REFERENCES cards (id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('deploy', 'backup', 'restore', 'exec.run', 'teardown')),
        caller TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
        progress TEXT CHECK (progress IS NULL OR json_valid(progress)),
        summary TEXT,
        created_at INTEGER NOT NULL
      ) STRICT`);
      sql.exec("CREATE INDEX jobs_place_state ON jobs (place_id, state)");
      sql.exec("CREATE INDEX jobs_created_at ON jobs (created_at)");
      sql.exec("UPDATE meta SET value = '2' WHERE key = 'v3_schema_version'");
      putMember(sql, leaf("ana"));
      putMember(sql, leaf("bo"));
      putRoom(sql, room("team"));
      putCard(sql, card("app", "team"));
      sql.exec(
        `INSERT INTO jobs (id, place_id, card_id, kind, caller, state, progress, summary, created_at)
         VALUES ('j1', NULL, 'app', 'exec.run', 'ana', 'succeeded', '{"bundleId":"b"}', 'done', ?)`,
        NOW,
      );
      const spec = (extra: object) =>
        JSON.stringify({
          op: "card.delete",
          text: "delete",
          requirements: [],
          pending: [],
          usedAt: null,
          ...extra,
        });
      for (const [id, body] of [
        ["with-reason", spec({ reason: "clean up", requestedDuration: "once", answer: null })],
        ["null-reason", spec({ reason: null, requestedDuration: "once", answer: null })],
        ["with-intent", spec({ intent: "kept", requestedDuration: "once", answer: null })],
      ] as const)
        sql.exec(
          `INSERT INTO asks (id, caller, shape, target, spec, args_hash, approver, state, created_at, expires_at)
           VALUES (?, 'ana', 'card.delete', 'card:app', ?, ?, 'bo', 'pending', ?, ?)`,
          id,
          body,
          `h-${id}`,
          NOW,
          NOW + DAY,
        );

      expect(migrateV3(storage)).toBe(V3_SCHEMA_VERSION);
      expect(getJob(sql, "j1")).toEqual({
        id: "j1",
        placeId: null,
        cardId: "app",
        kind: "exec.run",
        caller: "ana",
        state: "succeeded",
        progress: { bundleId: "b" },
        summary: "done",
        createdAt: NOW,
        exitCode: null,
        signal: null,
        endedAt: null,
        notify: false,
      });
      // The new kinds and states pass the rebuilt CHECK.
      putJob(sql, {
        id: "j2",
        placeId: null,
        cardId: "app",
        kind: "exec.ssh",
        caller: "ana",
        state: "lost",
        progress: null,
        summary: null,
        createdAt: NOW,
      });
      const specOf = (id: string) =>
        JSON.parse(sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id = ?", id).one().spec) as object;
      expect(specOf("with-reason")).toMatchObject({ intent: "clean up" });
      expect(specOf("with-reason")).not.toHaveProperty("reason");
      expect(specOf("null-reason")).toMatchObject({ intent: null });
      expect(specOf("null-reason")).not.toHaveProperty("reason");
      expect(specOf("with-intent")).toMatchObject({ intent: "kept" });
      expect(sql.exec("SELECT count(*) AS n FROM passes").one()).toEqual({ n: 0 });
      expect(
        sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'")
          .toArray()
          .map((row) => row.name)
          .filter((name) => !name.startsWith("sqlite_"))
          .toSorted(),
      ).toEqual(["jobs_created_at", "jobs_place_state"]);
      // A second start does nothing.
      expect(migrateV3(storage)).toBe(V3_SCHEMA_VERSION);
      expect(getJob(sql, "j2")?.state).toBe("lost");
    }));

  it("refuses a schema version newer than the code", () =>
    withDb((sql, storage) => {
      sql.exec("UPDATE meta SET value = ? WHERE key = 'v3_schema_version'", String(V3_SCHEMA_VERSION + 1));
      expect(() => migrateV3(storage)).toThrow("not one this code knows");
    }));
});

describe("foreign keys", () => {
  it("refuses a card in an unknown room and the delete of a room that still holds cards or folders", () =>
    withDb((sql) => {
      expect(() => putCard(sql, card("c", "nowhere"))).toThrow("FOREIGN KEY");
      putRoom(sql, room("team"));
      putRoom(sql, room("folder", "team"));
      putCard(sql, card("c", "folder"));
      expect(() => deleteRoom(sql, "folder")).toThrow("FOREIGN KEY");
      expect(() => deleteRoom(sql, "team")).toThrow("FOREIGN KEY");
      expect(() => deleteRoom(sql, PRIVATE_ROOM_ID)).toThrow("the private room stays");
    }));

  it("deletes the wires, set edges and asks of a deleted member, also as approver", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      for (const id of ["ana", "phone", "bob"]) putMember(sql, leaf(id));
      putMember(sql, set("admins"));
      addMemberEdge(sql, "admins", "ana");
      putWire(sql, wire("w-ana"));
      putWire(sql, wire("w-asks-phone", { who: "bob", asks: "phone" }));
      putWire(sql, wire("w-bob", { who: "bob" }));
      deleteMember(sql, "ana");
      deleteMember(sql, "phone");
      expect(wiresOn(sql, "room", "team").map((w) => w.id)).toEqual(["w-bob"]);
      expect(sql.exec("SELECT * FROM member_edges").toArray()).toEqual([]);
    }));

  it("checks wire targets and deletes the wires, values and job links of a deleted card", () =>
    withDb((sql) => {
      putMember(sql, leaf("ana"));
      putRoom(sql, room("team"));
      expect(() => putWire(sql, wire("w", { targetKind: "card", targetId: "missing" }))).toThrow(
        "wire target does not exist",
      );
      expect(() => putWire(sql, wire("w", { targetId: PRIVATE_ROOM_ID }))).toThrow(
        "the private room has no wires",
      );
      putCard(sql, card("app", "team"));
      putWire(sql, wire("w", { targetKind: "card", targetId: "app" }));
      putValue(sql, { cardId: "app", key: "TOKEN", value: "x", encrypted: true });
      putJob(sql, {
        id: "j",
        placeId: null,
        cardId: "app",
        kind: "deploy",
        caller: "ana",
        state: "succeeded",
        progress: null,
        summary: null,
        createdAt: NOW,
      });
      deleteCard(sql, "app");
      expect(getWire(sql, "w")).toBeNull();
      expect(getValue(sql, "app", "TOKEN")).toBeNull();
      expect(getJob(sql, "j")?.cardId).toBeNull();
    }));
});

describe("room depth <= 1", () => {
  it("refuses a folder inside a folder", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      putRoom(sql, room("folder", "team"));
      expect(() => putRoom(sql, room("deep", "folder"))).toThrow("room depth: the parent is a folder");
    }));

  it("refuses to move a room under a folder, or a room that has folders under another room", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      putRoom(sql, room("other"));
      putRoom(sql, room("folder", "team"));
      expect(() => putRoom(sql, room("other", "folder"))).toThrow("room depth: the parent is a folder");
      expect(() => putRoom(sql, room("team", "other"))).toThrow("room depth: the room has folders");
      putRoom(sql, room("folder", "other"));
      expect(sql.exec("SELECT parent_room_id FROM rooms WHERE id = 'folder'").one()).toEqual({
        parent_room_id: "other",
      });
    }));
});

describe("member sets", () => {
  it("refuse self-loops, cycles and edges under a leaf, and allow shared members", () =>
    withDb((sql) => {
      for (const id of ["a", "b", "c", "d"]) putMember(sql, set(id));
      putMember(sql, leaf("ana"));
      // The cycle trigger runs before the CHECK, so either one refuses a self-loop.
      expect(() => addMemberEdge(sql, "a", "a")).toThrow("SQLITE_CONSTRAINT");
      addMemberEdge(sql, "a", "b");
      addMemberEdge(sql, "b", "c");
      expect(() => addMemberEdge(sql, "c", "a")).toThrow("member edge: cycle");
      expect(() => addMemberEdge(sql, "ana", "a")).toThrow("member edge: the parent is not a set");
      addMemberEdge(sql, "a", "d");
      addMemberEdge(sql, "d", "c");
      addMemberEdge(sql, "c", "ana");
      expect(() => putMember(sql, leaf("a"))).toThrow("member kind does not change");
      expect(getMember(sql, "ana")).toEqual(leaf("ana"));
    }));
});

describe("timed wires", () => {
  it("give the next expiry and the wires that ended, through the ends_at index", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      putMember(sql, leaf("ana"));
      expect(nextWireExpiry(sql)).toBeNull();
      putWire(sql, wire("forever"));
      putWire(sql, wire("later", { endsAt: NOW + DAY }));
      putWire(sql, wire("now", { endsAt: NOW, ops: ["compose.logs"], needsPasskey: true }));
      putWire(sql, wire("past", { endsAt: NOW - 1 }));
      expect(nextWireExpiry(sql)).toBe(NOW - 1);
      expect(expiredWires(sql, NOW).map((w) => w.id)).toEqual(["past", "now"]);
      expect(expiredWires(sql, NOW - 1).map((w) => w.id)).toEqual(["past"]);
      expect(getWire(sql, "now")).toEqual(
        wire("now", { endsAt: NOW, ops: ["compose.logs"], needsPasskey: true }),
      );
      const plan = sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT ends_at FROM wires WHERE ends_at IS NOT NULL ORDER BY ends_at LIMIT 1",
        )
        .toArray()
        .map((row) => row.detail)
        .join("\n");
      expect(plan).toContain("wires_ends_at");
    }));
});

describe("asks", () => {
  const newAsk = (id: string, argsHash = id) => ({
    id,
    caller: "agent",
    shape: "call",
    target: "card:app",
    spec: { op: "compose.deploy" },
    argsHash,
    approver: "ana",
    expiresAt: NOW + DAY,
  });
  const setup = (sql: SqlStorage) => {
    putMember(sql, leaf("agent"));
    putMember(sql, leaf("ana"));
  };

  it("return the pending duplicate instead of a second ask", () =>
    withDb((sql) => {
      setup(sql);
      expect(createAsk(sql, newAsk("a1", "h"), NOW).kind).toBe("created");
      const again = createAsk(sql, newAsk("a2", "h"), NOW);
      expect(again).toMatchObject({ kind: "duplicate", ask: { id: "a1" } });
      expect(createAsk(sql, newAsk("a3", "other"), NOW).kind).toBe("created");
    }));

  it("cap the pending asks of a caller, and free a slot when one expires or is answered", () =>
    withDb((sql) => {
      setup(sql);
      for (let index = 0; index < PENDING_ASKS_PER_CALLER; index++)
        expect(createAsk(sql, newAsk(`a${index}`), NOW).kind).toBe("created");
      expect(createAsk(sql, newAsk("over"), NOW).kind).toBe("capped");
      expect(decideAsk(sql, "a0", "denied")?.state).toBe("denied");
      expect(decideAsk(sql, "a0", "approved")).toBeNull();
      expect(createAsk(sql, newAsk("fits"), NOW).kind).toBe("created");
      expect(createAsk(sql, newAsk("over"), NOW).kind).toBe("capped");
      sql.exec("UPDATE asks SET expires_at = ? WHERE id = 'a1'", NOW);
      // The expired ask frees its slot and its dedupe key.
      expect(createAsk(sql, newAsk("a1-again", "a1"), NOW).kind).toBe("created");
    }));
});

describe("pruning", () => {
  it("keeps changes of the last 90 days and the newest 5,000 (K-1503)", () =>
    withDb((sql) => {
      const add = (at: number) =>
        addChange(sql, { at, member: "ana", summary: "s", patch: [], undoes: null });
      add(NOW - 91 * DAY);
      for (let index = 0; index < CHANGES_KEPT_COUNT + 2; index++) add(NOW);
      expect(pruneChanges(sql, NOW)).toBe(3);
      expect(sql.exec<{ n: number }>("SELECT count(*) AS n FROM changes").one().n).toBe(CHANGES_KEPT_COUNT);
      const newest = add(NOW);
      expect(addChange(sql, { at: NOW, member: "ana", summary: "undo", patch: [], undoes: newest })).toBe(
        newest + 1,
      );
      expect(recentChanges(sql, 1)[0]?.undoes).toBe(newest);
    }));

  it("deletes finished jobs older than 30 days and keeps the ones that still run", () =>
    withDb((sql) => {
      const put = (id: string, createdAt: number, state: "running" | "failed") =>
        putJob(sql, {
          id,
          placeId: null,
          cardId: null,
          kind: "backup",
          caller: "ana",
          state,
          progress: { step: 1 },
          summary: null,
          createdAt,
        });
      put("old", NOW - 31 * DAY, "failed");
      put("old-running", NOW - 31 * DAY, "running");
      put("recent", NOW - DAY, "failed");
      expect(pruneJobs(sql, NOW)).toBe(1);
      expect(sql.exec("SELECT id FROM jobs ORDER BY id").toArray()).toEqual([
        { id: "old-running" },
        { id: "recent" },
      ]);
    }));
});

describe("state export", () => {
  it("has every table but values, passes and secrets", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      putCard(sql, card("store", "team"));
      putValue(sql, { cardId: "store", key: "KEY", value: "secret", encrypted: false });
      const rows = stateRows(sql);
      expect(Object.keys(rows).toSorted()).toEqual(
        Object.keys(TABLES)
          .filter((name) => !["values", "passes", "secrets"].includes(name))
          .toSorted(),
      );
      expect(JSON.stringify(rows)).not.toContain("secret");
      expect(getCard(sql, "store")).toEqual(card("store", "team"));
    }));
});
