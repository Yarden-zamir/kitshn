import { copiedRows, copyOf, returnInto } from "./copy.ts";
import { askBinding } from "@kitshn/core";
import { Command, commandStatus } from "../src/v3/kernel/commands.ts";
import {
  memberGeneration,
  changeIdentity,
  identitySnapshot,
  prepareIdentityRestore,
  toPolicyWire,
} from "../src/v3/db/identity-store.ts";
import { PRIVATE_IDENTITY_TABLES } from "../src/v3/db/identity-migration.ts";
import {
  CONSENT_WINDOW_MS,
  startConsent,
  consentView,
  decideConsent,
  type ConsentContext,
} from "../src/v3/oauth/pending.ts";
import type { ConsentRequest } from "../src/v3/oauth/authorization.ts";
import type { MemberId, WireId } from "@kitshn/core/client";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { EVERYONE_MEMBER_ID, KITSHN_ROOM_ID, PRIVATE_ROOM_ID, type CardId } from "@kitshn/core/client";
import { sampleSql, trackSql } from "../src/v3/db/cost.ts";
import { hasDailyBackupCards, restorePoints } from "../src/v3/kernel/backup.ts";
import { placements } from "../src/v3/kernel/workload-placement.ts";
import { buildWirePolicy } from "@kitshn/core/client";
import { loadGraph, omittedWires, toRoom, toMember, toCard } from "../src/v3/kernel/graph.ts";
import { cardAccess } from "../src/v3/kernel/connect.ts";
import { SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { MachineAccess } from "../src/v3/kernel/machine-access.ts";
import { visibleReleases } from "../src/v3/kernel/state.ts";
import { sqlCfKv } from "../src/v3/plugins/sql.ts";
import {
  ADDITIONS,
  IDENTITY_SCHEMA_VERSION,
  TABLES,
  V3_BASE_SCHEMA_VERSION,
  V3_SCHEMA_VERSION,
  additionsStamp,
  migrateV3,
} from "../src/v3/db/schema.ts";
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
  graphRows,
  graphRowsAt,
} from "../src/v3/db/store.ts";
import type { V3Db } from "./v3-db-worker.ts";
import { card as fixture } from "../src/v3/db/testkit.ts";
import * as store from "../src/v3/db/store.ts";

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

/** Runs `body` on a database without any table. */
const withEmpty = <R>(body: (sql: SqlStorage, storage: DurableObjectStorage) => R) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) =>
    body(state.storage.sql, state.storage),
  );

/** The schema of a release each, which an update has to bring to the schema of today. */
const olderDatabases = import.meta.glob<string>("./databases/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

const leaf = (id: string): Member => ({ id, kind: "leaf", verifier: "cf-access", externalId: id, body: {} });
const set = (id: string): Member => ({ id, kind: "set", body: {} });
const room = (id: string, parentRoomId: string | null = null) => ({
  id,
  parentRoomId,
  name: id,
});
const card = (id: string, roomId: string) =>
  fixture(id, { roomId, capabilities: { workload: { driver: "compose" } } });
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

it("counts late cursors without losing the cached graph", () =>
  withDb((sql) => {
    const graph = loadGraph(sql);
    const sample = trackSql(sql);
    for (let i = 0; i < 600; i++) sample.sql.exec("SELECT id FROM rooms LIMIT 1").toArray();
    expect(loadGraph(sample.sql)).toBe(graph);
    expect(sample.cost()).toMatchObject({ statements: 601, rowsRead: 601, truncated: false });
  }));

it("samples consumed rows and UTF-8 response size without logging request or response data", () =>
  withDb(async (sql) => {
    const random = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(1);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const data = { name: "private 🌱" };
      const read = () =>
        sampleSql(sql, "map", (db, json) => {
          expect(db.exec("SELECT ? AS name FROM rooms LIMIT 2", data.name).toArray()).toHaveLength(2);
          return json(data);
        });
      const sampled = read();
      const plain = read();
      expect(await sampled.text()).toEqual(await plain.text());
      expect(sampled.headers.get("content-type")).toBe(plain.headers.get("content-type"));
      expect(log.mock.calls).toEqual([
        [
          {
            event: "kitshn-sql",
            operation: "map",
            statements: 1,
            rowsRead: 2,
            rowsWritten: 0,
            truncated: false,
            responseBytes: new TextEncoder().encode(JSON.stringify(data)).length,
          },
        ],
      ]);
    } finally {
      random.mockRestore();
      log.mockRestore();
    }
  }));

it("plans backups only for placed Compose cards outside previews and stops at the first match", () =>
  withDb((sql) => {
    expect(hasDailyBackupCards(sql)).toBe(false);
    putCard(sql, fixture("host", { capabilities: { place: { kind: "machine" } } }));
    putCard(sql, fixture("site", { placeId: "host", capabilities: { workload: { driver: "site" } } }));
    const capabilities = { workload: { driver: "compose" } };
    putCard(sql, fixture("unplaced", { capabilities }));
    putCard(
      sql,
      fixture("preview", {
        placeId: "host",
        capabilities,
        links: [{ relation: "preview_of", toCardId: "unplaced", config: {} }],
      }),
    );
    expect(hasDailyBackupCards(sql)).toBe(false);
    for (let i = 0; i < 40; i++) putCard(sql, fixture("app" + i, { placeId: "host", capabilities }));
    const measured = trackSql(sql);
    expect(hasDailyBackupCards(measured.sql)).toBe(true);
    expect(measured.cost().rowsRead).toBeLessThan(20);
  }));

it("reads a graph in a fixed number of queries as the map grows", () =>
  withDb((sql) => {
    const measure = () => {
      const { sql: tracked, cost } = trackSql(sql);
      const graph = loadGraph(tracked);
      const { statements: coldReads, rowsRead: coldRows } = cost();
      for (let i = 0; i < 100; i++) expect(loadGraph(tracked)).toBe(graph);
      expect(cost().truncated).toBe(false);
      const hotRows = cost().rowsRead - coldRows;
      expect(hotRows).toBeLessThanOrEqual(200);
      return { reads: coldReads, graph, coldRows, hotRows };
    };
    const before = measure();
    for (let i = 0; i < 40; i++) {
      const id = "team-" + i;
      putRoom(sql, room(id));
      putMember(sql, {
        id: "person-" + i,
        kind: "leaf",
        verifier: "person",
        externalId: "person-" + i,
        body: {},
      });
      putCard(sql, card("card-" + i, id));
      putWire(sql, wire("wire-" + i, { targetId: id, who: "person-" + i }));
    }
    const after = measure();
    expect(after.graph.cards.size).toBe(before.graph.cards.size + 40);
    expect(after.graph.wires.size).toBe(before.graph.wires.size + 40);
    expect(after.reads).toBe(before.reads);
    expect(after.hotRows).toBe(before.hotRows);
    expect(after.coldRows).toBeGreaterThanOrEqual(160);
    expect(after.hotRows).toBe(100);
  }));

it("reuses the graph without retaining a rolled-back grant or skipping a cascade", () =>
  withDb((sql, storage) => {
    putRoom(sql, room("team"));
    putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: "ana", body: {} });
    const before = loadGraph(sql);
    expect(loadGraph(sql)).toBe(before);
    let temporary = "";
    expect(() =>
      storage.transactionSync(() => {
        putWire(sql, wire("aborted"));
        temporary = getMeta(sql, "graph_revision")!;
        expect(loadGraph(sql).wires.size).toBe(before.wires.size + 1);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    putWire(sql, wire("committed"));
    expect(getMeta(sql, "graph_revision")).not.toBe(temporary);
    expect([...loadGraph(sql).wires.values()].map((w) => w.id)).toContain("committed");
    expect([...loadGraph(sql).wires.values()].map((w) => w.id)).not.toContain("aborted");
    deleteRoom(sql, "team");
    expect(loadGraph(sql).wires.size).toBe(before.wires.size);
    const committed = loadGraph(sql);
    store.putMeta(sql, "storage_check", "1");
    expect(loadGraph(sql)).toBe(committed);
  }));

// A forwarding handle gives each wake a fresh SqlStorage identity, including for the migration checks.
function wake(sql: SqlStorage, storage: DurableObjectStorage) {
  const statements: string[] = [];
  const handle = new Proxy(sql, {
    get(target, key) {
      if (key !== "exec") return Reflect.get(target, key, target);
      return (statement: string, ...args: SqlStorageValue[]) => {
        statements.push(statement);
        return target.exec(statement, ...args);
      };
    },
  });
  const measured = trackSql(handle);
  const version = migrateV3({ sql: measured.sql, transactionSync: storage.transactionSync.bind(storage) });
  return { handle, version, statements, cost: measured.cost() };
}

function wokenGraph(sql: SqlStorage, storage: DurableObjectStorage) {
  const tracked = trackSql(wake(sql, storage).handle);
  return { graph: loadGraph(tracked.sql), rows: tracked.cost().rowsRead };
}

it("reads a woken graph from its stored snapshot only while the revision holds", () =>
  withDb((sql, storage) => {
    const woken = () => wokenGraph(sql, storage);
    putRoom(sql, room("team"));
    putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: "ana", body: {} });
    for (let i = 0; i < 40; i++) putCard(sql, card("card-" + i, "team"));
    const first = woken();
    expect(first.rows).toBeGreaterThan(40);
    const second = woken();
    expect(second.rows).toBe(2);
    expect(second.graph.cards.size).toBe(first.graph.cards.size);
    expect([...second.graph.cards.keys()]).toEqual([...first.graph.cards.keys()]);
    expect(() =>
      storage.transactionSync(() => {
        putWire(sql, wire("aborted"));
        expect(woken().graph.wires.size).toBe(first.graph.wires.size + 1);
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(woken().graph.wires.size).toBe(first.graph.wires.size);
    putWire(sql, wire("committed"));
    const changed = woken();
    expect(changed.rows).toBeGreaterThan(2);
    expect([...changed.graph.wires.keys()]).toContain("committed");
    expect(woken()).toMatchObject({ rows: 2 });
    expect([...woken().graph.wires.keys()]).toContain("committed");
  }));

it("rebuilds snapshots with a different format, schema, or additions stamp", () =>
  withDb((sql, storage) => {
    putRoom(sql, room("team"));
    loadGraph(sql);
    const snapshot = getMeta(sql, "graph_snapshot")!;
    const [header, body] = snapshot.split("\n");
    const prefix = JSON.parse(header!) as string[];
    expect(prefix).toEqual([
      expect.any(String),
      getMeta(sql, "v3_schema_version"),
      getMeta(sql, "v3_additions"),
      getMeta(sql, "graph_revision"),
    ]);
    for (const index of [0, 1, 2]) {
      const changed = prefix.with(index, "other");
      store.putMeta(sql, "graph_snapshot", JSON.stringify(changed) + "\n" + body);
      expect(wokenGraph(sql, storage).rows).toBeGreaterThan(2);
      expect(getMeta(sql, "graph_snapshot")).toBe(snapshot);
    }
    const before = loadGraph(sql);
    migrateV3(storage, "activate-identity");
    expect(loadGraph(sql)).not.toBe(before);
    expect(getMeta(sql, "graph_snapshot")).not.toBe(snapshot);
  }));

describe("the ordinary rules and combined approvals read one map", () => {
  const seed = (sql: SqlStorage, storage: DurableObjectStorage) => {
    migrateV3(storage, "activate-identity");
    putRoom(sql, room("team"));
    for (const id of ["ana", "bob"])
      putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id, body: {} });
    putCard(sql, card("app", "team"));
    putWire(sql, wire("first"));
  };
  /** One handle for all readers of a test, because what kitshn keeps in memory belongs to a handle. */
  const readers = new WeakMap<SqlStorage, { readonly handle: SqlStorage; tables: string[] }>();
  const readerOf = (sql: SqlStorage) => {
    const had = readers.get(sql);
    if (had) return had;
    const made = {
      tables: [] as string[],
      handle: new Proxy(sql, {
        get: (target, key) =>
          key !== "exec"
            ? Reflect.get(target, key, target)
            : (statement: string, ...args: SqlStorageValue[]) => {
                const [, table] =
                  /^SELECT .* FROM (\w+)(?: w LEFT JOIN .*)? ORDER BY /.exec(
                    statement.replace(/\s+/g, " "),
                  ) ?? [];
                if (table) made.tables.push(table);
                return target.exec(statement, ...args);
              },
      }),
    };
    readers.set(sql, made);
    return made;
  };
  /** What both readers see, whoever comes first, and each table that they read for it. */
  const both = (sql: SqlStorage, order: readonly ("ordinary" | "combined")[]) => {
    const reader = readerOf(sql);
    reader.tables = [];
    const found = { ordinary: [] as string[], combined: [] as string[] };
    for (const each of order)
      found[each] =
        each === "ordinary"
          ? [...loadGraph(reader.handle).wires.keys()].sort()
          : identitySnapshot(reader.handle)
              .wires.map(({ id }) => id)
              .sort();
    return { ...found, tables: reader.tables };
  };
  const ORDERS = [
    ["ordinary", "combined"],
    ["combined", "ordinary"],
  ] as const;
  for (const order of ORDERS) {
    it(`reads only the changed table, and once, ${order[0]} first`, () =>
      withDb((sql, storage) => {
        seed(sql, storage);
        both(sql, order);
        expect(both(sql, order).tables).toEqual([]);
        putWire(sql, wire("second"));
        const { ordinary, combined, tables } = both(sql, order);
        expect([ordinary, combined]).toEqual([
          ["first", "second"],
          ["first", "second"],
        ]);
        expect(tables).toEqual(["wires"]);
        expect(both(sql, order).tables).toEqual([]);
      }));
    it(`sees the same moment in a transaction, and the one before after it is taken back, ${order[0]} first`, () =>
      withDb((sql, storage) => {
        seed(sql, storage);
        const before = both(sql, order);
        const seenInside: unknown[] = [];
        expect(() =>
          storage.transactionSync(() => {
            putWire(sql, wire("tried"));
            const { ordinary, combined } = both(sql, order);
            seenInside.push(ordinary, combined);
            sql.exec("DELETE FROM wires WHERE id='first'");
            const after = both(sql, order);
            seenInside.push(after.ordinary, after.combined);
            throw new Error("rollback");
          }),
        ).toThrow("rollback");
        expect(seenInside).toEqual([["first", "tried"], ["first", "tried"], ["tried"], ["tried"]]);
        const { ordinary, combined } = both(sql, order);
        expect([ordinary, combined]).toEqual([before.ordinary, before.combined]);
        // Another change after it never meets the rows of the one that was taken back.
        putWire(sql, wire("kept"));
        const next = both(sql, order);
        expect([next.ordinary, next.combined]).toEqual([
          ["first", "kept"],
          ["first", "kept"],
        ]);
      }));
  }
  it("reads no table after a sleep, and all of them after a change meanwhile", () =>
    withDb((sql, storage) => {
      seed(sql, storage);
      both(sql, ORDERS[0]);
      const asleep = () => wake(sql, storage).handle;
      const woken = trackSql(asleep());
      expect(identitySnapshot(woken.sql).wires.map(({ id }) => id)).toEqual(["first"]);
      expect(loadGraph(woken.sql).wires.size).toBe(1);
      expect(woken.cost().rowsRead).toBeLessThan(8);
      sql.exec("DELETE FROM wires WHERE id='first'");
      const later = asleep();
      expect(identitySnapshot(later).wires).toEqual([]);
      expect(loadGraph(later).wires.size).toBe(0);
    }));
  it("sees a change of the trust, which changes what a share needs", () =>
    withDb((sql, storage) => {
      seed(sql, storage);
      putWire(sql, wire("proved", { needsPasskey: true }));
      expect(both(sql, ORDERS[1]).ordinary).toContain("proved");
      sql.exec("UPDATE trust_settings SET default_age_ms=1000 WHERE id=1");
      // The ordinary rules know only the window of ten minutes, so this share gives nothing there.
      for (const order of ORDERS) {
        const { ordinary, combined } = both(sql, order);
        expect(ordinary).not.toContain("proved");
        expect(combined).toContain("proved");
      }
    }));
  it("reads only what changed again, also in a kitshn that came back from a copy", async () => {
    const copy = await withDb((sql, storage) => {
      seed(sql, storage);
      return copyOf(sql);
    });
    await withEmpty(async (sql, storage) => {
      await returnInto(storage, copy);
      expect(graphRowsAt(readerOf(sql).handle, getMeta(sql, "graph_revision"))).toEqual(
        graphRowsAt(sql, null),
      );
      // The first change after it does not know the tables apart.
      putRoom(sql, room("one"));
      both(sql, ORDERS[0]);
      putRoom(sql, room("two"));
      expect(both(sql, ORDERS[0]).tables).toEqual(["rooms"]);
    });
  });
  it("neither reader changes the rows that both use", () =>
    withDb((sql, storage) => {
      seed(sql, storage);
      const { handle } = readerOf(sql);
      const raw = graphRowsAt(handle, getMeta(sql, "graph_revision"));
      const freeze = (value: unknown): void => {
        if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
        Object.freeze(value);
        Object.values(value).forEach(freeze);
      };
      freeze(raw);
      const text = JSON.stringify(raw);
      const { ordinary, combined } = both(sql, ORDERS[0]);
      expect([ordinary, combined]).toEqual([["first"], ["first"]]);
      expect(graphRowsAt(handle, getMeta(sql, "graph_revision"))).toBe(raw);
      expect(JSON.stringify(raw)).toBe(text);
    }));
});

