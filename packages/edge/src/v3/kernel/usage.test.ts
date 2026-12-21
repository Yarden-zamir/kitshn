import { describe, expect, it } from "vitest";
import { ANOMALY_COOLDOWN_MS, type UsageTotals } from "@kitshn/core/usage";
import { sqlScope } from "../db/cost.ts";
import {
  ACCOUNT_QUERY,
  HISTORY_DAYS,
  R2_WINDOW_MS,
  STORED_CARDS,
  STORED_OPS,
  USAGE_TICK_MS,
  UsageMeter,
  alertMessage,
  alertUrgency,
  analyticsDue,
  cardOfInput,
  decodeUsage,
  emptyUsage,
  mergePending,
  onlyCards,
  pollAnalytics,
  rollDay,
  routeOp,
  usageSummary,
  usageTick,
  type AnalyticsResult,
  type PendingUsage,
  type UsageState,
} from "./usage.ts";

const HOUR = 60 * 60 * 1000;
const DAY0 = Date.parse("2026-12-21T00:00:00Z");
const none: PendingUsage = { total: [0, 0, 0, 0], cards: new Map(), hosts: new Map(), ops: new Map() };
const noHosts = new Map<string, string>();

/** A state of `day` with these samples and `days` of quiet history. */
const withHistory = (history: UsageTotals, days = 7): UsageState => ({
  ...emptyUsage(DAY0),
  history: Array.from(
    { length: days },
    (_, i) => [`2026-12-${String(13 + i).padStart(2, "0")}`, history] as const,
  ),
});

const fakeCursor = (rowsRead: number, rowsWritten: number) =>
  ({ rowsRead, rowsWritten }) as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;

describe("UsageMeter", () => {
  it("counts each run once with the rows of its statements, by operation, card and hostname", async () => {
    const meter = new UsageMeter();
    meter.run("state.read", null, () => {
      sqlScope.getStore()!.cursors.push(fakeCursor(40, 0));
    });
    await meter.run("op", null, async (tag) => {
      tag.op = "stores.check";
      tag.card = "vault";
      await Promise.resolve();
      // A statement after an await still counts for its request.
      sqlScope.getStore()!.cursors.push(fakeCursor(5, 2));
      // A nested run counts with the outer one.
      meter.run("content.auth", null, () => sqlScope.getStore()!.cursors.push(fakeCursor(1, 0)));
    });
    meter.run("content", { host: "App.Example.com." }, () => undefined);
    meter.run("ws.message", null, () => undefined, 1 / 20);
    const pending = meter.take();
    expect(pending.total).toEqual([3.05, 46, 2, 0]);
    expect(pending.ops.get("stores.check")).toEqual([1, 6, 2, 0]);
    expect(pending.ops.has("content.auth")).toBe(false);
    expect(pending.cards.get("vault")).toEqual([1, 6, 2, 0]);
    expect(pending.hosts.get("app.example.com")).toEqual([1, 0, 0, 0]);
    expect(meter.take().total).toEqual([0, 0, 0, 0]);
  });

  it("counts a run that throws, and marks nothing for a quiet alarm", () => {
    const meter = new UsageMeter();
    meter.run("alarm.usage", null, () => undefined);
    expect(meter.dirty).toBe(false);
    expect(() =>
      meter.run("op", null, () => {
        throw new Error("refused");
      }),
    ).toThrow("refused");
    expect(meter.dirty).toBe(true);
    expect(meter.take().total[0]).toBe(2);
  });

  it("keeps a bounded memory: keys past the limit add up under other", () => {
    const meter = new UsageMeter();
    for (let i = 0; i < 700; i++) meter.run(`op-${i}`, { card: `card-${i}` }, () => undefined);
    const pending = meter.take();
    expect(pending.ops.size).toBe(501);
    expect(pending.ops.get("other")?.[0]).toBe(200);
    // `other` is no card: a merge leaves it out.
    const merged = mergePending(emptyUsage(DAY0), pending, noHosts);
    expect(Object.keys(merged.cards)).toHaveLength(STORED_CARDS);
    expect(Object.keys(merged.ops)).toHaveLength(STORED_OPS);
    expect(merged.cards["other"]).toBeUndefined();
  });
});

