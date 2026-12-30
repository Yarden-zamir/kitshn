import "./old-approvals.ts";
import { noteRefusal } from "../src/v3/plan-limit.ts";
import { publishSeed } from "./kernel.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { KITSHN_ROOM_ID, type MemberId } from "@kitshn/core";
import { utcDay, type UsageSummary } from "@kitshn/core/usage";
import { sqlScope, storageKey, trackSql, type SqlScope } from "../src/v3/db/cost.ts";
import {
  OPERATION_USAGE_KEY,
  getMeta,
  insertExtendedWire,
  putCard,
  putJob,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Job,
  type Wire,
} from "../src/v3/db/store.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import type { InstallationRead } from "../src/v3/shared/reads.ts";
import { builtinOperations, OPERATION_SOURCES, OperationUsage } from "../src/v3/kernel/operation-usage.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { card as storeCard } from "../src/v3/db/testkit.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { VAPID_META_KEY, writeDevices, type PushDevice } from "../src/v3/kernel/parity.ts";
import {
  USAGE_META_KEY,
  USAGE_TICK_MS,
  UsageMeter,
  decodeUsage,
  emptyUsage,
  type RowsLine,
  type UsageState,
} from "../src/v3/kernel/usage.ts";
import worker, {
  TEST_IDENTITY_HEADER,
  TEST_OBJECT_HEADER,
  TestKitshnV3,
  type TestEnv,
} from "./v3-kernel-worker.ts";

/** The free-plan usage of the kitshn Durable Object: in-memory counters, one row per tick, owner pushes. */

const testEnv = env as unknown as TestEnv;
const HOUR = 60 * 60 * 1000;
const people = {
  ana: { verifier: "person", externalId: "ana@example.com" },
  bob: { verifier: "person", externalId: "bob@example.com" },
} as const;
type Who = keyof typeof people;

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: "team",
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

const device = (id: string): PushDevice => ({
  id,
  endpoint: `https://push.example.com/${id}`,
  keys: { p256dh: "p-key", auth: "a-key" },
  label: null,
  createdAt: 1,
});

/** ana owns the top Room and has a phone for pushes; bob views `team`; `app` serves app.example.com. */
async function seed() {
  const name = crypto.randomUUID();
  const jwk = await generateVapidJwk();
  await runInDurableObject(testEnv.KITSHN_V3.getByName(name), (_, state) => {
    const sql = state.storage.sql;
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    putCard(
      sql,
      storeCard("app", {
        roomId: "team",
        name: "app.txt",
        capabilities: { workload: { driver: "site", file: "app.txt", hostname: "app.example.com" } },
      }),
    );
    for (const [id, { verifier, externalId }] of Object.entries(people))
      putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-bob", { who: "bob", level: "view" }));
    putMeta(sql, VAPID_META_KEY, jwk);
    writeDevices(sql, "ana", [device("ana-phone")]);
    return publishSeed(state);
  });
  return name;
}

const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
const request = (object: string, who: Who, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...people[who], passkeyApp: false }),
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
    testEnv,
  );
const usage = async (object: string, who: Who = "ana") => {
  const response = await request(object, who, "/api/usage");
  return { status: response.status, body: (await response.json()) as UsageSummary };
};
const storedRow = (object: string) =>
  runInDurableObject(stub(object), (_, state) => getMeta(state.storage.sql, USAGE_META_KEY));