it("runs the Worker's Wire and capability checks on snapshot hits", () =>
  withDb((sql, storage) => {
    migrateV3(storage, "activate-identity");
    putRoom(sql, room("team"));
    putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: "ana", body: {} });
    putCard(sql, card("calendar", "team"));
    putWire(sql, wire("grant", { needsPasskey: true }));
    loadGraph(sql);
    expect(wokenGraph(sql, storage).rows).toBe(2);
    const snapshot = getMeta(sql, "graph_snapshot")!;
    for (const [from, to, error] of [
      ['"level":"use"', '"level":"unsupported"', "unexpected value"],
      ['"capability":"workload"', '"capability":"unknown"', "bad capability"],
      ['"requirements_id":null', '"requirements_id":"grant"', "Incomplete extended Wire"],
    ] as const) {
      const changed = snapshot.replace(from, to);
      expect(changed).not.toBe(snapshot);
      store.putMeta(sql, "graph_snapshot", changed);
      expect(() => wokenGraph(sql, storage)).toThrow(error);
    }
    // The ordinary kernel cannot enforce another verification window, so the Wire grants nothing.
    store.putMeta(sql, "graph_snapshot", snapshot.replace(/"defaultAge":\d+/, '"defaultAge":0'));
    expect(wokenGraph(sql, storage).graph.wires.has("grant" as WireId)).toBe(false);
  }));

it("reads combined requirements from a snapshot hit as it does from the rows", () =>
  withDb((sql, storage) => {
    migrateV3(storage, "activate-identity");
    putRoom(sql, room("team"));
    for (const id of ["ana", "bob"])
      putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id, body: {} });
    const extended = (id: string, approvers: string[]) => ({
      id,
      targetKind: "room" as const,
      targetId: "team",
      who: "bob",
      level: "use" as const,
      ops: null,
      endsAt: null,
      requirements: approvers.map((memberId) => ({
        kind: "approval" as const,
        self: true,
        memberId: memberId as MemberId,
      })),
    });
    const { revision } = identitySnapshot(sql);
    changeIdentity(
      storage,
      { revision, wires: [extended("one", ["ana"]), extended("both", ["ana", "bob"])] },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
    const read = (graph: ReturnType<typeof loadGraph>) => ({
      wires: [...graph.wires.values()],
      omitted: omittedWires(graph),
    });
    const rows = read(loadGraph(sql));
    const woken = wokenGraph(sql, storage);
    expect(woken.rows).toBe(2);
    expect(read(woken.graph)).toEqual(rows);
    expect(rows).toMatchObject({ wires: [{ id: "one", asks: "ana" }], omitted: 1 });
  }));

it("serves fresh rows when SQLite refuses a snapshot write and retries on the next wake", () =>
  withDb((sql, storage) => {
    loadGraph(sql);
    const stale = getMeta(sql, "graph_snapshot");
    putRoom(sql, room("team"));
    sql.exec(`CREATE TRIGGER full_snapshot BEFORE INSERT ON meta WHEN NEW.key='graph_snapshot'
              BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END`);
    expect([...loadGraph(sql).rooms.keys()]).toContain("team");
    expect(getMeta(sql, "graph_snapshot")).toBe(stale);
    sql.exec("DROP TRIGGER full_snapshot");
    expect([...wokenGraph(sql, storage).graph.rooms.keys()]).toContain("team");
    expect(getMeta(sql, "graph_snapshot")).not.toBe(stale);
    expect(wokenGraph(sql, storage).rows).toBe(2);
  }));

