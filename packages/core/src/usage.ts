// The Cloudflare free-plan quotas that one kitshn spends, the tiers that warn about them and the rules that flag
// unusual usage. Pure: the Worker measures and stores (packages/edge/src/v3/kernel/usage.ts), the map shows the summary
// (`GET /api/usage`). Each daily quota resets at 00:00 UTC, as Cloudflare counts it.

/** A metric with a free-plan limit. */
export type UsageMetric =
  | "workerRequests"
  | "doRequests"
  | "sqlRowsRead"
  | "sqlRowsWritten"
  | "doGbSeconds"
  | "r2Bytes"
  | "accessSeats";

export interface UsageQuota {
  readonly key: UsageMetric;
  readonly label: string;
  readonly limit: number;
  readonly unit: "requests" | "rows" | "GB-s" | "bytes" | "seats";
  /** A daily quota resets at 00:00 UTC; R2 storage and the sign-in seats are levels that never reset. */
  readonly daily: boolean;
}

/** Cloudflare's Workers Free plan. R2 counts 10 GB as 10^9 bytes each, so a warning comes early rather than late. */
export const USAGE_QUOTAS: readonly UsageQuota[] = [
  { key: "workerRequests", label: "Worker requests", limit: 100_000, unit: "requests", daily: true },
  { key: "doRequests", label: "Durable Object requests", limit: 100_000, unit: "requests", daily: true },
  { key: "sqlRowsRead", label: "SQL rows read", limit: 5_000_000, unit: "rows", daily: true },
  { key: "sqlRowsWritten", label: "SQL rows written", limit: 100_000, unit: "rows", daily: true },
  { key: "doGbSeconds", label: "Durable Object duration", limit: 13_000, unit: "GB-s", daily: true },
  { key: "r2Bytes", label: "R2 storage", limit: 10_000_000_000, unit: "bytes", daily: false },
  // Zero Trust Free (K-111): each person who ever signed in through Access holds one until somebody frees it.
  { key: "accessSeats", label: "Sign-in seats", limit: 50, unit: "seats", daily: false },
];

/** What the owner says about the Cloudflare account, because Cloudflare tells no token. */
export const CLOUDFLARE_PLANS = ["free", "paid"] as const;
export type CloudflarePlan = (typeof CLOUDFLARE_PLANS)[number];
export interface PlanView {
  readonly plan: CloudflarePlan;
  /** Nobody said it yet, so kitshn takes the free plan. */
  readonly assumed?: true;
  /** When Cloudflare last refused a request with the error of the free plan, while this says paid. */
  readonly refusedAt?: number;
}

export const quotaOf = (metric: UsageMetric): UsageQuota =>
  USAGE_QUOTAS.find((quota) => quota.key === metric)!;

type DailyMetric = Exclude<UsageMetric, "r2Bytes" | "accessSeats">;
/** The paid plan counts these by month: what the 5 dollars include, and the price of each million above it. */
const PAID_MONTH: Readonly<Record<DailyMetric, { readonly included: number; readonly perMillion: number }>> =
  {
    workerRequests: { included: 10_000_000, perMillion: 0.3 },
    doRequests: { included: 1_000_000, perMillion: 0.15 },
    sqlRowsRead: { included: 25_000_000_000, perMillion: 0.001 },
    sqlRowsWritten: { included: 50_000_000, perMillion: 1 },
    doGbSeconds: { included: 400_000, perMillion: 12.5 },
  };
const MONTH_DAYS = 30;
const isDaily = (metric: UsageMetric): metric is DailyMetric => Object.hasOwn(PAID_MONTH, metric);

/** The limits to show. On the paid plan, a day has a thirtieth of what the month includes, and passing it stops nothing. */
export const quotasOf = (plan: CloudflarePlan): readonly UsageQuota[] =>
  plan === "free"
    ? USAGE_QUOTAS
    : USAGE_QUOTAS.map((quota) =>
        isDaily(quota.key)
          ? { ...quota, limit: Math.round(PAID_MONTH[quota.key].included / MONTH_DAYS) }
          : quota,
      );

/** The highest warning tier that a quota reached today. */
export type UsageTier = 0 | 80 | 90 | 100;

export const tierOf = (used: number, limit: number): UsageTier => {
  const percent = (used / limit) * 100;
  return percent >= 100 ? 100 : percent >= 90 ? 90 : percent >= 80 ? 80 : 0;
};

