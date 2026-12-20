import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import {
  REQUEST_HEADER,
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  LEASE_MS,
  PLACE_EDGE_ID,
  POLICY_REFRESH_MS,
} from "@kitshn/core";
import { trackSql } from "../src/v3/db/cost.ts";
import { RUNNING_SERVICE, PLACEMENT_JOBS } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { DAEMON_TAG, placeTag } from "../src/v3/kernel/connect.ts";
import { projectionImpact } from "../src/v3/kernel/projections.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import { TestKitshnV3, type TestEnv } from "./v3-kernel-worker.ts";

const DAY = 86_400_000;
const machines = 5;
const namespace = (env as unknown as TestEnv).KITSHN_V3;
const wire = (id: string, overrides: Partial<store.Wire> = {}): store.Wire => ({
  id,
  who: "owner",
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
  ...overrides,
});
const owner = { verifier: "person", externalId: "owner@example.com", passkey: false, preview: false };
const config = { allowInPreviews: false };
function seed(sql: SqlStorage, n: number) {
  store.putRoom(sql, { id: "team", name: "Team", parentRoomId: null });
  store.putMember(sql, {
    id: "owner",
    kind: "leaf",
    verifier: "person",
    externalId: owner.externalId,
    body: {},
  });
  store.putWire(sql, wire("owner"));
  for (let i = 0; i < machines; i++) {
    store.putCard(
      sql,
      card("m" + i, {
        roomId: "team",
        capabilities: { place: { kind: "machine", machine: { clientId: "c" + i } } },
      }),
    );
    store.putPluginKv(sql, "daemon-exposures", "m" + i + "/compose", new TextEncoder().encode("[]").buffer);
  }
  for (let i = 0; i < 100; i++) {
    const id = "app" + i;
    store.putCard(
      sql,
      card(id, {
        roomId: "team",
        placeId: "m" + (i % machines),
        capabilities: { workload: { driver: "compose" } },
      }),
    );
    store.putMember(sql, { id, kind: "leaf", verifier: "person", externalId: id + "@example.com", body: {} });
    store.putWire(sql, wire(id, { who: id, targetKind: "card", targetId: id, level: "view" }));
    sql.exec("INSERT INTO cf_objects(kind,key) VALUES('access_app',?)", id);
  }
  store.putCard(sql, card("vault", { roomId: "team", capabilities: { values_meta: config } }));
  for (let i = 0; i < 12; i++) {
    const id = "site" + i;
    store.putCard(
      sql,
      card(id, {
        roomId: "team",
        placeId: PLACE_EDGE_ID,
        capabilities: {
          workload: {
            driver: "site",
            hostname: id + ".example.com",
            ...(i === 0 ? { file: "report.txt" } : {}),
          },
        },
      }),
    );
    store.putWire(
      sql,
      wire(id, { who: EVERYONE_MEMBER_ID, level: "view", targetKind: "card", targetId: id }),
    );
    if (i === 0) continue;
    for (let j = 0; j < 12; j++) {
      const revision = id + "-" + j;
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES (?,?,'owner',?,'{}','confirmed',?,'{}')",
        revision,
        id,
        revision,
        Number(j === 11),
      );
      if (j === 11) sql.exec("INSERT INTO site_heads VALUES(?,?)", id, revision);
    }
  }
  const seq = "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?) ";
  const first = Date.now() - 60 * DAY;
  sql.exec(
    seq +
      "INSERT INTO jobs(id,place_id,card_id,kind,caller,state,created_at) SELECT 'job'||i,'m'||(i%5),'app'||(i%100),'exec.run','owner','succeeded',?+i*300000 FROM seq",
    n,
    first,
  );
  sql.exec(
    seq +
      "INSERT INTO changes(at,member,summary,patch) SELECT ?+i*300000,'owner','card.set_capability app workload',CASE WHEN i%6=0 THEN ? ELSE '[]' END FROM seq",
    n,
    first,
    JSON.stringify([
      {
        table: "card_capabilities",
        id: "vault/values_meta",
        cardId: "vault",
        capability: "values_meta",
        before: null,
        after: { config, version: 1, grantedBy: null },
      },
    ]),
  );
  sql.exec(
    "INSERT INTO jobs(id,place_id,card_id,kind,caller,state,created_at) VALUES('live','m0','app0','session','owner','running',0)",
  );
}

