// The `proxy` capability of a card (packages/edge/src/v3/plugins/proxy.ts): an outside https API that kitshn calls with
// a secret of the card itself or of the vault of its `uses` link, so no caller ever holds the key. The edge module
// imports `effect`, so the map keeps its own copy of the config shape, the method list and the slug rule;
// `endpoint.contract.test.ts` checks each against the plugin.
import {
  PROXY_TOKEN_MAX_TTL_MS,
  PROXY_TOKEN_PREFIX,
  capabilityConfig,
  cardLook,
  linksOf,
  type Card,
  type CardId,
} from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import { pluginData } from "../lib/plugin-op.ts";
import { callPluginOpWithPasskey } from "../lib/op-passkey.ts";

/** `PROXY_CALL_OP`: the op that a Wire with an op list names to let a caller through the proxy. */
export const PROXY_CALL_OP = "proxy.call";
export const ENDPOINT_CONFIGURE_OP = "proxy.configure";
/** `PROXY_METHODS`: the methods that an endpoint may allow. No list in the config allows all of them. */
export const PROXY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ProxyMethod = (typeof PROXY_METHODS)[number];
/** `MAX_FIXED_HEADERS`. */
export const MAX_FIXED_HEADERS = 16;
/** The most secret headers of one proxy (`auth` as one header or a list of them). */
export const MAX_AUTH_HEADERS = 4;
/** The most route rules of one proxy. */
export const MAX_PROXY_RULES = 32;
/** The most response headers that a proxy passes on beyond the default ones. */
export const MAX_EXPOSE_HEADERS = 32;
/**
 * Response headers that no proxy passes on, however it is configured: they would let an upstream set cookies, redirect,
 * change the security policy of the admin host or take over its caching and reporting.
 */
export const FORBIDDEN_EXPOSE_HEADERS = [
  "set-cookie",
  "set-cookie2",
  "location",
  "refresh",
  "link",
  "content-security-policy",
  "content-security-policy-report-only",
  "strict-transport-security",
  "clear-site-data",
  "www-authenticate",
  "proxy-authenticate",
  "nel",
  "report-to",
  "reporting-endpoints",
  "alt-svc",
  "service-worker-allowed",
  "x-frame-options",
  "x-content-type-options",
  "cache-control",
] as const;
export const ISSUE_TOKEN_OP = "proxy.issue_token";
export const LIST_TOKENS_OP = "proxy.list_tokens";
export const REVOKE_TOKEN_OP = "proxy.revoke_token";
/** The lifetimes that an issued proxy token may have. Never `never`: protected access has a lifetime. */
export const TOKEN_LIFETIMES = ["7d", "30d", "90d", "180d", "365d"] as const;
export type TokenLifetime = (typeof TOKEN_LIFETIMES)[number];
export const DEFAULT_TOKEN_LIFETIME: TokenLifetime = "30d";
export const lifetimeDays = (lifetime: TokenLifetime) => Number.parseInt(lifetime, 10);
export const lifetimeMs = (lifetime: TokenLifetime) => lifetimeDays(lifetime) * 24 * 60 * 60_000;
/** `MESH_PORT` of packages/daemon/src/v3/mesh.ts: the default port of the loopback mesh. */
export const MESH_PORT = 4783;

export interface EndpointAuth {
  /** The card that holds the secret: the proxy card itself, or the vault of its `uses` link. */
  readonly storeId: string;
  readonly key: string;
  readonly header: string;
  readonly prefix?: string;
}

/** One more secret header of the same vault as `auth`. */
export interface ProxyAuthHeader {
  readonly key: string;
  readonly header: string;
  readonly prefix?: string;
}

/** One route that callers may use: methods on an exact path, or on a path prefix that ends in `/*`. */
export interface ProxyRouteRule {
  readonly methods: readonly ProxyMethod[];
  readonly path: string;
}

/**
 * `ProxyConfig`. `grantedBy` is the column that `proxy.configure` writes from the caller; the map never sends it. The
 * plugin stores `auth` as one header or a list of up to `MAX_AUTH_HEADERS`: the map reads the first as `auth` and the
 * rest as `moreAuth`, so a config with one header reads and saves as before.
 */
