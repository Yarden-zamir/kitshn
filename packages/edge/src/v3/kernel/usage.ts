// The free-plan usage of this kitshn (`@kitshn/core/usage`): what the kitshn Durable Object counts itself, in memory, and
// what the Cloudflare analytics report for the account, polled at most every 15 minutes. Monitoring must not spend the
// plan it watches: a request writes nothing. The alarm folds the counters into one compact `meta` row at most every
// `USAGE_TICK_MS` (`usageTick` of do.ts), and a read merges the counters in memory without a write.
import { isRecord } from "@kitshn/core";
import {
  FREE_PLAN_REFUSES,
  USAGE_QUOTAS,
  quotasOf,
  anomaliesToNotify,
  detectAnomalies,
  quotaOf,
  tierOf,
  tierToNotify,
  topCulprit,
  utcDay,
  type AnalyticsStatus,
  type CloudflarePlan,
  type PlanView,
  type StorageParts,
  type UsageAnomaly,
  type UsageCaller,
  type UsageCulprit,
  type UsageMetric,
  type UsageQuotaView,
  type UsageRow,
  type UsageSpace,
  type UsageSummary,
  type UsageTier,
  type UsageTotals,
} from "@kitshn/core/usage";
import { sqlScope, type SqlScope } from "../db/cost.ts";

export { USAGE_META_KEY } from "../db/store.ts";
/** The counters reach the row, and the analytics are polled, at most this often. */
export const USAGE_TICK_MS = 15 * 60 * 1000;
export const IDLE_USAGE_MS = 4 * USAGE_TICK_MS;
/** A token without the analytics read permission is tried again only after this, so it never loops. */
export const ANALYTICS_DENIED_BACKOFF_MS = 6 * 60 * 60 * 1000;
export const STORED_CARDS = 50;
export const STORED_OPS = 30;
export const HISTORY_DAYS = 7;
/** Today's samples for the hourly rate: 15-minute ticks over a little more than an hour. */
export const STORED_SAMPLES = 6;
/** The distinct keys that the memory keeps between ticks; the rest add up under `other`. */
const MEMORY_KEYS = 500;
/**
 * The object sleeps seconds after a request and forgets the counters of the memory. So a request also writes itself down
 * now and then: with the chance that its rows have in one of these amounts, and then it stands for that many times
 * itself. The estimate is fair whatever the memory loses, and costs about one written row for each amount.
 */
export const SAMPLE_READ = 50_000;
export const SAMPLE_WRITTEN = 1_000;
/**
 * One line in the logs of the Worker for about this many read rows, by the same chance. So the rows of the lines, each
 * times its `stands`, add up to all that the object reads, and each line names a cause. A day at the limit has 10,000.
 */
export const LOG_READ = 500;
/** Fewer samples than this say too little to be shown. */
export const SAMPLES_SHOWN = 4;
const OTHER = "other";

/** `[hits, rowsRead, rowsWritten, httpRequests]`: compact, as the row holds many. */
export type Tally = [number, number, number, number];
const zero = (): Tally => [0, 0, 0, 0];
const add = (into: Tally, from: Readonly<Tally>) => {
  for (let i = 0; i < 4; i++) into[i] = (into[i] ?? 0) + (from[i] ?? 0);
};

/** What one request names: its operation, and its card or its hostname when it has one. */
export interface UsageTag {
  op: string;
  caller: UsageCaller;
  card: string | null;
  host: string | null;
}

/** What a line of the logs says of one request (`LOG_READ`). */
export interface RowsLine {
  readonly event: "kitshn-rows";
  /** `<caller>:<op>`, as in Health. `alarm:alarm.other`: work that no request, alarm or wake started. */
  readonly cause: string;
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly statements: number;
  /** For how many such requests it stands. */
  readonly stands: number;
  /** The statements that read the most, without their values. */
  readonly most: readonly { readonly rowsRead: number; readonly times: number; readonly sql: string }[];
}

/** The counters of the memory since the last tick. */
export interface PendingUsage {
  readonly total: Tally;
  readonly cards: ReadonlyMap<string, Tally>;
  readonly hosts: ReadonlyMap<string, Tally>;
  readonly ops: ReadonlyMap<string, Tally>;
  readonly causes: ReadonlyMap<string, Tally>;
}

/** Hostnames are compared in lowercase without a port or a trailing dot, as DNS compares them. */
export const normalHost = (host: string | null | undefined): string | null => {
  if (!host) return null;
  const bare = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  return bare === "" ? null : bare;
};

/** Routes that only machines call. */
const SENT_BY_MACHINES = new Set<string>([
  "ws.message",
  "backup.authorize",
  "drops",
  "copies.machine",
  "deliveries.file",
  "join",
]);
const ROUTE_OPS: readonly (readonly [string, string])[] = [
  ["/op/passkey/layout", "layout"],
  ["/op/", "op"],
  ["/public/op/", "op"],
  ["/mcp", "mcp"],
  ["/ws", "ws"],
  ["/connect", "connect"],
  ["/api/state", "state.read"],
  ["/api/layout", "layout"],
  ["/api/plugins", "plugins"],
  ["/api/diagnostics", "diagnostics"],
  ["/api/usage", "usage.read"],
  ["/api/installation", "installation.read"],
  ["/api/stores/", "stores.checks"],
  ["/api/cards/", "cards.meta"],
  ["/device/machines", "device.machines"],
  ["/api/asks/pending", "asks.pending"],
  ["/api/asks/mine", "asks.mine"],
  ["/api/asks/", "asks"],
  ["/asks/", "asks"],
];

/**
 * The operation of a kernel request before its body is read: a route label from a fixed list, or `api.<segment>`.
 * `fetch` names the op of an `/op` or MCP call once it parsed it. Unknown paths share `other`.
 */
export function routeOp(path: string): string {
  for (const [prefix, op] of ROUTE_OPS) if (path === prefix || path.startsWith(prefix)) return op;
  const api = /^\/api\/([a-z][a-z-]{0,23})(?:\/|$)/.exec(path);
  return api ? `api.${api[1]}` : "other";
}

/** The card of an op input: `cardId`, else `siteId` or `placeId`. */
export function cardOfInput(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  for (const key of ["cardId", "siteId", "placeId"]) {
    const value = record[key];
    if (typeof value === "string" && value !== "" && value.length <= 160) return value;
  }
  return null;
}

/**
 * The counters of one Durable Object between ticks. Each entry point runs through `run`, which counts one request
 * and the rows of its statements (`sqlScope` of cost.ts), all in memory.
 */