// Recreate all JS state, including the graph cache. Only SQLite and the serialized socket survive.
class Installation extends TestKitshnV3 {
  protected override createConnect() {
    return {
      hosts: ["kit.example.com"],
      zone: "example.com",
      release: "test",
      teamDomain: "example.com",
      extraZones: [],
      reservedHosts: [],
    };
  }
}
function socketFixture() {
  let attachment = {
    phase: "v3",
    placeId: "m0",
    protocol: "4.6.0",
    plugins: [],
    challenge: "",
    grantsHash: null,
    version: null,
    updateSent: false,
    revision: undefined as number | undefined,
  };
  const sent: { type: string; revision?: number; expiresAt?: number }[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => structuredClone(attachment),
    serializeAttachment: (next: typeof attachment) => {
      expect(JSON.stringify(next).length * 2).toBeLessThan(16384);
      attachment = structuredClone(next);
    },
    send: (data: string) => sent.push(JSON.parse(data)),
  } as unknown as WebSocket;
  return { socket, sent, revision: () => attachment.revision };
}

async function measure(state: DurableObjectState, n: number) {
  const original = state.storage;
  const db = original.sql;
  original.transactionSync(() => seed(db, n));
  const connection = socketFixture();
  const { socket, sent, revision } = connection;
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const costs: Record<string, { rowsRead: number; rowsWritten: number }> = {};
  const alarms = vi.fn(async () => null);
  function start() {
    // A forwarding handle models a new SqlStorage after hibernation, including its WeakMap identity.
    const measured = trackSql(
      new Proxy(db, {
        get: (target, key) => (key === "exec" ? target.exec.bind(target) : Reflect.get(target, key, target)),
      }),
    );
    const storage = {
      sql: measured.sql,
      transactionSync: original.transactionSync.bind(original),
      getAlarm: alarms,
      setAlarm: async () => {},
    };
    const started: Promise<unknown>[] = [];
    const overrides = {
      storage,
      setWebSocketAutoResponse: () => {},
      getTags: () => [DAEMON_TAG, placeTag("m0")],
      getWebSockets: (tag: string) => ([DAEMON_TAG, placeTag("m0")].includes(tag) ? [socket] : []),
      blockConcurrencyWhile: (run: () => Promise<unknown>) => started.push(run()),
      waitUntil: (task: Promise<unknown>) => started.push(task),
    };
    for (const [key, value] of Object.entries(overrides))
      Object.defineProperty(state, key, { configurable: true, value });
    const app = new Installation(state, env);
    let read = 0,
      written = 0;
    const mark = (key: string) => {
      const { rowsRead, rowsWritten } = measured.cost();
      costs[key] = { rowsRead: rowsRead - read, rowsWritten: rowsWritten - written };
      read = rowsRead;
      written = rowsWritten;
    };
    const message = async (data: object) => {
      sent.length = 0;
      await app.webSocketMessage(socket, JSON.stringify(data));
      return sent[0]?.type;
    };
    const ack = (support = true) =>
      message({
        type: "policy-applied",
        revision: revision(),
        ...(support ? { supportsLeaseExtend: true } : {}),
      });
    const refresh = (data: object = {}) => {
      now += POLICY_REFRESH_MS;
      return message({ type: "policy-refresh", revision: revision(), ...data });
    };
    return { app, mark, started, ack, refresh };
  }
  try {
    const warm = start();
    await Promise.all(warm.started);
    warm.mark("wake");
    expect(await warm.refresh()).toBe("grants");
    await warm.ack();
    warm.mark("fullPolicy");
    expect(await warm.refresh()).toBe("policy-lease");
    expect(sent).toEqual([{ type: "policy-lease", revision: revision(), expiresAt: now + LEASE_MS }]);
    warm.mark("warmLease");
    const cold = start();
    await Promise.all(cold.started);
    cold.mark("coldWake");
    expect(await cold.refresh()).toBe("policy-lease");
    cold.mark("coldLease");
    const content = () =>
      cold.app.content({ kind: "host", hostname: "site0.example.com", pathname: "/" }, null);
    expect(content().kind).toBe("objects");
    cold.mark("coldContent");
    expect(content().kind).toBe("objects");
    cold.mark("content");
    const request = async (path: string, input?: unknown, id?: string) => {
      const response = await cold.app.fetch(
        new Request("https://kit.example.com/" + path, {
          headers: {
            ...(id ? { [REQUEST_HEADER]: id } : {}),
            [CALLER_HEADER]: JSON.stringify(owner),
            "content-type": "application/json",
          },
          ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
        }),
      );
      const body = await response.json();
      expect(response.status, JSON.stringify(body).slice(0, 300)).toBe(200);
      return body;
    };
    expect(await request("api/state")).toHaveProperty("recipeCards");
    cold.mark("map");
    expect(await request("api/history")).toHaveProperty("items");
    cold.mark("history");
    alarms.mockClear();
    expect(await request("op/state.read", {})).toMatchObject({ ok: true });
    expect(alarms).not.toHaveBeenCalled();
    cold.mark("stateRead");
    const publish = vi.spyOn(cold.app, "publish");
    const close = vi.spyOn(cold.app as unknown as { disconnectActiveSites(): void }, "disconnectActiveSites");
    const push = vi.spyOn(cold.app as unknown as { pushGrants(): void }, "pushGrants");
    const op = (allowInPreviews: boolean, id?: string) =>
      request(
        "op/card.set_capability",
        { cardId: "vault", capability: "values_meta", config: { allowInPreviews } },
        id,
      );
    for (let i = 0; i < 100; i++)
      expect(await op(false, "unchanged" + i)).toMatchObject({ ok: true, data: { changeId: "0" } });
    cold.mark("noop100");
    expect(db.exec("SELECT count(*) AS n FROM changes").one().n).toBe(n);
    expect(publish.mock.calls.flatMap(([events]) => events)).toEqual([]);
    expect(close).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(alarms).not.toHaveBeenCalled();
    expect(await op(true)).toMatchObject({ ok: true });
    await Promise.all(cold.started);
    expect(push).toHaveBeenCalledTimes(1);
    cold.mark("write");
    expect(await op(false, "unchanged1")).toMatchObject({ ok: true, data: { changeId: "0" } });
    expect(store.getCapability(db, "vault", "values_meta")?.config).toEqual({ allowInPreviews: true });
    await cold.ack();
    expect(await cold.refresh()).toBe("policy-lease");
    for (const mutate of [
      () => store.putWire(db, wire("other")),
      () => store.putPluginKv(db, "daemon-exposures", "m0/compose", new TextEncoder().encode("[]").buffer),
      () => db.exec("UPDATE jobs SET progress='{\"sessions\":[]}' WHERE id='live'"),
      () => db.exec("UPDATE cf_objects SET error='offline' WHERE key='app0'"),
      () => db.exec("INSERT INTO gateway_routes VALUES('m0','app1','m1','[]',0)"),
      () => db.exec("DELETE FROM gateway_routes"),
      () => db.exec("INSERT INTO client_connections VALUES('client','app1','owner',0,'pending','{}')"),
      () => store.putMeta(db, "site-hook-client:app0", "hook"),
      () => store.putMeta(db, "machine-path-audiences", "[]"),
      () => store.putMeta(db, "signed_out_at", "1"),
      () => store.putMeta(db, "pause_mode", "pause"),
    ]) {
      mutate();
      expect(await cold.refresh()).toBe("grants");
      await cold.ack();
      expect(await cold.refresh()).toBe("policy-lease");
    }
    // A lost acknowledgement leaves pending capabilities and revoked sessions on disk.
    db.exec(
      "UPDATE jobs SET progress=? WHERE id='live'",
      JSON.stringify({ sessions: [{ caller: "gone", passkey: false, requirements: [] }] }),
    );
    db.exec("INSERT INTO capability_sync(card_id,capability,desired_version) VALUES('app0','workload',1)");
    expect(await cold.refresh()).toBe("grants");
    const restarted = start();
    await Promise.all(restarted.started);
    await restarted.ack();
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack();
    expect(
      db.exec("SELECT applied_version FROM capability_sync WHERE card_id='app0'").one().applied_version,
    ).toBe(1);
    expect(store.getJob(db, "live")?.progress).toEqual({ sessions: [] });
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack();
    expect(await restarted.refresh()).toBe("policy-lease");
    expect(await restarted.refresh({ checkAccess: true })).toBe("grants");
    await restarted.ack(false);
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack(false);
    expect(await restarted.refresh({ revision: undefined })).toBe("grants");
    await restarted.ack();
    expect(await restarted.refresh({ revision: 1 })).toBe("grants");
    await restarted.ack();
    store.putWire(db, wire("timed", { endsAt: now + POLICY_REFRESH_MS + LEASE_MS + 1 }));
    expect(await restarted.refresh()).toBe("grants");
    await restarted.ack();
    expect(await restarted.refresh()).toBe("grants");

    const sweep = trackSql(db);
    const batch = state.storage.transactionSync(() => store.pruneHistory(sweep.sql, now + DAY));
    expect(batch).toEqual({ jobs: 250, changes: Math.min(250, n + 1 - store.CHANGES_KEPT_COUNT) });
    const { rowsRead, rowsWritten } = sweep.cost();
    costs.retention = { rowsRead, rowsWritten };
    return costs;
  } finally {
    clock.mockRestore();
    for (const key of [
      "storage",
      "getWebSockets",
      "setWebSocketAutoResponse",
      "getTags",
      "waitUntil",
      "blockConcurrencyWhile",
    ])
      Reflect.deleteProperty(state, key);
  }
}