export interface ProxyConfig {
  readonly baseUrl: string;
  readonly auth?: EndpointAuth;
  readonly moreAuth?: readonly ProxyAuthHeader[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly methods?: readonly ProxyMethod[];
  readonly rules?: readonly ProxyRouteRule[];
  readonly exposeHeaders?: readonly string[];
  readonly grantedBy?: string;
}

/** What the editor sends: the config, with the card of the secret in `auth.storeId`. */
export type EndpointInput = Omit<ProxyConfig, "grantedBy">;

/** One issued proxy token as `proxy.list_tokens` lists it: its `proxy_token` Member and its Wire. Never the token. */
export interface ProxyToken {
  /** The `proxy_token` leaf Member that the token signs in as; `proxy.revoke_token` takes it. */
  readonly memberId: string;
  readonly name: string;
  /** Expiry epoch ms, or null when the token's Wire was removed and only its Member remains. */
  readonly endsAt: number | null;
  /** Worker-reported active state (false when expired, paused, or Wire removed), or null when omitted. */
  readonly active?: boolean | null;
  readonly createdAt: number | null;
  /** The narrower rules of the token, or null: the rules of the proxy. */
  readonly rules: readonly ProxyRouteRule[] | null;
}

/** What `proxy.issue_token` answers once: the token itself, which kitshn never shows again. */
export interface IssuedToken {
  readonly token: string;
  readonly memberId: string;
  readonly endsAt: number;
}

export interface IssueTokenInput {
  readonly name: string;
  /** Days until the token ends: 1 to 365 (matches `proxy.issue_token`). */
  readonly expiresInDays: number;
  readonly rules?: readonly ProxyRouteRule[];
}

/** The off-mesh tokens of a proxy (`/join/proxy/<cardId>/*`). Each refusal throws `PluginOpRefused` with its text. */
export interface ProxyTokensSource {
  readonly list: (cardId: CardId) => Promise<readonly ProxyToken[]>;
  readonly issue: (cardId: CardId, input: IssueTokenInput) => Promise<IssuedToken>;
  readonly revoke: (cardId: CardId, memberId: string) => Promise<void>;
}

/** `proxy.configure`, and the issued tokens when the Worker offers them. A refusal or an Ask throws `PluginOpRefused`. */
export interface EndpointsSource {
  readonly configure: (cardId: CardId, endpoint: EndpointInput) => Promise<void>;
  /** Missing: no Issued proxy tokens section (an older Worker, or a test). */
  readonly tokens?: ProxyTokensSource;
}

/**
 * The input of `proxy.configure`: the card of the secret goes as `vaultId`, which the Worker keeps as a `uses` link.
 * One secret header goes as one object, as before; more go as a list.
 */
export function configureInput(cardId: CardId, endpoint: EndpointInput) {
  const { auth, moreAuth = [], ...rest } = endpoint;
  if (auth === undefined) return { cardId, proxy: rest };
  const { storeId, ...key } = auth;
  return {
    cardId,
    proxy: { ...rest, auth: moreAuth.length === 0 ? key : [key, ...moreAuth] },
    ...(storeId === cardId ? {} : { vaultId: storeId }),
  };
}

const isRule = (value: unknown): value is ProxyRouteRule =>
  isRecord(value) &&
  typeof value.path === "string" &&
  Array.isArray(value.methods) &&
  value.methods.length > 0 &&
  value.methods.every((method) => isMethod(method));

/** One row of `proxy.list_tokens`, or null for a row that it cannot read. */
function decodeToken(value: unknown): ProxyToken | null {
  if (!isRecord(value)) return null;
  const memberId = typeof value.memberId === "string" ? value.memberId : null;
  const endsAt = value.endsAt === null ? null : typeof value.endsAt === "number" ? value.endsAt : undefined;
  if (memberId === null || endsAt === undefined) return null;
  return {
    memberId,
    name: typeof value.name === "string" && value.name !== "" ? value.name : memberId,
    endsAt,
    ...(typeof value.active === "boolean" ? { active: value.active } : {}),
    createdAt: typeof value.createdAt === "number" ? value.createdAt : null,
    rules: Array.isArray(value.rules) && value.rules.every(isRule) ? value.rules : null,
  };
}

export function decodeTokens(data: unknown): ProxyToken[] {
  const rows = isRecord(data) && Array.isArray(data.tokens) ? data.tokens : null;
  if (rows === null) throw new Error(`${LIST_TOKENS_OP}: no tokens list`);
  return rows
    .flatMap((row) => decodeToken(row) ?? [])
    .sort((a, b) => (a.endsAt ?? Number.POSITIVE_INFINITY) - (b.endsAt ?? Number.POSITIVE_INFINITY));
}

export function decodeIssued(data: unknown): IssuedToken {
  if (
    !isRecord(data) ||
    typeof data.token !== "string" ||
    !data.token.startsWith(PROXY_TOKEN_PREFIX) ||
    typeof data.memberId !== "string" ||
    typeof data.endsAt !== "number"
  )
    throw new Error(`${ISSUE_TOKEN_OP}: no token in the answer`);
  return { token: data.token, memberId: data.memberId, endsAt: data.endsAt };
}

export const httpProxyTokens: ProxyTokensSource = {
  async list(cardId) {
    return decodeTokens(pluginData(await callPluginOpWithPasskey(LIST_TOKENS_OP, { cardId })));
  },
  async issue(cardId, input) {
    return decodeIssued(pluginData(await callPluginOpWithPasskey(ISSUE_TOKEN_OP, { cardId, ...input })));
  },
  async revoke(cardId, memberId) {
    pluginData(await callPluginOpWithPasskey(REVOKE_TOKEN_OP, { cardId, memberId }));
  },
};

export const httpEndpoints: EndpointsSource = {
  async configure(cardId, endpoint) {
    pluginData(await callPluginOpWithPasskey(ENDPOINT_CONFIGURE_OP, configureInput(cardId, endpoint)));
  },
  tokens: httpProxyTokens,
};

/** `/join/proxy/<cardId>` on the admin host: where an issued token calls the proxy from outside the mesh. */
export const joinProxyPath = (cardId: string) => `/join/proxy/${cardId}`;

/** The end of a lifetime from now, capped at `PROXY_TOKEN_MAX_TTL_MS`. */
export const tokenEndsAt = (lifetime: TokenLifetime, now: number) =>
  now + Math.min(lifetimeMs(lifetime), PROXY_TOKEN_MAX_TTL_MS);

/** An example call of an issued token, for the one-time reveal. */
export const tokenCurl = (origin: string, cardId: string, token: string) =>
  `curl -H "Authorization: Bearer ${token}" ${origin}${joinProxyPath(cardId)}/<path>`;

/** `/proxy/<cardId>` on the admin host: the proxy route (`proxyPath`). */
export const proxyPath = (cardId: string) => `/proxy/${cardId}`;

const isMethod = (value: unknown): value is ProxyMethod =>
  (PROXY_METHODS as readonly unknown[]).includes(value);
const isText = (value: unknown): value is string => typeof value === "string";

/**
 * The config of the `proxy` capability of a card, or null while it has none. The Worker decodes it on
 * `proxy.configure`, so this checks the outer shape only and drops a field it cannot read.
 */
export function endpointOf(card: Card): ProxyConfig | null {
  const raw = capabilityConfig(card, "proxy");
  const grantedBy = card.capabilities.proxy?.grantedBy ?? null;
  const storeId = linksOf(card, "uses")[0]?.toCardId ?? card.id;
  if (!isRecord(raw) || !isText(raw.baseUrl) || !URL.canParse(raw.baseUrl)) return null;
  const auths = (Array.isArray(raw.auth) ? raw.auth : raw.auth === undefined ? [] : [raw.auth]).flatMap(
    (each): ProxyAuthHeader[] =>
      isRecord(each) && isText(each.key) && isText(each.header)
        ? [{ key: each.key, header: each.header, ...(isText(each.prefix) ? { prefix: each.prefix } : {}) }]
        : [],
  );
  const [auth, ...moreAuth] = auths;
  const headers = raw.headers;
  const methods = raw.methods;
  const rules = raw.rules;
  const expose = raw.exposeHeaders;
  return {
    baseUrl: raw.baseUrl,
    ...(auth === undefined ? {} : { auth: { storeId, ...auth } }),
    ...(moreAuth.length === 0 ? {} : { moreAuth }),
    ...(isRecord(headers)
      ? {
          headers: Object.fromEntries(
            Object.entries(headers).filter((entry): entry is [string, string] => isText(entry[1])),
          ),
        }
      : {}),
    ...(Array.isArray(methods) && methods.length > 0 && methods.every(isMethod) ? { methods } : {}),
    ...(Array.isArray(rules) && rules.length > 0 && rules.every(isRule) ? { rules } : {}),
    ...(Array.isArray(expose) && expose.length > 0 && expose.every(isText) ? { exposeHeaders: expose } : {}),
    ...(grantedBy === null ? {} : { grantedBy }),
  };
}

/** The line of an endpoint tile in place of an address: its upstream host and key header, or "Not configured". */
export function endpointLine(card: Card): string | null {
  if (cardLook(card) !== "proxy") return null;
  const config = endpointOf(card);
  if (config === null) return "Not configured";
  const host = new URL(config.baseUrl).host;
  if (config.auth === undefined) return `${host} · no key`;
  const more = config.moreAuth?.length ?? 0;
  return `${host} · ${config.auth.header.toLowerCase()}${more > 0 ? ` +${more}` : ""}`;
}

/**
 * `proxySlug`: the loopback mesh name of a proxy card, its name as a DNS label with the last 6 letters and digits of
 * its card id (`Anthropic API` on `card-7f3a1b` gives `anthropic-api-7f3a1b`), or null when nothing of the name is left.
 */
export function proxySlug(cardId: string, name: string): string | null {
  if (name.trim() === "") return null;
  const base = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "")
    .join("-");
  if (base === "") return null;
  const tag = cardId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(-6);
  if (tag === "" || base === tag || base.endsWith(`-${tag}`)) {
    const slug = base.slice(0, 63).replace(/-+$/, "");
    return slug === "" ? null : slug;
  }
  const trimmed = base.slice(0, 63 - 1 - tag.length).replace(/-+$/, "");
  return trimmed === "" ? tag : `${trimmed}-${tag}`;
}