export class UsageMeter {
  private day = Math.floor(Date.now() / 86_400_000);
  private total = zero();
  private cards = new Map<string, Tally>();
  private hosts = new Map<string, Tally>();
  private ops = new Map<string, Tally>();
  private causes = new Map<string, Tally>();
  /** Something was counted since the last `take`. */
  dirty = false;
  interval = IDLE_USAGE_MS;
  /** The tests turn the chance off. */
  static random = Math.random;
  /** Writes down one request that stands for `counts` (`SAMPLE_READ`). */
  sample: ((cause: string, counts: Tally) => void) | null = null;
  /** Tells the logs of the Worker what read many rows. */
  log: ((line: RowsLine) => void) | null = null;
  /** The statements that run in no request, such as those of a timer. */
  readonly outside = this.lateScope({ op: "alarm.other", caller: "alarm", card: null, host: null });

  /**
   * Runs `fn` as one request of `op` (`weight` of a request: a WebSocket message counts 1/20, as Cloudflare bills it).
   * A run inside another counts with the outer one.
   */
  run<T>(
    op: string,
    target: { readonly card?: string | null; readonly host?: string | null } | null,
    fn: (tag: UsageTag) => T,
    weight = 1,
  ): T {
    const caller =
      op.startsWith("alarm") || op === "site.cron" || op === "site.wake"
        ? "alarm"
        : SENT_BY_MACHINES.has(op)
          ? "machine"
          : "visitor";
    const tag: UsageTag = { op, caller, card: target?.card ?? null, host: normalHost(target?.host) };
    if (sqlScope.getStore() !== undefined) return fn(tag);
    // The first mutation can plan the alarm before it settles. Only socket traffic
    // needs the final row count to distinguish a quiet lease from other work.
    if (!op.startsWith("alarm") && op !== "ws.message") {
      this.roll(Date.now());
      this.dirty = true;
      this.interval = USAGE_TICK_MS;
    }
    const scope: SqlScope = { cursors: [], statements: [] };
    let result: T;
    try {
      result = sqlScope.run(scope, () => fn(tag));
    } catch (error) {
      this.settle(tag, scope, weight);
      throw error;
    }
    if (result instanceof Promise)
      return result.finally(() => this.settle(tag, scope, weight)) as unknown as T;
    this.settle(tag, scope, weight);
    return result;
  }

  /** A scope without an end: its rows count for `tag` right after the step that read them. */
  private lateScope(tag: UsageTag, scope: SqlScope = { cursors: [], statements: [] }): SqlScope {
    let planned = false;
    scope.late = () => {
      if (planned) return;
      planned = true;
      queueMicrotask(() => {
        planned = false;
        this.settle(tag, scope, 0);
      });
    };
    return scope;
  }

  /** Counts a request with known rows (tests, and work that ran outside `run`). */
  count(tag: UsageTag, rowsRead: number, rowsWritten: number, weight = 1): void {
    this.roll(Date.now());
    const tally: Tally = [weight, rowsRead, rowsWritten, 0];
    add(this.total, tally);
    bump(this.ops, tag.op, tally);
    bump(this.causes, tag.caller + ":" + tag.op, tally);
    if (tag.card !== null) bump(this.cards, tag.card, tally);
    else if (tag.host !== null) bump(this.hosts, tag.host, tally);
    // The alarm counts too, but alone it needs no tick: else a quiet object would wake every tick to count its wakes.
    if (!tag.op.startsWith("alarm")) {
      this.dirty = true;
      // A routine lease renewal reads only the policy fences. Keep the hourly cadence.
      if (tag.op !== "ws.message" || rowsWritten || rowsRead > 4) this.interval = USAGE_TICK_MS;
    }
  }

  private settle(tag: UsageTag, scope: SqlScope, weight: number): void {
    let read = 0;
    let written = 0;
    const reads: number[] = [];
    for (const cursor of scope.cursors) {
      let rows = 0;
      try {
        rows = cursor.rowsRead;
        written += cursor.rowsWritten;
      } catch {
        // A cursor of a failed statement may not report its rows.
      }
      read += rows;
      reads.push(rows);
    }
    const chanceOfLine = Math.min(1, read / LOG_READ);
    if (this.log !== null && Math.random() < chanceOfLine)
      this.log({
        event: "kitshn-rows",
        cause: tag.caller + ":" + tag.op,
        rowsRead: read,
        rowsWritten: written,
        statements: reads.length,
        stands: Math.round(10 / chanceOfLine) / 10,
        most: mostRead(reads, scope.statements ?? []),
      });
    scope.cursors.length = 0;
    if (scope.statements) scope.statements.length = 0;
    this.count(tag, read, written, weight);
    // Work can go on after the answer, and its rows count for this request too.
    if (scope.late === undefined) this.lateScope(tag, scope);
    const chance = Math.min(1, read / SAMPLE_READ + written / SAMPLE_WRITTEN);
    if (this.sample === null || UsageMeter.random() >= chance) return;
    try {
      this.sample(tag.caller + ":" + tag.op, [weight / chance, read / chance, written / chance, 1]);
    } catch {
      // At the daily limit nothing can be written, and the count of the memory goes on.
    }
  }

  // A tick can straddle midnight. Keep today's calls visible before the first tick of
  // the new day and never carry yesterday's unflushed estimates into it.
  private roll(now: number) {
    const day = Math.floor(now / 86_400_000);
    if (day <= this.day) return;
    this.day = day;
    this.clear();
  }

  peek(now = Date.now()): PendingUsage {
    this.roll(now);
    return { total: this.total, cards: this.cards, hosts: this.hosts, ops: this.ops, causes: this.causes };
  }

  /** Takes the counters, which start again from zero. */
  take(now = Date.now()): PendingUsage {
    const pending = this.peek(now);
    this.clear();
    return pending;
  }

  private clear() {
    this.total = zero();
    this.cards = new Map();
    this.hosts = new Map();
    this.ops = new Map();
    this.causes = new Map();
    this.dirty = false;
    this.interval = IDLE_USAGE_MS;
  }
}

const MOST = 3;
/** The statements that read the most, each once with all of its rows. */
function mostRead(reads: readonly number[], statements: readonly string[]): RowsLine["most"] {
  const by = new Map<string, { rowsRead: number; times: number }>();
  for (const [i, rows] of reads.entries()) {
    const sql = statements[i] ?? "";
    const sum = by.get(sql) ?? { rowsRead: 0, times: 0 };
    by.set(sql, { rowsRead: sum.rowsRead + rows, times: sum.times + 1 });
  }
  return [...by]
    .toSorted(([, a], [, b]) => b.rowsRead - a.rowsRead)
    .slice(0, MOST)
    .map(([sql, sum]) => ({ ...sum, sql: sql.replace(/\s+/g, " ").trim().slice(0, 200) }));
}

