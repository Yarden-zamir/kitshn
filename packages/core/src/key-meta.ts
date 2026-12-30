// The metadata of one key of a card (`values_meta.keys.<KEY>`, docs/v3/architecture.md section 1.4) and its expiry,
// which every reader computes from `expiresAt` when it reads: nothing writes while a key only ages. Pure, with no
// `effect`, so the map imports it through `@kitshn/core/client`; `ValuesMetaConfig` of capabilities.ts checks it.

/** What a card keeps about one key besides its value. Every field is optional, so `{}` is a key with no metadata. */
export interface KeyMeta {
  /** Missing: the `allowInPreviews` of the card. */
  readonly allowInPreviews?: boolean;
  readonly description?: string;
  /** When the key stops working, in epoch milliseconds. */
  readonly expiresAt?: number;
  /** How many days before `expiresAt` the key counts as expiring (`DEFAULT_WARN_BEFORE_DAYS`). */
  readonly warnBeforeDays?: number;
  /** The https page where a person makes a new key. */
  readonly rotateUrl?: string;
  /** An Action of the same card that makes a new key. */
  readonly rotateAction?: string;
  /** An Action of the same card that checks the key; kitshn runs it again after each production write of the key. */
  readonly testAction?: string;
}

export const DAY_MS = 86_400_000;
export const DEFAULT_WARN_BEFORE_DAYS = 14;
export const MAX_WARN_BEFORE_DAYS = 365;
export const KEY_DESCRIPTION_MAX = 240;
export const ROTATE_URL_MAX = 2048;

/**
 * The stages of a key on its way to `expiresAt`, in order: the alarm records each one that a key reaches
 * (`value_expiry_state`), so it announces each crossing once.
 */
export const EXPIRY_STAGES = ["ok", "expiring_window", "expiring_24h", "expired"] as const;
export type ExpiryStage = (typeof EXPIRY_STAGES)[number];

/** What the map shows of a key with an `expiresAt`. */
export type ExpiryStatus = "ok" | "expiring" | "expired";

export interface KeyExpiry {
  readonly expiresAt: number;
  readonly stage: ExpiryStage;
  readonly status: ExpiryStatus;
  /** Whole days until `expiresAt`, rounded up; 0 once it passed. */
  readonly daysLeft: number;
}

const warnDays = (meta: KeyMeta) => meta.warnBeforeDays ?? DEFAULT_WARN_BEFORE_DAYS;

/** The stage of a key at `now`; null for a key with no `expiresAt`. */
export function keyExpiry(meta: KeyMeta | undefined, now: number): KeyExpiry | null {
  const expiresAt = meta?.expiresAt;
  if (meta === undefined || expiresAt === undefined || !Number.isFinite(expiresAt)) return null;
  const left = expiresAt - now;
  const stage: ExpiryStage =
    left <= 0
      ? "expired"
      : left <= DAY_MS
        ? "expiring_24h"
        : left <= warnDays(meta) * DAY_MS
          ? "expiring_window"
          : "ok";
  return {
    expiresAt,
    stage,
    status: stage === "ok" ? "ok" : stage === "expired" ? "expired" : "expiring",
    daysLeft: Math.max(0, Math.ceil(left / DAY_MS)),
  };
}

/** The next time after `now` at which the stage of a key changes; null when it never changes again. */
export function nextExpiryCrossing(meta: KeyMeta | undefined, now: number): number | null {
  const expiresAt = meta?.expiresAt;
  if (meta === undefined || expiresAt === undefined || !Number.isFinite(expiresAt)) return null;
  const times = [expiresAt - warnDays(meta) * DAY_MS, expiresAt - DAY_MS, expiresAt].filter(
    (time) => time > now,
  );
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * Why `text` cannot be the `rotateUrl` of a key, or null: an absolute https URL of at most `ROTATE_URL_MAX` characters,
 * with no credentials and no control characters, so the map can link it as is.
 */
export function rotateUrlProblem(text: string): string | null {
  if (text.length > ROTATE_URL_MAX) return `A rotate URL has at most ${ROTATE_URL_MAX} characters.`;
  if (/\p{Cc}/u.test(text)) return "A rotate URL has no control characters.";
  if (!URL.canParse(text)) return "The rotate URL is no URL.";
  const url = new URL(text);
  if (url.protocol !== "https:") return "A rotate URL starts with https://.";
  if (url.username !== "" || url.password !== "") return "A rotate URL holds no credentials.";
  return null;
}

type Settings = Readonly<Record<string, unknown>>;
const isSettings = (value: unknown): value is Settings =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** `before` with the fields of `change`: `null` takes one out, and a field that `change` leaves out stays. */
const changed = (before: Settings, change: Settings): Settings =>
  Object.fromEntries(Object.entries({ ...before, ...change }).filter(([, value]) => value !== null));

/**
 * The `values_meta` that a write leaves. Whoever writes can see only some of the keys, or hold an older list. So a key
 * and a field that the write leaves out stay as they are, and only `null` takes one out. Anything of a wrong form goes
 * through, for the schema to refuse.
 */
export function writeValuesMeta(before: Settings, change: Settings): Settings {
  const { keys, ...fields } = change;
  const next = changed(before, fields);
  if (keys === undefined) return next;
  if (!isSettings(keys)) return { ...next, keys };
  const old = isSettings(before["keys"]) ? before["keys"] : {};
  const written = Object.entries(keys).map(([key, meta]) => {
    const was = Object.hasOwn(old, key) ? old[key] : undefined;
    return [key, isSettings(meta) ? changed(isSettings(was) ? was : {}, meta) : meta] as const;
  });
  return { ...next, keys: changed(old, Object.fromEntries(written)) };
}

/** The keys of a `values_meta` config, by name; an entry that is no object counts as no metadata. */
export function keyMetas(config: unknown): Readonly<Record<string, KeyMeta>> {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return {};
  const keys = (config as { readonly keys?: unknown }).keys;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) return {};
  return Object.fromEntries(
    Object.entries(keys).filter(
      (entry): entry is [string, KeyMeta] =>
        typeof entry[1] === "object" && entry[1] !== null && !Array.isArray(entry[1]),
    ),
  );
}

/**
 * What the map tile of a card shows of its keys and checks: keys that expire soon, keys that expired, and Actions that
 * start on their own (key tests among them) that are failing. A card with none of them has no entry.
 */
export interface CardAlerts {
  readonly expiring: number;
  readonly expired: number;
  readonly failing: number;
  /** The names of the Actions that `failing` counts. */
  readonly actions?: readonly string[];
}
