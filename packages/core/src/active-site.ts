// The Active Site runtime contract (`/_kitshn/*` on the host of a `site` card): its config, the storage and live
// primitives that a backend implements, and the pure checks that every backend shares. No Cloudflare type appears
// here, so a machine backend (`bun:sqlite`, local disk, native WebSocket) can implement the same contract.
import {
  EVERYONE_MEMBER_ID,
  atLeast,
  cardTarget,
  compileAccess,
  effectiveAudience,
  evaluateRule,
  signedInLevel,
  isFullGrant,
  readerLogin,
  type AccessPolicy,
  type CardId,
  type Graph,
  type Level,
  type MemberId,
  type PauseMode,
} from "./client.ts";
import { hasActiveFeatures, type ACTIVE_FEATURES } from "./active-features.ts";
import { siteContactProblem } from "./signed-in.ts";
import { MAX_VISITOR_LIMIT } from "./visitor-limits.ts";
import { EVENT_OP_NAMESPACES } from "./event-ops.ts";
import { kernelOps } from "./ops.ts";
import { Schema } from "effect";
import { UPLOADS_DIR, validFallback } from "./paths.ts";
import { MAX_UPLOAD_BYTES } from "./size.ts";
import { capabilityConfig, secretReadOp, workloadDriver, type CardCapabilities } from "./card.ts";
import { capabilityWrittenBy, rulesOf as capabilityRules } from "./capability-rules.ts";

export const SiteSpaSchema = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    fallback: Schema.String.check(
      Schema.makeFilter(
        (path: string) => validFallback(path) || "Use a visible relative HTML file outside reserved routes.",
      ),
    ),
  }),
]);

/** Every runtime route lives below this prefix. No file of a release may start with it. */
export const ACTIVE_PREFIX = "/_kitshn/";
/** The path of the plain login app of a Site (`siteLogins`). */
export const LOGIN_PATH = `${ACTIVE_PREFIX}login`;
/**
 * The path of the passkey login app of a Site (`siteLogins`). That app only ever holds a passkey policy, so the
 * AUD of its token proves a passkey (K-1723); an Access token carries no MFA claim of its own.
 */
export const LOGIN_PASSKEY_PATH = `${LOGIN_PATH}/passkey`;
/** Drops the passkey cookie of a Site, then goes to the Access logout of the host (`ACCESS_LOGOUT_PATH`). */
export const LOGOUT_PATH = `${ACTIVE_PREFIX}logout`;
/** The Access logout URL of a host: it ends the Access session of the host's apps. */
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

/** Who the login apps of a Site admit; null for no such app. */
export interface SiteLogins {
  /**
   * `<host>/_kitshn/login`: the Members of a full grant above what `everyone` holds that needs no passkey, and the people
   * of such a grant that needs one, all with a plain login. Its token never proves a passkey. A Wire to `Anyone who
   * signs in` admits every person who proves an email.
   */
  readonly plain: AccessPolicy | null;
  /** `<host>/_kitshn/login/passkey`: the people of such a grant that needs a passkey, and no one else. */
  readonly passkey: AccessPolicy | null;
}

/**
 * K-415: the login apps of a Site. One without an Active Site feature gets a passkey app at most (`readerLogin`). For
 * any other:
 * - A site that everyone views (a Bypass on the host, which names no one) gets a plain app while a Member holds a full
 *   `use` or `control` grant that needs no passkey, so `/_kitshn/me` tells a writer from a reader. It also admits the
 *   passkey writers with a plain login, so `/_kitshn/login` lets them in and the Worker sends them on to the passkey path.
 * - A Wire to `Anyone who signs in` on such a site gives it a plain app that admits every login.
 * - A private site gets no plain app, because its host app already names the caller, and admits every login by such a Wire.
 * - An open site (everyone uses it) gets no app at all. Known limit: a `control` Member of an open site cannot sign in
 *   there; revisit when an open site needs `control` routes.
 * - Any other Active Site, also a private one or one in `lockdown`, gets a passkey app while a person holds a passkey
 *   grant that the host login cannot prove (on a public site only `use` and up count). It only ever holds the passkey
 *   policy: a plain policy there would let a plain login count as a passkey one.
 */
export function siteLogins(graph: Graph, cardId: CardId, access: AccessPolicy, now: number): SiteLogins {
  const card = graph.cards.get(cardId);
  if (card === undefined || workloadDriver(card) !== "site") return { plain: null, passkey: null };
  if (!hasActiveFeatures(activeConfigOf(card)))
    return { plain: null, passkey: readerLogin(graph, cardId, now) };
  const minimum: Level = access.bypass ? "use" : "view";
  const grants = effectiveAudience(graph, cardTarget(cardId), now).grants.filter(
    (grant) => isFullGrant(grant) && atLeast(grant.level, minimum),
  );
  const everyoneUses = grants.some((grant) => grant.leafId === EVERYONE_MEMBER_ID && !grant.needsPasskey);
  if (access.bypass && everyoneUses) return { plain: null, passkey: null };
  /** The allow entries of the grants that need a passkey or not; only a person proves a passkey (guardrail 1). */
  const entries = (passkey: boolean) => {
    const leaves = new Set(
      grants
        .filter((grant) => grant.needsPasskey === passkey && grant.leafId !== EVERYONE_MEMBER_ID)
        .map((grant) => grant.leafId),
    );
    return access.allow.filter(
      (entry) =>
        entry.needsPasskey === passkey &&
        leaves.has(entry.leafId) &&
        (!passkey || entry.verifier === "person"),
    );
  };
  const policy = (allow: AccessPolicy["allow"], anyLogin = false): AccessPolicy | null =>
    allow.length === 0 && !anyLogin
      ? null
      : { cardId, bypass: false, allow, ...(anyLogin ? { anyLogin: true as const } : {}) };
  const anyLogin = access.bypass && signedInLevel(graph, cardId, now) !== null;
  const plainWriters = access.bypass ? entries(false) : [];
  const passkeyWriters = entries(true);
  return {
    plain:
      plainWriters.length === 0 && !anyLogin
        ? null
        : policy(
            [...plainWriters, ...passkeyWriters.map((entry) => ({ ...entry, needsPasskey: false }))],
            anyLogin,
          ),
    passkey: policy(passkeyWriters),
  };
}

// ── Outgoing hooks ───────────────────────────────────────────────────────────

/** The path of a hook below the prefix: `/_kitshn/hook/<name>`. */
export const HOOK_ROUTE = "hook/";
export const HOOK_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_HOOKS = 32;
/** `X-Kitshn-Hop`: how many hooks a call already passed. kitshn refuses a call at `MAX_HOPS`, so hooks cannot loop. */
export const HOP_HEADER = "x-kitshn-hop";
/**
 * K-414: on a call that carries a card's hook token, the Worker names the sending Site and its body kind (`kitshn` or
 * `raw`). A visitor sets neither, so a receiver can refuse raw bodies and tell the Sites that share its token apart.
 */
export const HOOK_SITE_HEADER = "x-kitshn-site";
export const HOOK_ENVELOPE_HEADER = "x-kitshn-envelope";
/** What a hook sends: the `kitshn` envelope, or a body that the caller chose (`raw`). */
export type HookEnvelope = "kitshn" | "raw";
export const envelopeOf = (envelope: "kitshn" | "raw" | undefined): HookEnvelope =>
  envelope === "raw" ? "raw" : "kitshn";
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
/** K-414: the Access service token of one hook target card; every name kitshn makes in Access starts with `kitshn `. */
export const hookTokenName = (cardId: string) => `kitshn hook ${cardId}`;
/** The Turnstile token: this header, or this field of a JSON object body (kitshn removes it before delivery). */
export const TURNSTILE_HEADER = "cf-turnstile-response";
export const TURNSTILE_FIELD = "_turnstile";
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const MAX_HOOK_PATH_CHARS = 1024;

const CardIdSchema = kernelOps["card.move"].input.fields.cardId;
export const HookMethod = Schema.Literals(["POST", "PUT", "PATCH"]);
export type HookMethod = typeof HookMethod.Type;

/** A secret of a card. kitshn reads the value at delivery time, so the config never holds it. */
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

export const HookPath = Schema.String.check(
  Schema.makeFilter((path: string) => hookPathProblem(path) ?? undefined, { expected: "a hook path" }),
);

const Count = (max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(max));

const RateLimitSchema = Schema.Union([
  Schema.Literal(false),
  Schema.Struct({ max: Count(10_000), windowSec: Count(86_400) }),
]);
export type RateLimit = Exclude<typeof RateLimitSchema.Type, false>;

/**
 * Where a hook delivers. `card`: a kitshn card, whose address kitshn reads from the map at each delivery and which it
 * calls with its own Access service token. `external`: an https URL kept in a secret of a card.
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

export const HookConfigSchema = Schema.Struct({
  target: HookTargetSchema,
  /** `kitshn` (default) wraps the body with who sent it; `raw` sends the JSON body as it came. */
  envelope: Schema.optionalKey(Schema.Literals(["kitshn", "raw"])),
  /** `sync` (default) answers with the target's answer and writes nothing; `queue` stores the call and retries it. */
  delivery: Schema.optionalKey(Schema.Literals(["sync", "queue"])),
  maxAttempts: Schema.optionalKey(Count(MAX_MAX_ATTEMPTS)),
  /**
   * Calls per visitor in a window. Missing: `DEFAULT_PUBLIC_RATE_LIMIT` for a Member when `everyone` holds `use`, else
   * none. Whoever is no Member has `visitorLimits` then.
   */
  rateLimit: Schema.optionalKey(RateLimitSchema),
  maxBodyBytes: Schema.optionalKey(Count(MAX_HOOK_BODY_BYTES)),
  /** Cloudflare Turnstile: the secret key lives in a secret of a card. */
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
  /** The request whose approvals it rests on, for what that Member does not hold alone. kitshn writes it. */
  approval: Schema.optionalKey(Schema.String),
  /** When somebody started it alone after approvals. A call that waits since before is not sent. kitshn writes it. */
  since: Schema.optionalKey(Schema.Number),
});
export type HookConfig = typeof HookConfigSchema.Type;

// A key schema with a pattern would drop a bad name silently, so a filter refuses the whole record instead.
export const HookNames = Schema.makeFilter(
  (hooks: Readonly<Record<string, unknown>>) =>
    Object.keys(hooks).every((name) => HOOK_NAME_PATTERN.test(name)) ||
    "A hook name is a lowercase slug (a-z, 0-9, _ and -, at most 64 characters).",
);

