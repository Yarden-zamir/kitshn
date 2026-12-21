import { describe, expect, it } from "vitest";
import {
  USAGE_QUOTAS,
  anomaliesToNotify,
  baselineHourly,
  hourlyRate,
  tierOf,
  tierToNotify,
  topCulprit,
  utcDay,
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
