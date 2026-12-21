import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import type { UsageSummary } from "@kitshn/core/usage";
import { sqlScope, type SqlScope } from "../src/v3/db/cost.ts";
import {
  ALARM_OWED_KEY,
  getMeta,
  putCard,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { legacyCard, legacyOpInput } from "../src/v3/db/testkit.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { VAPID_META_KEY, writeDevices, type PushDevice } from "../src/v3/kernel/parity.ts";
import {
  USAGE_META_KEY,
  USAGE_TICK_MS,
  decodeUsage,
  emptyUsage,
  type UsageState,
} from "../src/v3/kernel/usage.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";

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
      legacyCard({
        id: "app",
        kind: "file",
        placeId: null,
        roomId: "team",
        body: { hostname: "app.example.com", name: "app.txt" },
      }),
    );
    for (const [id, { verifier, externalId }] of Object.entries(people))
      putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-bob", { who: "bob", level: "view" }));
    putMeta(sql, VAPID_META_KEY, jwk);
    writeDevices(sql, "ana", [device("ana-phone")]);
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
}) {
  const calls: string[] = [];
  const queries: string[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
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
    instance.analytics = { accountId: "acct", token: "token", zoneIds: ["zone-1"] };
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

/** Runs the alarm of an instance and says which run it was: the full alarm, or the wake only for the usage tick. */
async function wake(instance: { alarm(): Promise<void> }): Promise<"alarm" | "alarm.usage"> {
  const meter = (instance as unknown as { usage: { peek(): { ops: ReadonlyMap<string, number[]> } } }).usage;
  const count = (op: string) => meter.peek().ops.get(op)?.[0] ?? 0;
  const before = { full: count("alarm"), usage: count("alarm.usage") };
  await instance.alarm();
  const full = count("alarm") > before.full;
  const usageOnly = count("alarm.usage") > before.usage;
  if (full === usageOnly) throw new Error("The alarm ran neither or both runs.");
  return full ? "alarm" : "alarm.usage";
}

describe("free-plan usage", () => {
  it("counts requests per operation and card in memory: requests and reads write no row", async () => {
    const object = await seed();
    for (let i = 0; i < 3; i++) expect((await request(object, "ana", "/api/state")).status).toBe(200);
    const read = await request(object, "ana", "/op/diagnostics.read", {
      method: "POST",
      body: JSON.stringify(legacyOpInput("diagnostics.read", { cardId: "app" })),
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
    // The first tick inserts the row and its primary key; every later tick updates one row.
    expect(await written(Date.now())).toBeLessThanOrEqual(2);
    await request(object, "ana", "/api/state");
    expect(await written(Date.now() + USAGE_TICK_MS)).toBe(1);
    expect(await written(Date.now() + 2 * USAGE_TICK_MS)).toBe(1);
    const stored = decodeUsage(await storedRow(object))!;
    expect(stored.ops["state.read"]?.[0]).toBe(2);
    await request(object, "ana", "/api/state");
    expect((await usage(object)).body.ops.find((row) => row.id === "state.read")?.hits).toBe(3);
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
    expect((await tick(object, day + 3 * USAGE_TICK_MS)).map((m) => [m.title, m.urgency])).toEqual([
      ["Durable Object requests: free plan limit reached", "high"],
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

  it("maps hostnames to their cards from the zone analytics", async () => {
    const object = await seed();
    await configure(object, analyticsApi({ hosts: { "App.Example.com": 4_200, "elsewhere.org": 7 } }));
    await tick(object, Date.now());
    const { body } = await usage(object);
    expect(body.analytics.zones).toBe("ok");
    expect(body.cards.find((row) => row.id === "app")?.httpRequests).toBe(4_200);
    expect(body.cards.some((row) => row.id === "elsewhere.org")).toBe(false);
  });

  it("reports a token without analytics read and polls it again only after hours", async () => {
    const object = await seed();
    const api = analyticsApi({ denied: true });
    await configure(object, api);
    const now = Date.now();
    await tick(object, now);
    expect(api.calls.length).toBe(3);
    const { body } = await usage(object);
    expect(body.analytics.status).toBe("missing-permission");
    expect(body.analytics.message).toContain("Account Analytics: Read");
    expect(body.analytics.zones).toBe("missing-permission");
    // It still shows what kitshn counted itself.
    expect(body.quotas.find((quota) => quota.key === "doRequests")?.source).toBe("local");
    await tick(object, now + USAGE_TICK_MS);
    expect(api.calls.length).toBe(3);
    await tick(object, now + 6 * HOUR);
    expect(api.calls.length).toBe(6);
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
    expect(api.calls.toSorted()).toEqual(["KitshnUsage", "KitshnUsageHosts", "KitshnUsageRows"]);
    const { body } = await usage(object);
    expect(body.analytics).toMatchObject({ status: "ok", zones: "missing-permission" });
    // The account totals every tick; the zones not before 6 hours.
    await tick(object, now + USAGE_TICK_MS);
    await tick(object, now + 2 * USAGE_TICK_MS);
    expect(api.calls.slice(3).toSorted()).toEqual([
      "KitshnUsage",
      "KitshnUsage",
      "KitshnUsageRows",
      "KitshnUsageRows",
    ]);
    expect((await usage(object)).body.analytics.zones).toBe("missing-permission");
    await tick(object, now + 6 * HOUR);
    expect(api.calls.slice(7)).toContain("KitshnUsageHosts");
  });

  it("does not push a usage anomaly of a card that the owner ignored on that card, and pushes the others", async () => {
    /** Today: `app` holds 60% of the DO requests, `blog` 67% of the SQL rows read; both totals matter. */
    const runaways = async (muteApp: boolean) => {
      const object = await seed();
      const now = Date.now();
      await runInDurableObject(stub(object), (_, state) => {
        putCard(
          state.storage.sql,
          legacyCard({
            id: "blog",
            kind: "file",
            placeId: null,
            roomId: "team",
            body: { hostname: "blog.example.com", name: "blog.txt" },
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

  it("after hibernation, a wake with only the usage tick due runs no reconciler; owed or past-due work still runs it", async () => {
    const object = await seed();
    const api = analyticsApi({ doRequests: 10 });
    await configure(object, api);
    const owed = () =>
      runInDurableObject(stub(object), (_, state) => getMeta(state.storage.sql, ALARM_OWED_KEY));
    expect(await runInDurableObject(stub(object), (instance) => wake(instance))).toBe("alarm");
    // The full run stored what it owes, so a fresh instance knows it.
    expect(await owed()).toBe("none");
    /** The last tick and poll were a whole tick ago. */
    const ageTick = () =>
      runInDurableObject(stub(object), (_, state) => {
        const row = decodeUsage(getMeta(state.storage.sql, USAGE_META_KEY))!;
        const old = Date.now() - USAGE_TICK_MS - 1;
        const aged: UsageState = { ...row, flushedAt: old, analytics: { ...row.analytics, polledAt: old } };
        putMeta(state.storage.sql, USAGE_META_KEY, JSON.stringify(aged));
        return old;
      });
    /** A fresh instance, as after hibernation: its memory is gone and only the rows remain. */
    const freshWake = async (before?: (sql: SqlStorage) => void) => {
      await evictDurableObject(stub(object));
      return runInDurableObject(stub(object), async (instance, state) => {
        instance.analytics = { accountId: "acct", token: "token", zoneIds: ["zone-1"] };
        instance.analyticsFetch = api.fetcher;
        before?.(state.storage.sql);
        let reconciled = 0;
        const reconcile = (instance as unknown as { reconcile: (...args: unknown[]) => Promise<unknown> })
          .reconcile;
        (instance as unknown as { reconcile: typeof reconcile }).reconcile = function (...args) {
          reconciled++;
          return reconcile.apply(this, args);
        };
        const polled = api.calls.length;
        const run = await wake(instance);
        return { run, reconciled, polled: api.calls.length - polled };
      });
    };
    const old = await ageTick();
    expect(await freshWake()).toEqual({ run: "alarm.usage", reconciled: 0, polled: 3 });
    expect(decodeUsage(await storedRow(object))!.flushedAt).toBeGreaterThan(old);
    // A retry owed before the eviction (here a graph change) runs the full alarm on the fresh wake.
    await runInDurableObject(stub(object), async (instance) => {
      await (instance as unknown as { scheduleAlarm(at: number): Promise<void> }).scheduleAlarm(Date.now());
    });
    expect(Number(await owed())).toBeLessThanOrEqual(Date.now());
    await ageTick();
    expect(await freshWake()).toMatchObject({ run: "alarm", reconciled: 1 });
    expect(await owed()).toBe("none");
    // A CLI passkey login past its expiry on a fresh wake: the full alarm sweeps it at once.
    await ageTick();
    expect(
      await freshWake((sql) =>
        sql.exec(
          "INSERT INTO secrets (name, value) VALUES (?, ?)",
          "passkey-cli:late",
          JSON.stringify({ expiresAt: Date.now() - 1_000 }),
        ),
      ),
    ).toMatchObject({ run: "alarm", reconciled: 1 });
    expect(
      await runInDurableObject(stub(object), (_, state) =>
        state.storage.sql.exec("SELECT name FROM secrets WHERE name = ?", "passkey-cli:late").toArray(),
      ),
    ).toEqual([]);
  });

  it("runs the full alarm at once, not a retry time later, when past-due work waits at a usage tick", async () => {
    const object = await seed();
    await configure(object, analyticsApi({ doRequests: 10 }));
    const result = await runInDurableObject(stub(object), async (instance, state) => {
      const first = await wake(instance);
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO secrets (name, value) VALUES (?, ?)",
        "passkey-cli:late",
        JSON.stringify({ expiresAt: Date.now() - 1_000 }),
      );
      (instance as unknown as { usageTickAt: number }).usageTickAt = 0;
      const second = await wake(instance);
      const left = sql.exec("SELECT name FROM secrets WHERE name = ?", "passkey-cli:late").toArray();
      // Nothing due but the usage tick: the wake runs only the tick.
      (instance as unknown as { usageTickAt: number }).usageTickAt = 0;
      const third = await wake(instance);
      // Neither the tick nor anything else due, as a wake forced early: in doubt, the full alarm runs.
      const fourth = await wake(instance);
      return { runs: [first, second, third, fourth], left };
    });
    expect(result.runs).toEqual(["alarm", "alarm", "alarm.usage", "alarm"]);
    expect(result.left).toEqual([]);
  });
});