// ── Collections, named queries and uploads ───────────────────────────────────

/** A collection or query name: a lowercase slug, like a hook name. */
export const SLUG_PATTERN = HOOK_NAME_PATTERN;
/** A JSON property name that an index, a filter or a sort names, and a query parameter name. */
export const FIELD_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
/** A row id: a client may pick one, else kitshn makes a UUID. */
export const ROW_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_COLLECTIONS = 32;
export const MAX_INDEXES = 8;
export const MAX_QUERIES = 32;
export const MAX_QUERY_SQL_CHARS = 4096;
export const MAX_QUERY_PARAMS = 32;
export const MAX_QUERY_PARAM_CHARS = 4096;
/** A named query answers at most this many rows, with `truncated: true` past it. */
export const MAX_QUERY_ROWS = 500;
export const MAX_ROWS_PER_COLLECTION = 10_000;
/** The largest stored value or row, in UTF-8 bytes of its JSON. */
export const MAX_VALUE_BYTES = 256 * 1024;
/** A request body holds at most a value and its JSON overhead; a larger one is refused before it is read. */
export const MAX_BODY_BYTES = MAX_VALUE_BYTES + 1024;
export const MAX_WHERE_FILTERS = 8;
export const MAX_LIST_LIMIT = 200;
/** A page boundary also has to fit the site.rows_list input and an ordinary URL. */
export const MAX_ROW_CURSOR_LENGTH = 200;
export const DEFAULT_LIST_LIMIT = 50;
export { MAX_UPLOAD_BYTES };
/** Maximum UTF-8 byte size for `site.export` and `site.import` snapshots. */
export const MAX_EXPORT_BYTES = 16 * 1024 * 1024;
/** The query parameter that names the caller's principal id; a query may not declare it. */
export const ME_PARAM = "me";

/**
 * Who may act on a row. `view`, `use` and `control` are levels on the site; `author` matches only the signed-in
 * principal that created the row, so an anonymous visitor never matches it.
 */
export const ROW_RULES = ["view", "use", "control", "author", "author | control", "none"] as const;
const RowRule = Schema.Literals(ROW_RULES);
export type RowRule = typeof RowRule.Type;
/** A row that does not exist yet has no author, so `create` takes a level or `none` only. */
const CreateRule = Schema.Literals(["view", "use", "control", "none"]);

export const DEFAULT_ROW_RULES = {
  read: "view",
  create: "use",
  update: "author | control",
  delete: "author | control",
} as const satisfies Record<string, RowRule>;

const Field = Schema.String.check(Schema.isPattern(FIELD_PATTERN));

const RowField = Schema.Struct({
  type: Schema.Literals(["string", "number", "boolean"]),
  optional: Schema.optionalKey(Schema.Boolean),
  nullable: Schema.optionalKey(Schema.Boolean),
});
export const RowShapeSchema = Schema.Struct({
  fields: Schema.Record(Schema.String, RowField).check(
    Schema.isMaxProperties(64),
    Schema.makeFilter(
      (fields) =>
        Object.keys(fields).every((key) => FIELD_PATTERN.test(key)) || "Use a valid row field name.",
    ),
  ),
  allowExtra: Schema.optionalKey(Schema.Boolean),
});
export type RowShape = typeof RowShapeSchema.Type;

/** Validate the complete row. Error text names only configured fields, never values or unexpected keys. */
export function rowShapeProblem(shape: RowShape, data: JsonObject): string | null {
  for (const [key, field] of Object.entries(shape.fields)) {
    if (!Object.hasOwn(data, key)) {
      if (field.optional) continue;
      return `data.${key} is required.`;
    }
    const value = data[key];
    if (value === null && field.nullable) continue;
    if (typeof value !== field.type || (typeof value === "number" && !Number.isFinite(value)))
      return `data.${key} must be a ${field.type}${field.nullable ? " or null" : ""}.`;
  }
  if (!shape.allowExtra && Object.keys(data).some((key) => !Object.hasOwn(shape.fields, key)))
    return "data contains an undeclared field.";
  return null;
}

export const MAX_COMPOUND_INDEXES = 4;
const CompoundIndexSchema = Schema.Struct({
  where: Schema.Array(Field).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(3),
    Schema.makeFilter((fields) => new Set(fields).size === fields.length || "Use distinct filter fields."),
  ),
  sort: Schema.Literals(["createdAt", "updatedAt"]),
});
export type SiteIndex = typeof CompoundIndexSchema.Type & { collection: string };
export const CollectionConfigSchema = Schema.Struct({
  shape: Schema.optionalKey(RowShapeSchema),
  rules: Schema.optionalKey(
    Schema.Struct({
      read: Schema.optionalKey(RowRule),
      create: Schema.optionalKey(CreateRule),
      update: Schema.optionalKey(RowRule),
      delete: Schema.optionalKey(RowRule),
    }),
  ),
  /** Equality fields followed by the time and row id in the page order. */
  compoundIndexes: Schema.optionalKey(
    Schema.Array(CompoundIndexSchema).check(Schema.isMaxLength(MAX_COMPOUND_INDEXES)),
  ),
  /** JSON fields that get a SQLite expression index, for `where` filters and `data.<field>` sorts. */
  indexes: Schema.optionalKey(Schema.Array(Field).check(Schema.isMaxLength(MAX_INDEXES))),
  /** Only direct POSTs to this collection count. No rate limit applies by default. */
  createRateLimit: Schema.optionalKey(RateLimitSchema),
  maxCreateBodyBytes: Schema.optionalKey(Count(MAX_VALUE_BYTES)),
});
export type CollectionConfig = typeof CollectionConfigSchema.Type;

/** The rules of a collection with their defaults filled in. */
export const rulesOf = (collection: CollectionConfig) => ({ ...DEFAULT_ROW_RULES, ...collection.rules });

/** The words that would let a query write, change the schema or leave the site's own tables. */
const FORBIDDEN_WORDS: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "DROP",
  "ALTER",
  "CREATE",
  "PRAGMA",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "REINDEX",
  "TRIGGER",
  "SAVEPOINT",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "RELEASE",
  "ANALYZE",
]);
/**
 * Text that no query may hold anywhere, even in a string (SQLite reads `FROM 'name'` as a table): the delivery
 * queue, submission outbox, quota totals, cron state, SQLite schema, pragma functions and Cloudflare tables.
 */
const FORBIDDEN_TEXT = [
  "hook_deliveries",
  "site_outbox",
  "site_usage",
  "site_import_epoch",
  "site_shapes",
  "site_receipts",
  "site_receipt_state",
  "cron_state",
  "sqlite_",
  "pragma",
  "_cf_",
];

/**
 * The SQL without its quoted string literals or quoted identifiers (`'...'`, `"..."`, `` `...` ``, `[...]`), so
 * quotes inside identifiers cannot hide keywords after them and words inside strings never count as keywords.
 */
function withoutStrings(sql: string): string | null {
  let out = "";
  let quote: "'" | '"' | "`" | "[" | null = null;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]!;
    if (quote !== null) {
      if (quote === "[") {
        if (char === "]") {
          quote = null;
          out += " ";
        }
        continue;
      }
      if (char === quote) {
        if (sql[i + 1] === quote) i++;
        else {
          quote = null;
          out += " ";
        }
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      quote = char;
      out += " ";
      continue;
    }
    out += char;
  }
  return quote !== null ? null : out;
}

const WORD = /[A-Za-z0-9_$]+/g;

/**
 * Why `sql` is not one read-only statement over `rows`, `kv` and `uploads`, or null. Deliberately strict: no `;` but
 * one at the end, no comments, and no write or admin word outside a string. `SiteDO` runs a query in a transaction
 * that it always rolls back too, so this check is not the only guard.
 */
export function sqlProblem(sql: string): string | null {
  if (sql.length > MAX_QUERY_SQL_CHARS) return `A query has at most ${MAX_QUERY_SQL_CHARS} characters.`;
  let text = sql.trim();
  if (text.endsWith(";")) text = text.slice(0, -1).trimEnd();
  if (text === "") return "A query is not empty.";
  if (text.includes(";")) return "A query is one statement: no ';'.";
  if (text.includes("--") || text.includes("/*")) return "A query has no comments.";
  const lower = text.toLowerCase();
  const table = FORBIDDEN_TEXT.find((each) => lower.includes(each));
  if (table !== undefined) return `A query reads only rows, kv and uploads: it may not name ${table}.`;
  const code = withoutStrings(text);
  if (code === null) return "A query has an unclosed string.";
  const words = code.match(WORD) ?? [];
  const first = words[0]?.toUpperCase();
  if (first !== "SELECT" && first !== "WITH") return "A query starts with SELECT or WITH.";
  const word = words.find((each) => FORBIDDEN_WORDS.has(each.toUpperCase()));
  if (word !== undefined) return `A query only reads: it may not use ${word.toUpperCase()}.`;
  return null;
}

/**
 * A checked query with each `:name` turned into `?`, and the names in binding order. Null names: a problem. Other
 * parameter forms (`?`, `?1`, `@name`, `$name`) are refused, so every value binds by a name kitshn checked.
 */
export function compileQuery(
  sql: string,
): { readonly text: string; readonly names: readonly string[] } | { readonly problem: string } {
  const problem = sqlProblem(sql);
  if (problem !== null) return { problem };
  let source = sql.trim();
  if (source.endsWith(";")) source = source.slice(0, -1).trimEnd();
  let text = "";
  const names: string[] = [];
  let quote: "'" | '"' | "`" | "[" | null = null;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quote !== null) {
      text += char;
      if (quote === "[") {
        if (char === "]") quote = null;
      } else if (char === quote && source[i + 1] === quote) {
        // A doubled quote stays inside the string or identifier.
        text += source[++i];
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      quote = char;
      text += char;
      continue;
    }
    if (char === "?" || char === "@" || char === "$")
      return { problem: `A query names its parameters as :name, not with ${char}.` };
    if (char === ":") {
      const name = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}/.exec(source.slice(i + 1))?.[0];
      if (name === undefined) return { problem: "A ':' starts a parameter name." };
      names.push(name);
      text += "?";
      i += name.length;
      continue;
    }
    text += char;
  }
  return { text, names };
}

/** Why a query config is not valid, or null: its SQL, and every `:name` it uses is `:me` or a declared parameter. */
export function queryProblem(query: {
  readonly sql: string;
  readonly params?: readonly string[];
}): string | null {
  const compiled = compileQuery(query.sql);
  if ("problem" in compiled) return compiled.problem;
  const declared = new Set([...(query.params ?? []), ME_PARAM]);
  const unknown = compiled.names.find((name) => !declared.has(name));
  return unknown === undefined ? null : `The query uses :${unknown}, which it does not declare in params.`;
}

