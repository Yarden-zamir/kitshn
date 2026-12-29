import { describe, expect, it } from "vitest";
import {
  USAGE_QUOTAS,
  anomaliesToNotify,
  baselineHourly,
  detectAnomalies,
  hourlyRate,
  monthLine,
  monthOf,
  planRefused,
  quotasOf,
  tierOf,
  tierToNotify,
  topCulprit,
  utcDay,
  type UsageMetric,
  type UsageTotals,
} from "./usage.ts";

describe("free-plan quotas", () => {
  it("holds the Workers Free plan limits", () => {
    expect(Object.fromEntries(USAGE_QUOTAS.map((quota) => [quota.key, quota.limit]))).toEqual({
      workerRequests: 100_000,
      doRequests: 100_000,
      sqlRowsRead: 5_000_000,
      sqlRowsWritten: 100_000,
      doGbSeconds: 13_000,
      r2Bytes: 10_000_000_000,
      accessSeats: 50,
    });
  });

  it("finds the tier of a use and the tier to notify, once each", () => {
    expect(
      [0, 79_999, 80_000, 89_999, 90_000, 100_000, 130_000].map((used) => tierOf(used, 100_000)),
    ).toEqual([0, 0, 80, 80, 90, 100, 100]);
    expect(tierToNotify(0, 95_000, 100_000)).toBe(90);
    expect(tierToNotify(90, 96_000, 100_000)).toBeNull();
    expect(tierToNotify(90, 100_000, 100_000)).toBe(100);
    expect(tierToNotify(0, 10, 100_000)).toBeNull();
  });

  it("counts days in UTC", () => {
    expect(utcDay(Date.parse("2026-12-21T23:59:59Z"))).toBe("2026-12-21");
    expect(utcDay(Date.parse("2026-12-22T00:00:00Z"))).toBe("2026-12-22");
  });
});

describe("the paid plan", () => {
  const paid = { plan: "paid" } as const;
  const usage = (used: Partial<Record<UsageMetric, number | null>>, yesterday?: UsageTotals) => ({
    plan: paid,
    quotas: quotasOf("paid").map((quota) => ({
      ...quota,
      used: used[quota.key] === undefined ? 0 : used[quota.key]!,
      percent: null,
      tier: 0 as const,
      source: "cloudflare" as const,
    })),
    ...(yesterday ? { yesterday } : {}),
  });

  it("shows a day against a thirtieth of the month, and leaves the levels as they are", () => {
    expect(quotasOf("free")).toBe(USAGE_QUOTAS);
    expect(Object.fromEntries(quotasOf("paid").map(({ key, limit }) => [key, limit]))).toEqual({
      workerRequests: 333_333,
      doRequests: 33_333,
      sqlRowsRead: 833_333_333,
      sqlRowsWritten: 1_666_667,
      doGbSeconds: 13_333,
      r2Bytes: 10_000_000_000,
      accessSeats: 50,
    });
  });

  it("estimates the month in one line, from the larger one of today and yesterday", () => {
    // 75,000 requests a day are 2.25 million: 1.25 million above, for $0.15 a million.
    const busy = usage({ doRequests: 75_000, sqlRowsRead: 6_400_000 });
    expect(monthOf(busy)!.cost).toBeCloseTo(0.1875);
    expect(monthLine(busy)).toBe("A month like today costs about $0.19 above the $5 of the paid plan.");
    expect(monthLine(usage({ doRequests: 10 }, { doRequests: 75_000 }))).toBe(monthLine(busy));
    expect(monthLine(usage({ doRequests: 33_000 }))).toBe(
      "A month like today costs nothing above the $5 of the paid plan.",
    );
    expect(monthLine(usage({ doRequests: 33_400 }))).toContain("about less than $0.01 above");
    // Storage is a level: 20 GB are 10 GB above the free ones.
    expect(monthOf(usage({ r2Bytes: 20e9 }))!.cost).toBeCloseTo(0.185);
    expect(monthLine(usage({ workerRequests: null }))).toMatch(/Some numbers are missing\.$/);
    expect(monthLine({ ...busy, plan: { plan: "free" } })).toBeNull();
  });

  it("names a refusal of Cloudflare only while it is set to paid", () => {
    const refusedAt = Date.parse("2026-12-27T21:00:00Z");
    expect(planRefused({ plan: { ...paid, refusedAt } })).toContain("on 2026-12-27 (UTC)");
    expect(planRefused({ plan: paid })).toBeNull();
    expect(planRefused({ plan: { plan: "free", refusedAt } })).toBeNull();
  });

  it("measures unusual usage against the usual days", () => {
    const hour = 3_600_000;
    const loop = { id: "loop", hits: 0, rowsRead: 9_000_000, rowsWritten: 0, httpRequests: 0 };
    const found = (total: number, lastHour: number, usual: number) =>
      detectAnomalies({
        plan: "paid",
        samples: [
          [0, { sqlRowsRead: total - lastHour }],
          [hour, { sqlRowsRead: total }],
        ],
        history: [{ sqlRowsRead: usual }, { sqlRowsRead: usual }],
        totals: { sqlRowsRead: total },
        cards: [loop],
        ops: [],
      });
    // As much as on each day, although it is far above the free plan and one card holds most of it.
    expect(found(10_000_000, 500_000, 10_000_000)).toEqual([]);
    expect(found(30_000_000, 6_000_000, 10_000_000).map(({ kind }) => kind)).toEqual(["spike"]);
    expect(found(21_000_000, 500_000, 10_000_000)).toEqual([
      expect.objectContaining({ kind: "runaway", culprit: { kind: "card", id: "loop" } }),
    ]);
    expect(found(30_000_000, 6_000_000, 10_000_000)[0]!.reason).toMatch(/a pace of 144,000,000 a day\.$/);
    // Nobody knows the usual day yet.
    expect(
      detectAnomalies({
        plan: "paid",
        samples: [],
        history: [],
        totals: { sqlRowsRead: 9e6 },
        cards: [loop],
        ops: [],
      }),
    ).toEqual([]);
  });
});