function bump(map: Map<string, Tally>, key: string, tally: Readonly<Tally>) {
  const slot = map.get(key) ?? (map.size >= MEMORY_KEYS ? map.get(OTHER) : undefined);
  if (slot !== undefined) return add(slot, tally);
  const fresh = zero();
  add(fresh, tally);
  map.set(map.size >= MEMORY_KEYS ? OTHER : key, fresh);
}

// ── The stored row ──────────────────────────────────────────────────────────

export interface AnalyticsState {
  readonly status: AnalyticsStatus;
  readonly message: string | null;
  readonly polledAt: number | null;
  readonly zones: AnalyticsStatus;
  readonly zonesMessage: string | null;
  /** The last poll of the zone analytics, which back off alone when the token may not read them. */
  readonly zonesPolledAt: number | null;
}

/**
 * Which metrics came from the Cloudflare analytics: bit `i` stands for `USAGE_QUOTAS[i]`, set when the account had a
 * total for it. A rate or a baseline compares a metric only with values of the same source, since kitshn's own count
 * covers one Durable Object and the analytics the whole account. null: a row from before the sources were kept.
 */
export type SourceMask = number | null;

export const cloudMask = (cloud: UsageTotals | null): number =>
  USAGE_QUOTAS.reduce((mask, quota, i) => (cloud?.[quota.key] === undefined ? mask : mask | (1 << i)), 0);

/** The totals of an entry, without the metrics that another source measured than the one of `mask` now. */
function sameSource(totals: UsageTotals, entry: SourceMask, mask: number): UsageTotals {
  if (entry === null) return {};
  const kept: UsageTotals = {};
  for (const [i, quota] of USAGE_QUOTAS.entries()) {
    const value = totals[quota.key];
    if (value !== undefined && ((entry >> i) & 1) === ((mask >> i) & 1)) kept[quota.key] = value;
  }
  return kept;
}

/** The one `meta` row (`USAGE_META_KEY`). Keep it small: it is written at most once a tick. */
export interface UsageState {
  readonly v: 1;
  readonly day: string;
  /** When the alarm last folded the counters in. */
  readonly flushedAt: number;
  /** Today's counters of the kitshn Durable Object. */
  readonly local: Tally;
  /** Today's busiest cards and operations (`STORED_CARDS`, `STORED_OPS`). */
  readonly cards: Readonly<Record<string, Tally>>;
  readonly ops: Readonly<Record<string, Tally>>;
  readonly causes: Readonly<Record<string, Tally>>;
  /** Today's estimate for each cause, from the requests that wrote themselves down. Its last number counts them. */
  readonly sampled: Readonly<Record<string, Tally>>;
  /** Today's rows of each kind of Durable Object of the account. null: Cloudflare did not say. */
  readonly spaces: readonly UsageSpace[] | null;
  /** What Cloudflare calls its namespaces, so a poll asks for the names only when it finds a new one. */
  readonly names: Readonly<Record<string, SpaceName>>;
  /** Today's account totals from the last poll that answered. */
  readonly cloud: UsageTotals | null;
  readonly analytics: AnalyticsState;
  /**
   * The tier that each quota already notified: today for a daily quota, and for R2 storage until it falls below that
   * tier again.
   */
  readonly tiers: Readonly<Partial<Record<UsageMetric, UsageTier>>>;
  readonly samples: readonly (readonly [number, UsageTotals, SourceMask])[];
  /** The totals of the last whole days, newest last. */
  readonly history: readonly (readonly [string, UsageTotals, SourceMask])[];
  /** The last push of each anomaly (`UsageAnomaly.id`). */
  readonly cooldowns: Readonly<Record<string, number>>;
}

/** The Worker and the class behind a namespace. */
export type SpaceName = readonly [script: string, kind: string];

export const emptyUsage = (now: number, analytics: AnalyticsStatus = "unconfigured"): UsageState => ({
  v: 1,
  day: utcDay(now),
  flushedAt: 0,
  local: zero(),
  cards: {},
  ops: {},
  causes: {},
  sampled: {},
  spaces: null,
  names: {},
  cloud: null,
  analytics: {
    status: analytics,
    message: null,
    polledAt: null,
    zones: analytics,
    zonesMessage: null,
    zonesPolledAt: null,
  },
  tiers: {},
  samples: [],
  history: [],
  cooldowns: {},
});

const isTally = (value: unknown): value is Tally =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every((n) => typeof n === "number" && Number.isFinite(n));
const isTotals = (value: unknown): value is UsageTotals =>
  isRecord(value) && Object.values(value).every((n) => typeof n === "number" && Number.isFinite(n));
const tallies = (value: unknown): Record<string, Tally> =>
  isRecord(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, Tally] => isTally(entry[1])))
    : {};
const isSpace = (value: unknown): value is UsageSpace =>
  isRecord(value) &&
  typeof value["kind"] === "string" &&
  typeof value["name"] === "string" &&
  typeof value["rowsRead"] === "number" &&
  typeof value["rowsWritten"] === "number";
const namesOf = (value: unknown): Record<string, SpaceName> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, SpaceName] =>
            Array.isArray(entry[1]) && entry[1].length === 2 && entry[1].every((n) => typeof n === "string"),
        ),
      )
    : {};
const mask = (value: unknown): SourceMask =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
const STATUSES: readonly AnalyticsStatus[] = ["ok", "unconfigured", "pending", "missing-permission", "error"];
const status = (value: unknown): AnalyticsStatus =>
  STATUSES.includes(value as AnalyticsStatus) ? (value as AnalyticsStatus) : "pending";

/** The stored row, or null for none or one that does not read (it starts again; it is only a counter). */
export function decodeUsage(raw: string | null): UsageState | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (row["v"] !== 1 || typeof row["day"] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row["day"]))
    return null;
  const analytics = (typeof row["analytics"] === "object" && row["analytics"]) || {};
  const a = analytics as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 300) : null);
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    v: 1,
    day: row["day"],
    flushedAt: time(row["flushedAt"]) ?? 0,
    local: isTally(row["local"]) ? row["local"] : zero(),
    cards: tallies(row["cards"]),
    ops: tallies(row["ops"]),
    causes: tallies(row["causes"]),
    sampled: tallies(row["sampled"]),
    spaces: Array.isArray(row["spaces"]) ? row["spaces"].filter(isSpace) : null,
    names: namesOf(row["names"]),
    cloud: isTotals(row["cloud"]) ? row["cloud"] : null,
    analytics: {
      status: status(a["status"]),
      message: text(a["message"]),
      polledAt: time(a["polledAt"]),
      zones: status(a["zones"]),
      zonesMessage: text(a["zonesMessage"]),
      zonesPolledAt: time(a["zonesPolledAt"]),
    },
    tiers: isTotals(row["tiers"]) ? (row["tiers"] as UsageState["tiers"]) : {},
    samples: Array.isArray(row["samples"])
      ? row["samples"].flatMap((s: unknown) =>
          Array.isArray(s) && typeof s[0] === "number" && isTotals(s[1])
            ? [[s[0], s[1], mask(s[2])] as const]
            : [],
        )
      : [],
    history: Array.isArray(row["history"])
      ? row["history"].flatMap((s: unknown) =>
          Array.isArray(s) && typeof s[0] === "string" && isTotals(s[1])
            ? [[s[0], s[1], mask(s[2])] as const]
            : [],
        )
      : [],
    cooldowns: isTotals(row["cooldowns"]) ? (row["cooldowns"] as Record<string, number>) : {},
  };
}

