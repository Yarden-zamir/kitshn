// The Active Site runtime contract (`/_kitshn/*` on the host of a `site` card): its config, the storage and live
// primitives that a backend implements, and the pure checks that every backend shares. No Cloudflare type appears
// here, so a machine backend (`bun:sqlite`, local disk, native WebSocket) can implement the same contract.
import { Schema } from "effect";

/** Every runtime route lives below this prefix. Static uploads may not start with it (`files.publish`). */
export const ACTIVE_PREFIX = "/_kitshn/";
/** The same prefix as a relative upload path. */
export const RESERVED_UPLOAD_PREFIX = "_kitshn/";
/** The path that the Active Site login app of Access guards (`siteLoginAccess`). */
export const LOGIN_PATH = `${ACTIVE_PREFIX}login`;

/** The optional `active` key of a `site` card body. A missing key, or every feature off, is a plain static site. */
export const ActiveConfigSchema = Schema.Struct({
  /** One shared JSON document at `/_kitshn/state`. */
  state: Schema.optionalKey(Schema.Boolean),
  /** Named shared keys at `/_kitshn/kv/<key>` and per-person keys at `/_kitshn/kv/me/<key>`. */
  kv: Schema.optionalKey(Schema.Boolean),
  /** The WebSocket at `/_kitshn/live`: KV changes and presence. */
  live: Schema.optionalKey(Schema.Boolean),
});
export type ActiveConfig = typeof ActiveConfigSchema.Type;

export const ACTIVE_FEATURES = ["state", "kv", "live"] as const satisfies readonly (keyof ActiveConfig)[];
export type ActiveFeature = (typeof ACTIVE_FEATURES)[number];

/** Whether a config turns on any runtime feature. Only then does the site get a backend and the split login app. */
export const hasActiveFeatures = (config: ActiveConfig | null | undefined): config is ActiveConfig =>
  config != null && ACTIVE_FEATURES.some((feature) => config[feature] === true);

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
}