const ParamName = Schema.String.check(
  Schema.isPattern(FIELD_PATTERN),
  Schema.makeFilter((name: string) => name !== ME_PARAM || `:${ME_PARAM} is the caller; do not declare it.`),
);

export const QueryConfigSchema = Schema.Struct({
  /** The level on the site that a caller needs. Default `view`. */
  level: Schema.optionalKey(Schema.Literals(["view", "use", "control"])),
  sql: Schema.String,
  params: Schema.optionalKey(Schema.Array(ParamName).check(Schema.isMaxLength(MAX_QUERY_PARAMS))),
}).check(Schema.makeFilter((query) => queryProblem(query) ?? undefined, { expected: "a read-only query" }));
export type QueryConfig = typeof QueryConfigSchema.Type;

/** A named query has its own audience, independent of collection rules. */
export const queryLevel = (query: QueryConfig) => query.level ?? "view";

/**
 * `maxBytes` accepts 100 MiB, the bound of older versions, so a config saved then still decodes. The runtime never goes
 * past `MAX_UPLOAD_BYTES`.
 */
export const UploadsConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  /** `MAX_UPLOAD_BYTES` when missing, about what Cloudflare takes in one request. */
  maxBytes: Schema.optionalKey(Count(100 * 1024 ** 2)),
  /** All uploads of this site together. No limit when missing. */
  maxTotalBytes: Schema.optionalKey(Count(Number.MAX_SAFE_INTEGER)),
  read: Schema.optionalKey(Schema.Literals(["view", "use", "control"])),
  create: Schema.optionalKey(Schema.Literals(["use", "control"])),
  delete: Schema.optionalKey(Schema.Literals(["author", "author | control", "control"])),
  /** Photos and videos of visitors keep the place where they were taken. Else kitshn removes it (`photo-place.ts`). */
  keepLocation: Schema.optionalKey(Schema.Boolean),
});
export type UploadsConfig = typeof UploadsConfigSchema.Type;

/** The bytes that one upload and all uploads together may hold. */
export const uploadLimitsOf = (uploads: UploadsConfig) => ({
  file: Math.min(uploads.maxBytes ?? MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES),
  total: uploads.maxTotalBytes ?? Infinity,
});

const SlugNames = (noun: string) =>
  Schema.makeFilter(
    (record: Readonly<Record<string, unknown>>) =>
      Object.keys(record).every((name) => SLUG_PATTERN.test(name)) ||
      `A ${noun} name is a lowercase slug (a-z, 0-9, _ and -, at most 64 characters).`,
  );

/** Who acts on a row or an upload: their level on the site (null: none) and their principal (null: anonymous). */
export interface RuleCaller {
  readonly level: Level | null;
  readonly principalId: string | null;
}

/** Whether `rule` lets the caller act on a row that `createdBy` made (`undefined`: a row not made yet). */
export function ruleAllows(rule: RowRule, caller: RuleCaller, createdBy: string | null | undefined): boolean {
  if (caller.level === null || rule === "none") return false;
  const author = caller.principalId !== null && createdBy != null && createdBy === caller.principalId;
  switch (rule) {
    case "author":
      return author;
    case "author | control":
      return author || atLeast(caller.level, "control");
    default:
      return atLeast(caller.level, rule);
  }
}

/** Which rows a list may show under a read rule: all of them, only the caller's own, or none. */
export function readScope(rule: RowRule, caller: RuleCaller): "all" | "own" | "none" {
  if (caller.level === null || rule === "none") return "none";
  if (rule === "author" || (rule === "author | control" && !atLeast(caller.level, "control")))
    return caller.principalId === null ? "none" : "own";
  return rule === "author | control" || atLeast(caller.level, rule) ? "all" : "none";
}

// ── Op buttons, inbound webhooks, notifications and crons ──────────────────

/** `/_kitshn/op/<name>`, `/_kitshn/in/<name>`, `/_kitshn/ask/<askId>` and `/_kitshn/notify`. */
export const OP_ROUTE = "op/";
export const INBOUND_ROUTE = "in/";
export const ASK_ROUTE = "ask/";
export const NOTIFY_PATH = "notify";
export const SDK_PATH = "sdk.js";
/** Expose the navigation's own release even if a deploy wins before the first SDK fetch. */
export function releaseHeaders(headers: Headers, revision: string) {
  headers.set("x-kitshn-release", revision);
  if (/^[a-zA-Z0-9_-]+$/.test(revision)) headers.append("server-timing", `kitshn;desc="${revision}"`);
}
export const MAX_OP_BUTTONS = 32;
export const MAX_INBOUND = 16;
export const MAX_CRONS = 16;
export const MAX_NOTIFY_RECIPIENTS = 20;
export const MAX_FIXED_INPUT_BYTES = 16 * 1024;
export const MAX_OP_INPUT_KEYS = 32;
export const NOTIFY_TITLE_MAX = 120;
export const NOTIFY_BODY_MAX = 300;
/** The rate limit of `/_kitshn/notify` with no `rateLimit` of its own, on a site where `everyone` holds `use`. */
export const DEFAULT_NOTIFY_RATE_LIMIT = { max: 10, windowSec: 60 } as const;
/** An inbound webhook sends its secret in `Authorization: Bearer <token>` or in this header. */
export const INBOUND_SECRET_HEADER = "x-kitshn-secret";
/** An op name: a namespace and a name, such as `site.kv_set` or `compose.restart`. */
export const OP_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}(\.[a-z0-9_-]{1,64}){1,3}$/;
/** The input key of every op button: the button always targets its own card, so neither side may set it. */
export const OP_TARGET_KEY = "cardId";

const JsonValue = Schema.Json;

const FORBIDDEN_BUTTON_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/**
 * Ops that an Active Site button (`/_kitshn/op/<name>`) may never call: they grant or rewrite access, edit the map
 * topology, read secrets, or export/replace site data. Refusing them prevents a site page from abusing a visitor's
 * broader holdings (`wire.set`, `site.configure` relay, etc.). The ops that write a capability whose rules refuse site
 * buttons (`allowInSiteButton`: the values of a card, its Actions, its proxy) are refused too.
 */
const FORBIDDEN_BUTTON_PREFIXES = [
  "wire.",
  "member.",
  "room.",
  "card.",
  "ask.",
  "pause.",
  "change.",
  "machine.",
  "backup.",
  "device.",
  "copies.",
  // The env of an app names the cards that hold its secrets.
  "stores.",
  // A page must never read or overwrite a visitor's clipboard.
  "clipboard.",
  // Nor open something on the page of kitshn that somebody uses.
  "screen.",
] as const;
const FORBIDDEN_BUTTON_OPS: ReadonlySet<string> = new Set([
  // A page must never decide who else opens it, nor learn who is blocked.
  "site.visitors",
  "site.block_visitor",
  "site.unblock_visitor",
  // A page must never write a visitor's file into the R2 queue of a machine.
  "files.drop_offline",
]);

/** Why `op` may not be wired to an Active Site op button, or null. */
export function opButtonOpProblem(op: string): string | null {
  const capability = capabilityWrittenBy(op);
  if (
    FORBIDDEN_BUTTON_OPS.has(op) ||
    FORBIDDEN_BUTTON_PREFIXES.some((prefix) => op.startsWith(prefix)) ||
    // A subscription and its deliveries run under the subscriber's own Wires, which a page must never borrow.
    EVENT_OP_NAMESPACES.has(op.split(".")[0]!) ||
    (capability !== null && !capabilityRules(capability).allowInSiteButton)
  )
    return `An op button may not run ${op}.`;
  return null;
}

/** The same for the op of an event, which runs as its subscriber. That can open something in front of them. */
export const opHandlerProblem = (op: string): string | null =>
  op.startsWith("screen.") ? null : opButtonOpProblem(op);

/** Why an op button config is not valid, or null: the browser may never set `cardId` or a fixed key. */
export function opButtonProblem(button: {
  readonly op?: string;
  readonly fixedInput?: Readonly<Record<string, unknown>>;
  readonly allowInputKeys?: readonly string[];
}): string | null {
  if (button.op !== undefined) {
    const opProblem = opButtonOpProblem(button.op);
    if (opProblem !== null) return opProblem;
  }
  const fixed = Object.keys(button.fixedInput ?? {});
  const allowed = button.allowInputKeys ?? [];
  if (fixed.includes(OP_TARGET_KEY) || allowed.includes(OP_TARGET_KEY))
    return `An op button always targets its cardId; neither fixedInput nor allowInputKeys may name ${OP_TARGET_KEY}.`;
  const badKey = [...fixed, ...allowed].find((key) => FORBIDDEN_BUTTON_KEYS.has(key));
  if (badKey !== undefined) return `An op button key may not be ${badKey}.`;
  const overlap = allowed.find((key) => fixed.includes(key));
  if (overlap !== undefined) return `The key ${overlap} is fixed, so the browser may not set it.`;
  if (new TextEncoder().encode(JSON.stringify(button.fixedInput ?? {})).byteLength > MAX_FIXED_INPUT_BYTES)
    return `fixedInput holds at most ${MAX_FIXED_INPUT_BYTES} bytes of JSON.`;
  return null;
}

export const OpButtonConfigSchema = Schema.Struct({
  /** The card that the op acts on. Every requirement of the call must target it (`siteButtonRefusal`). */
  cardId: CardIdSchema,
  op: Schema.String.check(Schema.isPattern(OP_NAME_PATTERN)),
  /** Input that the browser can never change. */
  fixedInput: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isPattern(FIELD_PATTERN)), JsonValue),
  ),
  /** The only input keys that the browser may send; any other key it sends is dropped. */
  allowInputKeys: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(FIELD_PATTERN))).check(
      Schema.isMaxLength(MAX_OP_INPUT_KEYS),
    ),
  ),
  /** The level on the site that a caller needs before the op runs under their own Wires. Default `use`. */
  level: Schema.optionalKey(Schema.Literals(["use", "control"])),
  /** The Member who configured the button: `site.configure` writes the caller here and ignores any input value. */
  grantedBy: Schema.optionalKey(Schema.String),
  /** As for a hook. */
  approval: Schema.optionalKey(Schema.String),
}).check(Schema.makeFilter((button) => opButtonProblem(button) ?? undefined, { expected: "an op button" }));
export type OpButtonConfig = typeof OpButtonConfigSchema.Type;