/** A fake GraphQL API: the account totals, the DO rows and the hostname counts that a test sets. */
function analyticsApi(answer: {
  doRequests?: number;
  rowsRead?: number;
  hosts?: Record<string, number>;
  denied?: boolean;
  /** Only the zone analytics refuse: a token with Account Analytics: Read and without Zone Analytics: Read. */
  zonesDenied?: boolean;
  /** Rows read by namespace. Absent: Cloudflare refuses the grouping. */
  spaces?: Record<string, number>;
}) {
  const calls: string[] = [];
  const queries: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    if (url.includes("/durable_objects/namespaces")) {
      calls.push("names");
      const space = (id: string, script: string, type: string) => ({ id, script, class: type });
      return Response.json({
        result: [
          space("ns-1", "kitshn", "Kitshn"),
          space("ns-2", "kitshn", "SiteDO"),
          space("ns-3", "feed", "Store"),
        ],
      });
    }
    const { query } = JSON.parse(init.body as string) as { query: string };
    const name = /query (\w+)/.exec(query)![1]!;
    calls.push(name);
    queries.push(query);
    if (answer.denied || (answer.zonesDenied && name === "KitshnUsageHosts"))
      return Response.json({
        data: null,
        errors: [{ message: "not authorized", extensions: { code: "authz" } }],
      });
    if (name === "KitshnUsage")
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                workers: [{ sum: { requests: 1_000 } }],
                objects: [{ sum: { requests: answer.doRequests ?? 0 } }],
                periodic: [{ sum: { activeTime: 8_000_000_000 } }],
                r2: [],
              },
            ],
          },
        },
      });
    if (name === "KitshnUsageSpaces")
      return Response.json(
        answer.spaces
          ? {
              data: {
                viewer: {
                  accounts: [
                    {
                      spaces: Object.entries(answer.spaces).map(([namespaceId, rowsRead]) => ({
                        sum: { rowsRead, rowsWritten: 5 },
                        dimensions: { namespaceId },
                      })),
                    },
                  ],
                },
              },
            }
          : { data: null, errors: [{ message: "unknown field namespaceId" }] },
      );
    if (name === "KitshnUsageRows")
      return Response.json({
        data: {
          viewer: {
            accounts: [{ periodic: [{ sum: { rowsRead: answer.rowsRead ?? 0, rowsWritten: 10 } }] }],
          },
        },
      });
    return Response.json({
      data: {
        viewer: {
          zones: [
            {
              hosts: Object.entries(answer.hosts ?? {}).map(([host, count]) => ({
                count,
                dimensions: { clientRequestHTTPHost: host },
              })),
            },
          ],
        },
      },
    });
  }) as unknown as typeof fetch;
  return { calls, queries, fetcher };
}

const configure = (object: string, api: ReturnType<typeof analyticsApi>) =>
  runInDurableObject(stub(object), (instance) => {
    instance.analytics = { accountId: "acct", token: "token", zoneIds: ["zone-1"], script: "kitshn" };
    instance.analyticsFetch = api.fetcher;
  });
const tick = (object: string, now: number) =>
  runInDurableObject(stub(object), async (instance) => {
    const before = instance.pushes.length;
    await instance.usageTickNow(now, true);
    const urgencies = instance.pushUrgencies.slice(before);
    return instance.pushes.slice(before).map((push, i) => ({
      ...(push.message as { title: string; body: string; tag: string }),
      urgency: urgencies[i],
    }));
  });

