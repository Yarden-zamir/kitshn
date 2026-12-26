// The `site` plugin ops of a `site` card (packages/edge/src/v3/plugins/site.ts): its Active Site config, its data and
// the log of its queued hook calls. The types come from the runtime contract as type-only imports, so the map bundle
// takes no `effect` (bundle-guard.ts); the decoders check the outer shape only, because the Worker owns the schemas.
import { approvalOf, type ActionApproval } from "../rooms/actions.ts";
import {
  EVERYONE_MEMBER_ID,
  atLeast,
  cardTarget,
  effectiveAudience,
  isFullGrant,
  signedInLevel,
  type Card,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  capabilityConfig,
  type BuiltinOutput,
  isRecord,
} from "@kitshn/core/client";
import type {
  ActiveConfig,
  EntryView,
  HookDelivery,
  Json,
  KvEntry,
  QueryResult,
  SiteImport,
  SiteRow,
  SiteSnapshot,
} from "@kitshn/core/active-site";
import { callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";

export type {
  ActiveConfig,
  EntryView,
  HookDelivery,
  Json,
  KvEntry,
  QueryResult,
  SiteImport,
  SiteRow,
  SiteSnapshot,
};
/** `site.time`: whether the app can go back in time, and its last change. */
export type SiteTimeView = BuiltinOutput<"site.time">;
/** `site.visitors`: who left something in a Site for anyone who signs in, and who is blocked. */
export type SiteVisitors = BuiltinOutput<"site.visitors">;
export type SiteChange = NonNullable<SiteTimeView["last"]>;
export type HookConfig = NonNullable<ActiveConfig["hooks"]>[string];
export type CollectionConfig = NonNullable<ActiveConfig["collections"]>[string];
export type QueryConfig = NonNullable<ActiveConfig["queries"]>[string];
export type OpButtonConfig = NonNullable<ActiveConfig["ops"]>[string];
export type InboundConfig = NonNullable<ActiveConfig["inbound"]>[string];
export type CronConfig = NonNullable<ActiveConfig["crons"]>[string];
export type UploadsConfig = NonNullable<ActiveConfig["uploads"]>;
export type NotifyConfig = NonNullable<ActiveConfig["notify"]>;

/** `STATE_KEY` of the runtime contract: `site.kv_get` and `site.kv_set` read and write the state document with it. */
export const STATE_KEY = "state";
/** `ROW_RULES` of the runtime contract; `create` takes no author rule, because a new row has no author yet. */
export const ROW_RULES = ["view", "use", "control", "author", "author | control", "none"] as const;
export const CREATE_RULES = ["view", "use", "control", "none"] as const;
/** `DEFAULT_ROW_RULES` of the runtime contract. */
export const DEFAULT_ROW_RULES = {
  read: "view",
  create: "use",
  update: "author | control",
  delete: "author | control",
} as const;
/** `HOOK_NAME_PATTERN` (and `SLUG_PATTERN`) of the runtime contract: every config entry has a slug name. */
export const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface UploadStats {
  readonly count: number;
  readonly totalBytes: number;
}

export interface RowsQuery {
  readonly collection: string;
  /** Exact matches on JSON fields of `data`. */
  readonly where?: Readonly<Record<string, string | number | boolean | null>>;
  readonly cursor?: string;
}

export interface RowsPage {
  readonly rows: readonly SiteRow[];
  readonly cursor: string | null;
  /** The authors who are blocked visitors. Missing: no visitor wrote one of the rows, or the viewer may not block. */
  readonly blocked?: readonly string[];
}

/** The `site` plugin ops that the Active Site panel calls. A refusal or an Ask throws `PluginOpRefused`. */
export interface SitesSource {
  /** `site.configure`: the whole `active` config replaces the stored one. */
  readonly configure: (cardId: CardId, active: ActiveConfig) => Promise<void>;
  /** The hooks and webhooks that rest on approvals, by `hook:<name>` and `webhook:<name>`. */
  readonly approvals: (cardId: CardId, call?: ReadCall) => Promise<ReadonlyMap<string, ActionApproval>>;
  readonly kvGet: (cardId: CardId, key: string, call?: ReadCall) => Promise<EntryView>;
  readonly kvSet: (
    cardId: CardId,
    key: string,
    value: Json,
    ifVersion?: number | string,
  ) => Promise<EntryView>;
  readonly rows: (cardId: CardId, query: RowsQuery, call?: ReadCall) => Promise<RowsPage>;
  readonly deleteRow: (
    cardId: CardId,
    collection: string,
    id: string,
    ifVersion: number | string,
  ) => Promise<void>;
  readonly sql: (cardId: CardId, sql: string, opts?: ReadCall) => Promise<QueryResult>;
  readonly uploadStats: (cardId: CardId, call?: ReadCall) => Promise<UploadStats>;
  readonly deliveries: (cardId: CardId, call?: ReadCall) => Promise<readonly HookDelivery[]>;
  readonly replay: (cardId: CardId, deliveryId: string) => Promise<HookDelivery>;
  readonly visitors: (cardId: CardId, call?: ReadCall) => Promise<SiteVisitors>;
  /** Whether the Site also closed the live connections that this visitor had open. */
  readonly blockVisitor: (cardId: CardId, visitorId: string) => Promise<boolean>;
  readonly unblockVisitor: (cardId: CardId, visitorId: string) => Promise<void>;
  readonly time: (cardId: CardId, call?: ReadCall) => Promise<SiteTimeView>;
  /** `site.go_back`: starts and answers at once. `time` shows how it goes. `to` is a time in milliseconds. */
  readonly goBack: (cardId: CardId, to: number) => Promise<void>;
  readonly undoGoBack: (cardId: CardId, change: number) => Promise<void>;
  readonly exportData: (cardId: CardId, opts?: ReadCall) => Promise<SiteSnapshot>;
  readonly importData: (cardId: CardId, snapshot: SiteImport) => Promise<{ kv: number; rows: number }>;
}

const fail = (op: string): never => {
  throw new Error(`${op} sent an answer that the map cannot read.`);
};

/** Checks the outer shape of a KV entry (`site.kv_get`, `site.kv_set`). */
export function decodeEntry(value: unknown, op = "site.kv_get"): EntryView {
  if (!isRecord(value) || typeof value.version !== "number" || !("value" in value)) return fail(op);
  return value as unknown as EntryView;
}

const isDelivery = (value: unknown): value is HookDelivery =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.hook === "string" &&
  typeof value.status === "string" &&
  typeof value.attempts === "number";

export function decodeDeliveries(value: unknown): readonly HookDelivery[] {
  if (!isRecord(value) || !Array.isArray(value.deliveries) || !value.deliveries.every(isDelivery))
    return fail("site.deliveries");
  return value.deliveries;
}

export function decodeRows(value: unknown): RowsPage {
  if (!isRecord(value) || !Array.isArray(value.rows)) return fail("site.rows_list");
  return value as unknown as RowsPage;
}

export function decodeQuery(value: unknown): QueryResult {
  if (!isRecord(value) || !Array.isArray(value.rows) || typeof value.truncated !== "boolean")
    return fail("site.sql");
  return value as unknown as QueryResult;
}

export function decodeSnapshot(value: unknown): SiteSnapshot {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.kv) || !Array.isArray(value.rows))
    return fail("site.export");
  return value as unknown as SiteSnapshot;
}