/**
 * The loopback mesh address of the card on a machine with a `use` Wire to it. The mesh falls back to the card id when
 * two peers share a slug (mesh.ts `meshRoutes`), so the card id always works too.
 */
export const meshUrl = (card: Card, port = MESH_PORT) =>
  `http://${proxySlug(card.id, card.name) ?? card.id.toLowerCase()}.kitshn.localhost:${port}`;

// ── The form ────────────────────────────────────────────────────────────────

export interface HeaderRow {
  readonly name: string;
  readonly value: string;
}

/** One more secret header of the form, from the same card as the API key. */
export interface AuthRow {
  readonly key: string;
  readonly header: string;
  readonly prefix: string;
}

/** One route rule of the form. */
export interface RuleRow {
  readonly methods: readonly ProxyMethod[];
  readonly path: string;
}

/** The editable form of a config: every field as text, so a half-typed value stays as typed. */
export interface EndpointForm {
  readonly baseUrl: string;
  readonly useKey: boolean;
  readonly storeId: string | null;
  readonly key: string;
  readonly header: string;
  readonly prefix: string;
  readonly methods: readonly ProxyMethod[];
  readonly headers: readonly HeaderRow[];
  /** The secret headers after the first one, from the same card. */
  readonly moreAuth: readonly AuthRow[];
  /** Empty: callers use any path with `methods`. */
  readonly rules: readonly RuleRow[];
  /** The extra response headers, as typed: names split by commas or spaces. */
  readonly exposeHeaders: string;
}