/**
 * The input of an op button call: the caller's allowed keys, then the fixed input, then the target card, so neither
 * the fixed input nor the card can be changed by the browser.
 */
export function opButtonInput(button: OpButtonConfig, given: JsonObject): JsonObject {
  const allowed = new Set(button.allowInputKeys ?? []);
  // A Map, then `fromEntries`, so a key `__proto__` stays a plain key.
  const input = new Map<string, Json>();
  for (const [key, value] of Object.entries(given)) if (allowed.has(key)) input.set(key, value);
  for (const [key, value] of Object.entries(button.fixedInput ?? {})) input.set(key, value);
  input.set(OP_TARGET_KEY, button.cardId);
  return Object.fromEntries(input);
}

export const InboundAuthSchema = Schema.Union([
  /** A kitshn login (a person, a token leaf or a machine) that holds `use` on the site. */
  Schema.Literal("wire"),
  /** A shared secret of a card, which the caller sends as a bearer token. */
  Schema.Struct({ secretStore: SecretRef }),
]);

export const InboundTargetSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("collection"),
    collection: Schema.String.check(Schema.isPattern(SLUG_PATTERN)),
  }),
  Schema.Struct({
    kind: Schema.Literal("kv"),
    key: Schema.String.check(Schema.makeFilter((key: string) => keyProblem(key, "shared") ?? undefined)),
    /** `put` (default) stores the body; `patch` merges it (RFC 7396). */
    mode: Schema.optionalKey(Schema.Literals(["put", "patch"])),
  }),
]);

export const InboundConfigSchema = Schema.Struct({
  auth: InboundAuthSchema,
  target: InboundTargetSchema,
  maxBodyBytes: Schema.optionalKey(Count(MAX_HOOK_BODY_BYTES)),
  /** Calls per sender in a window; none when missing. */
  rateLimit: Schema.optionalKey(RateLimitSchema),
  /** The Member whose access to the secret store the webhook borrows (`site.configure` writes it). */
  grantedBy: Schema.optionalKey(Schema.String),
  /** As for a hook. */
  approval: Schema.optionalKey(Schema.String),
});
export type InboundConfig = typeof InboundConfigSchema.Type;

/** The secret store of an inbound webhook, or null for `wire` auth. */
export const inboundStore = (inbound: InboundConfig): SecretRef | null =>
  inbound.auth === "wire" ? null : inbound.auth.secretStore;

export const NotifyConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  /** The only Members that a notification reaches; a caller never names them. */
  recipients: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).check(
    Schema.isMaxLength(MAX_NOTIFY_RECIPIENTS),
  ),
  level: Schema.optionalKey(Schema.Literals(["use", "control"])),
  /** Missing: `DEFAULT_NOTIFY_RATE_LIMIT` when `everyone` holds `use`, else none. */
  rateLimit: Schema.optionalKey(RateLimitSchema),
});
export type NotifyConfig = typeof NotifyConfigSchema.Type;

/** Why a notify `path` is not valid, or null: a path of the site itself. */
export function notifyPathProblem(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return "path starts with one '/'.";
  if (path.length > MAX_HOOK_PATH_CHARS) return `path has at most ${MAX_HOOK_PATH_CHARS} characters.`;
  if (path.includes("\\") || /[\p{Cc}\s]/u.test(path))
    return "path has no '\\', spaces or control characters.";
  return null;
}

/** Why a notify body is not valid, or the message. Any key besides title, body and path is refused. */
export function notifyMessage(
  value: Json,
): { readonly title: string; readonly body: string; readonly path: string } | { readonly problem: string } {
  if (!isJsonObject(value)) return { problem: 'The body is {"title", "body"?, "path"?}.' };
  const extra = Object.keys(value).find((key) => key !== "title" && key !== "body" && key !== "path");
  if (extra !== undefined) return { problem: `A notification takes no ${extra}.` };
  const { title, body = "", path = "/" } = value;
  if (typeof title !== "string" || title.trim() === "" || title.length > NOTIFY_TITLE_MAX)
    return { problem: `title is text of 1 to ${NOTIFY_TITLE_MAX} characters.` };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(title))
    return { problem: "title has no control or invisible formatting characters." };
  if (typeof body !== "string" || body.length > NOTIFY_BODY_MAX)
    return { problem: `body is text of at most ${NOTIFY_BODY_MAX} characters.` };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(body.replaceAll("\n", "")))
    return { problem: "body has no control or invisible formatting characters." };
  if (typeof path !== "string") return { problem: "path is a path of this site." };
  const problem = notifyPathProblem(path);
  return problem === null ? { title, body, path } : { problem };
}

/** What the kernel answers for an op button call. A refusal keeps the code and message of the op. */
export interface ButtonProgress {
  status:
    | "saved"
    | "checking"
    | "pending"
    | "approved"
    | "denied"
    | "expired"
    | "started"
    | "completed"
    | "failed"
    | "unknown";
  askId?: string;
  approved?: boolean;
  url?: string;
}
export type SiteOpAnswer =
  | { readonly status: "progress"; readonly progress: ButtonProgress }
  | { readonly status: "ok"; readonly data: unknown }
  /** `url` is the Approval page on the kitshn admin host. */
  | { readonly status: "ask"; readonly askId: string; readonly url: string }
  | {
      readonly status: "error";
      readonly httpStatus: number;
      readonly code: string;
      readonly message: string;
    };

/** Whether two secrets are equal, in time that does not depend on where they differ: it compares their SHA-256. */
export async function secretsEqual(given: string, expected: string): Promise<boolean> {
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a[index]! ^ b[index]!;
  return diff === 0 && expected !== "";
}

// ── Crons ────────────────────────────────────────────────────────────────────

/** One parsed 5-field UTC cron: the allowed values of each field, and whether the day fields were `*`. */
export interface CronSpec {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0 is Sunday; a 7 in the expression reads as 0. */
  readonly weekdays: ReadonlySet<number>;
  readonly anyDay: boolean;
  readonly anyWeekday: boolean;
}

const CRON_FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

const cronNumber = (text: string): number | null => (/^\d{1,2}$/.test(text) ? Number(text) : null);

/** The values of one field: `*`, a step of `*`, `a`, `a-b`, `a-b` with a step, and comma lists of them. */
function cronField(text: string, field: (typeof CRON_FIELDS)[number]): Set<number> | string {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", stepText, ...more] = part.split("/");
    if (more.length > 0) return `The ${field.name} field "${part}" has more than one '/'.`;
    const step = stepText === undefined ? 1 : cronNumber(stepText);
    if (step === null || step < 1) return `The ${field.name} field "${part}" has no valid step.`;
    let from: number | null;
    let to: number | null;
    if (range === "*") [from, to] = [field.min, field.max];
    else if (range.includes("-")) {
      const [a = "", b = "", ...rest] = range.split("-");
      if (rest.length > 0) return `The ${field.name} field "${part}" is not a range a-b.`;
      [from, to] = [cronNumber(a), cronNumber(b)];
    } else {
      // `a/n` reads differently across cron versions, so a step needs `*` or a range.
      if (stepText !== undefined) return `The ${field.name} field "${part}" steps from * or a range only.`;
      from = to = cronNumber(range);
    }
    if (from === null || to === null) return `The ${field.name} field "${part}" is not a number.`;
    if (from < field.min || to > field.max || from > to)
      return `The ${field.name} field "${part}" is outside ${field.min}-${field.max}.`;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

/** A parsed cron, or why the expression is not a standard 5-field cron. */
export function parseCron(expression: string): CronSpec | { readonly problem: string } {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5 || expression.length > 128)
    return { problem: "A schedule has 5 fields: minute hour day-of-month month day-of-week (UTC)." };
  const sets: Set<number>[] = [];
  for (const [index, field] of CRON_FIELDS.entries()) {
    const values = cronField(parts[index]!, field);
    if (typeof values === "string") return { problem: values };
    sets.push(values);
  }
  const [minutes, hours, days, months, rawWeekdays] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  const weekdays = new Set([...rawWeekdays].map((day) => day % 7));
  // Vixie cron: a day field with `*` or `*/n` matches every day, and two restricted day fields match either.
  const isWildcard = (field: string) =>
    field.split(",").some((part) => part === "*" || part.startsWith("*/"));
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    anyDay: isWildcard(parts[2]!),
    anyWeekday: isWildcard(parts[4]!),
  };
}

const DAY_MS = 86_400_000;
/** A schedule that matches nothing within this many days (`0 0 30 2 *`) never runs. Covers leap years. */
const CRON_HORIZON_DAYS = 366 * 8;

function dayMatches(spec: CronSpec, date: Date): boolean {
  const day = spec.days.has(date.getUTCDate());
  const weekday = spec.weekdays.has(date.getUTCDay());
  if (spec.anyDay && spec.anyWeekday) return true;
  if (spec.anyDay) return weekday;
  if (spec.anyWeekday) return day;
  return day || weekday;
}

/** The first minute strictly after `afterMs` that the schedule matches, in ms UTC, or null when none comes. */
export function nextCronTime(schedule: string | CronSpec, afterMs: number): number | null {
  const spec = typeof schedule === "string" ? parseCron(schedule) : schedule;
  if ("problem" in spec) return null;
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const firstDay = Math.floor(start / DAY_MS) * DAY_MS;
  const hours = [...spec.hours].sort((a, b) => a - b);
  const minutes = [...spec.minutes].sort((a, b) => a - b);
  for (let index = 0; index <= CRON_HORIZON_DAYS; index++) {
    const dayStart = firstDay + index * DAY_MS;
    const date = new Date(dayStart);
    if (!spec.months.has(date.getUTCMonth() + 1) || !dayMatches(spec, date)) continue;
    for (const hour of hours)
      for (const minute of minutes) {
        const at = dayStart + hour * 3_600_000 + minute * 60_000;
        if (at >= start) return at;
      }
  }
  return null;
}

/** Why a schedule is not valid, or null: it parses and runs at least once. */
export function cronProblem(schedule: string): string | null {
  const spec = parseCron(schedule);
  if ("problem" in spec) return spec.problem;
  return nextCronTime(spec, Date.UTC(2024, 0, 1)) === null ? "The schedule never runs." : null;
}

