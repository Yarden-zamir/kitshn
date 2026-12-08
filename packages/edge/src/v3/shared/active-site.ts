// The Active Site runtime contract (`/_kitshn/*` on the host of a `site` card): its config, the storage and live
// primitives that a backend implements, and the pure checks that every backend shares. No Cloudflare type appears
// here, so a machine backend (`bun:sqlite`, local disk, native WebSocket) can implement the same contract.
import {
  cardTarget,
  compileAccess,
  evaluateRule,
  kernelOps,
  type CardId,
  type Graph,
  type MemberId,
  type PauseMode,
} from "@kitshn/core";
import { Schema } from "effect";
import { SITE_KIND } from "./kinds.ts";

/** Every runtime route lives below this prefix. Static uploads may not start with it (`files.publish`). */
export const ACTIVE_PREFIX = "/_kitshn/";
/** The same prefix as a relative upload path. */
export const RESERVED_UPLOAD_PREFIX = "_kitshn/";
/** The path that the Active Site login app of Access guards (`siteLoginAccess`). */
export const LOGIN_PATH = `${ACTIVE_PREFIX}login`;

// ── Outgoing hooks ───────────────────────────────────────────────────────────

/** The path of a hook below the prefix: `/_kitshn/hook/<name>`. */
export const HOOK_ROUTE = "hook/";
export const HOOK_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_HOOKS = 32;
/** `X-Kitshn-Hop`: how many hooks a call already passed. kitshn refuses a call at `MAX_HOPS`, so hooks cannot loop. */
export const HOP_HEADER = "x-kitshn-hop";
export const MAX_HOPS = 3;
export const DEFAULT_HOOK_BODY_BYTES = 262_144;
export const MAX_HOOK_BODY_BYTES = 1_048_576;
export const DEFAULT_MAX_ATTEMPTS = 10;
export const MAX_MAX_ATTEMPTS = 50;
/** The rate limit of a hook that sets none, on a site where `everyone` holds `use`. A private site has none. */
export const DEFAULT_PUBLIC_RATE_LIMIT = { max: 30, windowSec: 60 } as const;
/** All visitors together may call one hook this many times its per-visitor limit in a window. */
export const HOOK_TOTAL_FACTOR = 10;
/** The op names that the rule checks for the grant of a hook, so a Wire with an op list can leave hooks out. */
export const HOOK_TARGET_OP = "site.hook";
export const HOOK_STORE_OP = "stores.read";
/** K-414: the Access service token of one hook target card; every name kitshn makes in Access starts with `kitshn `. */
export const hookTokenName = (cardId: string) => `kitshn hook ${cardId}`;
/** The Turnstile token: this header, or this field of a JSON object body (kitshn removes it before delivery). */
export const TURNSTILE_HEADER = "cf-turnstile-response";
export const TURNSTILE_FIELD = "_turnstile";
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const MAX_HOOK_PATH_CHARS = 1024;

const CardIdSchema = kernelOps["card.move"].input.fields.cardId;
const HookMethod = Schema.Literals(["POST", "PUT", "PATCH"]);
export type HookMethod = typeof HookMethod.Type;

/** A key of a `secret-store` card. kitshn reads the value at delivery time, so the config never holds it. */
const SecretRef = Schema.Struct({
  storeId: CardIdSchema,
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
});
export type SecretRef = typeof SecretRef.Type;

/** Why a path of a card target is not valid, or null. It stays on the card's own origin. */
export function hookPathProblem(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return "A hook path starts with one '/'.";
  if (path.length > MAX_HOOK_PATH_CHARS) return `A hook path has at most ${MAX_HOOK_PATH_CHARS} characters.`;
  if (path.includes("..") || path.includes("\\") || path.includes("#"))
    return "A hook path has no '..', '\\' or '#'.";
  if (/[\p{Cc}\s]/u.test(path)) return "A hook path has no spaces or control characters.";
  return null;
}

const HookPath = Schema.String.check(
  Schema.makeFilter((path: string) => hookPathProblem(path) ?? undefined, { expected: "a hook path" }),
);

const Count = (max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(max));

/**
 * Where a hook delivers. `card`: a kitshn card, whose address kitshn reads from the map at each delivery and which it
 * calls with its own Access service token. `external`: an https URL kept in a `secret-store` key.
 */