describe("private OAuth storage", () => {
  const hash = "a".repeat(64);
  const insertRequest = (sql: SqlStorage, id: string) => {
    sql.exec(
      `INSERT INTO oauth_auth_requests
      (id,client_id,redirect_uri,redirect_host,state_param,browser_hash,issuer,resource,scope,allows_refresh,
       code_challenge,code_challenge_method,initiator_id,status,created_at,expires_at)
      VALUES (?,'client','https://app.example/cb','app.example','private-state',?,
        'https://home.example','https://home.example/oauth/mcp','mcp:read',1,?,'S256','ana','proposed',?,?)`,
      id,
      hash,
      "X".repeat(43),
      NOW,
      NOW + 60000,
    );
  };
  const seed = (sql: SqlStorage) => {
    putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: "ana", body: {} });
    putMember(sql, { id: "delegated", kind: "leaf", verifier: "oauth", externalId: "connection", body: {} });
    putRoom(sql, room("team"));
    putCard(sql, card("calendar", "team"));
    putWire(sql, wire("ordinary"));
    putWire(
      sql,
      wire("delegated-read", {
        who: "delegated",
        targetKind: "card",
        targetId: "calendar",
        level: "view",
        ops: ["card.read"],
        endsAt: NOW + DAY,
      }),
    );
    sql.exec(
      `INSERT INTO oauth_clients
      (client_id, kind, client_name, redirect_uris, token_endpoint_auth_method, allows_refresh, metadata, created_at, last_used_at)
      VALUES ('client','dcr','Example','["https://app.example/cb"]','none',1,'{}',?,?)`,
      NOW,
      NOW,
    );
    insertRequest(sql, "request");
    sql.exec(
      `INSERT INTO oauth_connections
      (id,client_id,client_name,redirect_host,issuer,resource,scope,allows_refresh,card_ids,member_id,granted_by,state,created_at,expires_at)
      VALUES ('connection','client','Example','app.example','https://home.example','https://home.example/oauth/mcp',
        'mcp:read',1,'["calendar"]','delegated','ana','connected',?,?)`,
      NOW,
      NOW + DAY,
    );
    sql.exec(
      `INSERT INTO oauth_tokens
      (token_hash,connection_id,kind,family_id,generation,issuer,resource,issued_at,expires_at)
      VALUES (?,'connection','access','family',1,'https://home.example','https://home.example/oauth/mcp',?,?)`,
      "b".repeat(64),
      NOW,
      NOW + 60000,
    );
  };

  it("adds strict private tables to a current store without changing the version or losing data on restart", () =>
    withDb((sql, storage) => {
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      for (const name of ["oauth_tokens", "oauth_auth_requests", "oauth_connections", "oauth_clients"])
        sql.exec(`DROP TABLE ${name}`);
      putMember(sql, leaf("legacy"));
      const version = getMeta(sql, "v3_schema_version");
      migrateV3(storage);
      seed(sql);
      migrateV3(storage);
      expect(getMeta(sql, "v3_schema_version")).toBe(version);
      expect(getMember(sql, "legacy")).toEqual(leaf("legacy"));
      const definitions = sql
        .exec<{ name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE type='table' AND name GLOB 'oauth_*'",
        )
        .toArray();
      expect(definitions).toHaveLength(4);
      for (const table of definitions) {
        expect(table.sql).toContain("STRICT, WITHOUT ROWID");
        expect(sql.exec(`SELECT 1 FROM ${table.name}`).toArray()).toHaveLength(1);
      }
      expect(
        sql.exec("SELECT browser_hash,state_param,allows_refresh FROM oauth_auth_requests").one(),
      ).toEqual({ browser_hash: hash, state_param: "private-state", allows_refresh: 1 });
    }));

  it("rejects plaintext credentials, broader scopes, invalid selections and duplicate code digests", () =>
    withDb((sql) => {
      seed(sql);
      for (const assignment of [
        "browser_hash='raw-cookie'",
        "code_hash='raw-code'",
        "scope='mcp:write'",
        "code_challenge_method='plain'",
        "status='approved_awaiting_return'",
        "allows_refresh=2",
        "resource='https://elsewhere.example/oauth/mcp'",
      ])
        expect(() => sql.exec(`UPDATE oauth_auth_requests SET ${assignment}`)).toThrow("CHECK");
      for (const assignment of [
        "scope='mcp:write'",
        "card_ids='[]'",
        "card_ids='{}'",
        "expires_at=created_at",
      ])
        expect(() => sql.exec(`UPDATE oauth_connections SET ${assignment}`)).toThrow("CHECK");
      expect(() => sql.exec("UPDATE oauth_tokens SET token_hash='raw-token'")).toThrow("CHECK");
      expect(() =>
        sql.exec("UPDATE oauth_clients SET token_endpoint_auth_method='client_secret_basic'"),
      ).toThrow("CHECK");
      insertRequest(sql, "other");
      sql.exec(
        `UPDATE oauth_auth_requests SET status='code_issued',card_ids='["calendar"]',grant_expires_at=?,
        code_hash=?,code_issued_at=?,code_expires_at=? WHERE id='request'`,
        NOW + DAY,
        hash,
        NOW,
        NOW + 30000,
      );
      expect(() => sql.exec("UPDATE oauth_auth_requests SET code_hash=? WHERE id='other'", hash)).toThrow(
        "UNIQUE",
      );
    }));

  it("keeps private data, delegated Members, Wires and pending consent out of ordinary restores", () =>
    withDb((sql) => {
      seed(sql);
      putMember(sql, set("group"));
      for (const id of ["private-ask", "ordinary-ask"])
        createAsk(
          sql,
          {
            id,
            caller: "ana",
            approver: "ana",
            shape: "call",
            target: "card:calendar",
            spec: {},
            argsHash: id,
            expiresAt: NOW + DAY,
          },
          NOW,
        );
      sql.exec("UPDATE oauth_auth_requests SET ask_id='private-ask'");
      expect([...loadGraph(sql).wires.keys()]).toContain("delegated-read");
      const rows = copiedRows(sql);
      expect(JSON.stringify(rows)).not.toMatch(
        /private-state|delegated|private-ask|oauth_|graph_snapshot|graph_revision/,
      );
      expect(rows.members.map((row) => row["id"])).toEqual(expect.arrayContaining(["ana", "group"]));
      expect(rows.wires.map((row) => row["id"])).toEqual(["ordinary"]);
      expect(rows).not.toHaveProperty("asks");
      expect(getWire(sql, "delegated-read")).not.toBeNull();
    }));

  it("brings back no delegated grant, also while the connection still holds", async () => {
    const copy = await withDb((sql) => {
      seed(sql);
      expect([...loadGraph(sql).wires.keys()]).toContain("delegated-read");
      return copyOf(sql);
    });
    await withEmpty(async (sql, storage) => {
      await returnInto(storage, copy);
      expect(sql.exec("SELECT id FROM members WHERE verifier='oauth'").toArray()).toHaveLength(0);
      expect(getWire(sql, "delegated-read")).toBeNull();
      for (const graph of [loadGraph(sql), wokenGraph(sql, storage).graph]) {
        expect(
          [...graph.members.values()].filter((m) => m.kind === "leaf" && m.verifier === "oauth"),
        ).toHaveLength(0);
        expect([...graph.wires.keys()]).toContain("ordinary");
        expect([...graph.wires.keys()]).not.toContain("delegated-read");
      }
    });
  });

  it("preserves the audit row on Member removal and cascades grantor deletion to credentials", () =>
    withDb((sql) => {
      seed(sql);
      expect(() => sql.exec("DELETE FROM oauth_clients")).toThrow("FOREIGN KEY");
      sql.exec("UPDATE oauth_connections SET state='revoked', revoked_at=?", NOW + 1);
      deleteMember(sql, "delegated");
      expect(getWire(sql, "delegated-read")).toBeNull();
      expect(sql.exec("SELECT member_id,state FROM oauth_connections").one()).toEqual({
        member_id: null,
        state: "revoked",
      });
      deleteMember(sql, "ana");
      for (const table of ["oauth_auth_requests", "oauth_connections", "oauth_tokens"])
        expect(sql.exec(`SELECT 1 FROM ${table}`).toArray()).toEqual([]);
    }));
});