export const CronConfigSchema = Schema.Struct({
  /** A standard 5-field cron in UTC: minute hour day-of-month month day-of-week. */
  schedule: Schema.String.check(Schema.makeFilter((schedule: string) => cronProblem(schedule) ?? undefined)),
  /** A hook of the same config, which each run calls as `{ cron, scheduledAt, payload }`. */
  hook: Schema.String.check(Schema.isPattern(HOOK_NAME_PATTERN)),
  payload: Schema.optionalKey(JsonValue),
}).check(
  Schema.makeFilter(
    (cron) =>
      cron.payload === undefined ||
      new TextEncoder().encode(JSON.stringify(cron.payload)).byteLength <= MAX_FIXED_INPUT_BYTES ||
      `cron payload holds at most ${MAX_FIXED_INPUT_BYTES} bytes of JSON.`,
    { expected: "a cron config" },
  ),
);
export type CronConfig = typeof CronConfigSchema.Type;

/** The schedule of one cron as `SiteDO` keeps it. */
export interface CronSchedule {
  readonly name: string;
  readonly schedule: string;
}

/** What one cron run sends, resolved fresh by the kernel at fire time. */
export interface CronFire {
  /** The schedule in the config now, so a store that missed a change (an Undo) follows it. */
  readonly schedule: string;
  readonly hook: string;
  readonly delivery: "sync" | "queue";
  readonly body: string;
  readonly envelope: HookEnvelope;
  readonly maxAttempts: number;
}

/** The payload of a cron run, inside the envelope of its hook. */
export const cronPayload = (cron: string, scheduledAt: number, payload: Json | undefined): Json => ({
  cron,
  scheduledAt: new Date(scheduledAt).toISOString(),
  payload: payload ?? null,
});

const SiteContact = Schema.String.check(
  Schema.makeFilter((contact: string) => siteContactProblem(contact) ?? undefined, {
    expected: "an email address or an https link",
  }),
);

const VisitorLimitSchema = Schema.Union([Schema.Literal(false), Count(MAX_VISITOR_LIMIT)]);

/** The optional `active` key of a `site` card body. A missing key, or every feature off, is a plain static site. */
export const ActiveConfigSchema = Schema.Struct({
  /** One shared JSON document at `/_kitshn/state`. */
  state: Schema.optionalKey(Schema.Boolean),
  /** Named shared keys at `/_kitshn/kv/<key>` and per-person keys at `/_kitshn/kv/me/<key>`. */
  kv: Schema.optionalKey(Schema.Boolean),
  /** The WebSocket at `/_kitshn/live`: KV changes, presence and hook deliveries. */
  live: Schema.optionalKey(Schema.Boolean),
  /** Allow viewers to share an ephemeral choice per socket in an isolated live table. */
  visitorChoices: Schema.optionalKey(Schema.Boolean),
  /** Outgoing hooks at `/_kitshn/hook/<name>`. */
  hooks: Schema.optionalKey(
    Schema.Record(Schema.String, HookConfigSchema).check(HookNames, Schema.isMaxProperties(MAX_HOOKS)),
  ),
  /** Row collections at `/_kitshn/data/<name>`. */
  collections: Schema.optionalKey(
    Schema.Record(Schema.String, CollectionConfigSchema).check(
      SlugNames("collection"),
      Schema.makeFilter(
        (collections: Readonly<Record<string, CollectionConfig>>) =>
          Object.values(collections).reduce((n, c) => n + (c.compoundIndexes?.length ?? 0), 0) <=
            MAX_COMPOUND_INDEXES || "Use at most four compound indexes per Site.",
      ),
      Schema.isMaxProperties(MAX_COLLECTIONS),
    ),
  ),
  /** Named read-only SQL at `/_kitshn/query/<name>`. */
  queries: Schema.optionalKey(
    Schema.Record(Schema.String, QueryConfigSchema).check(
      SlugNames("query"),
      Schema.isMaxProperties(MAX_QUERIES),
    ),
  ),
  /** Files in R2 at `/_kitshn/uploads`. */
  uploads: Schema.optionalKey(UploadsConfigSchema),
  /** Op buttons at `/_kitshn/op/<name>`: one op on one card, run under the caller's own Wires. */
  ops: Schema.optionalKey(
    Schema.Record(Schema.String, OpButtonConfigSchema).check(
      SlugNames("op button"),
      Schema.isMaxProperties(MAX_OP_BUTTONS),
    ),
  ),
  /** Inbound webhooks at `/_kitshn/in/<name>`, which write a row or a KV key. */
  inbound: Schema.optionalKey(
    Schema.Record(Schema.String, InboundConfigSchema).check(
      SlugNames("inbound webhook"),
      Schema.isMaxProperties(MAX_INBOUND),
    ),
  ),
  /** Web Push to fixed Members at `/_kitshn/notify`. */
  notify: Schema.optionalKey(NotifyConfigSchema),
  /** Scheduled calls of hooks, on one `SiteDO` alarm (K-1302). */
  crons: Schema.optionalKey(
    Schema.Record(Schema.String, CronConfigSchema).check(
      SlugNames("cron"),
      Schema.isMaxProperties(MAX_CRONS),
    ),
  ),
  /** `access/signed-in`: an email address or an https link for a person who finds sign-in closed. It turns nothing on. */
  contact: Schema.optionalKey(SiteContact),
  /** What a preview has not, because it names another card: `hook:contact`, with that card and what it does there. kitshn writes it. */
  leftOut: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ cardId: CardIdSchema, op: Schema.String })),
  ),
  /** How much people who are no Members can write. A missing value is that of `DEFAULT_VISITOR_LIMITS`. */
  visitorLimits: Schema.optionalKey(
    Schema.Struct({
      perMinute: Schema.optionalKey(VisitorLimitSchema),
      perDay: Schema.optionalKey(VisitorLimitSchema),
      perVisitorPerDay: Schema.optionalKey(VisitorLimitSchema),
    }),
  ),
});
export type ActiveConfig = typeof ActiveConfigSchema.Type;
const { leftOut: _leftOut, ...recipeFields } = ActiveConfigSchema.fields;
/** What a recipe and a call can say. */
export const RECIPE_ACTIVE_FIELDS = recipeFields;
export function siteIndexes(active: ActiveConfig): SiteIndex[] {
  return Object.entries(active.collections ?? {}).flatMap(([collection, config]) =>
    (config.compoundIndexes ?? []).map((index) => ({ ...index, collection })),
  );
}

/** Only send declared shapes across a storage boundary. A Site config can contain unrelated secrets. */
export function rowShapes(active: ActiveConfig): Record<string, RowShape> {
  return Object.fromEntries(
    Object.entries(active.collections ?? {}).flatMap(([name, collection]) =>
      collection.shape ? [[name, collection.shape] as const] : [],
    ),
  );
}

/** What the storage of a Site takes from its settings. `at` orders them: it takes none that are older than what it has. */
export interface SiteSettings {
  readonly at: number;
  /** null: its rows are on a machine. */
  readonly indexes: readonly SiteIndex[] | null;
  readonly crons: readonly CronSchedule[];
}
export interface ShapeChange {
  /** Last policy sent before machine validation. Edge storage queries the authority directly. */
  policyRevision?: number;
  startedAt: number;
  siteId: string;
  before: Record<string, RowShape>;
  after: Record<string, RowShape>;
  deadline: number;
}

/** What a machine passes on to kitshn for a visitor of its Site, below the path that Access opens to machines. */
export const SITE_CALLS_PATH = "/connect/site";
/** Below it a machine reads the data of a Site that moves there: `<cardId>/<revision>`, then `/<uploadId>` for a file. */
export const SITE_MOVE_PATH = `${SITE_CALLS_PATH}/move/`;
/** The key of the stored file that the machine means, URL-encoded. An ID alone can name another file by then. */
export const SITE_FILE_KEY = "x-kitshn-file-key";
/** The MD5 of such a file in hex, as the storage of kitshn knows it. */
export const SITE_FILE_MD5 = "x-kitshn-md5";
/**
 * The request of the visitor (`SiteCall`) as base64 of JSON. Its body is the body of the call. It carries a login, so its
 * name says `token`: tools that hide credentials go by the name.
 */
export const SITE_CALL_HEADER = "x-kitshn-site-call-token";
/** The same header of a machine from before that name. */
export const OLD_SITE_CALL_HEADER = "x-kitshn-site-call";
/** On each answer of a Site: anything without it (Access, a daily limit, an older kitshn) is no answer to a visitor. */
export const SITE_ANSWER_HEADER = "x-kitshn-site-answer";
export interface SiteCall {
  readonly cardId: string;
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Asks only whether this is the secret of the webhook. The machine answers the webhook itself. */
  readonly webhook?: { readonly name: string; readonly token: string };
}

/**
 * Why a site on a machine cannot hold this `data` config, or null. A named query there runs on the event loop of the
 * daemon with no deadline, so any CTE (`WITH`, which SQLite lets recurse even without `RECURSIVE`) is refused. Known
 * limit: non-CTE multi-way joins (for example `json_each` over a literal) can still be expensive; revisit when
 * `site.db` moves to a Bun Worker that a deadline can stop.
 */
export function machineDataProblem(config: Readonly<Record<string, unknown>>): string | null {
  const queries = config["queries"];
  const named = typeof queries === "object" && queries !== null ? Object.entries(queries) : [];
  for (const [name, query] of named) {
    const sql = (query as { sql?: unknown } | null)?.sql;
    const words = typeof sql === "string" ? (withoutStrings(sql)?.match(WORD) ?? []) : [];
    if (words.some((word) => word.toUpperCase() === "WITH"))
      return `The query ${name} uses WITH, which a site on a machine does not run: a recursive CTE could stop the daemon.`;
  }
  return null;
}

export const hasSiteSockets = (config: Readonly<Record<string, unknown>> | null | undefined) =>
  config?.["live"] === true || config?.["visitorChoices"] === true;

export type ActiveFeature = (typeof ACTIVE_FEATURES)[number];

export { ACTIVE_FEATURES, hasActiveFeatures, uploadRulesOf } from "./active-features.ts";

/** The delivery of an `op` handler that made a row or started a Job, and its depth. */
export interface JobCause {
  readonly deliveryId: string;
  readonly depth: number;
}

/** What the approver of a machine for a Site reads: kitshn cannot tell its visitor from whoever controls the machine. */
export const MACHINE_VISITORS =
  "The machine gets the login of each visitor. Whoever controls it can send hooks and press buttons of this app as that visitor, for as long as the login is valid.";

/** The features that kitshn itself runs, also for a Site on a machine (`SITE_CALLS_PATH`). */
export const KITSHN_FEATURES = ["hooks", "ops", "inbound", "notify", "crons"] as const;