/** The part of an export file that `site.import` restores, or a problem for people. */
export function importOf(text: string): SiteImport | { readonly problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "The file is not JSON." };
  }
  if (!isRecord(value) || value.version !== 1)
    return { problem: "The file is no site export (it needs version 1)." };
  const kv = Array.isArray(value.kv) ? (value.kv as SiteImport["kv"]) : undefined;
  const rows = Array.isArray(value.rows) ? (value.rows as SiteImport["rows"]) : undefined;
  if (kv === undefined && rows === undefined) return { problem: "The file holds no kv and no rows." };
  return { version: 1, ...(kv === undefined ? {} : { kv }), ...(rows === undefined ? {} : { rows }) };
}

const call = async (name: `site.${string}`, input: unknown, opts?: ReadCall) =>
  pluginData(await callPluginOp(name, input, null, opts));

export const httpSites: SitesSource = {
  async configure(cardId, active) {
    await call("site.configure", { cardId, active });
  },
  approvals: async (cardId, opts) => {
    const data = await call("site.approvals", { cardId }, opts);
    if (!isRecord(data) || !Array.isArray(data.approvals)) return fail("site.approvals");
    return new Map(
      data.approvals.flatMap((each) => {
        const approval = isRecord(each) ? approvalOf(each.approval) : null;
        return approval && typeof each.name === "string" ? [[each.name, approval] as const] : [];
      }),
    );
  },
  kvGet: async (cardId, key, opts) => decodeEntry(await call("site.kv_get", { cardId, key }, opts)),
  kvSet: async (cardId, key, value, ifVersion) =>
    decodeEntry(
      await call("site.kv_set", {
        cardId,
        key,
        value,
        ...(ifVersion === undefined ? {} : { ifVersion }),
      }),
      "site.kv_set",
    ),
  rows: async (cardId, query, opts) => decodeRows(await call("site.rows_list", { cardId, ...query }, opts)),
  async deleteRow(cardId, collection, id, ifVersion) {
    await call("site.rows_mutate", { cardId, collection, action: "delete", id, ifVersion });
  },
  sql: async (cardId, sql, opts) => decodeQuery(await call("site.sql", { cardId, sql }, opts)),
  async uploadStats(cardId, opts) {
    const data = await call("site.uploads_stats", { cardId }, opts);
    if (!isRecord(data) || typeof data.count !== "number" || typeof data.totalBytes !== "number")
      return fail("site.uploads_stats");
    return { count: data.count, totalBytes: data.totalBytes };
  },
  deliveries: async (cardId, opts) => decodeDeliveries(await call("site.deliveries", { cardId }, opts)),
  async replay(cardId, deliveryId) {
    const data = await call("site.replay", { cardId, deliveryId });
    if (!isDelivery(data)) return fail("site.replay");
    return data;
  },
  async visitors(cardId, opts) {
    const data = await call("site.visitors", { cardId }, opts);
    if (!isRecord(data) || !Array.isArray(data.visitors) || !Array.isArray(data.blocked))
      return fail("site.visitors");
    return data as unknown as SiteVisitors;
  },
  async blockVisitor(cardId, visitorId) {
    const data = await call("site.block_visitor", { cardId, visitorId });
    if (!isRecord(data) || typeof data.connectionsClosed !== "boolean") return fail("site.block_visitor");
    return data.connectionsClosed;
  },
  async unblockVisitor(cardId, visitorId) {
    await call("site.unblock_visitor", { cardId, visitorId });
  },
  async time(cardId, opts) {
    const data = await call("site.time", { cardId }, opts);
    if (!isRecord(data) || typeof data.earliest !== "number") return fail("site.time");
    return data as unknown as SiteTimeView;
  },
  async goBack(cardId, to) {
    await call("site.go_back", { cardId, to: new Date(to).toISOString() }, { passkey: true });
  },
  async undoGoBack(cardId, change) {
    await call("site.undo_go_back", { cardId, change }, { passkey: true });
  },
  exportData: async (cardId, opts) => decodeSnapshot(await call("site.export", { cardId }, opts)),
  async importData(cardId, snapshot) {
    const data = await call("site.import", { cardId, snapshot });
    if (!isRecord(data) || typeof data.kv !== "number" || typeof data.rows !== "number")
      return fail("site.import");
    return { kv: data.kv, rows: data.rows };
  },
};