describe("routes and inputs", () => {
  it("names a route from a fixed list, and finds the card of an op input", () => {
    expect(routeOp("/api/state")).toBe("state.read");
    expect(routeOp("/op/stores.check")).toBe("op");
    expect(routeOp("/api/history/item")).toBe("api.history");
    expect(routeOp("/api/stores/checks")).toBe("stores.checks");
    expect(routeOp("/weird/../path")).toBe("other");
    expect(cardOfInput({ cardId: "app" })).toBe("app");
    expect(cardOfInput({ siteId: "blog" })).toBe("blog");
    expect(cardOfInput(["app"])).toBeNull();
    expect(cardOfInput({ cardId: "x".repeat(200) })).toBeNull();
  });

  it("drops cards the map does not hold", () => {
    const pending: PendingUsage = {
      ...none,
      cards: new Map([
        ["app", [1, 0, 0, 0]],
        ["made-up", [9, 0, 0, 0]],
      ]),
    };
    expect([...onlyCards(pending, (id) => id === "app").cards.keys()]).toEqual(["app"]);
  });
});

describe("the stored row", () => {
  it("reads back what a tick wrote, and starts again from a row that does not read", () => {
    const { state } = usageTick({
      state: emptyUsage(DAY0),
      pending: none,
      hostCards: noHosts,
      now: DAY0,
      r2Bytes: null,
    });
    expect(decodeUsage(JSON.stringify(state))).toEqual(state);
    expect(decodeUsage("{not json")).toBeNull();
    expect(decodeUsage(JSON.stringify({ v: 2 }))).toBeNull();
    expect(decodeUsage(JSON.stringify({ ...state, cards: { app: ["x"] } }))?.cards).toEqual({});
  });

  it("stays small with full lists", () => {
    const cards = new Map(
      Array.from({ length: 80 }, (_, i) => [
        `card-${String(i).padStart(3, "0")}`,
        [i, i * 100, i, i] as [number, number, number, number],
      ]),
    );
    const ops = new Map(
      Array.from({ length: 80 }, (_, i) => [
        `some.operation.${i}`,
        [i, i * 100, i, 0] as [number, number, number, number],
      ]),
    );
    let state = mergePending(emptyUsage(DAY0), { ...none, cards, ops }, noHosts);
    for (let i = 0; i < 6; i++)
      state = usageTick({
        state,
        pending: none,
        hostCards: noHosts,
        now: DAY0 + i * USAGE_TICK_MS,
        r2Bytes: 1,
      }).state;
    expect(JSON.stringify(state).length).toBeLessThan(8_000);
  });

  it("rolls a new UTC day: yesterday joins the 7-day history and tiers start again", () => {
    let state: UsageState = { ...emptyUsage(DAY0), local: [500, 1_000, 10, 0], tiers: { doRequests: 90 } };
    for (let day = 1; day <= 9; day++)
      state = rollDay({ ...state, local: [500, 1_000, 10, 0] }, DAY0 + day * 24 * HOUR);
    expect(state.history).toHaveLength(HISTORY_DAYS);
    expect(state.history.at(-1)).toEqual([
      "2026-12-29",
      { doRequests: 500, sqlRowsRead: 1_000, sqlRowsWritten: 10 },
    ]);
    expect(state.tiers).toEqual({});
    expect(state.local).toEqual([0, 0, 0, 0]);
  });
});