export const formOf = (config: ProxyConfig | null): EndpointForm => ({
  baseUrl: config?.baseUrl ?? "",
  useKey: config === null || config.auth !== undefined,
  storeId: config?.auth?.storeId ?? null,
  key: config?.auth?.key ?? "",
  header: config?.auth?.header ?? "x-api-key",
  prefix: config?.auth?.prefix ?? "",
  methods: config?.methods ?? PROXY_METHODS,
  headers: Object.entries(config?.headers ?? {}).map(([name, value]) => ({ name, value })),
  moreAuth: (config?.moreAuth ?? []).map((each) => ({
    key: each.key,
    header: each.header,
    prefix: each.prefix ?? "",
  })),
  rules: (config?.rules ?? []).map((rule) => ({ methods: rule.methods, path: rule.path })),
  exposeHeaders: (config?.exposeHeaders ?? []).join(", "),
});

/** The problems of a form, by field. The Worker checks the rest (public host, reserved zones, header rules). */
export interface FormProblems {
  readonly baseUrl?: string;
  readonly storeId?: string;
  readonly key?: string;
  readonly header?: string;
  readonly methods?: string;
  readonly headers?: string;
  readonly moreAuth?: string;
  readonly rules?: string;
  readonly exposeHeaders?: string;
}

/** `HEADER_NAME` of the plugin: RFC 9110 token characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** The `key` pattern of `EndpointAuth`. */
const STORE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function baseUrlProblem(text: string): string | undefined {
  if (text.trim() === "") return "Give the https address of the API.";
  if (!URL.canParse(text)) return "This is no URL.";
  if (text.includes("?") || text.includes("#")) return "The base URL has no query and no fragment.";
  const url = new URL(text);
  if (url.protocol !== "https:") return "kitshn calls https APIs only.";
  if (url.username !== "" || url.password !== "")
    return "Put the key in the secrets of a card, not in the URL.";
  return undefined;
}