/** Whether a visitor can make kitshn itself do something: a hook, an op button or a notification. */
export const visitorsReachKitshn = ({ hooks = {}, ops = {}, notify }: ActiveConfig): boolean =>
  Object.keys({ ...hooks, ...ops }).length > 0 || notify?.enabled === true;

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
export const grantUses = (
  graph: Graph,
  grantedBy: string | undefined,
  cardId: string,
  op: string,
  now: number,
) => grantRuns(graph, grantedBy, cardId, "use", op, now);

/** Whether the Member that configured something still holds `level` on a card for `op`, outright (no passkey, no Ask). */
export function grantRuns(
  graph: Graph,
  grantedBy: string | null | undefined,
  cardId: string,
  level: Level,
  op: string,
  now: number,
): boolean {
  if (
    grantedBy === undefined ||
    grantedBy === null ||
    graph.members.get(grantedBy as MemberId)?.kind !== "leaf"
  )
    return false;
  if (!graph.cards.has(cardId as CardId)) return false;
  return (
    evaluateRule(
      graph,
      {
        caller: grantedBy as MemberId,
        passkey: false,
        requirements: [{ ...cardTarget(cardId as CardId), level, op }],
      },
      now,
    ).verdict === "run"
  );
}

/** Whether the Member that configured a hook or a proxy still reads a secret: `control` narrowed to `secrets.read.<KEY>`. */
export const grantReadsSecret = (
  graph: Graph,
  grantedBy: string | null | undefined,
  ref: SecretRef,
  now: number,
) => grantRuns(graph, grantedBy, ref.storeId, "control", secretReadOp(ref.key), now);

/** Whether Access lets anyone in to a card (an `everyone` Bypass), so a hook sends it no token. */
export const isPublicCard = (graph: Graph, cardId: CardId, now: number) =>
  compileAccess(graph, cardId, now, "off").bypass;

export const hookKey = (siteId: string, name: string) => `${siteId} ${name}`;

/**
 * K-414: the private cards that get a hook token now: each card that a hook calls while the Member who configured it
 * still uses the card. None during any Pause, so Pause and Lockdown take every hook token out of Access.
 */
export function hookTokenCards(
  graph: Graph,
  now: number,
  pauseMode: PauseMode,
  /** The hooks that rest on approvals which still stand, as `hookKey` names them. */
  approved: ReadonlySet<string>,
): CardId[] {
  if (pauseMode !== "off") return [];
  const cards = new Set<CardId>();
  for (const site of graph.cards.values()) {
    for (const [name, hook] of Object.entries(activeConfigOf(site)?.hooks ?? {})) {
      if (hook.target.kind !== "card") continue;
      const cardId = hook.target.cardId as CardId;
      if (cardId === site.id || !graph.cards.has(cardId) || isPublicCard(graph, cardId, now)) continue;
      const runs =
        hook.approval === undefined
          ? grantUses(graph, hook.grantedBy, cardId, HOOK_TARGET_OP, now)
          : approved.has(hookKey(site.id, name));
      if (runs) cards.add(cardId);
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

/** The rate limit that a hook, inbound webhook or notify config enforces, or null for none. */
export function rateLimitOf(
  config: { readonly rateLimit?: RateLimit | false },
  everyoneUses: boolean,
  fallback: RateLimit = DEFAULT_PUBLIC_RATE_LIMIT,
): RateLimit | null {
  if (config.rateLimit === false) return null;
  return config.rateLimit ?? (everyoneUses ? fallback : null);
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
  if (!isJsonObject(payload)) return { token: header, payload };
  const { [TURNSTILE_FIELD]: field, ...rest } = payload;
  return { token: header ?? (typeof field === "string" ? field : null), payload: rest };
}

export type DeliveryStatus = "queued" | "retrying" | "delivered" | "completed" | "failed";
export type DeliveryProgress = Pick<
  HookDelivery,
  "id" | "hook" | "status" | "attempts" | "lastStatus" | "updatedAt"
>;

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
  readonly request?: SiteRequest & { payload: Json };
  readonly siteId: string;
  readonly hook: string;
  readonly body: string;
  /** The kind of `body` (`x-kitshn-envelope`), fixed when the call is made, never read again from the hook config. */
  readonly envelope: HookEnvelope;
  readonly hop: number;
  readonly maxAttempts: number;
  readonly targetCard: string | null;
  readonly targetPlace: string | null;
  readonly createdBy: string | null;
  /** As in `HookResolution`. Missing: the caller does not know it. */
  readonly onMachine?: boolean;
}

/** Where an attempt goes, read fresh from the map each time. `headers` may hold the Access service token. */
export interface HookDispatch {
  readonly url: string;
  readonly method: HookMethod;
  readonly headers: Readonly<Record<string, string>>;
}

export type HookResolution = {
  /** The Site runs on a machine, so its pages hear of the call there (`hookChanged`). */
  readonly onMachine?: true;
  /** When the hook began to work as it does now. A call that waits since before is not sent. */
  readonly since?: number;
} & (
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
        readonly targetCard: string | null;
        readonly targetPlace: string | null;
        readonly turnstileSecret: string | null;
      };
    }
);

/** The result of one attempt. `body` is the start of the answer, as text. */
export interface DeliveryOutcome {
  readonly completed?: true;
  /** The upstream reply exceeded the text limit or ended before the body was complete. */
  readonly truncated?: true;
  readonly ok: boolean;
  /** Retrying may help: a network error, a timeout, 408, 425, 429 or a 5xx. */
  readonly retryable: boolean;
  readonly status: number | null;
  readonly error: string | null;
  readonly body: string;
}

/**
 * The Active Site config of a card (its `data` capability), or null when it has none or it does not decode (a plain
 * static site).
 */
export function activeConfigOf(
  card: { readonly capabilities: CardCapabilities } | null | undefined,
): ActiveConfig | null {
  const config = card === null || card === undefined ? null : capabilityConfig(card, "data");
  if (config === null) return null;
  const decoded = Schema.decodeUnknownOption(ActiveConfigSchema)(config);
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
/** Keys per scope: the shared one and each personal one. */
export const MAX_KEYS_PER_SCOPE = 500;
/** Maximum object nesting depth of an RFC 7396 JSON Merge Patch, preventing stack overflow on pathological input. */
export const MAX_PATCH_DEPTH = 32;

/** How many arrays and objects of a value may stand inside each other. */
export const MAX_VALUE_DEPTH = 100;
/** The same for a whole call of an operation, which has a value of a Site some levels below its top. */
export const MAX_INPUT_DEPTH = 128;

/** Whether more than `max` arrays and objects stand inside each other. */
export function nestsDeeper(value: unknown, max: number): boolean {
  let level = [value];
  for (let depth = 0; level.length > 0; depth++) {
    const inside: unknown[] = [];
    for (const each of level) {
      if (typeof each !== "object" || each === null) continue;
      if (depth === max) return true;
      // A list directly: `Object.values` of a long one is slow in Bun.
      for (const part of Array.isArray(each) ? each : Object.values(each))
        if (typeof part === "object" && part !== null) inside.push(part);
    }
    level = inside;
  }
  return false;
}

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

export interface ValueProblem {
  readonly problem: string;
  readonly reason: "invalid" | "too-large";
}

export const depthProblem = (depth = MAX_VALUE_DEPTH) => `A value nests at most ${depth} levels.`;

/** The JSON text of a value, or a problem when it is larger than `MAX_VALUE_BYTES` or nests deeper than `depth`. */
export function encodeValue(value: Json, depth = MAX_VALUE_DEPTH): { readonly json: string } | ValueProblem {
  if (nestsDeeper(value, depth)) return { problem: depthProblem(depth), reason: "invalid" };
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).byteLength > MAX_VALUE_BYTES)
    return { problem: `A value holds at most ${MAX_VALUE_BYTES} bytes of JSON.`, reason: "too-large" };
  return { json };
}

export const isJsonObject = (value: Json | undefined): value is { readonly [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * RFC 7396 JSON Merge Patch: an object patch changes only the keys that it names, and `null` removes a key, so two
 * writers that patch sibling keys never clobber each other. Any other patch replaces the value.
 */
export function mergePatch(target: Json | undefined, patch: Json, depth = 0): Json {
  if (depth > MAX_PATCH_DEPTH) throw new PatchDepthError();
  if (!isJsonObject(patch)) return patch;
  // A Map, then `fromEntries`: an assignment of the key `__proto__` would change the prototype instead.
  const result = new Map<string, Json>(isJsonObject(target) ? Object.entries(target) : []);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) result.delete(key);
    else result.set(key, mergePatch(result.get(key), value, depth + 1));
  }
  return Object.fromEntries(result);
}

// ── Entries and writes ───────────────────────────────────────────────────────

/** One stored key. `updatedBy`: the principal id of the writer, or null for an anonymous visitor. */
export interface KvEntry {
  readonly revision?: string;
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

export const REVISION_PATTERN = /^r[0-9a-f]{32}$/;

/**
 * The precondition of a write (`If-Match`): any version, a key that exists (`*`), or one exact revision or version. Version 0
 * means the key must not exist yet, so a client can create a key once.
 */
export type IfMatch =
  | { readonly kind: "revision"; readonly revision: string }
  | { readonly kind: "exists" }
  | { readonly kind: "version"; readonly version: number };

/** `If-Match: "v3"`, `v3`, `W/"v3"` or `*`. Null for no header; `invalid` for a header that names no version. */
export function parseIfMatch(header: string | null): IfMatch | null | "invalid" {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === "*") return { kind: "exists" };
  const tag = trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
  const bare = tag.startsWith('"') && tag.endsWith('"') && tag.length >= 2 ? tag.slice(1, -1) : tag;
  if (REVISION_PATTERN.test(bare)) return tag === trimmed ? { kind: "revision", revision: bare } : "invalid";
  if (!bare.startsWith("v")) return "invalid";
  const digits = bare.slice(1);
  const version = Number(digits);
  if (digits === "" || !Number.isSafeInteger(version) || version < 0 || String(version) !== digits)
    return "invalid";
  return { kind: "version", version };
}

export const etagOf = (version: number) => `"v${version}"`;