describe("free-plan usage", () => {
  it("keeps all five sources, including refusals, across eviction without keeping input or unknown names", async () => {
    const object = await seed();
    const day = utcDay(Date.now());
    const post = { method: "POST", body: "{}", headers: { "content-type": "application/json" } };
    expect(
      await (
        await request(object, "ana", "/op/state.read", {
          ...post,
          headers: { ...post.headers, "sec-fetch-site": "same-origin" },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    expect(await (await request(object, "ana", "/op/state.read", post)).json()).toMatchObject({ ok: true });
    const mcp = await request(object, "ana", "/mcp", {
      ...post,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "state.read", arguments: {} },
      }),
    });
    expect(await mcp.json()).toMatchObject({ result: { isError: false } });
    const refused = await request(object, "ana", "/deploy/op/pause.set", {
      ...post,
      body: JSON.stringify({ paused: true }),
      headers: {
        [TEST_IDENTITY_HEADER]: JSON.stringify({
          verifier: "repo",
          externalId: "example/test",
          passkeyApp: false,
        }),
      },
    });
    expect(refused.status, await refused.text()).toBe(403);
    await (await request(object, "ana", "/op/unknown.private", post)).text();
    await runInDurableObject(stub(object), async (instance, state) => {
      putCard(
        state.storage.sql,
        storeCard("board", {
          roomId: "team",
          capabilities: {
            workload: { driver: "site" },
            data: {
              kv: true,
              ops: {
                save: { cardId: "app", op: "files.delete", grantedBy: "ana", fixedInput: { path: null } },
              },
            },
          },
        }),
      );
      expect(
        await instance.siteOp("board", "save", { leafId: "bob" as MemberId, passkey: false }, {}),
      ).toMatchObject({ status: "error", httpStatus: 403 });
    });
    await evictDurableObject(stub(object));
    const report = (await usage(object)).body.operationUsage!;
    expect(report.since).toBe(day);
    expect(Object.keys(report.lastUsed)).toEqual([...builtinOperations]);
    expect(report.lastUsed["state.read"]).toEqual({ map: day, cli: day, mcp: day });
    expect(report.lastUsed["pause.set"]).toEqual({ ci: day });
    expect(report.lastUsed["files.delete"]).toEqual({ kitshn: day });
    expect(report.lastUsed["backup.restore"]).toEqual({});
    const stored = await runInDurableObject(stub(object), (_, state) =>
      getMeta(state.storage.sql, OPERATION_USAGE_KEY),
    );
    expect(JSON.parse(stored!)).toEqual({
      since: day,
      "map:state.read": day,
      "cli:state.read": day,
      "mcp:state.read": day,
      "ci:pause.set": day,
      "kitshn:files.delete": day,
    });
  });

  it.each([
    ["state.read", "ana", {}, 200],
    ["pause.set", "bob", { paused: true }, 403],
  ] as const)(
    "persists a lone %s without a tick and writes nothing on repeats after eviction",
    async (name, who, input, status) => {
      const object = await seed();
      const call = () =>
        runInDurableObject(stub(object), async (instance) => {
          const scope: SqlScope = { cursors: [] };
          const result = await sqlScope.run(scope, () =>
            instance.fetch(
              new Request("https://kit.example.com/op/" + name, {
                method: "POST",
                body: JSON.stringify(input),
                headers: {
                  [CALLER_HEADER]: JSON.stringify({ ...people[who], passkey: false, preview: false }),
                },
              }),
            ),
          );
          expect(result.status, await result.text()).toBe(status);
          return scope.cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
        });
      expect(await call()).toBeGreaterThan(0);
      expect(await storedRow(object)).toBeNull();
      await evictDurableObject(stub(object));
      const { body } = await usage(object);
      expect(body.operationUsage?.lastUsed[name]).toEqual({ cli: body.day });
      await evictDurableObject(stub(object));
      expect(await call()).toBe(0);
      expect(await call()).toBe(0);
    },
  );

  it("answers a read although the count cannot be saved, and counts it once it can", async () => {
    const object = await seed();
    const read = () => request(object, "ana", "/op/state.read", { method: "POST", body: "{}" });
    await runInDurableObject(stub(object), (_, state) =>
      state.storage.sql.exec(
        `CREATE TRIGGER write_limit BEFORE INSERT ON meta WHEN NEW.key='${OPERATION_USAGE_KEY}'
         BEGIN SELECT RAISE(ABORT, 'Exceeded allowed rows written in Durable Objects free tier.'); END`,
      ),
    );
    expect((await read()).status).toBe(200);
    await runInDurableObject(stub(object), (_, state) => state.storage.sql.exec("DROP TRIGGER write_limit"));
    expect((await read()).status).toBe(200);
    const { body } = await usage(object);
    expect(body.operationUsage?.lastUsed["state.read"]).toEqual({ cli: body.day });
  });

  it("keeps the first report day even if no operation has run", async () => {
    const object = await seed();
    const day = Date.parse("2026-12-01T00:00:00Z");
    await runInDurableObject(stub(object), (instance) => instance.usageRead(day));
    await evictDurableObject(stub(object));
    const { body } = await usage(object);
    expect(body.operationUsage?.since).toBe(utcDay(day));
    expect(body.operationUsage?.lastUsed["backup.list"]).toEqual({});
  });

  it("writes once per source and UTC day, keeping earlier sources and the first day", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, state) => {
      const { sql, cost } = trackSql(state.storage.sql);
      const midnight = Date.parse("2026-12-22T00:00:00Z");
      const meter = new OperationUsage();
      meter.record(sql, "backup.list", "cli", midnight - 1);
      const initial = cost().rowsWritten;
      for (const source of OPERATION_SOURCES) {
        meter.record(sql, "backup.list", source, midnight);
        meter.record(sql, "backup.list", source, midnight + 1);
      }
      expect(cost().rowsWritten - initial).toBe(OPERATION_SOURCES.length);
      const later = midnight + 31 * 24 * HOUR;
      const restarted = new OperationUsage();
      restarted.record(sql, "backup.list", "cli", later);
      const report = restarted.report(sql, later);
      expect(report.since).toBe("2026-12-21");
      expect(report.lastUsed["backup.list"]).toMatchObject({ cli: utcDay(later), map: utcDay(midnight) });
    });
  });

  it("counts requests per operation and card without writing the daily quota row", async () => {
    const object = await seed();
    for (let i = 0; i < 3; i++) expect((await request(object, "ana", "/api/state")).status).toBe(200);
    const read = await request(object, "ana", "/op/diagnostics.read", {
      method: "POST",
      body: JSON.stringify({ cardId: "app" }),
    });
    expect(read.status).toBe(200);
    const { status, body } = await usage(object);
    expect(status).toBe(200);
    const state = body.ops.find((row) => row.id === "state.read");
    expect(state?.hits).toBe(3);
    expect(state!.rowsRead).toBeGreaterThan(0);
    expect(body.ops.find((row) => row.id === "diagnostics.read")?.hits).toBe(1);
    expect(body.cards.find((row) => row.id === "app")?.hits).toBe(1);
    const dor = body.quotas.find((quota) => quota.key === "doRequests")!;
    expect(dor.source).toBe("local");
    expect(dor.used).toBeGreaterThanOrEqual(4);
    // Without a token, Worker requests have no measure, and the analytics say they are not set up.
    expect(body.quotas.find((quota) => quota.key === "workerRequests")?.used).toBeNull();
    expect(body.analytics.status).toBe("unconfigured");
    expect(await storedRow(object)).toBeNull();
  });

  it("distinguishes browser tabs from CLI calls to the same operation across a tick", async () => {
    const object = await seed();
    const browser = { headers: { "sec-fetch-site": "same-origin" } };
    await request(object, "ana", "/api/state", browser);
    await request(object, "ana", "/api/state");
    expect(await storedRow(object)).toBeNull();
    await tick(object, Date.now());
    await request(object, "ana", "/api/state", browser);
    const { body } = await usage(object);
    expect(body.causes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "browser:state.read", hits: 2 }),
        expect.objectContaining({ id: "cli:state.read", hits: 1 }),
      ]),
    );
    expect(body.ops.find((row) => row.id === "state.read")?.hits).toBe(3);
  });

  it("reads under the rule of /api/diagnostics: an owner on a plain login, nobody else", async () => {
    const object = await seed();
    expect((await usage(object, "ana")).status).toBe(200);
    expect((await usage(object, "bob")).status).toBe(403);
    expect((await request(object, "ana", "/api/usage", { method: "POST" })).status).toBe(405);
  });

  it("writes one row per tick (its index once, on the first), and the next tick folds in what came after", async () => {
    const object = await seed();
    await request(object, "ana", "/api/state");
    const written = (now: number) =>
      runInDurableObject(stub(object), async (instance) => {
        const scope: SqlScope = { cursors: [] };
        await sqlScope.run(scope, () => instance.usageTickNow(now, true));
        return scope.cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
      });
    // Forced ticks need no time travel. Advancing 30 minutes at 23:30 UTC resets the daily rows.
    const now = Date.now();
    expect(await written(now)).toBeLessThanOrEqual(2);
    await request(object, "ana", "/api/state");
    expect(await written(now)).toBe(1);
    expect(await written(now)).toBe(1);
    const stored = decodeUsage(await storedRow(object))!;
    expect(stored.ops["state.read"]?.[0]).toBe(2);
    await request(object, "ana", "/api/state");
    const read = await runInDurableObject(stub(object), (instance) => instance.usageRead(now));
    expect(read.ops.find((row) => row.id === "state.read")?.hits).toBe(3);
  });

  it("pushes each tier once a UTC day: 80% normal, 90% and 100% high, and again the next day", async () => {
    const object = await seed();
    const api = analyticsApi({ doRequests: 85_000 });
    await configure(object, api);
    const day = Date.parse("2026-12-21T08:00:00Z");
    const first = await tick(object, day);
    // The R2 groups order by `datetime`, so the query must select it (Cloudflare refuses it otherwise).
    expect(api.queries.find((query) => query.includes("r2StorageAdaptiveGroups"))).toContain(
      "dimensions { bucketName storageClass datetime }",
    );
    expect(first).toEqual([
      expect.objectContaining({
        tag: "usage:doRequests",
        urgency: "normal",
        title: "Durable Object requests at 80% of the free plan",
        body: expect.stringContaining("85,000 of 100,000 today (UTC), 85%."),
      }),
    ]);
    expect(await tick(object, day + USAGE_TICK_MS)).toEqual([]);
    await configure(object, analyticsApi({ doRequests: 93_000 }));
    expect((await tick(object, day + 2 * USAGE_TICK_MS)).map((m) => [m.title, m.urgency])).toEqual([
      ["Durable Object requests at 90% of the free plan", "high"],
    ]);
    await configure(object, analyticsApi({ doRequests: 100_500 }));
    const over = await tick(object, day + 3 * USAGE_TICK_MS);
    expect(over[0]).toMatchObject({
      body: expect.stringContaining(
        "On the free plan, Cloudflare refuses requests until 00:00 UTC. kitshn still ran when it sent this.",
      ),
    });
    expect(over.map((m) => [m.title, m.urgency])).toEqual([
      // It runs, because it sends this. On a paid account it goes on running.
      ["Durable Object requests: over the free plan's limit", "normal"],
    ]);
    expect(await tick(object, day + 4 * USAGE_TICK_MS)).toEqual([]);
    // A new UTC day starts the tiers again.
    await configure(object, analyticsApi({ doRequests: 81_000 }));
    expect((await tick(object, day + 24 * HOUR)).map((m) => m.title)).toEqual([
      "Durable Object requests at 80% of the free plan",
    ]);
    const body = await runInDurableObject(stub(object), (instance) => instance.usageRead(day + 24 * HOUR));
    expect(body.analytics.status).toBe("ok");
    expect(body.quotas.find((quota) => quota.key === "doRequests")).toMatchObject({
      used: 81_000,
      tier: 80,
      source: "cloudflare",
    });
    // 8,000 s active at 128 MB.
    expect(body.quotas.find((quota) => quota.key === "doGbSeconds")?.used).toBe(1_000);
  });

  it("takes the plan that an owner names: no warning on the paid one, and the way back once Cloudflare refuses", async () => {
    const object = await seed();
    await configure(object, analyticsApi({ doRequests: 95_000 }));
    const say = (plan: string, who: Who = "ana") =>
      request(object, who, "/op/diagnostics.set_plan", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan }),
      });
    const notes = new Map<string, Date>();
    await runInDurableObject(stub(object), (instance) => {
      (instance as unknown as { planBucket(): unknown }).planBucket = () => ({
        head: async (key: string) => (notes.has(key) ? { uploaded: notes.get(key)! } : null),
      });
    });
    expect((await usage(object)).body.plan).toEqual({ plan: "free", assumed: true });
    expect((await say("paid", "bob")).status).toBe(403);
    expect((await say("business")).status).toBe(400);

    expect((await say("paid")).status).toBe(200);
    const day = Date.now();
    expect(await tick(object, day)).toEqual([]);
    const { body } = await usage(object);
    expect(body.plan).toEqual({ plan: "paid" });
    expect(body.quotas.find(({ key }) => key === "doRequests")).toMatchObject({
      used: 95_000,
      limit: 33_333,
      tier: 0,
    });
    const changes = async () =>
      runInDurableObject(stub(object), (_, { storage }) =>
        storage.sql
          .exec<{ summary: string }>("SELECT summary FROM changes WHERE summary GLOB 'diagnostics.*'")
          .toArray()
          .map(({ summary }) => summary),
      );
    expect(await changes()).toEqual(["diagnostics.set_plan paid"]);

    // A refusal from before somebody said paid says nothing about it.
    const bucket = { put: async (key: string) => void notes.set(key, new Date(Date.now() - 60_000)) };
    await noteRefusal(bucket, day);
    expect((await usage(object)).body.plan).toEqual({ plan: "paid" });
    const [key] = notes.keys();
    const refused = new Date(Date.now() + 60_000);
    notes.set(key!, refused);
    expect((await usage(object)).body.plan).toEqual({ plan: "paid", refusedAt: refused.getTime() });

    expect((await say("free")).status).toBe(200);
    expect((await usage(object)).body.plan).toEqual({ plan: "free" });
    expect((await tick(object, day + USAGE_TICK_MS)).map(({ title }) => title)).toEqual([
      "Durable Object requests at 90% of the free plan",
    ]);
  });

  it("pushes to an owner whose share needs a passkey of the last minute", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, { storage }) => {
      migrateV3(storage, "activate-identity");
      const {
        needsPasskey: _p,
        asks: _a,
        ...share
      } = wire("w-recent", { targetId: KITSHN_ROOM_ID, who: "bob" });
      const methods = ["access-passkey"];
      insertExtendedWire(storage.sql, share, [{ kind: "verification", methods, maxAgeMs: 60_000 }]);
      writeDevices(storage.sql, "bob", [device("bob-phone")]);
    });
    await configure(object, analyticsApi({ doRequests: 85_000 }));
    await tick(object, Date.parse("2026-12-21T08:00:00Z"));
    const phones = await runInDurableObject(stub(object), ({ pushes }) =>
      pushes.map((push) => push.endpoint),
    );
    expect(phones.toSorted()).toEqual([device("ana-phone").endpoint, device("bob-phone").endpoint]);
  });

  it("maps hostnames to their cards from the zone analytics", async () => {
    const object = await seed();
    await configure(object, analyticsApi({ hosts: { "App.Example.com": 4_200, "elsewhere.org": 7 } }));
    await tick(object, Date.now());
    const { body } = await usage(object);
    expect(body.analytics.zones).toBe("ok");
    expect(body.cards.find((row) => row.id === "app")?.httpRequests).toBe(4_200);
    expect(body.cards.some((row) => row.id === "elsewhere.org")).toBe(false);
  });

  it("says which Durable Objects read the rows, and how much of its own part it cannot explain", async () => {
    const object = await seed();
    const api = analyticsApi({
      rowsRead: 5_300_000,
      spaces: { "ns-1": 900_000, "ns-2": 4_000_000, "ns-3": 400_000 },
    });
    await configure(object, api);
    const now = Date.now();
    await tick(object, now);
    const { body } = await usage(object);
    expect(body.spaces?.map(({ kind, name, rowsRead }) => [kind, name, rowsRead])).toEqual([
      ["sites", "kitshn · SiteDO", 4_000_000],
      ["kitshn", "kitshn · Kitshn", 900_000],
      ["other", "feed · Store", 400_000],
    ]);
    // What kitshn counted itself in this test is far below that.
    expect(body.unexplained?.rowsRead).toBeGreaterThan(890_000);
    expect(body.unexplained?.rowsRead).toBeLessThan(900_000);
    // The names stay known, so the next poll asks only for the numbers.
    await tick(object, now + USAGE_TICK_MS);
    expect(api.calls.filter((call) => call === "names")).toHaveLength(1);
    // Cloudflare does not promise the grouping. Without it the totals still come.
    const without = await seed();
    await configure(without, analyticsApi({ rowsRead: 5_300_000 }));
    await tick(without, now);
    const { body: plain } = await usage(without);
    expect(plain).toMatchObject({
      spaces: null,
      unexplained: null,
      analytics: { status: "ok", message: null },
    });
    expect(plain.quotas.find(({ key }) => key === "sqlRowsRead")?.used).toBe(5_300_000);
  });

  it("counts each call under its own name, and only one that does not exist as unknown", async () => {
    const object = await seed();
    for (const name of ["exec.run", "deliveries.claim", "action.deploy", "no.such"])
      await request(object, "ana", `/op/${name}`, { method: "POST", body: "{}" });
    const { body } = await usage(object);
    const names = body.ops.map(({ id }) => id);
    expect(names).toEqual(
      expect.arrayContaining(["exec.run", "deliveries.claim", "action.run", "op.unknown"]),
    );
    expect(body.ops.find(({ id }) => id === "op.unknown")?.hits).toBe(1);
  });

  it("counts the rows of work that comes after the answer, and of work without a request", async () => {
    const object = await seed();
    const causes = await runInDurableObject(stub(object), async (instance, { storage }) => {
      const meter = (instance as unknown as { usage: UsageMeter }).usage;
      const read = () => void storage.sql.exec("SELECT value FROM meta LIMIT 3").toArray();
      await Promise.resolve();
      meter.take();
      let later: Promise<void> | undefined;
      meter.run("content", null, () => {
        later = Promise.resolve().then(read);
      });
      await later;
      read();
      await Promise.resolve();
      return Object.fromEntries(meter.peek().causes);
    });
    expect(causes).toEqual({ "visitor:content": [1, 3, 0, 0], "alarm:alarm.other": [0, 3, 0, 0] });
  });

  it("names a cause for each row that SQLite reads in a wake, an alarm and a call", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (_, state) => {
      const { storage } = state;
      const own = Object.getOwnPropertyDescriptor(storage, "sql")!;
      const db = storageKey(storage.sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      // What the object really asks, below everything that counts.
      const sql = new Proxy(db, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          if (key !== "exec") return typeof value === "function" ? value.bind(target) : value;
          return (statement: string, ...values: SqlStorageValue[]) => {
            const cursor = target.exec(statement, ...values);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      Object.defineProperty(storage, "sql", { value: sql, configurable: true, enumerable: true });
      const lines: RowsLine[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((line: RowsLine) => {
        if (line.event === "kitshn-rows") lines.push(line);
      });
      const random = vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        const app = new TestKitshnV3(state, testEnv as never);
        await scheduler.wait(20);
        await app.alarm();
        await app.fetch(
          new Request("https://kitshn.test/op/state.read", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [CALLER_HEADER]: JSON.stringify({
                verifier: "person",
                externalId: "ana@example.com",
                passkey: false,
                preview: false,
              }),
            },
            body: "{}",
          }),
        );
        await scheduler.wait(20);
      } finally {
        log.mockRestore();
        random.mockRestore();
        Object.defineProperty(storage, "sql", own);
      }
      const rows = cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0);
      expect(rows).toBeGreaterThan(20);
      expect(lines.reduce((sum, { rowsRead }) => sum + rowsRead, 0)).toBe(rows);
      expect(new Set(lines.map(({ cause }) => cause))).toEqual(
        new Set(["alarm:alarm.start", "alarm:alarm", "cli:state.read"]),
      );
      for (const { most } of lines) expect(most[0]!.sql).toMatch(/^[A-Z]/);
    });
  });

  it("reports a token without analytics read and polls it again only after hours", async () => {
    const object = await seed();
    const api = analyticsApi({ denied: true });
    await configure(object, api);
    const now = Date.now();
    await tick(object, now);
    expect(api.calls.length).toBe(4);
    const { body } = await usage(object);
    expect(body.analytics.status).toBe("missing-permission");
    expect(body.analytics.message).toContain("Account Analytics: Read");
    expect(body.analytics.zones).toBe("missing-permission");
    // It still shows what kitshn counted itself.
    expect(body.quotas.find((quota) => quota.key === "doRequests")?.source).toBe("local");
    await tick(object, now + USAGE_TICK_MS);
    expect(api.calls.length).toBe(4);
    await tick(object, now + 6 * HOUR);
    expect(api.calls.length).toBe(8);
  });

  it("does not push an owner who ignored usage alerts", async () => {
    const object = await seed();
    const muted = await request(object, "ana", "/api/notifications/mute", {
      method: "POST",
      body: JSON.stringify({ kind: "usage_quota", until: "forever" }),
    });
    expect(muted.status).toBe(200);
    await configure(object, analyticsApi({ doRequests: 95_000 }));
    expect(await tick(object, Date.now())).toEqual([]);
  });

  it("wakes the alarm a whole tick after start once requests were counted, and not for none", async () => {
    const object = await seed();
    const alarm = () =>
      runInDurableObject(stub(object), async (instance, state) => {
        instance.meterWakes = true;
        await state.storage.deleteAlarm();
        await (instance as unknown as { scheduleAlarm(at: null): Promise<void> }).scheduleAlarm(null);
        return {
          at: await state.storage.getAlarm(),
          started: (instance as unknown as { startedAt: number }).startedAt,
        };
      });
    // Only the other due times of the object, such as the daily History retention.
    const quiet = await alarm();
    expect(quiet.at).toBeGreaterThan(quiet.started + USAGE_TICK_MS);
    await request(object, "ana", "/api/state");
    const { at, started } = await alarm();
    expect(at).toBe(started + USAGE_TICK_MS);
  });

  it("wakes only for the usage tick without running the reconciler", async () => {
    const object = await seed();
    await configure(object, analyticsApi({ doRequests: 10 }));
    const calls = await runInDurableObject(stub(object), async (instance) => {
      // A full run first, so this instance knows every retry that it owes.
      await instance.alarm();
      const reconciled = instance.cf.calls.length;
      (instance as unknown as { usageTickAt: number }).usageTickAt = 0;
      await instance.alarm();
      return { reconciled, after: instance.cf.calls.length };
    });
    expect(calls.after).toBe(calls.reconciled);
    expect(decodeUsage(await storedRow(object))?.analytics.status).toBe("ok");
  });
  it("asks the zone analytics again only hours after the token showed that it may not read them", async () => {
    const object = await seed();
    const api = analyticsApi({ doRequests: 10, zonesDenied: true });
    await configure(object, api);
    const now = Date.now();
    await tick(object, now);
    expect(api.calls.toSorted()).toEqual([
      "KitshnUsage",
      "KitshnUsageHosts",
      "KitshnUsageRows",
      "KitshnUsageSpaces",
    ]);
    const { body } = await usage(object);
    expect(body.analytics).toMatchObject({ status: "ok", zones: "missing-permission" });
    // The account totals every tick; the zones not before 6 hours.
    await tick(object, now + USAGE_TICK_MS);
    await tick(object, now + 2 * USAGE_TICK_MS);
    expect(api.calls.slice(4).toSorted()).toEqual([
      "KitshnUsage",
      "KitshnUsage",
      "KitshnUsageRows",
      "KitshnUsageRows",
      "KitshnUsageSpaces",
      "KitshnUsageSpaces",
    ]);
    expect((await usage(object)).body.analytics.zones).toBe("missing-permission");
    await tick(object, now + 6 * HOUR);
    expect(api.calls.slice(10)).toContain("KitshnUsageHosts");
  });

  it("does not push a usage anomaly of a card that the owner ignored on that card, and pushes the others", async () => {
    /** Today: `app` holds 60% of the DO requests, `blog` 67% of the SQL rows read; both totals matter. */
    const runaways = async (muteApp: boolean) => {
      const object = await seed();
      const now = Date.now();
      await runInDurableObject(stub(object), (_, state) => {
        putCard(
          state.storage.sql,
          storeCard("blog", {
            roomId: "team",
            name: "blog.txt",
            capabilities: { workload: { driver: "site", file: "blog.txt", hostname: "blog.example.com" } },
          }),
        );
        const row: UsageState = {
          ...emptyUsage(now),
          flushedAt: now - 1,
          local: [50_000, 3_000_000, 0, 0],
          cards: { app: [30_000, 0, 0, 0], blog: [1_000, 2_000_000, 0, 0] },
        };
        putMeta(state.storage.sql, USAGE_META_KEY, JSON.stringify(row));
      });
      if (muteApp) {
        const muted = await request(object, "ana", "/api/notifications/mute", {
          method: "POST",
          body: JSON.stringify({ kind: "usage_anomaly", cardId: "app", until: "forever" }),
        });
        expect(muted.status).toBe(200);
      }
      return (await tick(object, now)).map((push) => push.title);
    };
    expect((await runaways(false)).toSorted()).toEqual([
      "Runaway usage: Durable Object requests from the card app.txt",
      "Runaway usage: SQL rows read from the card blog.txt",
    ]);
    expect(await runaways(true)).toEqual(["Runaway usage: SQL rows read from the card blog.txt"]);
  });
});