export const HookTargetSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("card"),
    cardId: CardIdSchema,
    path: HookPath,
    method: Schema.optionalKey(HookMethod),
  }),
  Schema.Struct({
    kind: Schema.Literal("external"),
    urlStore: SecretRef,
    method: Schema.optionalKey(HookMethod),
  }),
]);
export type HookTarget = typeof HookTargetSchema.Type;

export const HookConfigSchema = Schema.Struct({
  target: HookTargetSchema,
  /** `kitshn` (default) wraps the body with who sent it; `raw` sends the JSON body as it came. */
  envelope: Schema.optionalKey(Schema.Literals(["kitshn", "raw"])),
  /** `sync` (default) answers with the target's answer and writes nothing; `queue` stores the call and retries it. */
  delivery: Schema.optionalKey(Schema.Literals(["sync", "queue"])),
  maxAttempts: Schema.optionalKey(Count(MAX_MAX_ATTEMPTS)),
  /** Calls per visitor in a window. Missing: `DEFAULT_PUBLIC_RATE_LIMIT` when `everyone` holds `use`, else none. */
  rateLimit: Schema.optionalKey(
    Schema.Union([Schema.Literal(false), Schema.Struct({ max: Count(10_000), windowSec: Count(86_400) })]),
  ),
  maxBodyBytes: Schema.optionalKey(Count(MAX_HOOK_BODY_BYTES)),
  /** Cloudflare Turnstile: the secret key lives in a `secret-store` key. */
  turnstile: Schema.optionalKey(
    Schema.Union([Schema.Literal(false), Schema.Struct({ secretStore: SecretRef })]),
  ),
  /** The level on the site that a caller needs. Default `use`. */
  level: Schema.optionalKey(Schema.Literals(["use", "control"])),
  /**
   * The Member whose access the hook borrows: `site.configure` writes the caller here and ignores any input value.
   * Each delivery checks that this Member still uses the target card and the stores, so a revoked Wire stops the hook.
   */
  grantedBy: Schema.optionalKey(Schema.String),
});
export type HookConfig = typeof HookConfigSchema.Type;

// A key schema with a pattern would drop a bad name silently, so a filter refuses the whole record instead.
const HookNames = Schema.makeFilter(
  (hooks: Readonly<Record<string, unknown>>) =>
    Object.keys(hooks).every((name) => HOOK_NAME_PATTERN.test(name)) ||
    "A hook name is a lowercase slug (a-z, 0-9, _ and -, at most 64 characters).",
);

/** The optional `active` key of a `site` card body. A missing key, or every feature off, is a plain static site. */
export const ActiveConfigSchema = Schema.Struct({
  /** One shared JSON document at `/_kitshn/state`. */
  state: Schema.optionalKey(Schema.Boolean),
  /** Named shared keys at `/_kitshn/kv/<key>` and per-person keys at `/_kitshn/kv/me/<key>`. */
  kv: Schema.optionalKey(Schema.Boolean),
  /** The WebSocket at `/_kitshn/live`: KV changes, presence and hook deliveries. */
  live: Schema.optionalKey(Schema.Boolean),
  /** Outgoing hooks at `/_kitshn/hook/<name>`. */
  hooks: Schema.optionalKey(
    Schema.Record(Schema.String, HookConfigSchema).check(HookNames, Schema.isMaxProperties(MAX_HOOKS)),
  ),
});
export type ActiveConfig = typeof ActiveConfigSchema.Type;

export const ACTIVE_FEATURES = ["state", "kv", "live"] as const satisfies readonly (keyof ActiveConfig)[];
export type ActiveFeature = (typeof ACTIVE_FEATURES)[number];

/** Whether a config turns on any runtime feature. Only then does the site get a backend and the split login app. */
export const hasActiveFeatures = (config: ActiveConfig | null | undefined): config is ActiveConfig =>
  config != null &&
  (ACTIVE_FEATURES.some((feature) => config[feature] === true) || Object.keys(config.hooks ?? {}).length > 0);

/** The cards that the hooks of a config call. */
export const hookTargetCards = (config: ActiveConfig | null | undefined): CardId[] =>
  Object.values(config?.hooks ?? {}).flatMap((hook) =>
    hook.target.kind === "card" ? [hook.target.cardId as CardId] : [],
  );