/**
 * The Active Site config of a card (its `data` capability). The Worker decodes it on `site.configure`, so the map
 * checks the outer shape only; no capability is a plain static site.
 */
export const activeOf = (card: Card): ActiveConfig => (capabilityConfig(card, "data") ?? {}) as ActiveConfig;

const count = (record: Readonly<Record<string, unknown>> | undefined) => Object.keys(record ?? {}).length;

/** `hasActiveFeatures` of the runtime contract. That module imports `effect`, so the map keeps this copy. */
export const isActive = (config: ActiveConfig): boolean =>
  config.state === true ||
  config.kv === true ||
  config.live === true ||
  config.visitorChoices === true ||
  config.uploads?.enabled === true ||
  config.notify?.enabled === true ||
  count(config.hooks) +
    count(config.collections) +
    count(config.queries) +
    count(config.ops) +
    count(config.inbound) +
    count(config.crons) >
    0;

/** The config with `key` set, or removed when `value` is undefined (`exactOptionalPropertyTypes` forbids undefined). */
export function withKey<K extends keyof ActiveConfig>(
  config: ActiveConfig,
  key: K,
  value: ActiveConfig[K] | undefined,
): ActiveConfig {
  const { [key]: _old, ...rest } = config;
  return value === undefined ? rest : { ...rest, [key]: value };
}