describe("thresholds", () => {
  const analytics = (doRequests: number): AnalyticsResult => ({
    status: "ok",
    message: null,
    totals: { doRequests },
    zones: "unconfigured",
    zonesMessage: null,
    hosts: new Map(),
  });
  const run = (state: UsageState, doRequests: number, now: number) =>
    usageTick({
      state,
      pending: none,
      hostCards: noHosts,
      now,
      r2Bytes: null,
      analytics: analytics(doRequests),
    });

  it("notifies the highest new tier once: a jump from 0 to 95% is one 90% alert", () => {
    const first = run(emptyUsage(DAY0), 95_000, DAY0 + HOUR);
    expect(first.alerts).toEqual([
      expect.objectContaining({ kind: "quota", metric: "doRequests", tier: 90 }),
    ]);
    const again = run(first.state, 96_000, DAY0 + 2 * HOUR);
    expect(again.alerts).toEqual([]);
    expect(run(again.state, 100_000, DAY0 + 3 * HOUR).alerts).toEqual([
      expect.objectContaining({ tier: 100 }),
    ]);
  });

  it("names the quota, the numbers and the top culprit, at the urgency of its tier", () => {
    const pending: PendingUsage = {
      ...none,
      cards: new Map([["blog", [900, 0, 0, 0]]]),
      ops: new Map([["content", [900, 0, 0, 0]]]),
    };
    const { alerts } = usageTick({
      state: emptyUsage(DAY0),
      pending,
      hostCards: noHosts,
      now: DAY0 + HOUR,
      r2Bytes: null,
      analytics: analytics(80_100),
    });
    const message = alertMessage(alerts[0]!, (id) => (id === "blog" ? "My blog" : null));
    expect(message).toEqual({
      id: "usage:doRequests:80",
      tag: "usage:doRequests",
      title: "Durable Object requests at 80% of the free plan",
      body: "80,100 of 100,000 today (UTC), 80.1%. Top: the card My blog.",
      path: "/#health",
    });
    expect(alertUrgency(alerts[0]!)).toBe("normal");
    expect(
      alertUrgency({ ...(alerts[0] as Extract<(typeof alerts)[number], { kind: "quota" }>), tier: 90 }),
    ).toBe("high");
  });

  it("warns about R2 storage from the size that the backup run measured", () => {
    const { alerts } = usageTick({
      state: emptyUsage(DAY0),
      pending: none,
      hostCards: noHosts,
      now: DAY0,
      r2Bytes: 9.2e9,
    });
    expect(alerts).toEqual([expect.objectContaining({ metric: "r2Bytes", tier: 90 })]);
    expect(alertMessage(alerts[0]!, () => null).body).toBe("9.20 GB of 10.00 GB, 92%.");
  });
});