describe("migrateV3", () => {
  it("wakes schemas 20 and 21 without catalog scans and repairs missing compatible additions", () =>
    withDb((sql, storage) => {
      store.putMeta(sql, "v3_schema_version", String(V3_SCHEMA_VERSION));
      for (const version of [V3_SCHEMA_VERSION, IDENTITY_SCHEMA_VERSION]) {
        if (version === IDENTITY_SCHEMA_VERSION) migrateV3(storage, "activate-identity");
        const result = wake(sql, storage);
        expect(result.version).toBe(version);
        expect(
          result.statements.filter((statement) => /sqlite_master|sqlite_schema/i.test(statement)),
        ).toEqual([]);
        expect(result.cost.rowsWritten).toBe(0);
        expect(result.cost.rowsRead).toBeLessThanOrEqual(3);
      }
      sql.exec("DROP INDEX jobs_active");
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      expect(wake(sql, storage).version).toBe(IDENTITY_SCHEMA_VERSION);
      expect(sql.exec("SELECT 1 FROM sqlite_master WHERE name='jobs_active'").toArray()).toHaveLength(1);
      expect(wake(sql, storage).cost.rowsWritten).toBe(0);
      sql.exec("DROP TABLE request_prompts");
      expect(() => wake(sql, storage)).toThrow("incomplete");
    }));

  it("asks for the tables of combined approvals once after a start, and never remembers an activation that is taken back", () =>
    withDb((sql, storage) => {
      const again = (of: SqlStorage) => {
        const meter = trackSql(of);
        return { enabled: store.identityEnabled(meter.sql), rows: meter.cost().rowsRead };
      };
      expect(again(wake(sql, storage).handle)).toEqual({ enabled: false, rows: 1 });
      const running = wake(sql, storage).handle;
      const activate = (after: () => void) =>
        storage.transactionSync(() => {
          migrateV3(
            { sql: running, transactionSync: storage.transactionSync.bind(storage) },
            "activate-identity",
          );
          expect(again(running).enabled).toBe(true);
          after();
        });
      expect(() =>
        activate(() => {
          throw new Error("back");
        }),
      ).toThrow("back");
      expect(again(running)).toEqual({ enabled: false, rows: 1 });
      activate(() => {});
      expect(again(running)).toEqual({ enabled: true, rows: 1 });
      expect(again(wake(sql, storage).handle)).toEqual({ enabled: true, rows: 0 });
    }));

  it("moves the KV namespaces that kitshn 2 kept for the cards that exist, once", () =>
    withDb((sql, storage) => {
      sql.exec(
        "CREATE TABLE worker_storage (card_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, cf_id TEXT NOT NULL)",
      );
      sql.exec(`INSERT INTO worker_storage VALUES ('app', 'kv', 'CACHE', 'old-cache'), ('app', 'kv', 'CACHE', 'second'),
        ('app', 'kv', 'STATE', 'old-state'), ('app', 'kv', 'EMPTY', ''), ('app', 'd1', 'DB', 'db'),
        ('gone', 'kv', 'CACHE', 'of-no-card')`);
      putCard(sql, fixture("app", {}));
      const kv = sqlCfKv(sql);
      kv.put("app" as CardId, "STATE", "new-state");
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      expect(wake(sql, storage).cost.rowsWritten).toBeGreaterThan(0);
      expect(kv.list("app" as CardId)).toEqual([
        { name: "CACHE", namespaceId: "old-cache" },
        { name: "STATE", namespaceId: "new-state" },
      ]);
      expect(kv.get("app" as CardId, "CACHE")).toBe("old-cache");
      expect(kv.list("gone" as CardId)).toEqual([]);
      expect(wake(sql, storage).cost.rowsWritten).toBe(0);
      expect(sql.exec("SELECT 1 FROM worker_storage").toArray()).toHaveLength(6);
    }));

  // A new database gets `TABLES`, `TRIGGERS` and `INDEXES`, and an older one only `ADDITIONS`.
  it.each(Object.keys(olderDatabases))("turns %s into the database of a new kitshn", async (file) => {
    const objectsOf = (sql: SqlStorage) =>
      sql
        .exec<{ name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB '_cf_*' ORDER BY name",
        )
        .toArray()
        // A column that came later stands at the end, and SQLite quotes the name of a renamed table, so only the words count.
        .map(
          (each) =>
            `${each.name}: ${each.sql
              .replaceAll('"', "")
              .split(/[\s,()]+/)
              .toSorted()
              .join(" ")}`,
        );
    const fresh = await withDb(objectsOf);
    await withEmpty((sql, storage) => {
      sql.exec(olderDatabases[file]!);
      store.putMeta(sql, "v3_schema_version", String(V3_BASE_SCHEMA_VERSION));
      migrateV3(storage);
      expect(objectsOf(sql)).toEqual(fresh);
    });
  });

  it("gives every other list of additions another stamp", () => {
    const [first, second, ...rest] = ADDITIONS;
    const at = ADDITIONS.findIndex((each) => typeof each === "object" && "run" in each);
    const nested = ADDITIONS[at] as { when: string; run: readonly string[] };
    const lists = [
      ADDITIONS,
      [...ADDITIONS, "CREATE INDEX IF NOT EXISTS one_more ON cards(name)"],
      ADDITIONS.slice(1),
      [second!, first!, ...rest],
      [TABLES.site_drops + " ", second!, ...rest],
      ADDITIONS.with(at, { ...nested, run: [...nested.run, "DROP INDEX IF EXISTS gone"] }),
    ];
    expect(new Set(lists.map(additionsStamp)).size).toBe(lists.length);
    expect(additionsStamp([...ADDITIONS])).toBe(additionsStamp(ADDITIONS));
  });

  it("changes a current store only through the additions that make its stamp", () =>
    withDb((sql, storage) => {
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      const listed = new Set(
        ADDITIONS.flatMap((each) => (typeof each === "string" ? each : "run" in each ? each.run : each.sql)),
      );
      const { statements } = wake(sql, storage);
      const writes = statements.filter((statement) => !/^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(statement));
      expect(writes.length).toBeGreaterThan(50);
      // A statement here runs in `migrateV3` beside `ADDITIONS`, so no stamp would tell older stores to run it.
      expect(writes.filter((statement) => !listed.has(statement))).toEqual([
        "INSERT OR REPLACE INTO meta (key,value) VALUES ('v3_additions',?)",
      ]);
    }));

  it.each(["sql-budget-5", "sql-budget-6", "sql-budget-7", additionsStamp(ADDITIONS.slice(1)), null])(
    "runs the additions once on a store with the stamp %s",
    (stamp) =>
      withDb((sql, storage) => {
        const indexes = ["site_card", "asks_page", "cf_access_host", "cf_retry"];
        for (const index of indexes) sql.exec("DROP INDEX " + index);
        sql.exec("CREATE INDEX caller_releases ON site_releases(caller,revision DESC)");
        sql.exec("DELETE FROM meta WHERE key='v3_additions'");
        if (stamp !== null) store.putMeta(sql, "v3_additions", stamp);
        expect(wake(sql, storage).cost.rowsWritten).toBeGreaterThan(0);
        expect(getMeta(sql, "v3_additions")).toBe(additionsStamp(ADDITIONS));
        const names = sql
          .exec("SELECT name FROM sqlite_master WHERE type='index'")
          .toArray()
          .map((row) => row.name);
        expect(names).toEqual(expect.arrayContaining(indexes));
        expect(names).not.toContain("caller_releases");
        for (let again = 0; again < 2; again++) expect(wake(sql, storage).cost.rowsWritten).toBe(0);
      }),
  );

  it("keeps guests out of All people on a store from before guests, and lets a full Member in", () =>
    withDb((sql, storage) => {
      const person = (id: string, name: string, guest = false) =>
        putMember(sql, {
          id,
          kind: "leaf",
          verifier: "person",
          externalId: id,
          body: { name, ...(guest && { guest }) },
        });
      // The triggers of schema 12, which know no guest.
      for (const trigger of [
        "members_kernel_sets_insert",
        "member_edges_no_guest",
        "members_guest_is_person",
        "members_guest_leaves_sets",
      ])
        sql.exec("DROP TRIGGER " + trigger);
      sql.exec(`CREATE TRIGGER members_kernel_sets_insert AFTER INSERT ON members WHEN NEW.verifier = 'person'
        BEGIN INSERT INTO member_edges VALUES ('all:people', NEW.id); END`);
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      person("old", "Old");
      const version = getMeta(sql, "v3_schema_version");
      migrateV3(storage);
      expect(getMeta(sql, "v3_schema_version")).toBe(version);
      const people = () => [...store.membersOf(sql, "all:people")];
      person("dana", "dana@example.com", true);
      person("full", "Full");
      expect(people()).toEqual(["full", "old"]);
      putMember(sql, set("group"));
      expect(() => addMemberEdge(sql, "group", "dana")).toThrow("a guest joins no set or identity");
      expect(() =>
        putMember(sql, {
          id: "bot",
          kind: "leaf",
          verifier: "token",
          externalId: "bot",
          body: { guest: true },
        }),
      ).toThrow("only a person");
      // The mark alone decides: a rename keeps them out, and without it they are in.
      person("dana", "Dana", true);
      expect(people()).toEqual(["full", "old"]);
      person("dana", "Dana");
      expect(people()).toEqual(["dana", "full", "old"]);
    }));

  it("guards OAuth membership on an existing store without rewriting legacy leaves or raising the version", () =>
    withDb((sql, storage) => {
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      sql.exec("DROP TRIGGER member_edges_no_oauth");
      sql.exec("DROP TRIGGER members_no_oauth_conversion");
      const version = getMeta(sql, "v3_schema_version");
      putMember(sql, leaf("legacy"));
      putMember(sql, set("group"));
      putMember(sql, { id: "identity", kind: "identity", body: {} });
      addMemberEdge(sql, "group", "legacy");
      migrateV3(storage);
      migrateV3(storage);
      expect(getMeta(sql, "v3_schema_version")).toBe(version);
      const app = { id: "app", kind: "leaf", verifier: "oauth", externalId: "app", body: {} } as const;
      putMember(sql, app);
      expect(getMember(sql, "app")).toEqual(app);
      expect(() => putMember(sql, { ...app, id: "legacy", externalId: "other" })).toThrow("cannot change");
      expect(() => putMember(sql, leaf("app"))).toThrow("cannot change");
      for (const holder of ["group", "identity"])
        expect(() => addMemberEdge(sql, holder, "app")).toThrow("cannot join");
      expect(store.membersOf(sql, "group")).toEqual(["legacy"]);
      expect(getMember(sql, "legacy")).toEqual(leaf("legacy"));
      expect(sql.exec("SELECT set_id FROM member_edges WHERE member_id='app'").toArray()).toEqual([]);
    }));

  it("indexes Undo links, failures and terminal deliveries without scanning unrelated rows", () =>
    withDb((sql) => {
      putMember(sql, leaf("ana"));
      sql.exec(
        "INSERT INTO event_subscriptions(id,owner,event_type,subject_kind,subject_id,spec,created_at,updated_at) VALUES ('sub','ana','job.ended','card','app','{}',1,1)",
      );
      const seq = "WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<100) ";
      sql.exec(
        seq +
          "INSERT INTO jobs(id,kind,caller,state,created_at) SELECT 'j'||x,'exec.run','ana',CASE x WHEN 1 THEN 'failed' WHEN 2 THEN 'lost' ELSE 'succeeded' END,x FROM seq",
      );
      sql.exec(
        seq +
          "INSERT INTO changes(id,at,member,summary,patch,undoes) SELECT x,x,'ana','demo','[]',CASE WHEN x=2 THEN 1 END FROM seq",
      );
      sql.exec(
        seq +
          "INSERT INTO deliveries(id,subscription_id,event_source,event_id,event,state,created_at,updated_at,next_at) SELECT 'd'||x,'sub','demo','id'||x,'{}',CASE WHEN x=1 THEN 'pending' ELSE 'succeeded' END,1,x,CASE WHEN x=1 THEN x END FROM seq",
      );
      const measured = trackSql(sql);
      const db = measured.sql;
      expect(db.exec("SELECT id FROM changes WHERE undoes = ?", 1).toArray()).toEqual([{ id: 2 }]);
      expect(
        db
          .exec(
            "SELECT id FROM jobs WHERE state='failed' AND created_at > ? ORDER BY created_at DESC,id LIMIT 10",
            0,
          )
          .toArray(),
      ).toEqual([{ id: "j1" }]);
      expect(
        db
          .exec(
            "SELECT id FROM deliveries WHERE state NOT IN ('pending','leased') AND updated_at < ? LIMIT 250",
            3,
          )
          .toArray(),
      ).toEqual([{ id: "d2" }]);
      expect(measured.cost().rowsRead).toBeLessThan(30);
    }));
  it("creates every table once, records its version, and turns foreign keys on", () =>
    withDb((sql, storage) => {
      expect(migrateV3(storage)).toBe(V3_BASE_SCHEMA_VERSION);
      expect(putMetaIfAbsent(sql, "ask_binding_seed", "first")).toBe("first");
      expect(putMetaIfAbsent(sql, "ask_binding_seed", "second")).toBe("first");
      expect(getMeta(sql, "ask_binding_seed")).toBe("first");
      const tables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
        )
        .toArray()
        .map((row) => row.name)
        .filter((name) => name !== "sqlite_sequence");
      expect(tables.toSorted()).toEqual(Object.keys(TABLES).toSorted());
      expect(getMeta(sql, "v3_schema_version")).toBe(String(V3_BASE_SCHEMA_VERSION));
      expect(sql.exec<{ foreign_keys: number }>("PRAGMA foreign_keys").one().foreign_keys).toBe(1);
      expect(sql.exec("SELECT id FROM rooms ORDER BY id").toArray()).toEqual([
        { id: KITSHN_ROOM_ID },
        { id: PRIVATE_ROOM_ID },
      ]);
      expect(() => deleteRoom(sql, KITSHN_ROOM_ID)).toThrow("the kitshn room stays");
    }));

  it("keeps the built-in Member everyone as it is", () =>
    withDb((sql) => {
      expect(() => deleteMember(sql, EVERYONE_MEMBER_ID)).toThrow("the everyone member stays");
      expect(() => putMember(sql, { ...leaf(EVERYONE_MEMBER_ID), body: { name: "x" } })).toThrow(
        "the everyone member does not change",
      );
      expect(() =>
        putMember(sql, { id: "anon", kind: "leaf", verifier: "everyone", externalId: "anon", body: {} }),
      ).toThrow("only the everyone member has the everyone verifier");
      putMember(sql, leaf("bea"));
      expect(() => sql.exec("UPDATE members SET verifier = 'everyone' WHERE id = 'bea'")).toThrow(
        "only the everyone member has the everyone verifier",
      );
    }));

  it("fills the automated sets from the leaves, and nobody changes or deletes one", () =>
    withDb((sql) => {
      const put = (id: string, verifier: string, externalId = id) =>
        putMember(sql, { id, kind: "leaf", verifier, externalId, body: {} });
      const holds = (setId: string) => [...store.membersOf(sql, setId)];
      put("ana", "person");
      put("gh", "repo");
      put("box", "place");
      // An attested sub-identity is a `place` leaf too, but no machine.
      put("agent", "place", "box/t3:thread-1");
      put("bob", "person");
      expect(holds("all:people")).toEqual(["ana", "bob"]);
      expect(holds("all:machines")).toEqual(["box"]);
      expect(holds("all:repos")).toEqual(["gh"]);
      put("bob", "repo");
      expect(holds("all:people")).toEqual(["ana"]);
      expect(holds("all:repos")).toEqual(["bob", "gh"]);
      deleteMember(sql, "bob");
      expect(holds("all:repos")).toEqual(["gh"]);
      expect(getMember(sql, "place:docker")).toEqual({
        id: "place:docker",
        kind: "set",
        body: { name: "Docker" },
        managedBy: { plugin: "place", key: "docker" },
      });
      expect(() => deleteMember(sql, "all:people")).toThrow("an automated set stays");
      for (const [id, owner] of [
        ["place:gpu", null],
        ["label:deploy", "{}"],
      ])
        expect(() => sql.exec("UPDATE members SET managed_by = ? WHERE id = ?", owner, id)).toThrow(
          "an automated set keeps its owner",
        );
    }));

  it("deletes the subscriptions, deliveries and expiry stages of a card with it", () =>
    withDb((sql) => {
      putCard(sql, fixture("app"));
      sql.exec(
        `INSERT INTO event_subscriptions (id, owner, event_type, subject_kind, subject_id, spec, created_at, updated_at)
         VALUES ('s1', '${EVERYONE_MEMBER_ID}', 'job.ended', 'card', 'app', '{}', 1, 1)`,
      );
      const deliver = (id: string) =>
        sql.exec(
          `INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, next_at, created_at, updated_at)
           VALUES (?, 's1', 'kitshn', 'e1', '{}', 'pending', 1, 1, 1)`,
          id,
        );
      deliver("d1");
      expect(() => deliver("d2")).toThrow("UNIQUE");
      expect(() => sql.exec("UPDATE deliveries SET fallback = 2")).toThrow();
      sql.exec("INSERT INTO value_expiry_state VALUES ('app', 'API_TOKEN', 'expiring_window')");
      expect(() => sql.exec("UPDATE value_expiry_state SET last_warned_state = 'soon'")).toThrow();
      sql.exec(
        "INSERT INTO jobs (id, kind, caller, state, created_at) VALUES ('j1', 'exec.run', 'ana', 'running', 1)",
      );
      sql.exec("INSERT INTO job_causes (job_id, delivery_id, depth) VALUES ('j1', 'd1', 2)");
      deleteCard(sql, "app");
      sql.exec("DELETE FROM jobs WHERE id = 'j1'");
      for (const table of ["event_subscriptions", "deliveries", "value_expiry_state", "job_causes"])
        expect(sql.exec(`SELECT count(*) AS n FROM ${table}`).one(), table).toEqual({ n: 0 });
    }));

  it("starts a schedule with no health and takes only known ones", () =>
    withDb((sql) => {
      sql.exec(
        "INSERT INTO action_schedules (card_id, action_name, trigger) VALUES ('nas', 'sync', 'webhook')",
      );
      expect(
        sql
          .exec("SELECT last_status, last_checked_at, consecutive_failures, last_error FROM action_schedules")
          .one(),
      ).toEqual({ last_status: null, last_checked_at: null, consecutive_failures: 0, last_error: null });
      expect(() => sql.exec("UPDATE action_schedules SET last_status = 'broken'")).toThrow();
      expect(() => sql.exec("UPDATE action_schedules SET consecutive_failures = -1")).toThrow();
    }));

  it.each([1, 18])("refuses a database of version %d and changes nothing in it", (version) =>
    withDb((sql, storage) => {
      store.putMeta(sql, "v3_schema_version", String(version));
      store.deleteMeta(sql, "v3_additions");
      sql.exec("DROP INDEX jobs_active");
      const all = () => [
        sql.exec("SELECT name, sql FROM sqlite_master ORDER BY name").toArray(),
        ...Object.keys(TABLES).map((table) => sql.exec(`SELECT * FROM "${table}"`).toArray()),
      ];
      const before = all();
      const change = vi.fn();
      for (const target of [undefined, "activate-identity"] as const)
        expect(() => migrateV3(storage, target, change)).toThrow(
          `v3 schema version ${version} is older than 19`,
        );
      expect(change).not.toHaveBeenCalled();
      expect(all()).toEqual(before);
    }),
  );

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
      expect(
        graphRows(graphRowsAt(sql, null)).wires.flatMap((w) => (w.targetId === "team" ? w.id : [])),
      ).toEqual(["w-bob"]);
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

describe("identities", () => {
  const identity = (id: string): Member => ({ id, kind: "identity", body: {} });

  it("hold only leaves, each leaf in one identity, and keep their kind", () =>
    withDb((sql) => {
      for (const id of ["me", "you"]) putMember(sql, identity(id));
      putMember(sql, set("team"));
      for (const id of ["ana", "phone"]) putMember(sql, leaf(id));
      addMemberEdge(sql, "me", "ana");
      addMemberEdge(sql, "me", "phone");
      expect(() => addMemberEdge(sql, "you", "phone")).toThrow(
        "member edge: the leaf sits in another identity",
      );
      for (const child of ["team", "you", EVERYONE_MEMBER_ID])
        expect(() => addMemberEdge(sql, "me", child)).toThrow("member edge: an identity holds only leaves");
      // A set may hold an identity.
      addMemberEdge(sql, "team", "me");
      expect(() => putMember(sql, set("me"))).toThrow("member kind does not change");
      expect(getMember(sql, "me")).toEqual(identity("me"));
      expect(sql.exec("SELECT kind, identity FROM members WHERE id = 'me'").one()).toEqual({
        kind: "set",
        identity: 1,
      });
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
  it("retains the last good backup per card and ages long Sessions from completion", () =>
    withDb((sql) => {
      const at = NOW - 50 * DAY;
      for (const cardId of ["first", "second"]) {
        putCard(sql, fixture(cardId));
        for (const [i, state] of (["succeeded", "succeeded", "failed"] as const).entries()) {
          const id = cardId + i;
          putJob(sql, {
            id,
            cardId,
            placeId: null,
            kind: "backup",
            caller: "ana",
            state,
            createdAt: at + i,
            summary: null,
            progress: { runId: id, kept: [id] },
          });
        }
      }
      putJob(sql, {
        id: "long",
        cardId: null,
        placeId: null,
        kind: "session",
        caller: "ana",
        state: "succeeded",
        createdAt: at,
        endedAt: NOW,
        summary: null,
        progress: null,
      });
      expect(pruneJobs(sql, NOW)).toBe(4);
      for (const id of ["first", "second"])
        expect(restorePoints(sql, id as CardId).map((p) => p.runId)).toEqual([id + "1"]);
      expect(pruneJobs(sql, NOW + 30 * DAY)).toBe(0);
      expect(pruneJobs(sql, NOW + 30 * DAY + 1)).toBe(1);
      expect(getJob(sql, "long")).toBeNull();
    }));
  it("bounds deletes and writes across interrupted alarms, restarts and a drained backlog", () =>
    withDb((sql, storage) => {
      const due = store.nextRetention(sql, NOW);
      const series = "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1001) ";
      sql.exec(
        series +
          "INSERT INTO jobs(id,kind,caller,state,created_at) SELECT 'j'||n,'exec.run','ana','failed',n FROM seq",
      );
      sql.exec(series + "INSERT INTO changes(at,member,summary,patch) SELECT n,'ana','test','[]' FROM seq");
      store.putJobCause(sql, "j1", { deliveryId: "delivery", depth: 1 });
      expect(() =>
        storage.transactionSync(() => {
          expect(store.pruneHistory(sql, due)).toEqual({ jobs: 250, changes: 250 });
          throw new Error("interrupted");
        }),
      ).toThrow("interrupted");
      expect(store.getJobCause(sql, "j1")).not.toBeNull();
      const meter = trackSql(sql);
      for (let i = 0; i < 4; i++) {
        const at = due + (i * DAY) / 4;
        expect(store.pruneHistory(meter.sql, at - 1)).toBeUndefined();
        expect(storage.transactionSync(() => store.pruneHistory(meter.sql, at))).toEqual({
          jobs: 250,
          changes: 250,
        });
        migrateV3(storage);
        expect(store.pruneHistory(meter.sql, at)).toBeUndefined();
      }
      expect(meter.cost().rowsWritten).toBeLessThan(10000);
      expect(store.getJobCause(sql, "j1")).toBeNull();
      expect(store.pruneHistory(sql, due + DAY - 1)).toBeUndefined();
      expect(store.pruneHistory(sql, due + DAY)).toEqual({ jobs: 1, changes: 1 });
      expect(store.nextRetention(sql, due + DAY)).toBe(due + 2 * DAY);
      expect(store.pruneHistory(sql, due + 2 * DAY - 1)).toBeUndefined();
      expect(store.pruneHistory(sql, due + 2 * DAY)).toEqual({ jobs: 0, changes: 0 });
    }));

  it("keeps legacy placement and matching teardown evidence, including service publish Sessions", () =>
    withDb((sql) => {
      for (const id of ["a", "b"])
        putCard(sql, fixture(id, { capabilities: { place: { kind: "machine" } } }));
      for (const driver of ["compose", "service"])
        putCard(sql, fixture(driver, { placeId: "a", capabilities: { workload: { driver } } }));
      const put = (
        id: string,
        cardId: string,
        placeId: string,
        kind: store.Job["kind"],
        at: number,
        state: store.Job["state"] = "succeeded",
      ) =>
        putJob(sql, {
          id,
          cardId,
          placeId,
          kind,
          createdAt: at,
          caller: "ana",
          state,
          progress: null,
          summary: kind === "session" ? "service.publish" : null,
        });
      put("old", "compose", "a", "deploy", 1);
      put("latest", "compose", "b", "rollback", 2);
      put("other", "compose", "a", "teardown", 3);
      put("live", "compose", "a", "exec.run", 4, "queued");
      put("running", "compose", "a", "exec.run", 5, "running");
      put("publish", "service", "a", "session", 6);
      const evidence = () =>
        placements(
          sql,
          ["compose", "service"].map((id) => getCard(sql, id)!),
        );
      expect(pruneJobs(sql, NOW)).toBe(1);
      expect(getJob(sql, "old")).toBeNull();
      expect(getJob(sql, "live")).not.toBeNull();
      expect(getJob(sql, "running")).not.toBeNull();
      expect(evidence().get("compose")?.lastDeploy).toBe("b");
      expect(evidence().get("service")?.lastDeploy).toBe("a");
      put("correct", "compose", "b", "teardown", 7);
      put("unrelated", "compose", "a", "teardown", 8);
      pruneJobs(sql, NOW);
      expect(evidence().has("compose")).toBe(false);
    }));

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
  it("shows the staging and active revisions only to viewers of the Card", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      putCard(sql, card("web", "team"));
      sql.exec("INSERT INTO site_heads VALUES ('web','first')");
      for (const [revision, state, current] of [
        ["first", "confirmed", 1],
        ["second", "staging", 0],
      ] as const)
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES (?,'web','person',?,'secret',?,?,'private')",
          revision,
          revision,
          state,
          current,
        );
      expect(visibleReleases(sql, [])).toEqual({});
      expect(visibleReleases(sql, [{ id: "web" as import("@kitshn/core").CardId }])).toEqual({
        web: { revision: "second", state: "staging", active: "first", page: false },
      });
    }));
  it("copies no operational state, including pending releases", () =>
    withDb((sql) => {
      putRoom(sql, room("team"));
      putCard(sql, card("store", "team"));
      putValue(sql, { cardId: "store", key: "KEY", value: "plain", encrypted: false });
      store.putMeta(sql, "stores_revision", "local");
      // The free-plan usage of this installation: a restore elsewhere starts counting afresh.
      store.putMeta(sql, store.USAGE_META_KEY, '{"v":1,"day":"2026-12-21"}');
      store.putMeta(sql, store.OPERATION_USAGE_KEY, '{"since":"2026-12-21"}');
      store.putMeta(sql, "pause_mode", "off");
      const rows = copiedRows(sql);
      expect(rows.meta.some((row) => row.key === "stores_revision")).toBe(false);
      expect(rows.meta.some((row) => row.key === "usage_state")).toBe(false);
      expect(rows.meta.some((row) => row.key === store.OPERATION_USAGE_KEY)).toBe(false);
      expect(rows.meta.some((row) => row.key === "pause_mode")).toBe(true);
      for (const table of ["jobs", "asks", "changes", "secrets", "deliveries", "command_receipts"])
        expect(rows).not.toHaveProperty(table);
      expect(rows.site_releases).toEqual([]);
      // Still encrypted, or no secret at all.
      expect(rows.values).toEqual([
        { card_id: "store", key: "KEY", value: "plain", encrypted: 0, set_at: expect.any(Number) },
      ]);
      expect(getCard(sql, "store")).toEqual(card("store", "team"));
    }));
});

it("issues path rules only for a current host with unambiguous Access applications", () =>
  withDb(async (sql) => {
    putCard(sql, fixture("host", { capabilities: { place: { kind: "machine" } } }));
    putCard(sql, fixture("web", { placeId: "host", capabilities: { workload: { driver: "local-port" } } }));
    const domain = "web.example.com";
    const host = {
      type: "self_hosted",
      id: "app",
      aud: "aud",
      name: "kitshn " + domain,
      domain,
      policies: [{ decision: "allow" }, { decision: "non_identity" }],
    };
    const row = {
      kind: "access_app",
      key: "web:" + domain,
      desired: { domain, policyKeys: ["web:people", "web:tokens"] },
      applied: { id: host.id, aud: host.aud, revoke: false, body: { domain, policies: [] } },
      error: null,
      retryAt: null,
    };
    store.putCfObject(sql, row);
    const bypass = { decision: "bypass", include: [{ everyone: {} }], require: [], exclude: [] };
    const files = {
      ...host,
      id: "static",
      name: "App files",
      aud: "static-aud",
      domain: domain + "/assets/*",
      self_hosted_domains: [domain + "/assets/*", domain + "/favicon.ico", "other.example.com/icon"],
      policies: [bypass],
    };
    const guest = {
      ...host,
      id: "guest",
      name: "Guest",
      aud: "guest-aud",
      domain: domain + "/guest",
      self_hosted_domains: [domain + "/api/guest/*"],
      policies: [{ decision: "allow" }],
    };
    let live: unknown[] = [host, files, guest];
    const restart = () =>
      new MachineAccess(
        sql,
        async () => live,
        () => {},
      );
    let proofs = restart();
    const read = (now = NOW) => cardAccess(sql, loadGraph(sql), "host" as CardId, now, proofs)[0]!;
    const stale = {
      ...row,
      key: "web:old.example.com",
      error: "pending",
      applied: { ...row.applied, aud: guest.aud },
    };
    store.putCfObject(sql, stale);
    const ordinary = { cardId: "web", audiences: [{ aud: host.aud, passkey: false }] };
    expect(read()).toEqual(ordinary);
    await proofs.pending;
    expect(read()).toEqual(ordinary);
    // Keep the conflicting row through a provider failure and a complete list
    // with no guest app. Neither observation proves a host-wide binding.
    for (const listing of [[], [host]]) {
      live = listing;
      proofs.graphChanged();
      read();
      await proofs.pending;
      expect(read()).toEqual(ordinary);
    }
    const old = "old.example.com";
    const restored = { ...host, id: guest.id, aud: guest.aud, domain: old, name: "kitshn " + old };
    store.putCfObject(sql, {
      ...row,
      key: stale.key,
      desired: { ...row.desired, domain: old },
      applied: { ...row.applied, id: restored.id, aud: restored.aud, body: { domain: old, policies: [] } },
    });
    // A restart forgets positive observations, never the scope restriction.
    proofs = restart();
    expect(read()).toEqual(ordinary);
    await proofs.pending;
    expect(read()).toEqual(ordinary);
    for (const candidate of [
      { ...restored, id: "wrong" },
      { ...restored, self_hosted_domains: [old + "/guest"] },
      restored,
    ]) {
      live = [host, candidate];
      proofs.graphChanged();
      read();
      await proofs.pending;
      expect(read().audiences).toEqual(
        candidate === restored
          ? [...ordinary.audiences, { aud: guest.aud, passkey: false }]
          : ordinary.audiences,
      );
    }
    store.deleteCfObject(sql, stale.kind, stale.key);
    live = [host, files, guest];
    proofs.graphChanged();
    read();
    await proofs.pending;
    expect(read()).toEqual({
      cardId: "web",
      audiences: [{ aud: "aud", passkey: false }],
      paths: [
        { hostname: domain, path: "/favicon.ico", aud: null },
        { hostname: domain, path: "/api/guest/*", aud: "guest-aud" },
        { hostname: domain, path: "/assets/*", aud: null },
        { hostname: domain, path: "/guest", aud: "guest-aud" },
      ],
    });
    expect(proofs.expiresAt).toBe(NOW + 120000);

    for (const changed of [
      { ...row, error: "pending" },
      { ...row, applied: { ...row.applied, revoke: true } },
      { ...row, applied: { ...row.applied, id: "replaced" } },
    ]) {
      store.putCfObject(sql, changed);
      expect(read()?.paths).toBeUndefined();
    }
    store.putCfObject(sql, row);
    live = [];
    expect(read(NOW + 60000).paths).toHaveLength(4);
    expect(read(NOW + 120000).paths).toBeUndefined();
    await proofs.pending;
    expect(read(NOW + 60000).paths).toBeUndefined();
    for (const policy of [
      { ...bypass, require: [{}] },
      { ...bypass, exclude: [{}] },
      { ...bypass, include: [{ ip: {} }] },
      { decision: "bypass" },
    ]) {
      live = [host, { ...files, policies: [policy] }];
      proofs.graphChanged();
      read();
      await proofs.pending;
      expect(read().paths).toBeUndefined();
    }
    for (const extra of [
      { ...guest, id: undefined, domain: domain + "/assets/private" },
      { aud: files.aud },
      { ...guest, aud: files.aud },
      { ...guest, domain: files.domain },
      { ...guest, domain: domain + "/*" },
      { ...files, policies: [bypass, { decision: "allow" }] },
    ]) {
      live = [host, files, extra];
      proofs.graphChanged();
      read();
      await proofs.pending;
      expect(read().paths).toBeUndefined();
    }
  }));

it.each([
  ["studio", "studio"],
  ["a".repeat(60), "a".repeat(56)],
  ["a".repeat(55) + "-desk", "a".repeat(55)],
])("binds the dedicated T3 MCP paths to one public application for t3-%s", async (primary, shortened) =>
  withDb(async (sql) => {
    putCard(sql, fixture("host", { capabilities: { place: { kind: "machine" } } }));
    const site = `t3-${primary}.example.com`;
    const domain = `t3-${shortened}-mcp.example.com`;
    const place = (address: string, capability = "external:t3") =>
      putCard(sql, fixture("app", { placeId: "host", capabilities: { [capability]: { address } } }));
    place(site);
    const host = { type: "self_hosted", id: "app", aud: "aud", name: "kitshn " + domain, domain };
    store.putCfObject(sql, {
      kind: "access_app",
      key: "app:" + domain,
      desired: { domain, policyKeys: ["app:people"] },
      applied: { id: host.id, aud: host.aud, revoke: false, body: { domain, policies: [] } },
      error: null,
      retryAt: null,
    });
    const paths = [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/oauth/mcp/register",
      "/oauth/mcp/token",
      "/mcp",
    ];
    const domains = paths.map((path) => domain + path);
    const app = {
      ...host,
      id: "oauth",
      name: "Public protocol",
      aud: "oauth-aud",
      domain: domains[0]!,
      self_hosted_domains: domains,
      policies: [{ decision: "bypass", include: [{ everyone: {} }], require: [], exclude: [] }],
    };
    let live: unknown[] = [host, app];
    const proofs = new MachineAccess(
      sql,
      async () => live,
      () => {},
    );
    const read = (now = NOW) =>
      cardAccess(sql, loadGraph(sql), "host" as CardId, now, proofs)[0]?.paths ?? [];
    expect(read()).toEqual([]);
    await proofs.pending;
    expect(read()).toEqual(paths.map((path) => ({ hostname: domain, path, aud: null, t3McpSite: site })));
    for (const address of [domain, "t3-other.example.com", `t3-${primary}.other.example.com`]) {
      place(address);
      expect(read().some((rule) => rule.t3McpSite)).toBe(false);
    }
    place(site, "external:other");
    expect(read().some((rule) => rule.t3McpSite)).toBe(false);
    place(site);
    for (const apps of [
      [{ ...app, self_hosted_domains: domains.slice(0, -1) }],
      [{ ...app, self_hosted_domains: [...domains, site + "/mcp"] }],
      [{ ...app, self_hosted_domains: [...domains, domain + "/extra"] }],
      [
        { ...app, self_hosted_domains: domains.slice(0, -1) },
        { ...app, id: "second", aud: "second", domain: domain + "/mcp", self_hosted_domains: [] },
      ],
      [{ ...app, policies: [{ decision: "allow" }] }],
    ]) {
      live = [host, ...apps];
      proofs.graphChanged();
      read();
      await proofs.pending;
      expect(read().some((rule) => rule.t3McpSite)).toBe(false);
    }
    live = [host, app];
    proofs.graphChanged();
    read();
    await proofs.pending;
    expect(read()).toEqual(paths.map((path) => ({ hostname: domain, path, aud: null, t3McpSite: site })));
    expect(read(proofs.expiresAt)).toEqual([]);
    await proofs.pending;
  }),
);

it("requires a sole passkey policy and grant set for audience-wide machine proof", () =>
  withDb(async (sql) => {
    putMember(sql, { id: "ana", kind: "leaf", verifier: "person", externalId: "ana@example.com", body: {} });
    putCard(sql, fixture("host", { capabilities: { place: { kind: "machine" } } }));
    putCard(sql, fixture("local", { placeId: "host", capabilities: { workload: { driver: "local-port" } } }));
    const who = wire("private", { targetKind: "card", targetId: "local", needsPasskey: true });
    putWire(sql, who);
    const domain = "local.example.com";
    const applied = { id: "app", aud: "aud", revoke: false, body: { domain, policies: [{ id: "policy" }] } };
    const row = {
      kind: "access_app",
      key: "local:" + domain,
      desired: { domain, policyKeys: ["local:people-passkey"] },
      applied,
      error: null,
      retryAt: null,
    };
    store.putCfObject(sql, row);
    const policy = {
      id: "policy",
      name: "kitshn local people-passkey",
      decision: "allow",
      updated_at: new Date(NOW - 3000).toISOString(),
      mfa_config: { mfa_disabled: false, allowed_authenticators: ["security_key"] },
    };
    const app = {
      id: "app",
      aud: "aud",
      domain,
      name: "kitshn " + domain,
      updated_at: new Date(NOW - 5000).toISOString(),
      policies: [policy],
    };
    let live: unknown = app;
    let duplicate = false;
    let calls = 0;
    let pending: Promise<boolean> | undefined;
    const proofs = new MachineAccess(
      sql,
      async () => {
        calls++;
        return duplicate ? [live, { aud: app.aud }] : [live];
      },
      (read) => {
        pending = read;
      },
    );
    const read = (at = NOW) =>
      cardAccess(sql, loadGraph(sql), "host" as CardId, at, proofs)[0]?.audiences ?? [];
    const plain = [{ aud: "aud", passkey: false }];
    expect(read()).toEqual(plain);
    expect(read()).toEqual(plain);
    expect(calls).toBe(1);
    await pending;
    expect(read()).toEqual([{ ...plain[0], passkeyAfter: NOW / 1000 - 3, passkeyBefore: NOW / 1000 }]);
    putCard(sql, fixture("unrelated"));
    proofs.graphChanged();
    expect(read()[0]).toMatchObject({ passkeyBefore: NOW / 1000 });
    await pending;
    store.putMeta(sql, SIGNED_OUT_KEY, String(NOW - 1000));
    expect(read()[0]).toMatchObject({ passkeyAfter: NOW / 1000 - 1 });
    // A refresh cannot extend the old observation, even when the provider has drifted.
    live = { ...app, policies: [policy, { decision: "allow" }] };
    proofs.recheck(NOW + 2000);
    expect(read(NOW + 2000)[0]).toMatchObject({ passkeyBefore: NOW / 1000 });
    const signedOut = [{ ...plain[0], signedOutAt: NOW / 1000 - 1 }];
    expect(read(NOW + 120000)).toEqual(signedOut);
    await pending;
    expect(read(NOW + 2000)).toEqual(signedOut);
    live = app;
    proofs.graphChanged();
    read();
    await pending;
    putWire(sql, { ...who, needsPasskey: false });
    expect(read()).toEqual(signedOut);
    putWire(sql, who);
    store.putCfObject(sql, { ...row, applied: { ...applied, revoke: true } });
    expect(read()).toEqual([]);
    store.putCfObject(sql, { ...row, error: "waiting" });
    expect(read()).toEqual([]);
    store.putCfObject(sql, row);
    for (const current of [
      { ...app, policies: [policy, { decision: "allow" }] },
      { ...app, policies: [{ ...policy, decision: "bypass" }] },
      { ...app, policies: [{ ...policy, id: "other" }] },
      { ...app, policies: [{ ...policy, mfa_config: { ...policy.mfa_config, mfa_disabled: true } }] },
      {
        ...app,
        policies: [{ ...policy, mfa_config: { mfa_disabled: false, allowed_authenticators: ["otp"] } }],
      },
      { ...app, updated_at: "unknown" },
      { ...app, id: "other" },
      { ...app, aud: "other" },
      { ...app, domain: "other.example.com" },
    ]) {
      live = current;
      proofs.graphChanged();
      read();
      await pending;
      expect(read()).toEqual(signedOut);
    }
    live = app;
    duplicate = true;
    proofs.graphChanged();
    read();
    await pending;
    expect(read()).toEqual(signedOut);
    duplicate = false;
    proofs.graphChanged();
    read();
    proofs.graphChanged();
    await pending;
    expect(read()).toEqual(signedOut);
  }));

it("scopes machine passkey proof to the verified people on a shared host", () =>
  withDb(async (sql) => {
    putCard(sql, fixture("host", { capabilities: { place: { kind: "machine" } } }));
    putCard(sql, fixture("local", { placeId: "host", capabilities: { workload: { driver: "local-port" } } }));
    const target = { targetKind: "card", targetId: "local" } as const;
    for (const id of ["ana", "bo"]) {
      putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id + "@example.com", body: {} });
      putWire(sql, wire(id, { ...target, who: id, needsPasskey: id === "ana" }));
    }
    const domain = "local.example.com";
    const email = (email: string) => ({ email: { email } });
    const policy = (role: string, precedence: number) => ({
      name: "kitshn local " + role,
      id: role,
      precedence,
      decision: "allow",
      updated_at: new Date(NOW - 5000).toISOString(),
      require: [],
      exclude: [],
    });
    const people = { ...policy("people", 1), include: [email("bo@example.com")] };
    const mfa = {
      ...policy("people-passkey", 2),
      include: [email("Ana@example.com"), email("former@example.com")],
      mfa_config: { mfa_disabled: false, allowed_authenticators: ["security_key", "biometrics"] },
    };
    const tokens = {
      ...policy("tokens", 3),
      decision: "non_identity",
      include: [{ service_token: { token_id: "one" } }],
      updated_at: new Date(NOW - 2000).toISOString(),
    };
    const app = {
      id: "app",
      aud: "aud",
      domain,
      self_hosted_domains: [domain],
      type: "self_hosted",
      name: "kitshn " + domain,
      updated_at: new Date(NOW - 8000).toISOString(),
      policies: [people, mfa, tokens],
    };
    const row = {
      kind: "access_app",
      key: "local:" + domain,
      desired: { domain, policyKeys: app.policies.map(({ id }) => "local:" + id) },
      applied: {
        id: app.id,
        aud: app.aud,
        revoke: false,
        body: { domain, policies: app.policies.map(({ id, precedence }) => ({ id, precedence })) },
      },
      error: null,
      retryAt: null,
    };
    store.putCfObject(sql, row);
    let live: unknown = app;
    const proofs = new MachineAccess(
      sql,
      async () => [live],
      () => {},
    );
    const read = (at = NOW) => cardAccess(sql, loadGraph(sql), "host" as CardId, at, proofs)[0]?.audiences;
    let plain: object = { aud: app.aud, passkey: false };
    expect(read()).toEqual([plain]);
    await proofs.pending;
    const verified = {
      ...plain,
      passkeyBefore: NOW / 1000,
      passkeyFor: { after: NOW / 1000 - 2, emails: ["ana@example.com"] },
    };
    expect(read()).toEqual([verified]);
    store.putMeta(sql, SIGNED_OUT_KEY, String(NOW - 1000));
    const signedOutAt = NOW / 1000 - 1;
    plain = { ...plain, signedOutAt };
    expect(read()).toEqual([
      { ...verified, signedOutAt, passkeyFor: { ...verified.passkeyFor, after: signedOutAt } },
    ]);
    putWire(sql, wire("ana", target));
    expect(read()).toEqual([plain]);
    putWire(sql, wire("ana", { ...target, needsPasskey: true }));
    store.putCfObject(sql, { ...row, desired: { domain, policyKeys: row.desired.policyKeys.toReversed() } });
    expect(read()).toEqual([plain]);
    store.putCfObject(sql, row);
    expect(read(NOW + 120000)).toEqual([plain]);
    await proofs.pending;
    for (const drift of [
      { self_hosted_domains: [domain, "other.example.com"] },
      { policies: [{ ...people, include: [email("ANA@example.com")] }, mfa, tokens] },
      { policies: [{ ...people, include: [{ ...email("bo@example.com"), everyone: {} }] }, mfa, tokens] },
      { policies: [{ ...people, include: [email("*@example.com")] }, mfa, tokens] },
      { policies: [{ ...people, require: [email("bo@example.com")] }, mfa, tokens] },
      { policies: [people, { ...mfa, mfa_config: null }, tokens] },
      { policies: [people, { ...mfa, precedence: 1 }, tokens] },
      { policies: [people, { ...mfa, name: "kitshn other people-passkey" }, tokens] },
      { policies: [people, { ...mfa, id: "wrong" }, tokens] },
      { policies: [people, mfa, { ...tokens, decision: "bypass" }] },
      { policies: [people, mfa, { ...tokens, include: [email("bo@example.com")] }] },
      { policies: [people, mfa, { ...tokens, updated_at: "unknown" }] },
      { policies: [people, mfa] },
    ]) {
      live = { ...app, ...drift };
      proofs.graphChanged();
      read();
      await proofs.pending;
      expect(read()).toEqual([plain]);
    }
  }));