/**
 * A new UTC day: yesterday's totals join the history and every counter, daily tier and sample starts again. R2 storage
 * and the seats are levels, not daily counts, so their tiers and last account figures stay: it does not notify the same tier again
 * after midnight, also when the first poll of the day fails and only the smaller backup figure would remain.
 */
export function rollDay(state: UsageState, now: number, r2Bytes: number | null = null): UsageState {
  const day = utcDay(now);
  if (day === state.day) return state;
  const yesterday = plainTotals(totalsOf(state, null, r2Bytes));
  const measured = Object.keys(yesterday).length > 0;
  const levelsOf = <T>(of: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(of).filter(([metric]) => !quotaOf(metric as UsageMetric).daily));
  const levels = levelsOf(state.tiers);
  const held: UsageTotals = levelsOf(state.cloud ?? {});
  return {
    ...emptyUsage(now, state.analytics.status),
    analytics: state.analytics,
    flushedAt: state.flushedAt,
    names: state.names,
    cloud: Object.keys(held).length === 0 ? null : held,
    tiers: levels,
    history: [
      ...state.history,
      ...(measured ? [[state.day, yesterday, cloudMask(state.cloud)] as const] : []),
    ].slice(-HISTORY_DAYS),
    cooldowns: state.cooldowns,
  };
}

/** The quota share of the heaviest metric of a tally: how the stored top lists rank. */
const weight = (tally: Readonly<Tally>) =>
  Math.max(
    tally[0] / quotaOf("doRequests").limit,
    tally[1] / quotaOf("sqlRowsRead").limit,
    tally[2] / quotaOf("sqlRowsWritten").limit,
    tally[3] / quotaOf("workerRequests").limit,
  );

const top = (entries: Iterable<[string, Tally]>, limit: number): Record<string, Tally> =>
  Object.fromEntries(
    [...entries].sort((a, b) => weight(b[1]) - weight(a[1]) || (a[0] < b[0] ? -1 : 1)).slice(0, limit),
  );

/** Today's counters with the memory's: hostnames count for the card that holds them, or for no card. */
export function mergePending(
  state: UsageState,
  pending: PendingUsage,
  hostCards: ReadonlyMap<string, string>,
): UsageState {
  const local: Tally = [...state.local];
  add(local, pending.total);
  const cards = new Map(Object.entries(state.cards).map(([id, t]) => [id, [...t] as Tally]));
  const merge = (id: string, tally: Readonly<Tally>) => {
    const slot = cards.get(id) ?? zero();
    add(slot, tally);
    cards.set(id, slot);
  };
  for (const [id, tally] of pending.cards) if (id !== OTHER) merge(id, tally);
  for (const [host, tally] of pending.hosts) {
    const card = hostCards.get(host);
    if (card !== undefined) merge(card, tally);
  }
  const combine = (stored: Readonly<Record<string, Tally>>, counts: ReadonlyMap<string, Tally>) => {
    const merged = new Map(Object.entries(stored).map(([id, t]) => [id, [...t] as Tally]));
    for (const [id, tally] of counts) {
      const slot = merged.get(id) ?? zero();
      add(slot, tally);
      merged.set(id, slot);
    }
    return top(merged, STORED_OPS);
  };
  return {
    ...state,
    local,
    cards: top(cards, STORED_CARDS),
    ops: combine(state.ops, pending.ops),
    causes: combine(state.causes, pending.causes),
  };
}

/**
 * Today's totals: the account analytics where they answered, else what the kitshn Durable Object counted (a lower
 * bound: Active Sites and the Worker are other objects). A Durable Object metric takes the larger of the two, as the
 * analytics arrive minutes late. R2 falls back to the size that the daily backup run measured.
 *
 * The local count is a lower bound for a second reason: it lives in memory until a tick, so an eviction or hibernation of
 * the object drops what it counted since the last tick (`SAMPLE_READ`). With analytics configured, the
 * Cloudflare totals are the authority and the local count only fills in while they lag.
 */
export function totalsOf(
  state: UsageState,
  pending: PendingUsage | null,
  r2Bytes: number | null,
): UsageTotals & { readonly sources: Partial<Record<UsageMetric, "cloudflare" | "local">> } {
  const local: Tally = [...state.local];
  if (pending) add(local, pending.total);
  const cloud = state.cloud ?? {};
  const sources: Partial<Record<UsageMetric, "cloudflare" | "local">> = {};
  const totals: UsageTotals = {};
  const pick = (metric: UsageMetric, own: number | null) => {
    const remote = cloud[metric];
    if (remote !== undefined && (own === null || remote >= own)) {
      totals[metric] = remote;
      sources[metric] = "cloudflare";
    } else if (own !== null) {
      totals[metric] = own;
      sources[metric] = "local";
    }
  };
  pick("workerRequests", null);
  pick("doRequests", Math.round(local[0]));
  pick("sqlRowsRead", local[1]);
  pick("sqlRowsWritten", local[2]);
  pick("doGbSeconds", null);
  pick("r2Bytes", r2Bytes);
  pick("accessSeats", null);
  return Object.assign(totals, { sources }) as UsageTotals & { readonly sources: typeof sources };
}

const plainTotals = (totals: UsageTotals): UsageTotals =>
  Object.fromEntries(Object.entries(totals).filter(([key]) => key !== "sources")) as UsageTotals;

const rowsOf = (map: Readonly<Record<string, Tally>>, limit: number): UsageRow[] =>
  Object.entries(top(Object.entries(map), limit)).map(([id, t]) => ({
    id,
    hits: Math.round(t[0]),
    rowsRead: t[1],
    rowsWritten: t[2],
    httpRequests: t[3],
  }));