/**
 * The tier to notify now: the highest tier that `used` reached above the one that already notified today, or null.
 * A jump from nothing to 95% notifies 90% once, not 80% and then 90%.
 */
export const tierToNotify = (notified: UsageTier, used: number, limit: number): UsageTier | null => {
  const reached = tierOf(used, limit);
  return reached > notified ? reached : null;
};

/** The day of a time, as Cloudflare resets its daily quotas: `2026-12-21`. */
export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * For a daily limit that is passed. Cloudflare tells nobody which plan an account has, and a paid account has no daily
 * limit. Whoever says this shows by it that kitshn still runs.
 */
export const FREE_PLAN_REFUSES = "On the free plan, Cloudflare refuses requests until 00:00 UTC.";
export const OVER_FREE_LIMIT = `Over the free plan's limit. ${FREE_PLAN_REFUSES} kitshn still answers now.`;
/** Goes with `OVER_FREE_LIMIT` until somebody named the plan. */
export const PLAN_ASSUMED =
  "kitshn takes the free plan until an owner says that this account has the paid one.";
/** What the limits of `quotasOf` mean on the paid plan. */
export const PAID_SHARE =
  "The paid plan counts by month, so each daily limit here is a thirtieth of what a month includes. Passing one stops nothing.";
/** Cloudflare used the error of the free plan, and an owner said paid. */
export const planRefused = ({ plan }: Pick<UsageSummary, "plan">): string | null =>
  plan?.plan === "paid" && plan.refusedAt !== undefined
    ? `Cloudflare refused requests with the error of the free plan on ${utcDay(plan.refusedAt)} (UTC), but kitshn is set to the paid plan.`
    : null;
/** Whether a daily limit of the free plan is passed. */
export const overFreeLimit = ({ quotas }: Pick<UsageSummary, "quotas">): boolean =>
  quotas.some((quota) => quota.daily && quota.tier === 100);

/** What a card or an operation spent today in the kitshn Durable Object, plus its HTTP requests on its hostnames. */
export interface UsageRow {
  /** A card id or an operation name such as `state.read`. */
  readonly id: string;
  /** Requests to the kitshn Durable Object. */
  readonly hits: number;
  readonly rowsRead: number;
  readonly rowsWritten: number;
  /** HTTP requests on the card's hostnames (Cloudflare zone analytics). 0 for an operation. */
  readonly httpRequests: number;
  /** Counted from samples, because the counters of the memory lost a part. Absent: counted one by one. */
  readonly estimated?: true;
}