describe("pending connected app decisions", () => {
  const context: ConsentContext = {
    issuer: "https://kit.example.com",
    browserHash: "a".repeat(64),
    personId: "ana" as MemberId,
    now: NOW,
    enabled: true,
  };
  const redirectUri = "https://app.example/return?from=private";
  const proposal: ConsentRequest = {
    clientName: "Reader",
    clientId: "sample-client",
    allowsRefresh: true,
    redirectUri,
    redirectUris: [redirectUri],
    returnOrigin: "https://app.example",
    initiatorId: context.personId,
    challenge: "c".repeat(43),
    scope: "mcp:read",
    resource: context.issuer + "/oauth/mcp",
    state: "private-state",
  };
  const approve = { type: "approve", selection: { cardIds: ["calendar"], duration: "1h" } } as const;
  const setup = (sql: SqlStorage) => {
    for (const id of ["ana", "bob"])
      putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id, body: {} });
    putRoom(sql, room("team"));
    putCard(sql, card("calendar", "team"));
    putWire(sql, wire("control", { level: "control" }));
  };
  it("resumes a bound request after restart and stages approval without adding access", () =>
    withDb((sql, storage) => {
      setup(sql);
      const { requestId, expiresAt } = startConsent(storage, context, proposal)!;
      expect(expiresAt).toBe(NOW + CONSENT_WINDOW_MS);
      migrateV3(storage);
      const view = consentView(sql, context, requestId);
      expect(view).toMatchObject({
        clientName: "Reader",
        returnOrigin: "https://app.example",
        cards: [{ cardId: "calendar", roomName: "team", durations: ["1h", "1d", "7d"] }],
      });
      expect(JSON.stringify(view)).not.toMatch(/private|sample-client|aaaaaaa/);
      const before = copiedRows(sql);
      expect(JSON.stringify(before)).not.toMatch(/private-state|sample-client|aaaaaaa/);
      expect(decideConsent(storage, context, requestId, approve)).toBe("approved_awaiting_return");
      expect(decideConsent(storage, context, requestId, { type: "deny" })).toBeNull();
      expect(consentView(sql, context, requestId)).toBeNull();
      expect(
        sql.exec("SELECT card_ids,grant_expires_at,approver_id,code_hash FROM oauth_auth_requests").one(),
      ).toEqual({
        card_ids: '["calendar"]',
        grant_expires_at: NOW + 3600000,
        approver_id: "ana",
        code_hash: null,
      });
      expect(copiedRows(sql)).toEqual(before);
      expect(sql.exec("SELECT * FROM oauth_tokens").toArray()).toEqual([]);
      expect(sql.exec("SELECT * FROM oauth_connections").toArray()).toEqual([]);
    }));
  it("checks person, browser, issuer, expiry and current access before accepting a decision", () =>
    withDb((sql, storage) => {
      setup(sql);
      const { requestId, expiresAt } = startConsent(storage, context, proposal)!;
      for (const change of [
        { enabled: false },
        { now: expiresAt },
        { now: NOW - 1 },
        { personId: "bob" as MemberId },
        { browserHash: "b".repeat(64) },
        { issuer: "https://other.example.com" },
      ]) {
        const changed = { ...context, ...change };
        expect(consentView(sql, changed, requestId)).toBeNull();
        expect(decideConsent(storage, changed, requestId, approve)).toBeNull();
        expect(decideConsent(storage, changed, requestId, { type: "deny" })).toBeNull();
      }
      for (const mode of ["pause", "lockdown"]) {
        store.putMeta(sql, "pause_mode", mode);
        expect(decideConsent(storage, context, requestId, approve)).toBeNull();
      }
      store.putMeta(sql, "pause_mode", "off");
      store.deleteWire(sql, "control");
      expect(decideConsent(storage, context, requestId, approve)).toBeNull();
      expect(decideConsent(storage, context, requestId, { type: "deny" })).toBe("denied");
      expect(decideConsent(storage, context, requestId, approve)).toBeNull();
      expect(sql.exec("SELECT state_param FROM oauth_auth_requests").one().state_param).toBeNull();
    }));
  it("caps pending consent per person and frees capacity at expiry", () =>
    withDb((sql, storage) => {
      setup(sql);
      for (let i = 0; i < PENDING_ASKS_PER_CALLER; i++)
        expect(startConsent(storage, context, proposal)).not.toBeNull();
      expect(startConsent(storage, context, { ...proposal, clientId: "another" })).toBeNull();
      expect(sql.exec("SELECT count(*) AS n FROM oauth_clients").one().n).toBe(1);
      expect(startConsent(storage, { ...context, now: NOW + CONSENT_WINDOW_MS }, proposal)).not.toBeNull();
    }));
});