describe("rates", () => {
  const at = (minutes: number) => minutes * 60_000;

  it("takes the rate over the latest hour, and none under 30 minutes", () => {
    expect(
      hourlyRate(
        [
          [at(0), { doRequests: 0 }],
          [at(15), { doRequests: 100 }],
        ],
        "doRequests",
      ),
    ).toBeNull();
    expect(
      hourlyRate(
        [
          [at(0), { doRequests: 0 }],
          [at(30), { doRequests: 1_000 }],
          [at(60), { doRequests: 2_000 }],
          [at(90), { doRequests: 5_000 }],
        ],
        "doRequests",
      ),
    ).toBe(4_000);
    expect(baselineHourly([{ doRequests: 48_000 }, { doRequests: 24_000 }, {}], "doRequests")).toBe(1_500);
    expect(baselineHourly([], "doRequests")).toBeNull();
  });

  it("names the top card before the top operation, and none without use", () => {
    const row = (id: string, hits: number) => ({ id, hits, rowsRead: 0, rowsWritten: 0, httpRequests: 0 });
    expect(topCulprit([row("a", 2), row("b", 9)], [row("content", 50)], "doRequests")).toEqual({
      kind: "card",
      id: "b",
    });
    expect(topCulprit([], [row("content", 50)], "doRequests")).toEqual({ kind: "op", id: "content" });
    expect(topCulprit([row("a", 0)], [], "doRequests")).toBeNull();
    expect(topCulprit([row("a", 3)], [], "doGbSeconds")).toBeNull();
  });

  it("lets an anomaly push once in its cooldown and forgets old cooldowns", () => {
    const anomaly = {
      id: "runaway:doRequests:card:a",
      kind: "runaway",
      metric: "doRequests",
      culprit: null,
      reason: "",
    } as const;
    const first = anomaliesToNotify([anomaly], { "old:one": 0 }, 7 * 3_600_000);
    expect(first.notify).toEqual([anomaly]);
    expect(first.cooldowns).toEqual({ [anomaly.id]: 7 * 3_600_000 });
    expect(anomaliesToNotify([anomaly], first.cooldowns, 12 * 3_600_000).notify).toEqual([]);
    expect(anomaliesToNotify([anomaly], first.cooldowns, 13 * 3_600_000).notify).toEqual([anomaly]);
  });
});

describe("runaway", () => {
  const row = (id: string, hits: number, httpRequests = 0) => ({
    id,
    hits,
    rowsRead: 0,
    rowsWritten: 0,
    httpRequests,
  });
  const runaways = (input: Partial<Parameters<typeof detectAnomalies>[0]>) =>
    detectAnomalies({ samples: [], history: [], totals: {}, cards: [], ops: [], ...input }).map((a) => a.id);

  it("flags nothing on a steady one-site install at 5.8% of the quota, though the site holds 90%", () => {
    expect(
      runaways({
        totals: { doRequests: 5_800, workerRequests: 5_800 },
        cards: [row("site", 5_220, 5_500)],
        ops: [row("content", 5_220)],
      }),
    ).toEqual([]);
  });

  it("flags a culprit once the day's total reaches a quarter of the quota", () => {
    expect(
      runaways({
        totals: { doRequests: 60_000 },
        ops: [row("stores.check", 52_000), row("state.read", 8_000)],
      }),
    ).toEqual(["runaway:doRequests:op:stores.check"]);
    expect(
      runaways({
        totals: { workerRequests: 48_000 },
        cards: [row("blog", 0, 40_000), row("notes", 0, 8_000)],
      }),
    ).toEqual(["runaway:workerRequests:card:blog"]);
    // 24,000 is under a quarter, and no rate says it paces higher.
    expect(runaways({ totals: { doRequests: 24_000 }, cards: [row("blog", 20_000)] })).toEqual([]);
  });

  it("flags a culprit early in the day when the hourly rate paces to half the quota", () => {
    const at = (minutes: number) => minutes * 60_000;
    const samples = [
      [at(0), { doRequests: 1_000 }],
      [at(60), { doRequests: 4_000 }],
    ] as const;
    expect(runaways({ samples, totals: { doRequests: 4_000 }, cards: [row("loop", 3_000)] })).toEqual([
      "runaway:doRequests:card:loop",
    ]);
    // Under the floor of the culprit, nothing.
    expect(runaways({ samples, totals: { doRequests: 4_000 }, cards: [row("loop", 1_900)] })).toEqual([]);
  });
});
