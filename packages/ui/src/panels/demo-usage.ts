// The free-plan usage of the demo map: Durable Object requests past 90%, rows written past 80%, and a runaway Site.
import {
  quotasOf,
  tierOf,
  utcDay,
  type PlanView,
  type UsageMetric,
  type UsageSummary,
} from "@kitshn/core/usage";

const USED: Readonly<Record<UsageMetric, number>> = {
  workerRequests: 61_240,
  doRequests: 91_830,
  sqlRowsRead: 2_140_000,
  sqlRowsWritten: 84_120,
  doGbSeconds: 3_410,
  r2Bytes: 9_790_000_000,
  accessSeats: 9,
};

export function demoUsage(now: number, plan: PlanView = { plan: "free", assumed: true }): UsageSummary {
  return {
    day: utcDay(now),
    now,
    flushedAt: now - 6 * 60_000,
    analytics: { status: "ok", message: null, polledAt: now - 6 * 60_000, zones: "ok" },
    plan,
    ...(plan.plan === "paid" ? { yesterday: { ...USED, sqlRowsWritten: 61_000 } } : {}),
    quotas: quotasOf(plan.plan).map((quota) => {
      const used = USED[quota.key];
      return {
        key: quota.key,
        label: quota.label,
        unit: quota.unit,
        limit: quota.limit,
        daily: quota.daily,
        used,
        percent: Math.round((used / quota.limit) * 1000) / 10,
        tier: plan.plan === "paid" && quota.daily ? 0 : tierOf(used, quota.limit),
        // Cloudflare reports rows later than requests, so the first hours of a day show both sources.
        source: quota.key.startsWith("sql") ? "local" : "cloudflare",
      };
    }),
    storage: {
      kinds: { sites: 5_900_000_000, backups: 3_100_000_000, files: 740_000_000, other: 50_000_000 },
      cards: [
        { id: "trek-site", bytes: 5_200_000_000 },
        { id: "minecraft", bytes: 2_600_000_000 },
        { id: "trip-video", bytes: 610_000_000 },
      ],
    },
    anomalies:
      plan.plan === "paid"
        ? []
        : [
            {
              id: "runaway:doRequests:card:trek-site",
              kind: "runaway",
              metric: "doRequests",
              culprit: { kind: "card", id: "trek-site" },
              reason: "52% of today's durable object requests (47,750 of 91,830).",
            },
          ],
    cards: [
      { id: "trek-site", hits: 47_750, rowsRead: 1_210_000, rowsWritten: 41_300, httpRequests: 38_900 },
      { id: "riffle", hits: 9_310, rowsRead: 212_000, rowsWritten: 6_020, httpRequests: 7_400 },
      { id: "docs", hits: 2_140, rowsRead: 38_400, rowsWritten: 120, httpRequests: 4_870 },
      { id: "secrets", hits: 880, rowsRead: 9_100, rowsWritten: 64, httpRequests: 0 },
    ],
    spaces: [
      { kind: "kitshn", name: "kitshn · Kitshn", rowsRead: 1_460_000, rowsWritten: 45_300 },
      { kind: "sites", name: "kitshn · SiteDO", rowsRead: 610_000, rowsWritten: 37_900 },
      { kind: "other", name: "feed · Store", rowsRead: 70_000, rowsWritten: 920 },
    ],
    unexplained: { rowsRead: 212_000, rowsWritten: 0 },
    causes: [
      {
        id: "visitor:activeSite",
        hits: 44_100,
        rowsRead: 1_020_000,
        rowsWritten: 39_800,
        httpRequests: 0,
        estimated: true,
      },
      { id: "browser:state.read", hits: 12_400, rowsRead: 610_000, rowsWritten: 0, httpRequests: 0 },
      { id: "visitor:content", hits: 9_870, rowsRead: 140_000, rowsWritten: 0, httpRequests: 0 },
      { id: "cli:stores.check", hits: 3_020, rowsRead: 52_000, rowsWritten: 410, httpRequests: 0 },
      { id: "machine:ws.message", hits: 1_160, rowsRead: 18_300, rowsWritten: 2_200, httpRequests: 0 },
    ],
    ops: [
      { id: "activeSite", hits: 44_100, rowsRead: 1_020_000, rowsWritten: 39_800, httpRequests: 0 },
      { id: "state.read", hits: 12_400, rowsRead: 610_000, rowsWritten: 0, httpRequests: 0 },
      { id: "content", hits: 9_870, rowsRead: 140_000, rowsWritten: 0, httpRequests: 0 },
      { id: "stores.check", hits: 3_020, rowsRead: 52_000, rowsWritten: 410, httpRequests: 0 },
      { id: "ws.message", hits: 1_160, rowsRead: 18_300, rowsWritten: 2_200, httpRequests: 0 },
    ],
  };
}