describe("Identity reader and activation", () => {
  const policy = { extendedWrites: true, supported: () => true, authorize: () => true };
  const owner = {
    id: "owner",
    targetKind: "room",
    targetId: KITSHN_ROOM_ID,
    who: "ana",
    level: "control",
    ops: null,
    endsAt: null,
    requirements: [{ kind: "verification", methods: ["browser-webauthn"], maxAgeMs: 0 }],
  } as const;
  const trust = {
    defaultAgeMs: 60000,
    providers: [
      {
        id: "ci",
        issuer: "https://issuer.example",
        predicate: "build",
        subject: "app",
        maxLifetimeMs: 30000,
        algorithm: "ES256",
        publicKey: { kty: "EC", crv: "P-256", x: "abc", y: "def" },
      },
    ],
  } as const;
  function seed(sql: SqlStorage) {
    for (const id of ["ana", "bob"])
      putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id, body: {} });
    putWire(sql, wire("ordinary", { targetId: KITSHN_ROOM_ID, asks: "bob", needsPasskey: true }));
  }
  it("keeps the old format until explicit activation and rolls back interrupted DDL", () =>
    withDb((sql, storage) => {
      seed(sql);
      const before = copiedRows(sql);
      const revision = identitySnapshot(sql).revision;
      expect(() => changeIdentity(storage, { revision, wires: [owner] }, policy)).toThrow("disabled");
      expect(() => migrateV3(storage, IDENTITY_SCHEMA_VERSION)).toThrow();
      sql.exec("CREATE TABLE trust_settings (id INTEGER)");
      expect(() => migrateV3(storage, "activate-identity")).toThrow();
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name='auth_sessions'").toArray()).toEqual([]);
      sql.exec("DROP TABLE trust_settings");
      expect(migrateV3(storage)).toBe(V3_BASE_SCHEMA_VERSION);
      expect(copiedRows(sql)).toEqual(before);
      expect(migrateV3(storage, "activate-identity")).toBe(IDENTITY_SCHEMA_VERSION);
      expect(getWire(sql, "ordinary")).toEqual(
        wire("ordinary", { targetId: KITSHN_ROOM_ID, asks: "bob", needsPasskey: true }),
      );
      expect(identitySnapshot(sql).trust.defaultAgeMs).toBe(600000);
    }));

  it("rejects stale batches, mixed fields, private pins and interrupted reviews atomically", () =>
    withDb((sql, storage) => {
      seed(sql);
      migrateV3(storage, "activate-identity");
      const before = identitySnapshot(sql);
      const edit = { revision: before.revision, wires: [owner], trust };
      expect(() => changeIdentity(storage, edit, { ...policy, extendedWrites: false })).toThrow("disabled");
      expect(() => changeIdentity(storage, edit, { ...policy, supported: () => false })).toThrow(
        "Unsupported",
      );
      expect(() => changeIdentity(storage, edit, { ...policy, authorize: () => false })).toThrow("refused");
      expect(() => changeIdentity(storage, { ...edit, wires: [owner, owner] }, policy)).toThrow("Duplicate");
      expect(() =>
        changeIdentity(
          storage,
          { ...edit, wires: [{ ...owner, asks: null } as unknown as store.StoredPolicyWire] },
          policy,
        ),
      ).toThrow("Invalid");
      const provider = trust.providers[0];
      expect(() =>
        changeIdentity(
          storage,
          {
            ...edit,
            trust: {
              ...trust,
              providers: [{ ...provider, publicKey: { ...provider.publicKey, d: "secret" } }],
            },
          },
          policy,
        ),
      ).toThrow("public");
      expect(identitySnapshot(sql)).toEqual(before);
      const after = changeIdentity(storage, edit, policy);
      expect(after.trust.revision).not.toBe(before.trust.revision);
      expect(() => changeIdentity(storage, edit, policy)).toThrow("Stale");
      expect(() =>
        changeIdentity(
          storage,
          { revision: after.revision, wires: [{ ...owner, requirements: [] }] },
          {
            ...policy,
            authorize: () => {
              throw new Error("interrupted");
            },
          },
        ),
      ).toThrow("interrupted");
      expect(identitySnapshot(sql)).toEqual(after);
      const updated = changeIdentity(
        storage,
        {
          revision: after.revision,
          wires: [
            { ...owner, requirements: [{ kind: "approval", memberId: "bob" as MemberId, self: true }] },
          ],
        },
        policy,
      );
      expect(updated.revision).not.toBe(after.revision);
      deleteMember(sql, "bob");
      expect(identitySnapshot(sql).wires).toEqual([]);
      expect(copiedRows(sql).wire_requirements).toEqual([]);
    }));

  it("reopens an extended owner after eviction without granting through any legacy reader or edit", async () => {
    const stub = namespace.getByName(crypto.randomUUID());
    const revision = await runInDurableObject(stub, (_, { storage }) => {
      migrateV3(storage, "activate-identity");
      seed(storage.sql);
      return changeIdentity(
        storage,
        { revision: identitySnapshot(storage.sql).revision, wires: [owner], trust },
        policy,
      ).revision;
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, (_, { storage }) => {
      const sql = storage.sql;
      expect(migrateV3(storage)).toBe(IDENTITY_SCHEMA_VERSION);
      expect(() => migrateV3(storage, V3_SCHEMA_VERSION)).toThrow("not one this code knows");
      const tracked = trackSql(sql);
      const snapshot = identitySnapshot(tracked.sql);
      expect(tracked.cost().rowsWritten).toBe(0);
      expect(snapshot.revision).toBe(revision);
      expect(snapshot.wires).toContainEqual(owner);
      expect(snapshot.trust).toMatchObject(trust);
      // The other method and the shorter window leave no Wire that the ordinary kernel can enforce.
      expect(loadGraph(sql).wires.size).toBe(0);
      expect(omittedWires(loadGraph(sql))).toBe(snapshot.wires.length);
      expect(getWire(sql, "owner")).toBeNull();
      expect(() => putWire(sql, wire("owner", { targetId: KITSHN_ROOM_ID }))).toThrow("revision");
      expect(() => store.deleteWire(sql, "owner")).toThrow("revision");
      expect(identitySnapshot(sql)).toEqual(snapshot);
    });
  });

  it("keeps exact operation scope and expiry, and rejects partial rollback schemas", () =>
    withDb((sql, storage) => {
      seed(sql);
      migrateV3(storage, "activate-identity");
      const next = { ...owner, ops: ["card.read"], endsAt: NOW };
      const updated = changeIdentity(
        storage,
        { revision: identitySnapshot(sql).revision, wires: [next] },
        policy,
      );
      expect(updated.wires).toContainEqual(next);
      expect(() => expiredWires(sql, NOW)).toThrow("policy reader");
      expect(() => sql.exec("UPDATE wire_requirements SET conditions='[]'")).toThrow("revision");
      expect(() => sql.exec("DELETE FROM wire_requirements")).toThrow("FOREIGN KEY");
      const removed = changeIdentity(
        storage,
        { revision: updated.revision, wires: [{ id: next.id, delete: true }] },
        policy,
      );
      expect(removed.wires).not.toContainEqual(next);
      expect(copiedRows(sql).wire_requirements).toEqual([]);
      sql.exec("DROP TRIGGER extended_wire_update");
      expect(() => migrateV3(storage)).toThrow("incomplete");
    }));

  it("keeps exact extended command recovery until the protected receipt expires", () =>
    withDb(async (sql, storage) => {
      seed(sql);
      migrateV3(storage, "activate-identity");
      const key = new Uint8Array(32);
      const caller = {
        memberId: "ana" as MemberId,
        preview: false,
        passkey: false,
        plugin: null,
        ask: { intent: null, requestedDuration: "once" as const, noAsk: false, labels: null },
      };
      const requestId = "first";
      const scope = await askBinding(key, "command.scope", {
        identity: ["person", "ana"],
        member: "ana",
        plugin: null,
        preview: false,
        repo: null,
        pr: null,
        site: null,
        cause: null,
        requestId,
      });
      const command = new Command(sql, scope, "deploy", "digest", 1, "eligible");
      const reference = command.requestReference();
      expect(reference).toEqual({ kind: "command", scope, binding: "digest" });
      sql.exec(
        "INSERT INTO command_receipts VALUES(?, 'req','deploy','digest',1,'unknown',NULL)",
        "ask:" + scope,
      );
      sql.exec(
        "INSERT INTO request_parents VALUES('req','ana',?,NULL,100,NULL,NULL)",
        JSON.stringify({ id: "req", op: "deploy", origin: { caller: "ana", reference }, expiresAt: 100 }),
      );
      const status = () => commandStatus(sql, caller, requestId, key);
      expect((await status()).result).toMatchObject({ ok: true, data: { outcome: "ask", askId: "req" } });
      await expect(
        commandStatus(sql, { ...caller, memberId: "bob" as MemberId }, requestId, key),
      ).rejects.toThrow();
      sql.exec("INSERT INTO request_receipts VALUES('req','confirmed')");
      sql.exec("UPDATE request_parents SET closed='consumed',closed_at=95 WHERE id='req'");
      expect(
        sql.exec("SELECT accepted_at FROM command_receipts WHERE scope=?", "ask:" + scope).one().accepted_at,
      ).toBe(95);
      expect((await status()).result).toEqual({
        ok: true,
        data: { id: "req", op: "deploy", outcome: "confirmed", acceptedAt: 95, result: null },
      });
      sql.exec("UPDATE command_receipts SET binding='different' WHERE scope=?", "ask:" + scope);
      await expect(status()).rejects.toThrow();
    }));

  it("invalidates old login authority when a person is remapped or recreated", () =>
    withDb((sql, storage) => {
      seed(sql);
      expect(memberGeneration(sql, "ana")).toBeNull();
      migrateV3(storage, "activate-identity");
      const before = memberGeneration(sql, "ana");
      expect(before).toHaveLength(32);
      const person = {
        id: "ana",
        kind: "leaf",
        verifier: "person",
        externalId: "ana",
        body: { name: "Renamed" },
      } as const;
      putMember(sql, person);
      expect(memberGeneration(sql, "ana")).toBe(before);
      putMember(sql, { ...person, externalId: "another" });
      const remapped = memberGeneration(sql, "ana");
      expect(remapped).not.toBe(before);
      sql.exec("DELETE FROM members WHERE id='ana'");
      expect(memberGeneration(sql, "ana")).toBeNull();
      putMember(sql, person);
      const restored = memberGeneration(sql, "ana");
      expect(restored).toHaveLength(32);
      expect([before, remapped]).not.toContain(restored);
      expect(JSON.stringify(copiedRows(sql))).not.toContain(restored);
      prepareIdentityRestore(storage, { confirmTrust: () => true, ownerViable: () => true });
      expect(memberGeneration(sql, "ana")).not.toBe(restored);
    }));

  it("knows no time for a value from before an update, and one for each value after it", () =>
    withDb((sql, storage) => {
      putRoom(sql, room("team"));
      putCard(sql, card("app", "team"));
      const value = { cardId: "app", key: "COLOR", value: "red", encrypted: false };
      putValue(sql, value);
      sql.exec('ALTER TABLE "values" DROP COLUMN set_at');
      sql.exec("UPDATE meta SET value='older' WHERE key='v3_additions'");
      migrateV3(storage);
      const setAt = () => getValue(sql, "app", "COLOR")!.setAt;
      expect(getValue(sql, "app", "COLOR")).toMatchObject({ ...value, setAt: null });
      putValue(sql, value);
      const first = setAt()!;
      putValue(sql, value);
      // Two writes in one moment are two values.
      expect(setAt()).toBeGreaterThan(first);
    }));

  it("gives the logins of an earlier activation a name on the next start", () =>
    withDb((sql, storage) => {
      migrateV3(storage, "activate-identity");
      const columns = () => sql.exec("SELECT name FROM pragma_table_info('auth_sessions')").toArray();
      const now = columns();
      expect(now).toContainEqual({ name: "name" });
      sql.exec("ALTER TABLE auth_sessions DROP COLUMN name");
      sql.exec("INSERT INTO auth_sessions VALUES ('old','hash','digest','ana','email','server',1,2,NULL,1)");
      sql.exec("UPDATE meta SET value='older' WHERE key='v3_additions'");
      migrateV3(storage);
      expect(columns()).toEqual(now);
      expect(sql.exec("SELECT name FROM auth_sessions").one().name).toBe("Unknown device");
    }));

  function privateRows(sql: SqlStorage) {
    sql.exec(
      "INSERT INTO auth_sessions VALUES ('private-session','hash','digest','ana','email','server',1,2,NULL,1,'Chrome on a Mac')",
    );
    sql.exec("INSERT INTO auth_signouts VALUES ('private-digest',2)");
    sql.exec("INSERT INTO verification_keys VALUES ('private-key','ana','server','native','material',0,0)");
    sql.exec(
      "INSERT INTO verification_challenges VALUES ('private-nonce','session','attempt','scope',1,2,'action')",
    );
    sql.exec(
      "INSERT INTO verification_proofs VALUES ('private-proof','session','attempt','scope','native',NULL,NULL,1,2,0,NULL)",
    );
    sql.exec(
      "INSERT INTO signed_check_receipts VALUES ('issuer','private-jti','id','ci','revision','binding',1,2)",
    );
    sql.exec(
      `INSERT INTO request_parents VALUES ('private-parent','ana','{"id":"private-parent","origin":{"caller":"ana"},"expiresAt":2}',NULL,2,NULL,NULL)`,
    );
    sql.exec("INSERT INTO request_operation_refs VALUES ('private-parent','{}')");
    sql.exec("INSERT INTO sharing_receipts VALUES ('private-owner','req','binding',NULL,NULL,NULL,2)");
    sql.exec("INSERT INTO request_rows VALUES ('private-parent','row','{}','private-nonce')");
    sql.exec("INSERT INTO request_prompts VALUES ('private-parent','row','bob','private-nonce','[]',NULL)");
    sql.exec("INSERT INTO request_audiences VALUES ('ana','private-audience')");
    sql.exec("INSERT INTO past_requests VALUES ('private-past','private-audience',2,1,'{}')");
    sql.exec("INSERT INTO request_history VALUES ('private-audience',2,'private-parent',0)");
    sql.exec("INSERT INTO request_answers VALUES ('private-parent','row','bob','{}')");
    sql.exec("INSERT INTO request_receipts VALUES ('private-parent','committed')");
  }

  it("round trips durable conditions on a separate copy, clearing private authority before review", async () => {
    const recoverable = {
      ...owner,
      requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: 600000 }],
    } as const;
    const rows = await withDb((sql, storage) => {
      seed(sql);
      migrateV3(storage, "activate-identity");
      putMember(sql, { id: "delegated", kind: "leaf", verifier: "oauth", externalId: "conn", body: {} });
      changeIdentity(
        storage,
        {
          revision: identitySnapshot(sql).revision,
          wires: [
            recoverable,
            { ...owner, id: "grant", who: "delegated" },
            {
              ...owner,
              id: "dependent",
              requirements: [{ kind: "approval", memberId: "delegated" as MemberId, self: true }],
            },
          ],
          trust,
        },
        policy,
      );
      privateRows(sql);
      const rows = copiedRows(sql);
      for (const table of PRIVATE_IDENTITY_TABLES) expect(rows).not.toHaveProperty(table);
      expect(JSON.stringify(rows)).not.toMatch(/private-|delegated|dependent/);
      expect(rows.wires.find((w) => w.id === "owner")?.ops).toBe("[]");
      expect(rows.wire_requirements?.map((r) => r.wire_id)).toEqual(["owner"]);
      expect(rows.wires.map((r) => r.id)).toEqual(expect.arrayContaining(["ordinary", "owner"]));
      expect(rows.wires).toHaveLength(2);
      return rows;
    });
    await withDb((sql, storage) => {
      migrateV3(storage, "activate-identity");
      // The fresh database already owns the built-in Members and Rooms.
      for (const member of rows.members.filter((r) => r.id === "ana" || r.id === "bob"))
        sql.exec(
          "INSERT INTO members(id,kind,verifier,external_id,body) VALUES (?,?,?,?,?)",
          member.id!,
          member.kind!,
          member.verifier!,
          member.external_id!,
          member.body!,
        );
      sql.exec("DELETE FROM trust_settings");
      for (const table of ["trust_settings", "wire_requirements", "wires"] as const) {
        for (const row of rows[table]!) {
          const keys = Object.keys(row);
          sql.exec(
            `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
            ...Object.values(row),
          );
        }
      }
      privateRows(sql);
      const before = identitySnapshot(sql);
      const confirmTrust = () => true;
      const ownerViable = (candidate: ReturnType<typeof identitySnapshot>, boundsConfirmed = false) =>
        buildWirePolicy(
          {
            rooms: candidate.rooms.map(toRoom),
            cards: candidate.cards.map(toCard),
            members: candidate.members.map((m) =>
              toMember(m, candidate.edges.get(m.id)?.map((e) => e.member_id) ?? []),
            ),
            wires: candidate.wires.map(toPolicyWire),
          },
          {
            defaultAgeMs: candidate.trust.defaultAgeMs,
            methods: () => [{ id: "access-passkey", assurance: "access-session", boundsConfirmed }],
          },
        ).checkK105(NOW).ok;
      expect(() => prepareIdentityRestore(storage, { confirmTrust: () => false, ownerViable })).toThrow(
        "refused",
      );
      expect(() => prepareIdentityRestore(storage, { confirmTrust, ownerViable })).toThrow("refused");
      expect(identitySnapshot(sql)).toEqual(before);
      for (const name of PRIVATE_IDENTITY_TABLES)
        expect(sql.exec("SELECT * FROM " + name).toArray()).toHaveLength(1);
      const restored = prepareIdentityRestore(storage, {
        confirmTrust,
        ownerViable: (candidate) => {
          for (const name of PRIVATE_IDENTITY_TABLES)
            expect(sql.exec("SELECT * FROM " + name).toArray()).toEqual([]);
          return ownerViable(candidate, true);
        },
      });
      expect(restored.wires).toContainEqual(recoverable);
      expect(restored.trust).toMatchObject(trust);
      expect(restored.trust.revision).not.toBe(before.trust.revision);
      expect(() => migrateV3(storage, V3_SCHEMA_VERSION)).toThrow();
      expect(migrateV3(storage)).toBe(IDENTITY_SCHEMA_VERSION);
    });
  });
});