/** The record with `name` set to `entry`, or removed when `entry` is null; `before` renames an entry in place. */
export function withEntry<T>(
  record: Readonly<Record<string, T>> | undefined,
  name: string,
  entry: T | null,
  before: string | null = null,
): Record<string, T> | undefined {
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    if (key === before || key === name) {
      if (key === before && entry !== null) next[name] = entry;
      continue;
    }
    next[key] = value;
  }
  if (entry !== null && !Object.hasOwn(next, name)) next[name] = entry;
  return Object.keys(next).length === 0 ? undefined : next;
}

// ── Who can open the site ────────────────────────────────────────────────────

export type Exposure = "public" | "mixed" | "private";

export interface AccessSummary {
  readonly exposure: Exposure;
  /** One sentence for people. */
  readonly headline: string;
  /** The Wire that decides the headline, such as `Everyone: use`; null on a private site. */
  readonly rule: string | null;
  /** The wired Members at each full level, highest first; each Member appears once, at its highest level. */
  readonly levels: readonly { readonly level: Level; readonly who: readonly MemberId[] }[];
  /** Grants that hold only some ops or wait for an approval. */
  readonly limited: number;
}

const LEVELS: readonly Level[] = ["control", "use", "view"];

/** Who views, uses and controls a site card, from the one audience engine (`effectiveAudience`). */
export function accessSummary(graph: Graph, cardId: CardId, now: number): AccessSummary {
  const grants = effectiveAudience(graph, cardTarget(cardId), now).grants;
  const best = new Map<MemberId, Level>();
  let everyone: Level | null = null;
  let limited = 0;
  for (const grant of grants) {
    if (!isFullGrant(grant)) {
      limited += 1;
      continue;
    }
    if (grant.leafId === EVERYONE_MEMBER_ID) {
      if (everyone === null || atLeast(grant.level, everyone)) everyone = grant.level;
      continue;
    }
    const who = grant.source.who;
    const held = best.get(who);
    if (held === undefined || atLeast(grant.level, held)) best.set(who, grant.level);
  }
  const levels = LEVELS.map((level) => ({
    level,
    who: [...best].filter(([, held]) => held === level).map(([who]) => who),
  })).filter((each) => each.who.length > 0);
  const signedIn = signedInLevel(graph, cardId, now);
  if (everyone !== null && atLeast(everyone, "use"))
    return {
      exposure: "public",
      headline: "Anyone on the internet can view and interact, with no sign-in.",
      rule: `Everyone: ${everyone}`,
      levels,
      limited,
    };
  if (everyone === "view") {
    const card = graph.cards.get(cardId);
    const openCreate =
      card !== undefined &&
      Object.values(activeOf(card).collections ?? {}).some((col) => col.rules?.create === "view");
    return {
      exposure: "mixed",
      headline:
        signedIn === "use"
          ? openCreate
            ? "Anyone can view and submit to open collections. Anyone who signs in can use it."
            : "Anyone can view. Anyone who signs in can use it."
          : openCreate
            ? "Anyone can view and submit to open collections. Other changes need sign-in with use."
            : signedIn === "view"
              ? "Anyone can view and sign in. Only signed-in Members with use can interact."
              : "Anyone can view. Only signed-in Members with use can interact.",
      rule: "Everyone: view",
      levels,
      limited,
    };
  }
  if (signedIn !== null)
    return {
      exposure: "mixed",
      headline: `Anyone who signs in can ${signedIn} it.`,
      rule: `Anyone who signs in: ${signedIn}`,
      levels,
      limited,
    };
  return {
    exposure: "private",
    headline: "Private: only wired Members can open it.",
    rule: null,
    levels,
    limited,
  };
}

/** What each level lets a person do on an Active Site, in plain words. */
export const LEVEL_WORDS: Readonly<Record<Level, string>> = {
  view: "View",
  use: "Use and edit",
  control: "Control",
};