/** Adds one request that wrote itself down (`UsageMeter.sample`). */
export function addSample(stored: UsageState, now: number, cause: string, counts: Tally): UsageState {
  const state = rollDay(stored, now);
  const sum: Tally = [...(state.sampled[cause] ?? zero())];
  add(sum, counts);
  return { ...state, sampled: top(Object.entries({ ...state.sampled, [cause]: sum }), STORED_OPS) };
}

/** What each cause used: what the memory kept, or the estimate where that shows that more got lost. */
function causesOf(state: UsageState): UsageRow[] {
  const found = new Map<string, UsageRow>(
    rowsOf(state.causes, STORED_OPS).map((row) => [row.id, row] as const),
  );
  for (const [id, estimate] of Object.entries(state.sampled)) {
    if (estimate[3] < SAMPLES_SHOWN) continue;
    const known = found.get(id);
    if (
      known &&
      weight([known.hits, known.rowsRead, known.rowsWritten, 0]) >=
        weight([...estimate.slice(0, 3), 0] as Tally)
    )
      continue;
    const [hits, rowsRead, rowsWritten] = estimate.map(Math.round) as unknown as Tally;
    found.set(id, { id, hits, rowsRead, rowsWritten, httpRequests: 0, estimated: true });
  }
  const share = (row: UsageRow) => weight([row.hits, row.rowsRead, row.rowsWritten, 0]);
  return [...found.values()].sort((a, b) => share(b) - share(a) || (a.id < b.id ? -1 : 1));
}

/** The rows of the control plane at Cloudflare that no cause explains, or null while Cloudflare did not say. */
function unexplainedOf(
  state: UsageState,
  causes: readonly UsageRow[],
): { rowsRead: number; rowsWritten: number } | null {
  const own = state.spaces?.find((space) => space.kind === "kitshn");
  if (own === undefined) return null;
  const known = (key: "rowsRead" | "rowsWritten", local: number) =>
    Math.max(
      local,
      causes.reduce((sum, row) => sum + row[key], 0),
    );
  return {
    rowsRead: Math.max(0, own.rowsRead - known("rowsRead", state.local[1])),
    rowsWritten: Math.max(0, own.rowsWritten - known("rowsWritten", state.local[2])),
  };
}

/** The anomalies of the state now (pure, so a read and the tick agree). */
export function anomaliesOf(
  state: UsageState,
  totals: UsageTotals,
  cards: readonly UsageRow[],
  ops: readonly UsageRow[],
  plan: CloudflarePlan = "free",
): UsageAnomaly[] {
  const source = cloudMask(state.cloud);
  return detectAnomalies({
    plan,
    samples: state.samples.map(([at, sample, from]) => [at, sameSource(sample, from, source)] as const),
    history: state.history.map(([, day, from]) => sameSource(day, from, source)),
    totals,
    cards,
    ops,
  });
}

/** The read of `GET /api/usage`: the row and the memory, merged without a write. */
export function usageSummary(
  stored: UsageState,
  pending: PendingUsage | null,
  hostCards: ReadonlyMap<string, string>,
  now: number,
  r2Bytes: number | null,
  analyticsConfigured: boolean,
  storage: StorageParts | null = null,
  view: PlanView = { plan: "free", assumed: true },
): UsageSummary {
  const { plan } = view;
  const state = rollDay(stored, now, r2Bytes);
  const merged = pending === null ? state : mergePending(state, pending, hostCards);
  const totals = totalsOf(merged, null, r2Bytes);
  const [lastDay, last] = merged.history.at(-1) ?? [];
  const quotas: UsageQuotaView[] = quotasOf(plan).map((quota) => {
    const used = totals[quota.key];
    return {
      key: quota.key,
      label: quota.label,
      unit: quota.unit,
      limit: quota.limit,
      daily: quota.daily,
      used: used ?? null,
      percent: used === undefined ? null : Math.round((used / quota.limit) * 1000) / 10,
      // No limit of a day exists on the paid plan, so nothing warns.
      tier: used === undefined || (plan === "paid" && quota.daily) ? 0 : tierOf(used, quota.limit),
      source: totals.sources[quota.key] ?? "none",
    };
  });
  const cards = rowsOf(merged.cards, STORED_CARDS);
  const ops = rowsOf(merged.ops, STORED_OPS);
  const causes = causesOf(merged);
  const analytics = analyticsConfigured
    ? merged.analytics
    : { ...merged.analytics, status: "unconfigured" as const, zones: "unconfigured" as const };
  return {
    day: merged.day,
    now,
    ...(storage === null ? {} : { storage }),
    flushedAt: stored.flushedAt === 0 ? null : stored.flushedAt,
    analytics: {
      status: analytics.status,
      message: analytics.message,
      polledAt: analytics.polledAt,
      zones: analytics.zones,
    },
    quotas,
    plan: view,
    ...(plan === "paid" && last !== undefined && lastDay === utcDay(now - 24 * 60 * 60_000)
      ? { yesterday: last }
      : {}),
    causes: causes.slice(0, 5),
    spaces: merged.spaces,
    unexplained: unexplainedOf(merged, causes),
    anomalies: anomaliesOf(merged, plainTotals(totals), cards, ops, plan),
    cards,
    ops,
  };
}

// ── The tick ────────────────────────────────────────────────────────────────

/** One push that the tick asks for. */
export type UsageAlert =
  | {
      readonly kind: "quota";
      readonly metric: UsageMetric;
      readonly tier: Exclude<UsageTier, 0>;
      readonly used: number;
      readonly limit: number;
      readonly culprit: UsageCulprit | null;
    }
  | { readonly kind: "anomaly"; readonly anomaly: UsageAnomaly };

/**
 * Folds the memory and the latest analytics into the row at `now`, takes a rate sample and finds the pushes: each
 * quota tier at most once a UTC day, each anomaly at most once in its cooldown. Pure; the caller writes the row once.
 */