/** The stores that a hook reads at delivery: its URL store and its Turnstile store. */
export const hookStores = (hook: HookConfig): SecretRef[] => [
  ...(hook.target.kind === "external" ? [hook.target.urlStore] : []),
  ...(hook.turnstile === undefined || hook.turnstile === false ? [] : [hook.turnstile.secretStore]),
];

/**
 * Whether the Member that configured a hook still holds full `use` on a card, for `op`. No passkey (no session proves
 * one at delivery time), and an Ask counts as no.
 */
export function grantUses(
  graph: Graph,
  grantedBy: string | undefined,
  cardId: string,
  op: string,
  now: number,
): boolean {
  if (grantedBy === undefined || graph.members.get(grantedBy as MemberId)?.kind !== "leaf") return false;
  return (
    evaluateRule(
      graph,
      {
        caller: grantedBy as MemberId,
        passkey: false,
        requirements: [{ ...cardTarget(cardId as CardId), level: "use", op }],
      },
      now,
    ).verdict === "run"
  );
}

/** Whether Access lets anyone in to a card (an `everyone` Bypass), so a hook sends it no token. */
export const isPublicCard = (graph: Graph, cardId: CardId, now: number) =>
  compileAccess(graph, cardId, now, "off").bypass;

/**
 * K-414: the private cards that get a hook token now: each card that a hook calls while the Member who configured it
 * still uses the card. None during any Pause, so Pause and Lockdown take every hook token out of Access.
 */
export function hookTokenCards(graph: Graph, now: number, pauseMode: PauseMode): CardId[] {
  if (pauseMode !== "off") return [];
  const cards = new Set<CardId>();
  for (const site of graph.cards.values()) {
    if (site.kind !== SITE_KIND) continue;
    for (const hook of Object.values(activeConfigOf(site.body)?.hooks ?? {})) {
      if (hook.target.kind !== "card") continue;
      const cardId = hook.target.cardId as CardId;
      if (cardId === site.id || !graph.cards.has(cardId) || isPublicCard(graph, cardId, now)) continue;
      if (grantUses(graph, hook.grantedBy, cardId, HOOK_TARGET_OP, now)) cards.add(cardId);
    }
  }
  return [...cards].sort();
}

/**
 * The rate-limit bucket of an anonymous visitor: an IPv4 address, or the /64 of an IPv6 address, because one holder
 * of a /64 can pick any address in it.
 */
export function ipBucket(ip: string | null): string {
  const text = (ip ?? "").trim().toLowerCase().split("%")[0] ?? "";
  if (text === "") return "unknown";
  if (!text.includes(":")) return text;
  if (text.startsWith("::ffff:") && text.includes(".")) return text.slice("::ffff:".length);
  const halves = text.split("::");
  if (halves.length > 2) return text;
  const left = halves[0] === "" || halves[0] === undefined ? [] : halves[0].split(":");
  const right = halves.length === 1 || halves[1] === "" ? [] : (halves[1] ?? "").split(":");
  const fill =
    halves.length === 2 ? Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => "0") : [];
  const groups = [...left, ...fill, ...right].slice(0, 4).map((group) => Number.parseInt(group || "0", 16));
  if (groups.length < 4 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff))
    return text;
  return `${groups.map((group) => group.toString(16)).join(":")}::/64`;
}

/** The rate limit that a hook enforces, or null for none. */
export function rateLimitOf(
  hook: HookConfig,
  everyoneUses: boolean,
): { readonly max: number; readonly windowSec: number } | null {
  if (hook.rateLimit === false) return null;
  return hook.rateLimit ?? (everyoneUses ? DEFAULT_PUBLIC_RATE_LIMIT : null);
}

/** The hop count of an incoming call: 0 with no header, or `invalid`. */
export function parseHop(header: string | null): number | "invalid" {
  if (header === null) return 0;
  const text = header.trim();
  const hop = Number(text);
  return text !== "" && Number.isSafeInteger(hop) && hop >= 0 && String(hop) === text ? hop : "invalid";
}

