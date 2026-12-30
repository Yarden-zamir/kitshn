import { describe, expect, it, vi } from "vitest";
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
  type RowsLine,
  addSample,
  alertMessage,
  alertUrgency,
  analyticsDue,
  applyAnalytics,
  cardOfInput,
  cloudMask,
  decodeUsage,
  emptyUsage,
  mergePending,
  onlyCards,
  pollAnalytics,
  rollDay,
  routeOp,
  usageSummary,
  usageTick,
  zonesDue,
  type AnalyticsResult,
  type PendingUsage,
  type UsageState,
} from "./usage.ts";

const HOUR = 60 * 60 * 1000;
const DAY0 = Date.parse("2026-12-21T00:00:00Z");
const none: PendingUsage = {
  causes: new Map(),
  total: [0, 0, 0, 0],
  cards: new Map(),
  hosts: new Map(),
  ops: new Map(),
};
const noHosts = new Map<string, string>();

/** A state of `day` with `days` of quiet history, measured by the analytics unless `source` says otherwise. */
const withHistory = (history: UsageTotals, days = 7, source = cloudMask(history)): UsageState => ({
  ...emptyUsage(DAY0),
  history: Array.from(
    { length: days },
    (_, i) => [`2026-12-${String(13 + i).padStart(2, "0")}`, history, source] as const,
  ),
});

const fakeCursor = (rowsRead: number, rowsWritten: number) =>
  ({ rowsRead, rowsWritten }) as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;