describe("anomalies", () => {
  /** Ticks every 15 minutes with these DO requests so far today. */
  const ticks = (state: UsageState, counts: readonly number[], start: number) => {
    let next = state;
    const alerts = [];
    for (const [i, doRequests] of counts.entries()) {
      const result = usageTick({
        state: next,
        pending: none,
        hostCards: noHosts,
        now: start + i * USAGE_TICK_MS,
        r2Bytes: null,
        analytics: {
          status: "ok",
          message: null,
          totals: { doRequests },
          zones: "unconfigured",
          zonesMessage: null,
          hosts: new Map(),
        },
      });
      next = result.state;
      alerts.push(...result.alerts);
    }
    return { state: next, alerts };
  };

  it("flags a spike: 3× the 7-day hourly average and 10% of the quota in an hour", () => {
    // A quiet week: 24,000 a day, 1,000 an hour. Today: 12,000 in the last hour.
    const quiet = withHistory({ doRequests: 24_000 });
    const { alerts, state } = ticks(quiet, [5_000, 8_000, 11_000, 14_000, 17_000], DAY0 + 10 * HOUR);
    const spikes = alerts.filter((a) => a.kind === "anomaly" && a.anomaly.kind === "spike");
    expect(spikes).toHaveLength(1);
    const summary = usageSummary(state, null, noHosts, DAY0 + 11 * HOUR, null, true);
    expect(summary.anomalies).toEqual([
      expect.objectContaining({
        kind: "spike",
        metric: "doRequests",
        reason:
          "Durable Object requests run at 12,000/h, 12.0× the 7-day average of 1,000/h, a pace of 288,000 of 100,000 a day.",
      }),
    ]);
  });

  it("flags no spike that matters little, or without a baseline", () => {
    // 3× a tiny baseline, but 600 an hour is far from 10% of the quota or half of it in a day.
    expect(ticks(withHistory({ doRequests: 2_400 }), [0, 150, 300, 450, 600], DAY0).alerts).toEqual([]);
    expect(
      ticks(emptyUsage(DAY0), [0, 5_000, 10_000, 15_000, 20_000], DAY0).alerts.filter(
        (a) => a.kind === "anomaly" && a.anomaly.kind === "spike",
      ),
    ).toEqual([]);
  });

  it("flags a runaway card and operation above the floor, and repeats it only after its cooldown", () => {
    const pending: PendingUsage = {
      total: [5_000, 300_000, 0, 0],
      cards: new Map([
        ["blog", [3_000, 250_000, 0, 0]],
        ["notes", [200, 1_000, 0, 0]],
      ]),
      ops: new Map([
        ["content", [3_200, 260_000, 0, 0]],
        ["state.read", [1_800, 40_000, 0, 0]],
      ]),
      hosts: new Map(),
    };
    const first = usageTick({
      state: emptyUsage(DAY0),
      pending,
      hostCards: noHosts,
      now: DAY0 + HOUR,
      r2Bytes: null,
    });
    const ids = first.alerts.flatMap((a) => (a.kind === "anomaly" ? [a.anomaly.id] : []));
    expect(ids.toSorted()).toEqual([
      "runaway:doRequests:card:blog",
      "runaway:doRequests:op:content",
      "runaway:sqlRowsRead:card:blog",
      "runaway:sqlRowsRead:op:content",
    ]);
    const message = alertMessage(
      first.alerts.find((a) => a.kind === "anomaly")!,
      (id) => (id === "blog" ? "Blog" : null),
    );
    expect(message.title).toBe("Runaway usage: Durable Object requests from the card Blog");
    expect(message.body).toBe("60% of today's durable object requests (3,000 of 5,000).");
    // Still running away an hour later: no push within 6 hours, one after.
    const later = usageTick({
      state: first.state,
      pending: none,
      hostCards: noHosts,
      now: DAY0 + 2 * HOUR,
      r2Bytes: null,
    });
    expect(later.alerts).toEqual([]);
    const after = usageTick({
      state: later.state,
      pending: none,
      hostCards: noHosts,
      now: DAY0 + HOUR + ANOMALY_COOLDOWN_MS,
      r2Bytes: null,
    });
    expect(after.alerts.filter((a) => a.kind === "anomaly")).toHaveLength(4);
  });

  it("flags nothing below the floor, however large the share", () => {
    const pending: PendingUsage = {
      total: [1_000, 0, 0, 0],
      cards: new Map([["blog", [1_000, 0, 0, 0]]]),
      ops: new Map(),
      hosts: new Map(),
    };
    expect(
      usageTick({ state: emptyUsage(DAY0), pending, hostCards: noHosts, now: DAY0, r2Bytes: null }).alerts,
    ).toEqual([]);
  });
});