export const RETRY_BASE_MS = 10_000;
export const RETRY_MAX_MS = 60 * 60 * 1000;
/** The wait before the next attempt after `attempts` failed ones: 10 s, 20 s, 40 s … at most an hour. */
export const retryDelayMs = (attempts: number) =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);

/** Who sent a hook call, as the `kitshn` envelope names them. */
export interface HookActor {
  readonly principalId: string | null;
  readonly name: string | null;
  readonly kind: string;
  readonly sets: readonly string[];
}

/** The body that a hook delivers: the `kitshn` envelope, or the payload itself for `raw`. */
export function hookBody(
  envelope: HookConfig["envelope"],
  call: {
    readonly actor: HookActor;
    readonly cardId: string;
    readonly hook: string;
    readonly at: number;
    readonly payload: Json;
  },
): Json {
  if (envelope === "raw") return call.payload;
  const { actor } = call;
  return {
    actor: { principalId: actor.principalId, name: actor.name, kind: actor.kind, sets: [...actor.sets] },
    cardId: call.cardId,
    hook: call.hook,
    at: new Date(call.at).toISOString(),
    payload: call.payload,
  };
}

/** The Turnstile token of a call, and the payload without its `_turnstile` field. */
export function takeTurnstile(header: string | null, payload: Json): { token: string | null; payload: Json } {
  if (!isObject(payload)) return { token: header, payload };
  const { [TURNSTILE_FIELD]: field, ...rest } = payload;
  return { token: header ?? (typeof field === "string" ? field : null), payload: rest };
}

export type DeliveryStatus = "queued" | "retrying" | "delivered" | "failed";

/** One queued call, as `site.deliveries` lists it. It never holds a URL or a token: those are read at each attempt. */
export interface HookDelivery {
  readonly id: string;
  readonly hook: string;
  readonly status: DeliveryStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: number | null;
  readonly targetCard: string | null;
  readonly targetPlace: string | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly createdBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A new queued call. `body` is the JSON that each attempt sends. */
export interface HookEnqueue {
  readonly siteId: string;
  readonly hook: string;
  readonly body: string;
  readonly hop: number;
  readonly maxAttempts: number;
  readonly targetCard: string | null;
  readonly targetPlace: string | null;
  readonly createdBy: string | null;
}

/** Where an attempt goes, read fresh from the map each time. `headers` may hold the Access service token. */
export interface HookDispatch {
  readonly url: string;
  readonly method: HookMethod;
  readonly headers: Readonly<Record<string, string>>;
}

export type HookResolution =
  | {
      readonly ok: true;
      readonly dispatch: HookDispatch;
      readonly targetCard: string | null;
      readonly targetPlace: string | null;
      /** The Turnstile secret key, only when the caller asked for it and the hook turns Turnstile on. */
      readonly turnstileSecret: string | null;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      /** A retry cannot help (the hook or its target went, or its grant did): a queued call fails at once. */
      readonly permanent: boolean;
      /**
       * Only on a held problem (`offline`, `token-pending`): what a `queue` hook still needs to take the call, which then
       * waits without spending attempts.
       */
      readonly held?: {
        readonly targetCard: string;
        readonly targetPlace: string | null;
        readonly turnstileSecret: string | null;
      };
    };

/** The result of one attempt. `body` is the start of the answer, as text. */
export interface DeliveryOutcome {
  readonly ok: boolean;
  /** Retrying may help: a network error, a timeout, 408, 425, 429 or a 5xx. */
  readonly retryable: boolean;
  readonly status: number | null;
  readonly error: string | null;
  readonly body: string;
}

/** The `active` config of a card body, or null when it has none or it does not decode (a plain static site). */
export function activeConfigOf(body: unknown): ActiveConfig | null {
  if (typeof body !== "object" || body === null || !("active" in body)) return null;
  const decoded = Schema.decodeUnknownOption(ActiveConfigSchema)(body.active);
  return decoded._tag === "Some" ? decoded.value : null;
}

// ── Values and keys ──────────────────────────────────────────────────────────

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** The shared scope. Personal scopes use `personalScope(id)` so a Member named `"shared"` never collides. */
export const SHARED_SCOPE = "shared";
export const personalScope = (principalId: string) => `p:${principalId}`;
/** `/_kitshn/state` is this key in the shared scope. */
export const STATE_KEY = "state";
/**
 * `me` would collide with the `kv/me/<key>` routes. `state` is the document of `/_kitshn/state`, which only that route
 * (and its feature switch) reaches.
 */
const RESERVED_SHARED_KEYS: ReadonlySet<string> = new Set(["me", STATE_KEY]);

export const MAX_KEY_LENGTH = 128;
/** The largest stored value, in UTF-8 bytes of its JSON. */
export const MAX_VALUE_BYTES = 256 * 1024;
/** Maximum object nesting depth of an RFC 7396 JSON Merge Patch, preventing stack overflow on pathological input. */
export const MAX_PATCH_DEPTH = 32;

export class PatchDepthError extends Error {
  constructor() {
    super(`A merge patch may be nested at most ${MAX_PATCH_DEPTH} levels deep.`);
  }
}

/** Why a key is not valid, or null. A key has no `/`, so `kv/me/<key>` never reads as a shared key. */
export function keyProblem(key: string, scope: "shared" | "me"): string | null {
  if (key.length === 0) return "A key is not empty.";
  if (key.length > MAX_KEY_LENGTH) return `A key has at most ${MAX_KEY_LENGTH} characters.`;
  if (key.includes("/")) return "A key has no '/'.";
  if (/\p{Cc}/u.test(key)) return "A key has no control characters.";
  if (scope === "shared" && RESERVED_SHARED_KEYS.has(key)) return `The shared key "${key}" is reserved.`;
  return null;
}

/** The JSON text of a value, or a problem when it is larger than `MAX_VALUE_BYTES`. */
export function encodeValue(value: Json): { readonly json: string } | { readonly problem: string } {
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).byteLength > MAX_VALUE_BYTES)
    return { problem: `A value holds at most ${MAX_VALUE_BYTES} bytes of JSON.` };
  return { json };
}

const isObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * RFC 7396 JSON Merge Patch: an object patch changes only the keys that it names, and `null` removes a key, so two
 * writers that patch sibling keys never clobber each other. Any other patch replaces the value.
 */
export function mergePatch(target: Json | undefined, patch: Json, depth = 0): Json {
  if (depth > MAX_PATCH_DEPTH) throw new PatchDepthError();
  if (!isObject(patch)) return patch;
  // A Map, then `fromEntries`: an assignment of the key `__proto__` would change the prototype instead.
  const result = new Map<string, Json>(isObject(target) ? Object.entries(target) : []);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) result.delete(key);
    else result.set(key, mergePatch(result.get(key), value, depth + 1));
  }
  return Object.fromEntries(result);
}

// ── Entries and writes ───────────────────────────────────────────────────────

/** One stored key. `updatedBy`: the principal id of the writer, or null for an anonymous visitor. */
export interface KvEntry {
  readonly value: Json;
  readonly version: number;
  readonly updatedAt: number;
  readonly updatedBy: string | null;
}

/** How a missing key reads where an answer needs an entry: `/_kitshn/state` and the `current` of a conflict. */
export const EMPTY_ENTRY = { value: null, version: 0, updatedAt: null, updatedBy: null } as const;
export type EntryView = KvEntry | typeof EMPTY_ENTRY;
export const viewOf = (entry: KvEntry | null): EntryView => entry ?? EMPTY_ENTRY;

export type KvChange =
  | { readonly kind: "put"; readonly value: Json }
  | { readonly kind: "patch"; readonly patch: Json }
  | { readonly kind: "delete" };

/**
 * The precondition of a write (`If-Match`): any version, a key that exists (`*`), or one exact version. Version 0
 * means the key must not exist yet, so a client can create a key once.
 */
export type IfMatch = { readonly kind: "exists" } | { readonly kind: "version"; readonly version: number };

/** `If-Match: "v3"`, `v3`, `W/"v3"` or `*`. Null for no header; `invalid` for a header that names no version. */
export function parseIfMatch(header: string | null): IfMatch | null | "invalid" {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === "*") return { kind: "exists" };
  const tag = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  const bare = tag.startsWith('"') && tag.endsWith('"') && tag.length >= 2 ? tag.slice(1, -1) : tag;
  if (!bare.startsWith("v")) return "invalid";
  const digits = bare.slice(1);
  const version = Number(digits);
  if (digits === "" || !Number.isSafeInteger(version) || version < 0 || String(version) !== digits)
    return "invalid";
  return { kind: "version", version };
}