export function usageTick(input: {
  readonly state: UsageState;
  readonly pending: PendingUsage;
  readonly hostCards: ReadonlyMap<string, string>;
  readonly now: number;
  readonly r2Bytes: number | null;
  readonly analytics?: AnalyticsResult | null;
  /** The paid plan has no limit of a day, so none of them notifies. */
  readonly plan?: CloudflarePlan;
}): { readonly state: UsageState; readonly alerts: readonly UsageAlert[] } {
  const { now, r2Bytes, hostCards, plan = "free" } = input;
  let state = mergePending(rollDay(input.state, now, r2Bytes), input.pending, hostCards);
  if (input.analytics) state = applyAnalytics(state, input.analytics, now, hostCards);
  const totals = totalsOf(state, null, r2Bytes);
  const plain = plainTotals(totals);
  state = {
    ...state,
    flushedAt: now,
    samples: [...state.samples, [now, plain, cloudMask(state.cloud)] as const].slice(-STORED_SAMPLES),
  };
  const cards = rowsOf(state.cards, STORED_CARDS);
  const ops = rowsOf(state.ops, STORED_OPS);
  const alerts: UsageAlert[] = [];
  const tiers: Partial<Record<UsageMetric, UsageTier>> = { ...state.tiers };
  for (const quota of USAGE_QUOTAS) {
    const used = plain[quota.key];
    if (used === undefined || (plan === "paid" && quota.daily)) continue;
    // A level that fell below the tier it notified notifies that tier again when it climbs back.
    if (!quota.daily && tierOf(used, quota.limit) < (tiers[quota.key] ?? 0))
      tiers[quota.key] = tierOf(used, quota.limit);
    const tier = tierToNotify(tiers[quota.key] ?? 0, used, quota.limit);
    if (tier === null || tier === 0) continue;
    tiers[quota.key] = tier;
    alerts.push({
      kind: "quota",
      metric: quota.key,
      tier,
      used,
      limit: quota.limit,
      culprit: topCulprit(cards, ops, quota.key),
    });
  }
  const due = anomaliesToNotify(anomaliesOf(state, plain, cards, ops, plan), state.cooldowns, now);
  for (const anomaly of due.notify) alerts.push({ kind: "anomaly", anomaly });
  return { state: { ...state, tiers, cooldowns: due.cooldowns }, alerts };
}

// ── Cloudflare analytics ────────────────────────────────────────────────────

export interface UsageAnalyticsConfig {
  readonly accountId: string;
  readonly token: string;
  /** The zones whose HTTP requests map to cards by hostname. */
  readonly zoneIds: readonly string[];
  /** The Worker of this kitshn, whose Durable Objects are its control plane and its Sites. */
  readonly script: string;
}

export interface AnalyticsResult {
  readonly status: AnalyticsStatus;
  readonly message: string | null;
  readonly totals: UsageTotals;
  /** null: this poll skipped the zones (`zonesDue`), so their last answer stands. */
  readonly zones: AnalyticsStatus | null;
  readonly zonesMessage: string | null;
  /** Today's HTTP requests of each hostname. */
  readonly hosts: ReadonlyMap<string, number>;
  /** null: this poll did not learn them, so the last ones of today stand. */
  readonly spaces?: readonly UsageSpace[] | null;
  readonly names?: Readonly<Record<string, SpaceName>>;
}

/** Applies a poll: account totals replace today's, and each card's HTTP requests become those of its hostnames. */
export function applyAnalytics(
  state: UsageState,
  result: AnalyticsResult,
  now: number,
  hostCards: ReadonlyMap<string, string>,
): UsageState {
  const cloud = result.status === "ok" ? { ...state.cloud, ...result.totals } : state.cloud;
  let cards = state.cards;
  if (result.zones === "ok") {
    const http = new Map<string, number>();
    for (const [host, count] of result.hosts) {
      const card = hostCards.get(normalHost(host) ?? "");
      if (card !== undefined) http.set(card, (http.get(card) ?? 0) + count);
    }
    const next = new Map(Object.entries(state.cards).map(([id, t]) => [id, [t[0], t[1], t[2], 0] as Tally]));
    for (const [card, count] of http) {
      const slot = next.get(card) ?? zero();
      slot[3] = count;
      next.set(card, slot);
    }
    cards = top(next, STORED_CARDS);
  }
  return {
    ...state,
    cloud,
    cards,
    spaces: result.spaces ?? state.spaces,
    names: result.names ?? state.names,
    analytics: {
      status: result.status,
      message: result.message,
      polledAt: now,
      ...(result.zones === null
        ? {
            zones: state.analytics.zones,
            zonesMessage: state.analytics.zonesMessage,
            zonesPolledAt: state.analytics.zonesPolledAt,
          }
        : { zones: result.zones, zonesMessage: result.zonesMessage, zonesPolledAt: now }),
    },
  };
}

/** Whether the alarm polls at `now`: every tick, or rarely once the token showed that it may not read analytics. */
export function analyticsDue(state: UsageState, now: number): boolean {
  const { polledAt, status } = state.analytics;
  if (polledAt === null) return true;
  const wait = status === "missing-permission" ? ANALYTICS_DENIED_BACKOFF_MS : USAGE_TICK_MS;
  return now - polledAt >= wait;
}

/** Whether a poll at `now` asks the zone analytics too: rarely once the token showed that it may not read them. */
export function zonesDue(state: UsageState, now: number): boolean {
  const { zones, zonesPolledAt } = state.analytics;
  return (
    zones !== "missing-permission" ||
    zonesPolledAt === null ||
    now - zonesPolledAt >= ANALYTICS_DENIED_BACKOFF_MS
  );
}

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

/**
 * `r2StorageAdaptiveGroups` reports every 10 minutes, one row per bucket and storage class (Standard and
 * InfrequentAccess): 6 hours is about 36 rows of each pair.
 */
export const R2_WINDOW_MS = 6 * 60 * 60 * 1000;
export const ACCOUNT_QUERY = `query KitshnUsage($account: String!, $start: Time!, $end: Time!, $r2start: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    workers: workersInvocationsAdaptive(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end }) { sum { requests } }
    objects: durableObjectsInvocationsAdaptiveGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end }) { sum { requests } }
    periodic: durableObjectsPeriodicGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end }) { sum { activeTime } }
    r2: r2StorageAdaptiveGroups(limit: 200, filter: { datetime_geq: $r2start, datetime_lt: $end }, orderBy: [datetime_DESC]) {
      max { payloadSize metadataSize } dimensions { bucketName storageClass datetime }
    }
  } }
}`;

/** Separate, so an account whose analytics lack these fields still reads the rest. */
const ROWS_QUERY = `query KitshnUsageRows($account: String!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    periodic: durableObjectsPeriodicGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end }) { sum { rowsRead rowsWritten } }
  } }
}`;

/** Separate too: Cloudflare does not document the grouping, so it may go away. */
const SPACES_QUERY = `query KitshnUsageSpaces($account: String!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    spaces: durableObjectsPeriodicGroups(limit: 1000, filter: { datetime_geq: $start, datetime_lt: $end }) {
      sum { rowsRead rowsWritten } dimensions { namespaceId }
    }
  } }
}`;

const ZONES_QUERY = `query KitshnUsageHosts($zones: [String!]!, $start: Time!, $end: Time!) {
  viewer { zones(filter: { zoneTag_in: $zones }) {
    hosts: httpRequestsAdaptiveGroups(limit: 200, filter: { datetime_geq: $start, datetime_lt: $end }, orderBy: [count_DESC]) {
      count dimensions { clientRequestHTTPHost }
    }
  } }
}`;