describe("UsageMeter", () => {
  it("waits an hour for quiet leases and shortens the next tick for work", () => {
    const meter = new UsageMeter();
    const lease = () =>
      meter.run("ws.message", null, () => sqlScope.getStore()!.cursors.push(fakeCursor(3, 0)));
    lease();
    expect(meter.interval).toBe(HOUR);
    meter.run("state.read", null, () => {});
    lease();
    expect(meter.interval).toBe(USAGE_TICK_MS);
    meter.take();
    expect(meter.interval).toBe(HOUR);
  });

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

  it("ranks five causes by quota share and starts a fresh count at midnight", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(DAY0 - 1);
    try {
      const meter = new UsageMeter();
      meter.run("content", null, () => sqlScope.getStore()!.cursors.push(fakeCursor(999_999, 0)));
      clock.mockReturnValue(DAY0);
      meter.run("alarm.start", null, () => sqlScope.getStore()!.cursors.push(fakeCursor(500, 0)), 0);
      expect(meter.dirty).toBe(false);
      for (const op of ["content", "ws.message", "alarm", "drops", "join"])
        meter.run(op, null, () => sqlScope.getStore()!.cursors.push(fakeCursor(1, op === "drops" ? 11 : 0)));
      const summary = usageSummary(emptyUsage(DAY0 - 1), meter.peek(), noHosts, DAY0, null, false);
      expect(summary.causes).toHaveLength(5);
      expect(summary.causes[0]?.id).toBe("machine:drops");
      expect(summary.causes[1]).toMatchObject({ id: "alarm:alarm.start", rowsRead: 500, hits: 0 });
      // A late alarm can still hold a timestamp from before midnight.
      expect(meter.peek(DAY0 - 1).total).toEqual([5, 505, 11, 0]);
      expect(meter.take().total).toEqual([5, 505, 11, 0]);
    } finally {
      clock.mockRestore();
    }
  });

  it("finds what reads the most although the memory forgets every count", () => {
    // The same numbers each time (mulberry32).
    let seed = 1;
    const random = vi.spyOn(UsageMeter, "random").mockImplementation(() => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    });
    let state = emptyUsage(DAY0);
    let writes = 0;
    // A day at the limit: many small reads, few large ones, and writes. Each request finds a new memory.
    const request = (op: string, read: number, written: number) => {
      const meter = new UsageMeter();
      meter.sample = (cause, counts) => {
        writes += 1;
        state = addSample(state, DAY0 + HOUR, cause, counts);
      };
      meter.run(op, null, () => sqlScope.getStore()!.cursors.push(fakeCursor(read, written)));
    };
    for (let i = 0; i < 20_000; i++) request("ask.read", 150, 0);
    for (let i = 0; i < 2_000; i++) request("alarm", 800, 2);
    for (let i = 0; i < 3_000; i++) request("deploy", 20, 15);
    random.mockRestore();
    const { causes } = usageSummary(state, null, noHosts, DAY0 + HOUR, null, false);
    const row = (id: string) => causes.find((each) => each.id.endsWith(`:${id}`))!;
    for (const [id, truth] of [
      ["ask.read", 3_000_000],
      ["alarm", 1_600_000],
    ] as const) {
      expect(row(id).estimated).toBe(true);
      expect(Math.abs(row(id).rowsRead / truth - 1), id).toBeLessThan(0.4);
    }
    expect(Math.abs(row("deploy").rowsWritten / 45_000 - 1)).toBeLessThan(0.4);
    // Less than two rows for each of the 96 ticks of a day, on a day that reaches both limits.
    expect(writes).toBeLessThan(190);
  });

  it("tells the logs which cause and which statements read the rows, and the lines add up to all of them", () => {
    let turn = 0;
    // Each tenth of the chance once.
    const random = vi.spyOn(Math, "random").mockImplementation(() => (turn++ % 10) / 10 + 0.05);
    const lines: RowsLine[] = [];
    const request = (op: string, ...reads: [string, number][]) => {
      const meter = new UsageMeter();
      meter.log = (line) => lines.push(line);
      meter.run(op, null, () => {
        for (const [sql, rows] of reads) {
          sqlScope.getStore()!.cursors.push(fakeCursor(rows, 0));
          sqlScope.getStore()!.statements!.push(sql);
        }
      });
    };
    for (let i = 0; i < 100; i++)
      request("ask.read", ["SELECT a", 60], ["SELECT  b\n FROM c WHERE d=?", 30], ["SELECT a", 60]);
    request("alarm", ["SELECT e", 4000]);
    request("content");
    random.mockRestore();
    const total = (cause: string) =>
      lines
        .filter((line) => line.cause === cause)
        .reduce((sum, line) => sum + line.rowsRead * line.stands, 0);
    expect(total("visitor:ask.read") / 15_000).toBeCloseTo(1, 1);
    expect(total("alarm:alarm")).toBe(4000);
    expect(lines).toHaveLength(31);
    expect(lines[0]).toMatchObject({
      statements: 3,
      most: [
        { rowsRead: 120, times: 2, sql: "SELECT a" },
        { rowsRead: 30, times: 1, sql: "SELECT b FROM c WHERE d=?" },
      ],
    });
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
    let state = mergePending(emptyUsage(DAY0), { ...none, cards, ops, causes: ops }, noHosts);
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

  it("rolls a new UTC day: yesterday joins the 7-day history and daily tiers start again", () => {
    let state: UsageState = {
      ...emptyUsage(DAY0),
      local: [500, 1_000, 10, 0],
      tiers: { doRequests: 90, r2Bytes: 80 },
    };
    for (let day = 1; day <= 9; day++)
      state = rollDay({ ...state, local: [500, 1_000, 10, 0] }, DAY0 + day * 24 * HOUR);
    expect(state.history).toHaveLength(HISTORY_DAYS);
    expect(state.history.at(-1)).toEqual([
      "2026-12-29",
      { doRequests: 500, sqlRowsRead: 1_000, sqlRowsWritten: 10 },
      0,
    ]);
    // R2 storage is a level: its tier stays across midnight.
    expect(state.tiers).toEqual({ r2Bytes: 80 });
    expect(state.local).toEqual([0, 0, 0, 0]);
  });

  it("reads a row from before the sources were kept: its samples and days compare with nothing", () => {
    const legacy = {
      ...emptyUsage(DAY0),
      samples: [[DAY0, { doRequests: 5 }]],
      history: [["2026-12-20", { doRequests: 24_000 }]],
    };
    const state = decodeUsage(JSON.stringify(legacy))!;
    expect(state.samples).toEqual([[DAY0, { doRequests: 5 }, null]]);
    expect(state.history).toEqual([["2026-12-20", { doRequests: 24_000 }, null]]);
    expect(state.analytics.zonesPolledAt).toBeNull();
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
    // Storage never stops kitshn, so its push is no alarm.
    expect(alertUrgency(alerts[0]!)).toBe("normal");
  });

  it("notifies an R2 tier once while storage stays in it, also across midnight, and again after it fell below", () => {
    const tickAt = (state: UsageState, now: number, r2Bytes: number) =>
      usageTick({ state, pending: none, hostCards: noHosts, now, r2Bytes });
    const first = tickAt(emptyUsage(DAY0), DAY0 + HOUR, 9.2e9);
    expect(first.alerts).toEqual([expect.objectContaining({ metric: "r2Bytes", tier: 90 })]);
    // The next days at the same size: no push at 00:00 UTC.
    const day2 = tickAt(first.state, DAY0 + 24 * HOUR, 9.2e9);
    const day3 = tickAt(day2.state, DAY0 + 48 * HOUR + 1, 9.3e9);
    expect([...day2.alerts, ...day3.alerts]).toEqual([]);
    // A prune takes it to 85%: still the 80% tier, so nothing; back to 90% notifies 90% again.
    const pruned = tickAt(day3.state, DAY0 + 49 * HOUR, 8.5e9);
    expect(pruned.alerts).toEqual([]);
    expect(pruned.state.tiers.r2Bytes).toBe(80);
    expect(tickAt(pruned.state, DAY0 + 50 * HOUR, 9.1e9).alerts).toEqual([
      expect.objectContaining({ metric: "r2Bytes", tier: 90 }),
    ]);
    // Below 80%, it notifies 80% again when it climbs back.
    const low = tickAt(pruned.state, DAY0 + 51 * HOUR, 5e9);
    expect(low.state.tiers.r2Bytes).toBe(0);
    expect(tickAt(low.state, DAY0 + 52 * HOUR, 8.1e9).alerts).toEqual([
      expect.objectContaining({ metric: "r2Bytes", tier: 80 }),
    ]);
  });

  it("keeps the account R2 figure across midnight: a failed first poll of the day does not push the tier again", () => {
    const poll = (status: "ok" | "error", r2Bytes?: number): AnalyticsResult => ({
      status,
      message: status === "ok" ? null : "Cloudflare analytics failed: HTTP 500",
      totals: r2Bytes === undefined ? {} : { r2Bytes },
      zones: "unconfigured",
      zonesMessage: null,
      hosts: new Map(),
    });
    // The account holds 9.2 GB; the daily backup run measured only its own 6 GB.
    const tickAt = (state: UsageState, now: number, analytics: AnalyticsResult) =>
      usageTick({ state, pending: none, hostCards: noHosts, now, r2Bytes: 6e9, analytics });
    const evening = tickAt(emptyUsage(DAY0), DAY0 + 23 * HOUR + 45 * 60_000, poll("ok", 9.2e9));
    expect(evening.alerts).toEqual([expect.objectContaining({ metric: "r2Bytes", tier: 90 })]);
    const midnight = tickAt(evening.state, DAY0 + 24 * HOUR, poll("error"));
    expect(midnight.state.cloud).toEqual({ r2Bytes: 9.2e9 });
    expect(midnight.state.tiers).toEqual({ r2Bytes: 90 });
    const later = tickAt(midnight.state, DAY0 + 24 * HOUR + USAGE_TICK_MS, poll("ok", 9.2e9));
    expect([...midnight.alerts, ...later.alerts]).toEqual([]);
    expect(usageSummary(later.state, null, noHosts, DAY0 + 25 * HOUR, 6e9, true).quotas).toContainEqual(
      expect.objectContaining({ key: "r2Bytes", used: 9.2e9, source: "cloudflare", tier: 90 }),
    );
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

  it("flags a runaway card and operation once the total matters, and repeats it only after its cooldown", () => {
    const pending: PendingUsage = {
      causes: new Map(),
      total: [50_000, 3_000_000, 0, 0],
      cards: new Map([
        ["blog", [30_000, 2_500_000, 0, 0]],
        ["notes", [2_000, 10_000, 0, 0]],
      ]),
      ops: new Map([
        ["content", [32_000, 2_600_000, 0, 0]],
        ["state.read", [18_000, 400_000, 0, 0]],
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
    expect(message.body).toBe("60% of today's durable object requests (30,000 of 50,000).");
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

  it("flags no runaway on a steady one-site install at 5.8% of the quota, over days of ticks", () => {
    // One site holds nearly every request and row, every day: 5,800 DO and Worker requests a day, evenly.
    let state = withHistory({ doRequests: 5_800, workerRequests: 5_800 });
    const anomalies = [];
    const perTick = 5_800 / 96;
    for (let i = 0; i < 3 * 96; i++) {
      const now = DAY0 + i * USAGE_TICK_MS;
      const elapsed = ((now - DAY0) % (24 * HOUR)) / USAGE_TICK_MS + 1;
      const result = usageTick({
        state,
        pending: {
          ...none,
          total: [perTick, perTick * 40, perTick * 0.1, 0],
          cards: new Map([["site", [perTick * 0.9, perTick * 36, perTick * 0.09, 0]]]),
          ops: new Map([["content", [perTick * 0.9, perTick * 36, 0, 0]]]),
          hosts: new Map(),
        },
        hostCards: noHosts,
        now,
        r2Bytes: null,
        analytics: {
          status: "ok",
          message: null,
          totals: {
            workerRequests: Math.round(perTick * elapsed),
            doRequests: Math.round(perTick * elapsed),
          },
          zones: "ok",
          zonesMessage: null,
          hosts: new Map([["site.example.com", Math.round(perTick * elapsed * 0.95)]]),
        },
      });
      state = result.state;
      anomalies.push(...result.alerts.filter((a) => a.kind === "anomaly"));
    }
    expect(anomalies).toEqual([]);
  });

  it("flags a runaway that paces to half the quota early in the day, before the total is large", () => {
    // 01:00 UTC: 4,000 requests so far, 3,000 of them in the last hour from one card.
    const counts = [1_000, 1_750, 2_500, 3_250, 4_000];
    let state = emptyUsage(DAY0);
    const alerts = [];
    for (const [i, count] of counts.entries()) {
      const result = usageTick({
        state,
        pending: {
          ...none,
          total: [i === 0 ? count : count - counts[i - 1]!, 0, 0, 0],
          cards: new Map([["loop", [i === 0 ? 0 : 750, 0, 0, 0]]]),
          ops: new Map(),
          hosts: new Map(),
        },
        hostCards: noHosts,
        now: DAY0 + i * USAGE_TICK_MS,
        r2Bytes: null,
      });
      state = result.state;
      alerts.push(...result.alerts);
    }
    expect(alerts.flatMap((a) => (a.kind === "anomaly" ? [a.anomaly.id] : []))).toEqual([
      "runaway:doRequests:card:loop",
    ]);
  });

  it("flags nothing below the floor, however large the share", () => {
    const pending: PendingUsage = {
      causes: new Map(),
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

describe("a change of source", () => {
  const denied: AnalyticsResult = {
    status: "missing-permission",
    message: "The Cloudflare API token lacks Account Analytics: Read.",
    totals: {},
    zones: "missing-permission",
    zonesMessage: null,
    hosts: new Map(),
  };
  const granted = (doRequests: number): AnalyticsResult => ({
    status: "ok",
    message: null,
    totals: { doRequests, workerRequests: doRequests },
    zones: "unconfigured",
    zonesMessage: null,
    hosts: new Map(),
  });

  it("flags no spike when the owner adds Account Analytics: Read at 10:00", () => {
    // A week of kitshn's own count: 1,000 a day in its one Durable Object.
    let state = withHistory({ doRequests: 1_000, sqlRowsRead: 50_000, sqlRowsWritten: 500 }, 7, 0);
    const spikes = [];
    // 08:00 to 13:00 every 15 minutes; the account totals (72,000 so far today, every object) arrive from 10:00.
    for (let i = 0; i <= 20; i++) {
      const now = DAY0 + 8 * HOUR + i * USAGE_TICK_MS;
      const result = usageTick({
        state,
        pending: { ...none, total: [10, 500, 5, 0] },
        hostCards: noHosts,
        now,
        r2Bytes: null,
        analytics: now < DAY0 + 10 * HOUR ? denied : granted(72_000 + (i - 8) * 250),
      });
      state = result.state;
      spikes.push(...result.alerts.filter((a) => a.kind === "anomaly"));
      expect(usageSummary(state, null, noHosts, now, null, true).anomalies).toEqual([]);
    }
    expect(spikes).toEqual([]);
    // The samples say which metrics the analytics measured: none before 10:00, DO and Worker requests after.
    expect(state.samples.at(-1)?.[2]).toBe(cloudMask({ doRequests: 1, workerRequests: 1 }));
  });

  it("flags no spike when the analytics answer again after failing since midnight", () => {
    let state = withHistory({ doRequests: 30_000 }, 7);
    const failed: AnalyticsResult = {
      ...denied,
      status: "error",
      message: "Cloudflare analytics failed: HTTP 500",
    };
    const alerts = [];
    for (let i = 0; i <= 12; i++) {
      const now = DAY0 + 9 * HOUR + i * USAGE_TICK_MS;
      const result = usageTick({
        state,
        pending: { ...none, total: [20, 0, 0, 0] },
        hostCards: noHosts,
        now,
        r2Bytes: null,
        analytics: i < 4 ? failed : granted(12_000 + i * 300),
      });
      state = result.state;
      alerts.push(...result.alerts.filter((a) => a.kind === "anomaly"));
    }
    expect(alerts).toEqual([]);
  });

  it("still flags a spike of one source against days of the same source", () => {
    const quiet = withHistory({ doRequests: 24_000 }, 7, 0);
    let state = quiet;
    const alerts = [];
    for (const [i, count] of [5_000, 3_000, 3_000, 3_000, 3_000].entries()) {
      const result = usageTick({
        state,
        pending: { ...none, total: [count, 0, 0, 0] },
        hostCards: noHosts,
        now: DAY0 + 10 * HOUR + i * USAGE_TICK_MS,
        r2Bytes: null,
      });
      state = result.state;
      alerts.push(...result.alerts.filter((a) => a.kind === "anomaly" && a.anomaly.kind === "spike"));
    }
    expect(alerts).toHaveLength(1);
  });
});

describe("Cloudflare analytics", () => {
  const config = { accountId: "acct", token: "token", zoneIds: ["zone-1"], script: "kitshn" };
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
      /orderBy: \[datetime_DESC\]\) \{\s*max \{ payloadSize metadataSize \} dimensions \{ bucketName storageClass datetime \}/,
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

  it("adds up the newest row of each bucket and storage class: an empty InfrequentAccess row never reads as 0", async () => {
    // As Cloudflare answers: one row per (bucket, storage class, datetime), newest first, and within one datetime the
    // InfrequentAccess row may come first.
    const row = (bucketName: string, storageClass: string, datetime: string, payloadSize: number) => ({
      max: { payloadSize, metadataSize: payloadSize === 0 ? 0 : 1_000 },
      dimensions: { bucketName, storageClass, datetime },
    });
    const r2 = [
      row("kitshn", "InfrequentAccess", "2026-12-21T11:50:00Z", 0),
      row("kitshn", "Standard", "2026-12-21T11:50:00Z", 3_200_000_000),
      row("kitshn-drops", "Standard", "2026-12-21T11:50:00Z", 40_000_000),
      row("kitshn-drops", "InfrequentAccess", "2026-12-21T11:50:00Z", 600_000_000),
      row("kitshn", "InfrequentAccess", "2026-12-21T11:40:00Z", 0),
      row("kitshn", "Standard", "2026-12-21T11:40:00Z", 3_100_000_000),
      row("kitshn-drops", "Standard", "2026-12-21T11:40:00Z", 30_000_000),
      row("kitshn-drops", "InfrequentAccess", "2026-12-21T11:40:00Z", 500_000_000),
    ];
    const poll = (rows: unknown[]) =>
      pollAnalytics(
        { ...config, zoneIds: [], script: "kitshn" },
        DAY0 + 12 * HOUR,
        answer({
          KitshnUsage: () =>
            Response.json({
              data: {
                viewer: {
                  accounts: [{ workers: [], objects: [], periodic: [], r2: rows }],
                },
              },
            }),
          KitshnUsageRows: () => Response.json({ data: null }),
        }),
      );
    const expected = 3_200_001_000 + 0 + 40_001_000 + 600_001_000;
    expect((await poll(r2)).totals.r2Bytes).toBe(expected);
    // The Standard row first within its datetime: the same sum.
    const standardFirst = [r2[1], r2[0], ...r2.slice(2)];
    expect((await poll(standardFirst)).totals.r2Bytes).toBe(expected);
    // Only the empty class reported in the newest window of a bucket: the older Standard row still counts.
    expect((await poll([r2[0], ...r2.slice(4)])).totals.r2Bytes).toBe(
      3_100_001_000 + 30_001_000 + 500_001_000,
    );
  });

  it("asks the zones again only hours after the token showed that it may not read them", async () => {
    const calls: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const { query } = JSON.parse(init.body as string) as { query: string };
      const name = /query (\w+)/.exec(query)![1]!;
      calls.push(name);
      if (name === "KitshnUsageHosts")
        return Response.json({ errors: [{ message: "not authorized", extensions: { code: "authz" } }] });
      return account();
    }) as unknown as typeof fetch;
    const first = await pollAnalytics(config, DAY0, fetcher);
    expect(first).toMatchObject({ status: "ok", zones: "missing-permission" });
    let state = applyAnalytics(emptyUsage(DAY0), first, DAY0, noHosts);
    expect(state.analytics.zonesPolledAt).toBe(DAY0);
    const at = DAY0 + USAGE_TICK_MS;
    expect(analyticsDue(state, at)).toBe(true);
    expect(zonesDue(state, at)).toBe(false);
    calls.length = 0;
    const next = await pollAnalytics(config, at, fetcher, { zones: zonesDue(state, at) });
    expect(calls).not.toContain("KitshnUsageHosts");
    expect(next.zones).toBeNull();
    state = applyAnalytics(state, next, at, noHosts);
    // The last answer of the zones stands, with its time.
    expect(state.analytics).toMatchObject({
      status: "ok",
      polledAt: at,
      zones: "missing-permission",
      zonesPolledAt: DAY0,
    });
    expect(state.analytics.zonesMessage).toContain("Zone Analytics: Read");
    expect(zonesDue(state, DAY0 + 6 * HOUR)).toBe(true);
  });

  it("reports a network failure as an error and polls again next tick", async () => {
    const failed = await pollAnalytics({ ...config, zoneIds: [], script: "kitshn" }, DAY0, (async () => {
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