/**
 * Why a rule path is no route, or undefined. A rule names an exact path or a segment prefix that ends in `/*`; the
 * Worker matches it against the final upstream path, so a path never holds a query, an encoded slash, `;` or a
 * dot segment.
 */
export function rulePathProblem(path: string): string | undefined {
  if (path === "") return "Give a path, such as /v1/messages or /v1/*.";
  if (!path.startsWith("/")) return `${path} does not start with /.`;
  if (path.length > 512) return "A path has at most 512 characters.";
  const exact = path.endsWith("/*") ? path.slice(0, -2) : path;
  if (exact.includes("*")) return `${path}: only a final /* matches a prefix.`;
  if (/[?#;\s\\]/.test(exact)) return `${path} holds a query, ;, a space or a backslash.`;
  if (/%(2f|5c|2e)/i.test(exact)) return `${path} holds an encoded slash or dot.`;
  if (exact.split("/").some((segment) => segment.startsWith(".")))
    return `${path} holds a segment that starts with a dot.`;
  return undefined;
}

export function rulesProblem(rules: readonly RuleRow[]): string | undefined {
  if (rules.length > MAX_PROXY_RULES) return `At most ${MAX_PROXY_RULES} rules.`;
  for (const rule of rules) {
    const problem = rulePathProblem(rule.path.trim());
    if (problem !== undefined) return problem;
    if (rule.methods.length === 0) return `${rule.path.trim()} allows no method.`;
  }
  const keys = rules.map(
    (rule) =>
      `${PROXY_METHODS.filter((method) => rule.methods.includes(method)).join(",")} ${rule.path.trim()}`,
  );
  return new Set(keys).size === keys.length ? undefined : "Two rules are the same.";
}

/** The names of an `exposeHeaders` text: lower case, split by commas or spaces, empty parts dropped. */
export const exposeNames = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");

export function exposeProblem(text: string): string | undefined {
  const names = exposeNames(text);
  if (names.length > MAX_EXPOSE_HEADERS) return `At most ${MAX_EXPOSE_HEADERS} response headers.`;
  const bad = names.find((name) => !HEADER_NAME.test(name));
  if (bad !== undefined) return `${bad} is no header name.`;
  const forbidden = names.find(
    (name) =>
      (FORBIDDEN_EXPOSE_HEADERS as readonly string[]).includes(name) ||
      name.startsWith("access-control-") ||
      name.startsWith("x-kitshn-"),
  );
  if (forbidden !== undefined)
    return `kitshn never passes on ${forbidden}: it would change the security of this host.`;
  return new Set(names).size === names.length ? undefined : "A response header is named twice.";
}

export function formProblems(form: EndpointForm): FormProblems {
  const names = form.headers.map((row) => row.name.trim().toLowerCase());
  const header = form.header.trim();
  const headerProblem = !form.useKey
    ? undefined
    : !HEADER_NAME.test(header)
      ? "Give a header name, such as x-api-key or authorization."
      : undefined;
  const rowsProblem =
    form.headers.length > MAX_FIXED_HEADERS
      ? `At most ${MAX_FIXED_HEADERS} fixed headers.`
      : names.some((name) => !HEADER_NAME.test(name))
        ? "Each fixed header needs a name of letters, digits and -."
        : names.includes("authorization")
          ? "A fixed header is no secret: send authorization as the API key."
          : new Set(names).size !== names.length
            ? "Two fixed headers have the same name."
            : form.useKey && names.includes(header.toLowerCase())
              ? `The API key already sets ${header.toLowerCase()}.`
              : undefined;
  const problems: Record<string, string | undefined> = {
    baseUrl: baseUrlProblem(form.baseUrl.trim()),
    storeId: form.useKey && form.storeId === null ? "Pick the card that holds the key." : undefined,
    key:
      form.useKey && !STORE_KEY.test(form.key.trim())
        ? "Give the key name in the store, such as ANTHROPIC_API_KEY."
        : undefined,
    header: headerProblem,
    methods: form.rules.length === 0 && form.methods.length === 0 ? "Allow at least one method." : undefined,
    headers: rowsProblem,
    moreAuth: moreAuthProblem(form, names),
    rules: rulesProblem(form.rules),
    exposeHeaders: exposeProblem(form.exposeHeaders),
  };
  return Object.fromEntries(Object.entries(problems).filter(([, value]) => value !== undefined));
}

function moreAuthProblem(form: EndpointForm, fixed: readonly string[]): string | undefined {
  if (!form.useKey || form.moreAuth.length === 0) return undefined;
  if (form.moreAuth.length + 1 > MAX_AUTH_HEADERS) return `At most ${MAX_AUTH_HEADERS} secret headers.`;
  for (const row of form.moreAuth) {
    if (!STORE_KEY.test(row.key.trim())) return "Give each secret header a key name in the store.";
    if (!HEADER_NAME.test(row.header.trim())) return "Give each secret header a header name.";
  }
  const headers = [form.header, ...form.moreAuth.map((row) => row.header)].map((name) =>
    name.trim().toLowerCase(),
  );
  if (new Set(headers).size !== headers.length) return "Two secret headers have the same name.";
  const clash = headers.find((name) => fixed.includes(name));
  return clash === undefined ? undefined : `A fixed header already sets ${clash}.`;
}

/** The input of `proxy.configure` for a form with no problems. Methods in their fixed order; all of them as none. */
export function inputOf(form: EndpointForm): EndpointInput {
  const methods = PROXY_METHODS.filter((method) => form.methods.includes(method));
  const headers = form.headers.map((row) => [row.name.trim(), row.value] as const);
  return {
    baseUrl: form.baseUrl.trim(),
    ...(form.useKey && form.storeId !== null
      ? {
          auth: {
            storeId: form.storeId,
            key: form.key.trim(),
            header: form.header.trim(),
            ...(form.prefix === "" ? {} : { prefix: form.prefix }),
          },
        }
      : {}),
    ...(form.useKey && form.storeId !== null && form.moreAuth.length > 0
      ? {
          moreAuth: form.moreAuth.map((row) => ({
            key: row.key.trim(),
            header: row.header.trim(),
            ...(row.prefix === "" ? {} : { prefix: row.prefix }),
          })),
        }
      : {}),
    ...(headers.length === 0 ? {} : { headers: Object.fromEntries(headers) }),
    // With rules, each rule names its own methods.
    ...(form.rules.length > 0 || methods.length === PROXY_METHODS.length ? {} : { methods }),
    ...(form.rules.length === 0 ? {} : { rules: rulesOf(form.rules) }),
    ...(exposeNames(form.exposeHeaders).length === 0
      ? {}
      : { exposeHeaders: exposeNames(form.exposeHeaders) }),
  };
}

/** The rules of a form, each with its methods in their fixed order and its path trimmed. */
export const rulesOf = (rows: readonly RuleRow[]): ProxyRouteRule[] =>
  rows.map((row) => ({
    methods: PROXY_METHODS.filter((method) => row.methods.includes(method)),
    path: row.path.trim(),
  }));