type Gql =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly denied: boolean; readonly message: string };

const DENIED = /not authori[sz]ed|permission|forbidden|unauthori[sz]ed|access denied|authz/i;

async function graphql(
  fetcher: typeof fetch,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<Gql> {
  let response: Response;
  try {
    response = await fetcher(GRAPHQL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
  } catch (error) {
    return {
      ok: false,
      denied: false,
      message: `The analytics API did not answer: ${String(error).slice(0, 120)}`,
    };
  }
  if (response.status === 401 || response.status === 403)
    return { ok: false, denied: true, message: `HTTP ${response.status}` };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, denied: false, message: `HTTP ${response.status} with no JSON` };
  }
  const record = (typeof body === "object" && body) || {};
  const errors = (record as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors
      .map((e) => (typeof e === "object" && e !== null ? str((e as { message?: unknown }).message) : ""))
      .filter((m) => m !== "");
    const codes = errors.map((e) =>
      typeof e === "object" && e !== null
        ? str((e as { extensions?: { code?: unknown } }).extensions?.code)
        : "",
    );
    const text = messages.join("; ").slice(0, 200) || "The analytics query failed.";
    return { ok: false, denied: codes.includes("authz") || DENIED.test(text), message: text };
  }
  if (!response.ok) return { ok: false, denied: false, message: `HTTP ${response.status}` };
  return { ok: true, data: (record as { data?: unknown }).data };
}