it("runs due retention in the alarm, preserves a live Pass and skips a second sweep", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), async (app, state) => {
    app.offlineZones = true;
    const sql = state.storage.sql;
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: owner.externalId,
      body: {},
    });
    store.putCard(sql, card("host", { capabilities: { place: { kind: "machine" } } }));
    sql.exec(
      "INSERT INTO jobs(id,kind,caller,state,created_at) VALUES('finished','session','owner','succeeded',0),('held','session','owner','succeeded',0)",
    );
    sql.exec(
      "INSERT INTO passes VALUES('p','held','host','owner','op','key','{}','hash','{}',?,NULL)",
      Date.now() + DAY,
    );
    const id = store.addChange(sql, { at: 0, member: "owner", summary: "audit", patch: [], undoes: null });
    expect(projectionImpact(sql, String(id))).toEqual({
      sites: new Set(),
      previouslyLive: new Set(),
      grants: false,
      schedules: false,
    });
    expect(projectionImpact(sql, null)).toBeNull();
    store.putMeta(sql, "history_retention_due", "0");
    const before = Date.now();
    await app.alarm();
    expect(projectionImpact(sql, String(id))).toBeNull();
    expect(store.getJob(sql, "finished")).toBeNull();
    expect(store.getJob(sql, "held")).not.toBeNull();
    const due = store.nextRetention(sql, Date.now());
    expect(due).toBeGreaterThanOrEqual(before + DAY);
    sql.exec("DELETE FROM passes");
    await app.alarm();
    expect(store.nextRetention(sql, Date.now())).toBe(due);
    expect(store.getJob(sql, "held")).not.toBeNull();
  }));