describe("GET /api/installation", () => {
  const revision = "0123456789ab".padEnd(40, "c");
  const read = async (object: string, who: Who = "ana") => {
    const response = await request(object, who, "/api/installation");
    return { status: response.status, body: (await response.json()) as InstallationRead };
  };
  const answer = (object: string, releases: typeof fetch) =>
    runInDurableObject(stub(object), (instance) => void Object.assign(instance, { releases }));

  it("names the newest version, and asks GitHub at most once in 10 minutes", async () => {
    const object = await seed();
    let calls = 0;
    await answer(object, (async () => {
      calls += 1;
      return Response.json({ revision });
    }) as unknown as typeof fetch);
    expect((await read(object)).body.newest).toBe("0123456789ab");
    expect((await read(object)).body.newest).toBe("0123456789ab");
    expect(calls).toBe(1);
  });

  it.each([
    [200, 100, true],
    [200, 200, false],
    [100, 200, false],
    // A release from before the time was there is the older one. A build without it claims nothing.
    [200, undefined, true],
    [undefined, 100, false],
  ])("says whether the build that runs is newer: %s over %s", async (mine, at, ahead) => {
    const object = await seed();
    await answer(object, (async () => Response.json({ revision, at })) as unknown as typeof fetch);
    await runInDurableObject(stub(object), (instance) => {
      const deployment = { version: "ba9876543210", host: "kit.example.com", zone: null, at: mine };
      Object.assign(instance, { deployment: () => deployment });
    });
    expect((await read(object)).body.ahead).toBe(ahead);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("down"))],
    ["refuses", async () => new Response("no", { status: 503 })],
    ["answers something else", async () => Response.json({ revision: "<script>" })],
  ])("claims nothing when GitHub %s", async (_, releases) => {
    const object = await seed();
    await answer(object, releases as typeof fetch);
    expect((await read(object)).body).toMatchObject({ newest: null, backups: [] });
  });

  it("gives the last good backup of each app that has a daily one", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, state) => {
      const { sql } = state.storage;
      putCard(sql, storeCard("nas", { roomId: "team", capabilities: { place: {} } }));
      for (const id of ["photos", "notes"]) {
        const card = storeCard(id, {
          roomId: "team",
          placeId: "nas",
          capabilities: { "external:compose": {} },
        });
        const workload = { version: 1, config: { driver: "compose" }, grantedBy: null };
        putCard(sql, { ...card, capabilities: { ...card.capabilities, workload } });
      }
      const backup = (id: string, state: "succeeded" | "failed", createdAt: number) =>
        putJob(sql, {
          id,
          placeId: "nas",
          cardId: "photos",
          kind: "backup",
          caller: "kitshn",
          state,
          progress: null,
          summary: null,
          createdAt,
        } as Job);
      backup("1", "succeeded", 100);
      backup("2", "succeeded", 200);
      backup("3", "failed", 300);
    });
    expect((await read(object)).body.backups).toEqual([
      { cardId: "notes", at: null },
      { cardId: "photos", at: 200 },
    ]);
  });

  it("answers only an owner", async () => {
    expect((await read(await seed(), "bob")).status).toBe(403);
  });
});