const dig = (value: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>(
    (at, key) =>
      typeof at === "object" && at !== null ? (at as Record<string | number, unknown>)[key] : undefined,
    value,
  );
const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
/** Cloudflare bills a Durable Object at 128 MB while it is active; `activeTime` is in microseconds. */
export const gbSeconds = (activeMicros: number) => (activeMicros / 1_000_000) * 0.125;

/** The Worker and the class of each namespace, or null when Cloudflare did not say. */
async function spaceNames(
  { accountId, token }: UsageAnalyticsConfig,
  fetcher: typeof fetch,
): Promise<Record<string, SpaceName> | null> {
  try {
    const response = await fetcher(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/durable_objects/namespaces?per_page=1000`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!response.ok) return null;
    const list = dig(await response.json(), "result");
    if (!Array.isArray(list)) return null;
    return Object.fromEntries(
      list.map((each) => [
        str(dig(each, "id")),
        [str(dig(each, "script")), str(dig(each, "class"))] as const,
      ]),
    );
  } catch {
    return null;
  }
}

/** The most rows first. Those past `STORED_SPACES` add up in one entry. */
const STORED_SPACES = 8;
async function pollSpaces(
  config: UsageAnalyticsConfig,
  groups: Gql,
  known: Readonly<Record<string, SpaceName>>,
  fetcher: typeof fetch,
): Promise<Required<Pick<AnalyticsResult, "spaces" | "names">>> {
  const found = groups.ok ? dig(groups.data, "viewer", "accounts", 0, "spaces") : null;
  if (!Array.isArray(found)) return { spaces: null, names: known };
  const rows = found.map((group) => ({
    id: str(dig(group, "dimensions", "namespaceId")),
    rowsRead: num(dig(group, "sum", "rowsRead")),
    rowsWritten: num(dig(group, "sum", "rowsWritten")),
  }));
  let all = known;
  if (rows.some(({ id }) => known[id] === undefined)) all = (await spaceNames(config, fetcher)) ?? known;
  // Only the ones in use, so the row stays small.
  const names = Object.fromEntries(rows.flatMap(({ id }) => (all[id] ? [[id, all[id]] as const] : [])));
  const byName = new Map<string, UsageSpace>();
  for (const { id, rowsRead, rowsWritten } of rows) {
    const [script, type] = names[id] ?? ["", ""];
    const own = script === config.script;
    const kind = own && type === "Kitshn" ? "kitshn" : own && type === "SiteDO" ? "sites" : "other";
    // Without a name nobody can say that it is not the one of kitshn.
    const name = script === "" ? "" : `${script} · ${type}`;
    const before = byName.get(name);
    byName.set(name, {
      kind,
      name,
      rowsRead: (before?.rowsRead ?? 0) + rowsRead,
      rowsWritten: (before?.rowsWritten ?? 0) + rowsWritten,
    });
  }
  const share = (space: UsageSpace) => weight([0, space.rowsRead, space.rowsWritten, 0]);
  const sorted = [...byName.values()].sort((a, b) => share(b) - share(a));
  // The ones of kitshn always stay, because the rest is measured against them.
  const kept = sorted.filter((space, at) => at < STORED_SPACES || space.kind !== "other");
  const rest = sorted.filter((space) => !kept.includes(space));
  if (rest.length > 0)
    kept.push({
      kind: "rest",
      name: "",
      rowsRead: rest.reduce((sum, { rowsRead }) => sum + rowsRead, 0),
      rowsWritten: rest.reduce((sum, { rowsWritten }) => sum + rowsWritten, 0),
    });
  return { spaces: kept, names };
}

/**
 * One poll of today's account totals and the HTTP requests of each hostname: four small queries, each of which may
 * fail alone. A token without `Account Analytics: Read` (or `Zone Analytics: Read`) reports `missing-permission`.
 */
export async function pollAnalytics(
  config: UsageAnalyticsConfig,
  now: number,
  fetcher: typeof fetch = fetch,
  options: { readonly zones: boolean; readonly names?: Readonly<Record<string, SpaceName>> } = {
    zones: true,
  },
): Promise<AnalyticsResult> {
  const day = utcDay(now);
  const start = `${day}T00:00:00Z`;
  const end = new Date(now).toISOString().replace(/\.\d+Z$/, "Z");
  const r2start = new Date(now - R2_WINDOW_MS).toISOString().replace(/\.\d+Z$/, "Z");
  const [account, rows, zones, spaces] = await Promise.all([
    graphql(fetcher, config.token, ACCOUNT_QUERY, { account: config.accountId, start, end, r2start }),
    graphql(fetcher, config.token, ROWS_QUERY, { account: config.accountId, start, end }),
    config.zoneIds.length === 0 || !options.zones
      ? Promise.resolve(null)
      : graphql(fetcher, config.token, ZONES_QUERY, { zones: config.zoneIds, start, end }),
    graphql(fetcher, config.token, SPACES_QUERY, { account: config.accountId, start, end }).then((groups) =>
      pollSpaces(config, groups, options.names ?? {}, fetcher),
    ),
  ]);
  const totals: UsageTotals = {};
  let status: AnalyticsStatus = "ok";
  let message: string | null = null;
  if (account.ok) {
    const at = dig(account.data, "viewer", "accounts", 0);
    totals.workerRequests = num(dig(at, "workers", 0, "sum", "requests"));
    totals.doRequests = num(dig(at, "objects", 0, "sum", "requests"));
    totals.doGbSeconds = Math.round(gbSeconds(num(dig(at, "periodic", 0, "sum", "activeTime"))) * 10) / 10;
    // One row per bucket and storage class: the newest row of each pair is its current size, and the pairs add up.
    // Without the class, the newest row of a bucket can be its empty InfrequentAccess row.
    const sizes = new Map<string, number>();
    const r2 = dig(at, "r2");
    if (Array.isArray(r2))
      for (const group of r2) {
        const key = JSON.stringify([
          str(dig(group, "dimensions", "bucketName")),
          str(dig(group, "dimensions", "storageClass")),
        ]);
        // Newest first: the first row of each pair is its current size.
        if (!sizes.has(key))
          sizes.set(key, num(dig(group, "max", "payloadSize")) + num(dig(group, "max", "metadataSize")));
      }
    if (sizes.size > 0) totals.r2Bytes = [...sizes.values()].reduce((a, b) => a + b, 0);
  } else {
    status = account.denied ? "missing-permission" : "error";
    message = account.denied
      ? "The Cloudflare API token lacks Account Analytics: Read, so kitshn shows only what it counts itself."
      : `Cloudflare analytics failed: ${account.message}`;
  }
  if (rows.ok) {
    const at = dig(rows.data, "viewer", "accounts", 0, "periodic", 0, "sum");
    totals.sqlRowsRead = num(dig(at, "rowsRead"));
    totals.sqlRowsWritten = num(dig(at, "rowsWritten"));
  } else if (status === "ok") {
    // The account answered: only the rows are missing, so the totals still count.
    message = `SQL rows come from kitshn's own count: ${rows.message}`;
  }
  const hosts = new Map<string, number>();
  let zoneStatus: AnalyticsStatus | null = config.zoneIds.length === 0 ? "unconfigured" : null;
  let zonesMessage: string | null = null;
  if (zones !== null) {
    if (zones.ok) {
      zoneStatus = "ok";
      const list = dig(zones.data, "viewer", "zones");
      if (Array.isArray(list))
        for (const zone of list) {
          const groups = dig(zone, "hosts");
          if (!Array.isArray(groups)) continue;
          for (const group of groups) {
            const host = normalHost(str(dig(group, "dimensions", "clientRequestHTTPHost")));
            if (host !== null) hosts.set(host, (hosts.get(host) ?? 0) + num(dig(group, "count")));
          }
        }
    } else {
      zoneStatus = zones.denied ? "missing-permission" : "error";
      zonesMessage = zones.denied
        ? "The Cloudflare API token lacks Zone Analytics: Read, so cards show no HTTP requests."
        : `Zone analytics failed: ${zones.message}`;
    }
  }
  return { status, message, totals, zones: zoneStatus, zonesMessage, hosts, ...spaces };
}

// ── Pushes ──────────────────────────────────────────────────────────────────

const fmt = (value: number) => Math.round(value).toLocaleString("en-US");
const amount = (metric: UsageMetric, value: number) =>
  metric === "r2Bytes"
    ? `${(value / 1e9).toFixed(2)} GB`
    : metric === "doGbSeconds"
      ? `${fmt(value)} GB-s`
      : fmt(value);

/** The issue kind of an alert, which the owner's Ignore (`notify_mutes`) silences. */
export const alertKind = (alert: UsageAlert) => (alert.kind === "quota" ? "usage_quota" : "usage_anomaly");

/**
 * The lock-screen text of an alert: the quota, the numbers and the culprit by card title or operation name (never an
 * input, a URL or a secret). The tag of a quota names its metric, so a higher tier replaces a lower one on a device.
 */
export function alertMessage(
  alert: UsageAlert,
  titleOf: (cardId: string) => string | null,
): {
  readonly id: string;
  readonly tag: string;
  readonly title: string;
  readonly body: string;
  readonly path: string;
} {
  const who = (culprit: UsageCulprit | null) => {
    if (culprit === null) return null;
    if (culprit.kind === "op") return `the operation ${culprit.id}`;
    const title = titleOf(culprit.id);
    return title === null ? null : `the card ${title}`;
  };
  if (alert.kind === "quota") {
    const { label, daily } = quotaOf(alert.metric);
    const percent = Math.round((alert.used / alert.limit) * 1000) / 10;
    const culprit = who(alert.culprit);
    const tag = `usage:${alert.metric}`;
    return {
      id: `${tag}:${alert.tier}`,
      tag,
      title:
        alert.tier === 100 && alert.metric === "r2Bytes"
          ? `${label} passed the free ${amount(alert.metric, alert.limit)}`
          : alert.tier === 100
            ? `${label}: over the free plan's limit`
            : `${label} at ${alert.tier}% of the free plan`,
      body: `${amount(alert.metric, alert.used)} of ${amount(alert.metric, alert.limit)}${daily ? " today (UTC)" : ""}, ${percent}%.${alert.tier === 100 && daily ? ` ${FREE_PLAN_REFUSES} kitshn still ran when it sent this.` : ""}${culprit === null ? "" : ` Top: ${culprit}.`}`,
      path: "/#health",
    };
  }
  const { anomaly } = alert;
  const culprit = who(anomaly.culprit);
  const tag = `usage-anomaly:${anomaly.id}`;
  return {
    id: tag,
    tag,
    title: `${anomaly.kind === "spike" ? "Usage spike" : "Runaway usage"}: ${quotaOf(anomaly.metric).label}${culprit === null ? "" : ` from ${culprit}`}`,
    body: anomaly.reason,
    path: "/#health",
  };
}

/**
 * A quota at 90% goes with high urgency: on the free plan, kitshn stops at 100%. Past a daily limit it plainly still runs,
 * because it sends this. Full seats lock new people out. More storage only costs money.
 */
export const alertUrgency = (alert: UsageAlert): "normal" | "high" =>
  alert.kind === "quota" &&
  alert.metric !== "r2Bytes" &&
  (alert.tier === 90 || (alert.tier === 100 && !quotaOf(alert.metric).daily))
    ? "high"
    : "normal";

/** The counters without the cards that the map does not hold: a card id of an op input is the caller's word. */
export function onlyCards(pending: PendingUsage, holds: (cardId: string) => boolean): PendingUsage {
  return { ...pending, cards: new Map([...pending.cards].filter(([id]) => holds(id))) };
}