/** Whether a stored entry or row meets the precondition. */
export function meets(
  entry: { readonly version: number; readonly revision?: string } | null,
  ifMatch: IfMatch | null,
): boolean {
  if (ifMatch === null) return true;
  if (ifMatch.kind === "exists") return entry !== null;
  if (ifMatch.kind === "revision") return entry?.revision === ifMatch.revision;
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

// ── Rows, queries and uploads ────────────────────────────────────────────────

export type JsonObject = { readonly [key: string]: Json };

/** One row of a collection. `createdBy`: the principal that made it, server-stamped; null for an anonymous visitor. */
export interface SiteRow {
  readonly revision?: string;
  readonly collection: string;
  readonly id: string;
  readonly data: JsonObject;
  readonly version: number;
  readonly createdBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A value that a `where` filter or a query parameter binds. JSON `true` and `false` read as 1 and 0 in SQLite. */
export type SqlParam = string | number | boolean | null;

export interface RowListQuery {
  readonly collection: string;
  /** Exact matches on JSON fields of `data`; at most `MAX_WHERE_FILTERS`. */
  readonly where: readonly { readonly field: string; readonly value: SqlParam }[];
  readonly sort: {
    readonly by: "createdAt" | "updatedAt" | { readonly field: string };
    readonly dir: "asc" | "desc";
  };
  readonly limit: number;
  readonly cursor: string | null;
  /** Count the whole authorized result in the page's snapshot. Filtered totals may scan all matches. */
  readonly includeTotal?: boolean;
  /** `readScope`: `own` lists only the rows of `caller.principalId`. */
  readonly scope: "all" | "own";
  readonly principalId: string | null;
  readonly compoundIndexes?: CollectionConfig["compoundIndexes"];
  /** The fields with a declared index, which the backend makes before it reads. */
  readonly indexes: readonly string[];
}

/** The sort key of a list: `createdAt`, `updatedAt` or `data.<field>`; null for anything else. */
export function sortBy(text: string): RowListQuery["sort"]["by"] | null {
  if (text === "createdAt" || text === "updatedAt") return text;
  const field = text.startsWith("data.") ? text.slice("data.".length) : "";
  return FIELD_PATTERN.test(field) ? { field } : null;
}

export interface RowPage {
  readonly rows: readonly SiteRow[];
  readonly total?: number;
  /** Opaque: pass it back for the next page; null on the last page. */
  readonly cursor: string | null;
}

/**
 * What a row write may do: `allow` is the rule of the action (create, update or delete), which the backend checks
 * against the stored row in the same step as the write; `read` is the read rule of the collection, which decides the
 * live sockets that see the change.
 */
export interface RowGuard {
  readonly caller: RuleCaller;
  readonly allow: RowRule;
  readonly read: RowRule;
}

export type RowChange =
  | { readonly kind: "create"; readonly id: string | null; readonly data: JsonObject }
  | { readonly kind: "patch"; readonly id: string; readonly patch: Json }
  | { readonly kind: "delete"; readonly id: string };

export type SiteReceipt =
  | { kind: "row"; collection: string; action: "create" | "patch" | "delete"; id: string }
  | { kind: "key"; key: string; personal: boolean }
  | { kind: "queued"; hook: string; deliveryId: string; final?: DeliveryProgress }
  | { kind: "upload"; id: string }
  | { kind: "op" };
export interface SiteRequest {
  scope: ReceiptScope;
  id: string;
  /** The rate-limit visitor whose share of receipts a commit spends: a principal, or a guest address. */
  quota?: string;
}
export interface ReceiptScope {
  collection: string;
  site: string;
  origin: string;
  actor: string;
}
export interface RowWrite {
  readonly shape?: RowShape;
  readonly request?: SiteRequest & {
    limit?: { buckets: readonly { key: string; max: number }[]; windowSec: number };
  };
  readonly collection: string;
  readonly change: RowChange;
  readonly ifMatch: IfMatch | null;
  readonly guard: RowGuard;
  readonly indexes: readonly string[];
}

export type RowWriteResult =
  | { readonly ok: false; readonly reason: "rate-limited"; readonly windowSec: number }
  | { readonly ok: true; readonly row: SiteRow | null; readonly replayId?: string }
  | { readonly ok: false; readonly reason: "conflict"; readonly current: SiteRow | null }
  | { readonly ok: false; readonly reason: "refused" | "missing" | "exists" }
  | {
      readonly ok: false;
      readonly reason: "too-large" | "invalid" | "full" | "recovery-limit";
      readonly message: string;
    };

/** The JSON object of a row, or a problem: a row is a JSON object of at most `MAX_VALUE_BYTES`. */
export function rowData(
  value: Json,
  shape?: RowShape,
  depth = MAX_VALUE_DEPTH,
): { readonly data: JsonObject; readonly json: string } | ValueProblem {
  if (!isJsonObject(value)) return { problem: "A row is a JSON object.", reason: "invalid" };
  if (shape) {
    const problem = rowShapeProblem(shape, value);
    if (problem) return { problem, reason: "invalid" };
  }
  const encoded = encodeValue(value, depth);
  return "problem" in encoded ? encoded : { data: value, json: encoded.json };
}

export interface QueryResult {
  readonly rows: readonly Readonly<Record<string, SqlParam>>[];
  readonly truncated: boolean;
}

/** One uploaded file. Its bytes live in R2 at `r2Key`; `site.export` lists uploads without it. */
export interface SiteUpload {
  readonly id: string;
  readonly r2Key: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdBy: string | null;
  readonly createdAt: number;
}

export type UploadCommit = SiteUpload | "quota" | "invalid" | "removed";
export type UploadStage = "full" | "busy" | "invalid" | "ready" | "replay" | "recovery-limit";
export type UploadDeleteResult =
  | { readonly ok: true; readonly upload: SiteUpload }
  | { readonly ok: false; readonly reason: "refused" | "missing" | "attached" | "full" };

/** The R2 key of an upload: `files/<cardId>/_uploads/<id>/<name>`, with the name as every file system takes it. */
export const uploadKey = (cardId: string, id: string, filename: string | null) =>
  `files/${cardId}/${UPLOADS_DIR}${id}/${safeFilename(filename)}`;

/** The card of an `uploadKey`. */
export const uploadCard = (r2Key: string) => r2Key.split("/")[1]!;

/** The name in an `uploadKey`. Older versions kept this one, so a file that comes again after an update has it too. */
export const uploadKeyName = (r2Key: string) => r2Key.split("/").at(-1)!;

/** The prefix of every upload of a card, which the retention purge deletes. */
export const uploadsPrefix = (cardId: string) => `files/${cardId}/${UPLOADS_DIR}`;

const MAX_FILENAME_CHARS = 128;

const MAX_NAME_BYTES = 200;
const LONGEST_EXTENSION = 20;
/**
 * What can break an address, a header, a log line or a page: quotes and marks of HTML, control characters, breaks of
 * lines, halves of a character, and the marks that turn the reading direction.
 */
const UNSAFE_IN_NAME = /["'`<>&=\p{Cc}\p{Cs}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const bytesIn = (text: string) => new TextEncoder().encode(text).length;

/**
 * The name of an upload that people see: the last path segment with its letters, spaces and emoji, without
 * `UNSAFE_IN_NAME` and leading dots. A longer one than `MAX_NAME_BYTES` ends between two letters and keeps its
 * extension. Empty becomes `file`.
 */
export function shownFilename(name: string | null): string {
  const base = (name ?? "").split(/[/\\]/).at(-1) ?? "";
  const clean = base
    .replace(UNSAFE_IN_NAME, "")
    .replace(/^[\s.]+/, "")
    .trimEnd();
  if (clean === "") return "file";
  if (bytesIn(clean) <= MAX_NAME_BYTES) return clean;
  const dot = clean.lastIndexOf(".");
  const extension = dot > 0 && bytesIn(clean.slice(dot)) <= LONGEST_EXTENSION ? clean.slice(dot) : "";
  let stem = "";
  let room = MAX_NAME_BYTES - bytesIn(extension);
  for (const { segment } of new Intl.Segmenter().segment(clean.slice(0, clean.length - extension.length))) {
    room -= bytesIn(segment);
    if (room < 0) break;
    stem += segment;
  }
  return (stem.trimEnd() || "file") + extension;
}

/** `Content-Disposition` with the ASCII name for old clients, and the real one (RFC 6266, RFC 8187). */
export function contentDisposition(how: "inline" | "attachment", filename: string): string {
  const real = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${how}; filename="${safeFilename(filename)}"; filename*=UTF-8''${real}`;
}

/**
 * A safe file name: the last path segment, with anything but letters, digits, `.`, `_` and `-` turned into `_`, no
 * leading dot, at most `MAX_FILENAME_CHARS`. Empty becomes `file`.
 */
export function safeFilename(name: string | null): string {
  const base = (name ?? "").split(/[/\\]/).at(-1) ?? "";
  const safe = base
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, MAX_FILENAME_CHARS);
  return safe === "" ? "file" : safe;
}

/** The media type of an upload, lowercased and without parameters, or `application/octet-stream` for anything odd. */
export function safeContentType(header: string | null): string {
  const essence = (header ?? "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(essence)
    ? essence
    : "application/octet-stream";
}

/** Media types safe to render inline under sandbox CSP; everything else downloads (`attachment`). */
const SAFE_INLINE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
  "text/plain",
]);

/** Types that are not in the safe inline allow-list download (`attachment`) instead of opening inline. */
export function downloadsOnly(contentType: string): boolean {
  if (SAFE_INLINE_TYPES.has(contentType)) return false;
  if (contentType.startsWith("audio/") || contentType.startsWith("video/")) return false;
  return true;
}

/** What an upload answer serves (RFC 9110 section 14): the whole file, one slice of it, or 416. */
export type ByteRange =
  | { readonly status: 200 }
  | { readonly status: 206; readonly offset: number; readonly length: number }
  | { readonly status: 416 };

const digits = (text: string) =>
  text !== "" && [...text].every((char) => char >= "0" && char <= "9") ? Number(text) : null;

/**
 * The slice of a file of `size` bytes that a request asks for: `bytes=<first>-<last>`, `bytes=<first>-` or
 * `bytes=-<suffix>`. A missing, malformed or multi-part `Range`, or any `If-Range` (uploads send no validator to match),
 * gets the whole file. An empty file is whole for any range, as Go's `http.ServeContent` and `restic.ts` answer it.
 */
export function byteRange(headers: Headers, size: number): ByteRange {
  const header = headers.get("range");
  if (header === null || headers.has("if-range") || size === 0) return { status: 200 };
  const [unit = "", spec = ""] = header.split("=", 2);
  if (unit.trim().toLowerCase() !== "bytes" || spec.includes(",")) return { status: 200 };
  const parts = spec.trim().split("-");
  if (parts.length !== 2) return { status: 200 };
  const [firstText = "", lastText = ""] = parts;
  if (firstText === "") {
    const suffix = digits(lastText);
    if (suffix === null) return { status: 200 };
    if (suffix === 0) return { status: 416 };
    const offset = Math.max(0, size - suffix);
    return { status: 206, offset, length: size - offset };
  }
  const first = digits(firstText);
  const last = lastText === "" ? size - 1 : digits(lastText);
  if (first === null || last === null) return { status: 200 };
  if (first >= size || last < first) return { status: 416 };
  return { status: 206, offset: first, length: Math.min(last, size - 1) - first + 1 };
}

/** The length headers of an answer of `range`: `Accept-Ranges` always, and `Content-Range` on 206 and 416. */
export function byteRangeHeaders(range: ByteRange, size: number): Record<string, string> {
  if (range.status === 416)
    return { "accept-ranges": "bytes", "content-range": `bytes */${size}`, "content-length": "0" };
  if (range.status === 200) return { "accept-ranges": "bytes", "content-length": String(size) };
  const { offset, length } = range;
  return {
    "accept-ranges": "bytes",
    "content-length": String(length),
    "content-range": `bytes ${offset}-${offset + length - 1}/${size}`,
  };
}

// ── Export and import ────────────────────────────────────────────────────────

export const SNAPSHOT_VERSION = 1;

export interface SnapshotKv {
  readonly scope: string;
  readonly key: string;
  readonly value: Json;
  readonly version: number;
  readonly updatedAt: number;
  readonly updatedBy: string | null;
}

/** All data of a site: no queued hook calls (they hold payloads for other cards) and no R2 keys. */
export interface SiteSnapshot {
  readonly version: typeof SNAPSHOT_VERSION;
  readonly kv: readonly SnapshotKv[];
  readonly rows: readonly SiteRow[];
  readonly uploads: readonly Omit<SiteUpload, "r2Key">[];
}

/** What `site.import` restores; each part that is present replaces the stored one. */
export interface SiteImport {
  readonly version: typeof SNAPSHOT_VERSION;
  readonly kv?: readonly SnapshotKv[];
  readonly rows?: readonly SiteRow[];
}

/**
 * Why a snapshot part cannot be imported, or null. The backend checks the same bounds as a write. `depth`: a Site that
 * moves brings its values as they are, also those from before a limit.
 */
export function importProblem(snapshot: SiteImport, depth = MAX_VALUE_DEPTH): string | null {
  if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > MAX_EXPORT_BYTES)
    return `The snapshot exceeds the ${MAX_EXPORT_BYTES} byte import limit.`;
  const keys = new Set<string>();
  const scopes = new Map<string, number>();
  for (const entry of snapshot.kv ?? []) {
    const shared = entry.scope === SHARED_SCOPE;
    if (!shared && !entry.scope.startsWith(personalScope("")))
      return `The kv scope ${entry.scope} is not valid.`;
    // The state document is a shared key that `keyProblem` reserves for writes through `/_kitshn/kv`.
    const problem =
      shared && entry.key === STATE_KEY ? null : keyProblem(entry.key, shared ? "shared" : "me");
    if (problem !== null) return `kv ${entry.key}: ${problem}`;
    const encoded = encodeValue(entry.value, depth);
    if ("problem" in encoded) return `kv ${entry.key}: ${encoded.problem}`;
    const id = `${entry.scope}\n${entry.key}`;
    if (keys.has(id)) return `kv ${entry.key} appears twice in ${entry.scope}.`;
    keys.add(id);
    const count = (scopes.get(entry.scope) ?? 0) + 1;
    if (count > MAX_KEYS_PER_SCOPE)
      return `The kv scope ${entry.scope} holds more than ${MAX_KEYS_PER_SCOPE} keys.`;
    scopes.set(entry.scope, count);
  }
  const rows = new Set<string>();
  const counts = new Map<string, number>();
  for (const row of snapshot.rows ?? []) {
    if (!SLUG_PATTERN.test(row.collection)) return `The collection ${row.collection} is not a slug.`;
    if (!ROW_ID_PATTERN.test(row.id)) return `The row id ${row.id} is not valid.`;
    const data = rowData(row.data, undefined, depth);
    if ("problem" in data) return `row ${row.collection}/${row.id}: ${data.problem}`;
    const id = `${row.collection}\n${row.id}`;
    if (rows.has(id)) return `The row ${row.collection}/${row.id} appears twice.`;
    rows.add(id);
    const count = (counts.get(row.collection) ?? 0) + 1;
    if (count > MAX_ROWS_PER_COLLECTION)
      return `The collection ${row.collection} holds more than ${MAX_ROWS_PER_COLLECTION} rows.`;
    counts.set(row.collection, count);
  }
  return null;
}

// ── Live ─────────────────────────────────────────────────────────────────────

/** Who holds a live socket. The router proves it before the backend sees the socket. */
export interface LiveViewer {
  /** Server-owned state of a table socket. Only id and choice appear in snapshots. */
  readonly player?: {
    readonly table: string;
    readonly id: string;
    choice: number;
    windowStart: number;
    changes: number;
  };
  /** null: an anonymous visitor, who gets shared events only. */
  readonly principalId: string | null;
  readonly name: string | null;
  /** The level on the site when the socket opened, for the read rules of collections. */
  readonly level: Level | null;
}

export type HookMessage = Extract<LiveMessage, { type: "hook" }>;
/** The events of `/_kitshn/live`. A `kv` event of a personal scope goes only to the sockets of that principal. */
export type LiveMessage =
  | {
      readonly type: "kv";
      readonly revision?: string;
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
      /** A queued hook call changed. Only its sender and control see it. */
      readonly type: "hook";
      readonly delivery: Pick<
        HookDelivery,
        "id" | "hook" | "status" | "attempts" | "lastStatus" | "updatedAt"
      >;
    }
  | {
      /** A row changed. Only the sockets that the read rule of the collection lets see the row get it. */
      readonly type: "row";
      readonly collection: string;
      readonly id: string;
      readonly action: "create" | "update" | "delete";
      /** null after a delete. */
      readonly row: SiteRow | null;
    };

/** Who receives a `kv` event of `scope`: everyone for the shared scope, else only that principal. */
export const receives = (viewer: Omit<LiveViewer, "level">, scope: string) =>
  scope === SHARED_SCOPE || (viewer.principalId !== null && personalScope(viewer.principalId) === scope);

// ── The backend ──────────────────────────────────────────────────────────────

/**
 * The storage and live primitives of one Active Site. The Cloudflare backend is a `SiteDO` per card; a machine backend
 * implements the same calls. The caller has checked access already: a backend trusts every call it gets.
 */
export interface ActiveSiteBackend {
  receipt(scope: ReceiptScope, id: string): Promise<SiteReceipt | null>;
  stageUpload(request: SiteRequest, upload: SiteUpload, maxBytes: number): Promise<UploadStage>;
  finishUpload(
    request: SiteRequest,
    upload: SiteUpload,
    digest: string,
    maxBytes: number,
  ): Promise<UploadCommit>;
  retireUploads(removed: string[]): Promise<string[]>;
  /**
   * End a staged attempt whose transfer failed. `absent` frees its slot and bytes at once and is only for an object that
   * the bucket never took or confirmed as deleted. Otherwise the attempt waits for a confirmed bucket delete.
   */
  abandonUpload(object: string, absent: boolean): Promise<void>;
  attachment(id: string): Promise<"attached" | "unattached" | "removed">;
  bindOp(request: SiteRequest, intent: string): Promise<boolean | "recovery-limit">;
  issueRequest(scope: ReceiptScope): Promise<{ id: string; expires: number }>;
  createdRow(scope: ReceiptScope, id: string, collection: string): Promise<string | null>;
  read(scope: string, key: string): Promise<KvEntry | null>;
  /** Applies one change atomically and sends its `kv` event to the live sockets that may see it. */
  write(write: KvWrite): Promise<KvWriteResult>;
  /** Takes a WebSocket upgrade of a proven viewer and answers 101. */
  live(request: Request, viewer: LiveViewer): Promise<Response>;
  /** The accepted writes of this UTC day by callers with no Member: of all of them, and of this one. */
  visitorDay(visitor: string): Promise<{ readonly writes: number; readonly own: number }>;
  /** Counts one accepted write of such a caller. */
  countVisitorWrite(visitor: string): Promise<void>;
  /**
   * Counts one call against every bucket in a fixed window, in memory. False, and nothing counted, when any bucket is
   * full.
   */
  rateLimit(
    buckets: readonly { readonly key: string; readonly max: number }[],
    windowSec: number,
  ): Promise<boolean>;
  /** Stores a queued call and tries it at once; null when the queue is full. */
  enqueue(call: HookEnqueue): Promise<DeliveryProgress | "invalid" | "recovery-limit" | null>;
  delivery(id: string): Promise<HookDelivery | null>;
  /** The newest queued calls first. */
  deliveries(filter: {
    readonly hook?: string;
    readonly status?: DeliveryStatus;
    readonly limit: number;
  }): Promise<readonly HookDelivery[]>;
  /**
   * Queues a delivered, completed or failed call again with fresh attempts; null when no such call or it is still pending,
   * `full` when the queue holds its maximum.
   */
  replay(id: string, onMachine?: boolean): Promise<HookDelivery | null | "full">;
  getRow(collection: string, id: string): Promise<SiteRow | null>;
  listRows(query: RowListQuery): Promise<RowPage | { readonly problem: string }>;
  /** Checks the guard against the stored row, writes, and sends the `row` event, in one step. */
  writeRow(write: RowWrite): Promise<RowWriteResult>;
  /** Runs one read-only query (`compileQuery`) with its named parameters; `:me` is one of them. */
  runQuery(
    sql: string,
    params: Readonly<Record<string, SqlParam>>,
  ): Promise<QueryResult | { readonly problem: string }>;
  /** Records an upload, or answers `"quota"` when all uploads together would pass `maxTotalBytes`. */
  recordUpload(upload: SiteUpload, maxTotalBytes?: number, quota?: string): Promise<"ok" | "quota">;
  getUpload(id: string): Promise<SiteUpload | null>;
  /** Checks the rule against the stored upload and removes its row; the caller deletes the R2 object. */
  deleteUpload(id: string, rule: RowRule, caller: RuleCaller): Promise<UploadDeleteResult>;
  uploadStats(): Promise<{ readonly count: number; readonly totalBytes: number }>;
  /** Null when the data is too large for one answer. */
  exportSite(): Promise<SiteSnapshot | null>;
  importSite(snapshot: SiteImport): Promise<{ readonly problem: string } | null>;
}