it("keeps an aged five-machine installation under the daily SQLite budget", async () => {
  const run = (n: number) =>
    runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => measure(state, n));
  const baseline = await run(5000);
  const costs = await run(10000);
  console.log("SQL costs", JSON.stringify({ baseline, costs }));
  for (const key of [
    "wake",
    "coldWake",
    "warmLease",
    "coldLease",
    "coldContent",
    "content",
    "map",
    "history",
    "noop100",
    "stateRead",
  ])
    expect(costs[key]!.rowsRead, key).toBeLessThanOrEqual(baseline[key]!.rowsRead);
  for (const key of ["warmLease", "coldLease"]) {
    expect(costs[key]!.rowsRead).toBeLessThanOrEqual(4);
    expect(costs[key]!.rowsWritten).toBe(0);
  }
  expect(costs.wake!.rowsWritten).toBe(0);
  const refreshes = (machines * DAY) / POLICY_REFRESH_MS;
  const calls = {
    wake: 3000,
    coldLease: 3000,
    warmLease: refreshes - 3000,
    fullPolicy: 200,
    coldContent: 500,
    content: 10000,
    map: 500,
    history: 100,
    stateRead: 100,
    noop100: 10,
    write: 100,
    retention: 4,
  };
  const daily = (metric: "rowsRead" | "rowsWritten") =>
    Object.entries(calls).reduce((sum, [key, count]) => sum + costs[key]![metric] * count, 0);
  console.log("Daily SQL", daily("rowsRead"), daily("rowsWritten"));
  expect(daily("rowsRead")).toBeLessThan(1_500_000);
  // Include headroom for index maintenance, alarm writes and eventual receipt deletion.
  expect(daily("rowsWritten") * 10 + calls.wake).toBeLessThan(100_000);
}, 60000);