/** Today's rows of one kind of Durable Object of the account, as Cloudflare counts them. */
export interface UsageSpace {
  /** `kitshn`: its control plane. `sites`: the data of its Sites. `other`: another Worker. `rest`: the small ones together. */
  readonly kind: "kitshn" | "sites" | "other" | "rest";
  /** The Worker and the class, or empty when Cloudflare gave no name. */
  readonly name: string;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export type UsageCulprit = { readonly kind: "card" | "op"; readonly id: string };

export interface UsageAnomaly {
  /** `<kind>:<metric>:<culprit>`: the cooldown key of its push. */
  readonly id: string;
  readonly kind: "spike" | "runaway";
  readonly metric: UsageMetric;
  readonly culprit: UsageCulprit | null;
  /** One sentence with the numbers. */
  readonly reason: string;
}

/** `ok`: the last poll answered. `missing-permission`: the token cannot read analytics, so it is not polled again soon. */
export type AnalyticsStatus = "ok" | "unconfigured" | "pending" | "missing-permission" | "error";

export interface UsageQuotaView {
  readonly key: UsageMetric;
  readonly label: string;
  readonly unit: UsageQuota["unit"];
  readonly limit: number;
  /** null: nothing measured it (no analytics, and kitshn cannot count it itself). */
  readonly used: number | null;
  readonly percent: number | null;
  readonly tier: UsageTier;
  /** `cloudflare`: the account analytics. `local`: what the kitshn Durable Object counted itself, a lower bound. */
  readonly source: "cloudflare" | "local" | "none";
  readonly daily: boolean;
}

export const USAGE_CALLERS = {
  browser: "Browser tabs",
  cli: "CLI and agents",
  machine: "Machines",
  visitor: "Site visitors",
  alarm: "kitshn",
} as const;
export type UsageCaller = keyof typeof USAGE_CALLERS;

const activities: Readonly<Record<string, string>> = {
  "stores.check": "check environments",
  "stores.checks": "read environment checks",
  "state.read": "load the map",
  "state.access": "check access",
  "release.upload": "upload releases",
  "release.inspect": "inspect releases",
  "ask.read": "read an approval request",
  "asks.pending": "list pending approvals",
  "asks.mine": "list my requests",
  asks: "read an approval request",
  "device.machines": "list machines",
  "ws.message": "send updates",
  ws: "connect to the map",
  connect: "connect to kitshn",
  content: "open files and sites",
  "content.auth": "check site access",
  activeSite: "use active sites",
  alarm: "run maintenance",
  "alarm.usage": "check usage",
  "alarm.midnight": "wake after the daily reset",
  "alarm.start": "start the control plane",
  "alarm.other": "work between requests",
  "op.unknown": "call an operation that does not exist",
  "github.webhook": "receive messages of GitHub",
  relay: "connect to a machine",
  "exec.run": "run a command on a machine",
  action: "run an Action",
  "usage.read": "check usage",
  "installation.read": "open Settings",
  "diagnostics.read": "inspect health",
};

/** Labels are presentation only. The stored key never contains a caller identity. */
export function causeLabel(id: string): string {
  const [caller, op] = id.split(":");
  if (!caller || !op || !Object.hasOwn(USAGE_CALLERS, caller)) return "Other activity";
  const activity = Object.hasOwn(activities, op) ? activities[op] : op.replace(/[._-]/g, " ");
  return USAGE_CALLERS[caller as UsageCaller] + ": " + activity;
}

/** A Durable Object in the words of a person. */
export function spaceLabel({ kind, name }: UsageSpace): string {
  if (kind === "kitshn") return "Control plane of kitshn";
  if (kind === "sites") return "Data of your Sites";
  if (kind === "rest") return "All others together";
  return name === "" ? "Cloudflare gave no name" : `Another Worker: ${name}`;
}

/** Why some amounts say "about", or null when kitshn counted all of them one by one. */
export const estimateNote = ({ causes }: Pick<UsageSummary, "causes">): string | null =>
  causes.some((row) => row.estimated)
    ? "A line with “about” is an estimate. kitshn counts only some of these requests and works out the rest from them."
    : null;

/** What kitshn cannot explain, once it matters: 1% of a daily limit. Cloudflare counts some minutes late. */
export function unexplainedRows({ unexplained }: Pick<UsageSummary, "unexplained">): string | null {
  if (!unexplained) return null;
  const { rowsRead, rowsWritten } = unexplained;
  const parts = [
    ...(rowsRead >= quotaOf("sqlRowsRead").limit / 100 ? [`${fmt(rowsRead)} rows read`] : []),
    ...(rowsWritten >= quotaOf("sqlRowsWritten").limit / 100 ? [`${fmt(rowsWritten)} rows written`] : []),
  ];
  if (parts.length === 0) return null;
  return `kitshn cannot explain ${parts.join(" and ")}. Cloudflare counted them for the control plane of kitshn, and its own counters missed them.`;
}

/** What fills R2, as the last daily run measured it. `cards`: the largest ones first, with their backups. */
export interface StorageParts {
  readonly kinds: Readonly<Partial<Record<StorageKind, number>>>;
  readonly cards: readonly { readonly id: string; readonly bytes: number }[];
  /** The part of `files` that visitors uploaded. Absent in a measure of an older version. */
  readonly uploads?: number;
}
export type StorageKind = "sites" | "files" | "backups" | "other";

/** Dollars a month for each GB of R2 above the free 10 GB. An older subscription can still pay less. */
export const STORAGE_PRICE = 0.0185;
/** Dollars a month for R2 above the free 10 GB. Passing them stops nothing. */
export const storageCost = (bytes: number): number =>
  (Math.max(0, bytes - quotaOf("r2Bytes").limit) / 1e9) * STORAGE_PRICE;

export interface MonthPart {
  readonly key: UsageMetric;
  readonly label: string;
  readonly unit: UsageQuota["unit"];
  /** What a month like today uses. */
  readonly used: number;
  readonly included: number;
  /** Dollars above what is included. */
  readonly cost: number;
}
/**
 * What a month like today costs above the 5 dollars of the paid plan, or null on the free plan. A day that just began
 * says little, so each part takes yesterday where that used more. A part that nothing measured is missing.
 */
export function monthOf(
  usage: Pick<UsageSummary, "plan" | "quotas" | "yesterday">,
): { readonly cost: number; readonly parts: readonly MonthPart[]; readonly partial: boolean } | null {
  if (usage.plan?.plan !== "paid") return null;
  const parts = usage.quotas.flatMap(({ key, label, unit, used }): MonthPart[] => {
    if (key === "accessSeats") return [];
    if (!isDaily(key))
      return used === null
        ? []
        : [{ key, label, unit, used, included: quotaOf(key).limit, cost: storageCost(used) }];
    const day = Math.max(used ?? -1, usage.yesterday?.[key] ?? -1);
    if (day < 0) return [];
    const { included, perMillion } = PAID_MONTH[key];
    const month = day * MONTH_DAYS;
    const cost = (Math.max(0, month - included) / 1e6) * perMillion;
    return [{ key, label, unit, used: month, included, cost }];
  });
  const cost = parts.reduce((sum, part) => sum + part.cost, 0);
  return { cost, parts, partial: parts.length < Object.keys(PAID_MONTH).length + 1 };
}
export const dollars = (cost: number): string => (cost < 0.01 ? "less than $0.01" : `$${cost.toFixed(2)}`);
/** `monthOf` in one line. */
export function monthLine(usage: Pick<UsageSummary, "plan" | "quotas" | "yesterday">): string | null {
  const month = monthOf(usage);
  if (month === null) return null;
  const rest = month.partial ? " Some numbers are missing." : "";
  return month.cost === 0
    ? `A month like today costs nothing above the $5 of the paid plan.${rest}`
    : `A month like today costs about ${dollars(month.cost)} above the $5 of the paid plan.${rest}`;
}

export const OPERATION_SOURCES = ["map", "cli", "mcp", "ci", "kitshn"] as const;
export type OperationSource = (typeof OPERATION_SOURCES)[number];
export type OperationDays = Partial<Record<OperationSource, string>>;

/** The read of `GET /api/usage`. */
export interface UsageSummary {
  readonly day: string;
  readonly now: number;
  /** When the counters last reached the stored row. */
  readonly flushedAt: number | null;
  readonly analytics: {
    readonly status: AnalyticsStatus;
    readonly message: string | null;
    readonly polledAt: number | null;
    /** The zone analytics that map hostnames to cards; a token may read the account and not the zones. */
    readonly zones: AnalyticsStatus;
  };
  readonly quotas: readonly UsageQuotaView[];
  /** Absent in an older Worker, which takes the free plan. */
  readonly plan?: PlanView;
  /** Yesterday's totals on the paid plan, for `monthOf`. */
  readonly yesterday?: UsageTotals;
  /** Only while a Site lets anyone sign in (`access/signed-in`): whether it takes new people, and why not. */
  readonly signIn?: { readonly open: boolean; readonly reason: string | null };
  /** Absent until a daily run measured it; an older Worker never sends it. */
  readonly storage?: StorageParts;
  readonly anomalies: readonly UsageAnomaly[];
  /** The busiest cards and operations today, by Durable Object requests then rows read. */
  readonly cards: readonly UsageRow[];
  readonly ops: readonly UsageRow[];
  /** Last UTC day per built-in operation and source. Older kernels omit this section. */
  readonly operationUsage?: {
    readonly since: string;
    readonly lastUsed: Readonly<Record<string, OperationDays>>;
  };
  /** Top five caller and operation pairs by largest share of a daily quota, counted locally. */
  readonly causes: readonly UsageRow[];
  /** The rows of the account by Durable Object, most first. null: Cloudflare did not say. Absent in an older Worker. */
  readonly spaces?: readonly UsageSpace[] | null;
  /** The rows of the control plane that Cloudflare counted and no cause explains. */
  readonly unexplained?: { readonly rowsRead: number; readonly rowsWritten: number } | null;
}

export type UsageTotals = Partial<Record<UsageMetric, number>>;

/** The metrics that the rate rules watch: those that grow with traffic. */
export const RATE_METRICS = ["workerRequests", "doRequests", "sqlRowsRead", "sqlRowsWritten"] as const;

export const SPIKE_FACTOR = 3;
/** A spike counts only when it also matters: 10% of the daily quota in an hour, or a pace to half of it in a day. */
export const SPIKE_HOUR_SHARE = 0.1;
export const SPIKE_DAY_SHARE = 0.5;
/** A runaway card or operation holds more than this share of today's total. */
export const RUNAWAY_SHARE = 0.4;
/**
 * ...only once the metric matters today: its total reached this share of the daily quota, or its latest hourly rate
 * paces to `SPIKE_DAY_SHARE` of it in a day. A map with one busy card holds most of a small total every day.
 */
export const RUNAWAY_DAY_SHARE = 0.25;
/** On the paid plan no day has a limit, so a runaway counts once the day used this many times a usual day. */
export const RUNAWAY_USUAL_DAYS = 2;
/** ...and the culprit spent at least this much, so a quiet map flags nothing. */
export const RUNAWAY_FLOOR: Readonly<Partial<Record<UsageMetric, number>>> = {
  doRequests: 2_000,
  workerRequests: 2_000,
  sqlRowsRead: 200_000,
};
/** One `(metric, culprit)` pushes at most once in this time. */
export const ANOMALY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const HOUR = 60 * 60 * 1000;
/** A rate needs at least this much time between two samples. */
export const RATE_MIN_SPAN_MS = 30 * 60 * 1000;

export interface AnomalyInput {
  /** On the paid plan, only the usual days say what is unusual. The free plan is the default. */
  readonly plan?: CloudflarePlan;
  /**
   * Today's totals at each poll, oldest first, all of the same UTC day. Each metric compares only with values of the
   * same source: the caller leaves a metric out of a sample or day that another source measured.
   */
  readonly samples: readonly (readonly [at: number, totals: UsageTotals])[];
  /** The totals of up to the last 7 whole days, under the same rule of one source. */
  readonly history: readonly UsageTotals[];
  /** Today's totals now, to share the runaway rule against. */
  readonly totals: UsageTotals;
  readonly cards: readonly UsageRow[];
  readonly ops: readonly UsageRow[];
}

const fmt = (value: number) => Math.round(value).toLocaleString("en-US");

/** The rate of a metric per hour over the latest hour of samples (at least `RATE_MIN_SPAN_MS`), or null. */
export function hourlyRate(samples: AnomalyInput["samples"], metric: UsageMetric): number | null {
  const last = samples.at(-1);
  if (last === undefined || last[1][metric] === undefined) return null;
  // The newest sample that is at least an hour old, else the oldest one.
  const base =
    [...samples].reverse().find(([at, totals]) => last[0] - at >= HOUR && totals[metric] !== undefined) ??
    samples.find(([, totals]) => totals[metric] !== undefined);
  if (base === undefined) return null;
  const span = last[0] - base[0];
  if (span < RATE_MIN_SPAN_MS) return null;
  return ((last[1][metric]! - base[1][metric]!) / span) * HOUR;
}

/** The average per hour of the days of `history` that measured the metric, or null. */
export function baselineHourly(history: readonly UsageTotals[], metric: UsageMetric): number | null {
  const days = history.flatMap((day) => (day[metric] === undefined ? [] : [day[metric]]));
  return days.length === 0 ? null : days.reduce((sum, value) => sum + value, 0) / days.length / 24;
}

const field = (metric: UsageMetric): keyof UsageRow | null =>
  metric === "doRequests"
    ? "hits"
    : metric === "workerRequests"
      ? "httpRequests"
      : metric === "sqlRowsRead"
        ? "rowsRead"
        : metric === "sqlRowsWritten"
          ? "rowsWritten"
          : null;

/** The card, else the operation, that spent the most of a metric today. */
export function topCulprit(
  cards: readonly UsageRow[],
  ops: readonly UsageRow[],
  metric: UsageMetric,
): UsageCulprit | null {
  const key = field(metric);
  if (key === null) return null;
  const value = (row: UsageRow) => row[key] as number;
  const best = (rows: readonly UsageRow[]) =>
    rows.reduce<UsageRow | null>(
      (top, row) => (value(row) > 0 && (top === null || value(row) > value(top)) ? row : top),
      null,
    );
  const card = best(cards);
  if (card !== null) return { kind: "card", id: card.id };
  const op = best(ops);
  return op === null ? null : { kind: "op", id: op.id };
}

const culpritKey = (culprit: UsageCulprit | null) =>
  culprit === null ? "none" : `${culprit.kind}:${culprit.id}`;

/**
 * The anomalies now. A spike: the latest hourly rate is above `SPIKE_FACTOR` times the 7-day hourly average and also
 * spends 10% of the daily quota in an hour or paces to half of it in a day. A runaway: one card or operation holds
 * more than `RUNAWAY_SHARE` of today's total of a metric, above `RUNAWAY_FLOOR`, once that total matters
 * (`RUNAWAY_DAY_SHARE`). On the paid plan the shares of the free quota are only the least that is worth a word, and the
 * total must also be above the usual days (`RUNAWAY_USUAL_DAYS`).
 */
export function detectAnomalies(input: AnomalyInput): UsageAnomaly[] {
  const found: UsageAnomaly[] = [];
  const paid = input.plan === "paid";
  for (const metric of RATE_METRICS) {
    const rate = hourlyRate(input.samples, metric);
    const baseline = baselineHourly(input.history, metric);
    if (rate === null || baseline === null) continue;
    const { limit, label } = quotaOf(metric);
    if (rate <= SPIKE_FACTOR * baseline) continue;
    if (rate <= SPIKE_HOUR_SHARE * limit && rate * 24 <= SPIKE_DAY_SHARE * limit) continue;
    const culprit = topCulprit(input.cards, input.ops, metric);
    found.push({
      id: `spike:${metric}:${culpritKey(culprit)}`,
      kind: "spike",
      metric,
      culprit,
      reason: `${label} run at ${fmt(rate)}/h, ${baseline === 0 ? "from nothing" : `${(rate / baseline).toFixed(1)}× the 7-day average of ${fmt(baseline)}/h`}, a pace of ${fmt(rate * 24)}${paid ? "" : ` of ${fmt(limit)}`} a day.`,
    });
  }
  for (const [metric, floor] of Object.entries(RUNAWAY_FLOOR) as [UsageMetric, number][]) {
    const key = field(metric)!;
    const total = input.totals[metric];
    if (total === undefined || total <= 0) continue;
    const { label, limit } = quotaOf(metric);
    const rate = hourlyRate(input.samples, metric);
    const matters =
      total >= RUNAWAY_DAY_SHARE * limit || (rate !== null && rate * 24 >= SPIKE_DAY_SHARE * limit);
    if (!matters) continue;
    if (paid) {
      const usual = baselineHourly(input.history, metric);
      if (usual === null || total <= RUNAWAY_USUAL_DAYS * usual * 24) continue;
    }
    for (const [kind, rows] of [
      ["card", input.cards],
      ["op", input.ops],
    ] as const) {
      for (const row of rows) {
        const value = row[key] as number;
        if (value < floor || value / total <= RUNAWAY_SHARE) continue;
        const culprit = { kind, id: row.id };
        found.push({
          id: `runaway:${metric}:${culpritKey(culprit)}`,
          kind: "runaway",
          metric,
          culprit,
          reason: `${Math.round((value / total) * 100)}% of today's ${label.toLowerCase()} (${fmt(value)} of ${fmt(total)}).`,
        });
      }
    }
  }
  return found;
}

/** The anomalies whose cooldown ended at `now`, and the cooldowns after their pushes. Old cooldowns go. */
export function anomaliesToNotify(
  anomalies: readonly UsageAnomaly[],
  cooldowns: Readonly<Record<string, number>>,
  now: number,
): { readonly notify: UsageAnomaly[]; readonly cooldowns: Record<string, number> } {
  const kept: Record<string, number> = Object.fromEntries(
    Object.entries(cooldowns).filter(([, at]) => now - at < ANOMALY_COOLDOWN_MS),
  );
  const notify = anomalies.filter((anomaly) => kept[anomaly.id] === undefined);
  for (const anomaly of notify) kept[anomaly.id] = now;
  return { notify, cooldowns: kept };
}

/** Machine-readable even on a failed WebSocket upgrade probe. Forwarders may only retain the JSON body. */
export const PLAN_LIMIT_CLOSE = 4429;
export const PLAN_RESET_HEADER = "x-kitshn-plan-reset";
export function planReset(response: Response, body?: unknown): number | null {
  if (response.status !== 503) return null;
  const stamp =
    response.headers.get(PLAN_RESET_HEADER) ??
    (typeof body === "object" &&
    body !== null &&
    "code" in body &&
    body.code === "daily-limit" &&
    "resetAt" in body &&
    typeof body.resetAt === "string"
      ? body.resetAt
      : null);
  return parseReset(stamp);
}

export function parseReset(stamp: string | null): number | null {
  if (!stamp || !/^\d{4}-\d\d-\d\dT00:00:00\.000Z$/.test(stamp)) return null;
  const reset = Date.parse(stamp);
  return Number.isFinite(reset) && new Date(reset).toISOString() === stamp ? reset : null;
}

export const resetTime = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
export const planMessage = (at: number) =>
  `Cloudflare's daily free-plan limit was reached. The limit resets at ${resetTime(at)}.`;