export const etagOf = (version: number) => `"v${version}"`;

/** Whether a stored entry meets the precondition. */
export function meets(entry: KvEntry | null, ifMatch: IfMatch | null): boolean {
  if (ifMatch === null) return true;
  if (ifMatch.kind === "exists") return entry !== null;
  return (entry?.version ?? 0) === ifMatch.version;
}

export type KvWriteResult =
  | { readonly ok: true; readonly entry: KvEntry | null }
  | { readonly ok: false; readonly reason: "conflict"; readonly current: EntryView }
  | { readonly ok: false; readonly reason: "too-large"; readonly message: string }
  | { readonly ok: false; readonly reason: "invalid"; readonly message: string }
  /** A delete of a key that does not exist. */
  | { readonly ok: false; readonly reason: "missing" };

export interface KvWrite {
  readonly scope: string;
  readonly key: string;
  readonly change: KvChange;
  readonly ifMatch: IfMatch | null;
  /** The principal id of the writer, or null for an anonymous visitor. */
  readonly by: string | null;
}

// ── Live ─────────────────────────────────────────────────────────────────────

/** Who holds a live socket. The router proves it before the backend sees the socket. */
export interface LiveViewer {
  /** null: an anonymous visitor, who gets shared events only. */
  readonly principalId: string | null;
  readonly name: string | null;
}

/** The events of `/_kitshn/live`. A `kv` event of a personal scope goes only to the sockets of that principal. */
export type LiveMessage =
  | {
      readonly type: "kv";
      readonly scope: string;
      readonly key: string;
      /** null with version 0 after a delete. */
      readonly value: Json;
      readonly version: number;
      readonly updatedAt: number;
      readonly updatedBy: string | null;
    }
  | {
      readonly type: "presence";
      /** One row per signed-in principal, with its number of open sockets. */
      readonly members: readonly {
        readonly principalId: string;
        readonly name: string;
        readonly sockets: number;
      }[];
      readonly anonymous: number;
    }
  | {
      /** A queued hook call changed. Every viewer gets it, without who sent it or its error text. */
      readonly type: "hook";
      readonly delivery: Pick<
        HookDelivery,
        "id" | "hook" | "status" | "attempts" | "lastStatus" | "updatedAt"
      >;
    };

/** Who receives a `kv` event of `scope`: everyone for the shared scope, else only that principal. */
export const receives = (viewer: LiveViewer, scope: string) =>
  scope === SHARED_SCOPE || (viewer.principalId !== null && personalScope(viewer.principalId) === scope);

// ── The backend ──────────────────────────────────────────────────────────────

/**
 * The storage and live primitives of one Active Site. The Cloudflare backend is a `SiteDO` per card; a machine backend
 * implements the same calls. The caller has checked access already: a backend trusts every call it gets.
 */
export interface ActiveSiteBackend {
  read(scope: string, key: string): Promise<KvEntry | null>;
  /** Applies one change atomically and sends its `kv` event to the live sockets that may see it. */
  write(write: KvWrite): Promise<KvWriteResult>;
  /** Takes a WebSocket upgrade of a proven viewer and answers 101. */
  live(request: Request, viewer: LiveViewer): Promise<Response>;
  /**
   * Counts one call against every bucket in a fixed window, in memory. False, and nothing counted, when any bucket is
   * full.
   */
  rateLimit(
    buckets: readonly { readonly key: string; readonly max: number }[],
    windowSec: number,
  ): Promise<boolean>;
  /** Stores a queued call and tries it at once; null when the queue is full. */
  enqueue(call: HookEnqueue): Promise<HookDelivery | null>;
  /** The newest queued calls first. */
  deliveries(filter: {
    readonly hook?: string;
    readonly status?: DeliveryStatus;
    readonly limit: number;
  }): Promise<readonly HookDelivery[]>;
  /**
   * Queues a delivered or failed call again with fresh attempts; null when no such call or it is still pending,
   * `full` when the queue holds its maximum.
   */
  replay(id: string): Promise<HookDelivery | null | "full">;
}