it("uses partial indexes for service recovery, placements, active History and Ask deduplication", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => {
    const db = state.storage.sql;
    const plan = (query: string) =>
      db
        .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query)
        .toArray()
        .map((row) => row.detail);
    const queries = {
      jobs_running_service: "SELECT id FROM jobs WHERE " + RUNNING_SERVICE,
      jobs_placement:
        "SELECT id FROM jobs WHERE " +
        PLACEMENT_JOBS +
        " AND card_id IN (SELECT value FROM json_each('[]')) ORDER BY card_id,COALESCE(ended_at,created_at),rowid",
      jobs_active:
        "SELECT * FROM jobs WHERE state IN ('queued','running') ORDER BY created_at DESC,id DESC LIMIT 100",
      changes_answers: "SELECT summary FROM changes WHERE summary GLOB 'ask.answer *'",
      site_visible:
        "SELECT revision FROM site_releases WHERE (current=1 OR state IN ('staging','activating')) AND (current=1 OR NOT json_valid(plan) OR json_extract(plan,'$.cancelled') IS NULL)",
    };
    const after = Object.fromEntries(Object.entries(queries).map(([key, query]) => [key, plan(query)]));
    for (const [name, details] of Object.entries(after)) expect(details.join(" ")).toContain(name);
    for (const index of [
      "jobs_running_service",
      "jobs_placement",
      "jobs_active",
      "jobs_card_created",
      "changes_answers",
    ])
      db.exec("DROP INDEX " + index);
    const before = {
      ...queries,
      jobs_placement:
        "SELECT id,card_id,place_id,kind,state FROM jobs WHERE " +
        PLACEMENT_JOBS +
        " ORDER BY COALESCE(ended_at,created_at),rowid",
      changes_answers: "SELECT summary FROM changes WHERE summary LIKE 'ask.answer %'",
      site_visible:
        "SELECT current,state,CASE WHEN json_valid(plan) THEN json_extract(plan,'$.placeId') END AS place FROM site_releases WHERE card_id='site1' AND (current=1 OR state='activating') AND (current=1 OR NOT json_valid(plan) OR json_extract(plan,'$.cancelled') IS NULL)",
    };
    for (const [key, query] of Object.entries(before)) console.log(key, plan(query), after[key]);
  }));