describe("Cloudflare analytics", () => {
  const config = { accountId: "acct", token: "token", zoneIds: ["zone-1"] };
  const answer = (handlers: Record<string, () => Response>) =>
    (async (_url: string, init: RequestInit) => {
      const { query } = JSON.parse(init.body as string) as { query: string };
      return handlers[/query (\w+)/.exec(query)![1]!]!();
    }) as unknown as typeof fetch;
  const account = () =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              workers: [{ sum: { requests: 70_000 } }],
              objects: [{ sum: { requests: 40_000 } }],
              periodic: [{ sum: { activeTime: 1_000_000 } }],
              r2: [
                { max: { payloadSize: 3e9, metadataSize: 1e6 }, dimensions: { bucketName: "kitshn" } },
                { max: { payloadSize: 2e9, metadataSize: 0 }, dimensions: { bucketName: "kitshn" } },
              ],
            },
          ],
        },
      },
    });

  it("keeps the account totals when only the DO rows fail, and maps hostnames through the zones", async () => {
    const result = await pollAnalytics(
      config,
      DAY0 + HOUR,
      answer({
        KitshnUsage: account,
        KitshnUsageRows: () => Response.json({ errors: [{ message: "unknown field rowsRead" }] }),
        KitshnUsageHosts: () =>
          Response.json({
            data: {
              viewer: {
                zones: [
                  { hosts: [{ count: 900, dimensions: { clientRequestHTTPHost: "Blog.Example.com" } }] },
                ],
              },
            },
          }),
      }),
    );
    expect(result.status).toBe("ok");
    expect(result.message).toContain("SQL rows come from kitshn's own count");
    expect(result.totals).toEqual({
      workerRequests: 70_000,
      doRequests: 40_000,
      doGbSeconds: 0.1,
      r2Bytes: 3.001e9,
    });
    expect(result.zones).toBe("ok");
    expect([...result.hosts]).toEqual([["blog.example.com", 900]]);
    const state = usageTick({
      state: emptyUsage(DAY0),
      pending: none,
      hostCards: new Map([["blog.example.com", "blog"]]),
      now: DAY0 + HOUR,
      r2Bytes: null,
      analytics: result,
    }).state;
    expect(state.cards["blog"]).toEqual([0, 0, 0, 900]);
  });

  it("reports a missing permission on 403 and on an authz error, and waits hours before the next poll", async () => {
    const denied = await pollAnalytics(
      config,
      DAY0,
      answer({
        KitshnUsage: () => new Response("forbidden", { status: 403 }),
        KitshnUsageRows: () => new Response("forbidden", { status: 403 }),
        KitshnUsageHosts: () => Response.json({ errors: [{ message: "x", extensions: { code: "authz" } }] }),
      }),
    );
    expect(denied).toMatchObject({ status: "missing-permission", zones: "missing-permission", totals: {} });
    expect(denied.message).toContain("Account Analytics: Read");
    const state = usageTick({
      state: emptyUsage(DAY0),
      pending: none,
      hostCards: noHosts,
      now: DAY0,
      r2Bytes: null,
      analytics: denied,
    }).state;
    expect(analyticsDue(state, DAY0 + USAGE_TICK_MS)).toBe(false);
    expect(analyticsDue(state, DAY0 + 6 * HOUR)).toBe(true);
  });

  it("orders R2 storage by a selected datetime over the last 6 hours, with room for every bucket", async () => {
    // Cloudflare refuses `orderBy: [datetime_DESC]` unless the query selects `datetime` as a dimension.
    expect(ACCOUNT_QUERY).toMatch(
      /orderBy: \[datetime_DESC\]\) \{\s*max \{ payloadSize metadataSize \} dimensions \{ bucketName datetime \}/,
    );
    expect(ACCOUNT_QUERY).toContain("r2StorageAdaptiveGroups(limit: 200,");
    const sent: Record<string, unknown>[] = [];
    await pollAnalytics(config, DAY0 + 12 * HOUR, (async (_url: string, init: RequestInit) => {
      sent.push((JSON.parse(init.body as string) as { variables: Record<string, unknown> }).variables);
      return Response.json({ data: null });
    }) as unknown as typeof fetch);
    expect(sent[0]).toMatchObject({
      start: "2026-12-21T00:00:00Z",
      end: "2026-12-21T12:00:00Z",
      r2start: "2026-12-21T06:00:00Z",
    });
    expect(R2_WINDOW_MS).toBe(6 * HOUR);
  });

  it("reports a network failure as an error and polls again next tick", async () => {
    const failed = await pollAnalytics({ ...config, zoneIds: [] }, DAY0, (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch);
    expect(failed.status).toBe("error");
    expect(failed.zones).toBe("unconfigured");
    const state = usageTick({
      state: emptyUsage(DAY0),
      pending: none,
      hostCards: noHosts,
      now: DAY0,
      r2Bytes: null,
      analytics: failed,
    }).state;
    expect(analyticsDue(state, DAY0 + USAGE_TICK_MS)).toBe(true);
  });
});
