// The proxy of `proxy` cards (plugins/proxy.ts): `/proxy/<cardId>/<path>` on the admin host goes to
// `<baseUrl>/<path>` with the API key that the kernel reads from the vault of the card (itself, or its `uses` link).
// The kernel decides who may call and hands the Worker the headers to add (`resolveProxy`); the Worker streams both
// bodies (`serveProxy`).
// The key never reaches the caller: no redirect is followed, and the caller's own credentials never go upstream.
import {
  evaluateRule,
  cardTarget,
  secretReadOp,
  type CardId,
  type Graph,
  type MemberId,
  type PauseMode,
} from "@kitshn/core";
import { Schema } from "effect";
import {
  PROXY_METHODS,
  PROXY_CALL_OP,
  PROXY_ROUTE,
  proxyConfigOf,
  proxyVaultOf,
  normalizeBaseUrl,
  type ProxyMethod,
} from "../plugins/proxy.ts";
import { CardIdSchema, PluginError } from "../plugins/contract.ts";
import { grantRuns, type SecretRef } from "@kitshn/core/active-site";
import type { VerifiedIdentity } from "../plugins/contract.ts";

/** A header that kitshn adds to an endpoint call. An object, not a tuple, so it keeps its type over RPC. */
export interface InjectedHeader {
  readonly name: string;
  readonly value: string;
}

/** Where a call goes, or why it does not. `headers` go on last, so no caller header overrides them. */
export type ProxyTarget =
  | {
      readonly ok: true;
      readonly baseUrl: string;
      readonly headers: readonly InjectedHeader[];
    }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export interface ProxyResolveDeps {
  readonly graph: Graph;
  readonly pauseMode: PauseMode;
  readonly now: number;
  /** The hosts of kitshn itself: no endpoint calls them, even with a config from before a host move. */
  readonly reservedHosts: readonly string[];
  /** The DNS zones managed by kitshn (primary + extra zones): no endpoint calls hosts inside them. */
  readonly reservedZones?: readonly string[];
  /** One secret of a card as `memberId` reads it (`secrets.read`). Throws a `PluginError` when it cannot. */
  readonly readSecret: (memberId: MemberId, ref: SecretRef) => Promise<string>;
}

const refuse = (status: number, code: string, message: string): ProxyTarget => ({
  ok: false,
  status,
  code,
  message,
});

const isMethod = (method: string): method is ProxyMethod =>
  (PROXY_METHODS as readonly string[]).includes(method);

/**
 * Whether `caller` may send `method` to the proxy `cardId` now, and with which headers. The caller needs full `use`
 * (or a Wire that names `proxy.call`) with no passkey and no Ask, because a streamed call cannot wait for either.
 * The Member who configured the proxy must still read its key on the vault (`secrets.read.<KEY>`), so a `uses` link
 * never reaches past the Wires of the vault.
 */
export async function resolveProxy(
  deps: ProxyResolveDeps,
  caller: MemberId,
  cardId: string,
  method: string,
): Promise<ProxyTarget> {
  const { graph, now } = deps;
  if (deps.pauseMode !== "off") return refuse(503, "paused", "kitshn is paused, so no proxy answers.");
  const card = graph.cards.get(cardId as CardId);
  // Check the caller's rule before distinguishing missing vs non-endpoint cards so callers without `use` cannot probe
  // which card ids exist on the map.
  if (card === undefined) return refuse(403, "refused", `Refused: needs use on card:${cardId}.`);
  const decision = evaluateRule(
    graph,
    {
      caller,
      passkey: false,
      requirements: [{ ...cardTarget(card.id), level: "use", op: PROXY_CALL_OP }],
    },
    now,
  );
  if (decision.verdict === "ask")
    return refuse(
      403,
      "refused",
      `Your Wire on ${cardId} asks for an approval, which a streamed proxy call cannot wait for. Ask for a Wire with no approval.`,
    );
  if (decision.verdict !== "run")
    return decision.reason === "missing" && decision.passkeyHelps
      ? refuse(403, "passkey", `Your Wire on ${cardId} needs a passkey, which a proxy call cannot prove.`)
      : refuse(403, "refused", `Refused: needs use on card:${cardId}.`);
  const proxy = card.capabilities.proxy;
  if (proxy === undefined) return refuse(404, "not-found", `No proxy ${cardId}.`);
  const config = proxyConfigOf(card);
  if (config === null)
    return refuse(409, "invalid", `The proxy ${cardId} has no config: run proxy.configure first.`);
  const methods: readonly string[] = config.methods ?? PROXY_METHODS;
  if (!isMethod(method) || !methods.includes(method))
    return refuse(405, "invalid", `The proxy ${cardId} takes ${methods.join(", ")}, not ${method}.`);
  const base = normalizeBaseUrl(config.baseUrl, deps.reservedHosts, deps.reservedZones ?? []);
  if ("problem" in base) return refuse(502, "unsafe", base.problem);
  const headers: InjectedHeader[] = Object.entries(config.headers ?? {}).map(([name, value]) => ({
    name,
    value,
  }));
  const { auth } = config;
  if (auth !== undefined) {
    const vaultId = proxyVaultOf(card);
    if (!graph.cards.has(vaultId) || proxy.grantedBy === null)
      return refuse(502, "store", `The proxy ${cardId} is misconfigured.`);
    if (!grantRuns(graph, proxy.grantedBy, vaultId, "control", secretReadOp(auth.key), now))
      return refuse(
        403,
        "refused",
        `The Member who configured ${cardId} no longer reads its secret ${auth.key}; run proxy.configure again.`,
      );
    let secret: string;
    try {
      secret = await deps.readSecret(proxy.grantedBy as MemberId, { storeId: vaultId, key: auth.key });
    } catch (error) {
      if (!(error instanceof PluginError)) throw error;
      return refuse(502, "store", `The proxy ${cardId} could not read its secret.`);
    }
    // A key with a line break would split the header, so it never goes out.
    if (/\p{Cc}/u.test(secret))
      return refuse(502, "store", `The secret of proxy ${cardId} holds control characters.`);
    headers.push({ name: auth.header, value: `${auth.prefix ?? ""}${secret}` });
  }
  return { ok: true, baseUrl: base.url, headers };
}

// ── The Worker side ──────────────────────────────────────────────────────────

/** Headers of one hop, which neither direction passes on. */
const HOP_HEADERS: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
]);

/**
 * Caller headers that never go upstream: its credentials (the Access token and cookie, any `authorization`), what
 * Cloudflare and kitshn add about it, and the browser's view of the admin host.
 */
const CALLER_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "cookie",
  "authorization",
  "origin",
  "referer",
  "forwarded",
  "x-real-ip",
  "kitshn-audit-name",
]);
const CALLER_PREFIXES = ["cf-", "x-forwarded-", "x-kitshn-"];

/** The request headers that go upstream: the caller's minus `CALLER_HEADERS`, then the config's, which win. */
export function upstreamHeaders(incoming: Headers, inject: readonly InjectedHeader[]): Headers {
  const injected = new Set(inject.map(({ name }) => name.toLowerCase()));
  const headers = new Headers();
  for (const [name, value] of incoming) {
    if (HOP_HEADERS.has(name) || CALLER_HEADERS.has(name) || injected.has(name)) continue;
    if (CALLER_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    headers.append(name, value);
  }
  for (const { name, value } of inject) headers.set(name, value);
  return headers;
}

/**
 * Safe upstream response headers allowed onto the admin origin. Using an allowlist blocks `set-cookie`,
 * `clear-site-data`, `nel`, `report-to`, `reporting-endpoints`, `www-authenticate`, `location`, `refresh`, `link`,
 * `service-worker-allowed`, and CORS/CSP/HSTS headers from affecting the admin host.
 */
const ALLOWED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "content-encoding",
  "content-language",
  "content-disposition",
  "content-range",
  "accept-ranges",
  "vary",
  "date",
  "etag",
  "last-modified",
  "retry-after",
  "age",
  "expires",
  "request-id",
  "x-request-id",
  "x-correlation-id",
  "traceparent",
  "tracestate",
  "cf-ray",
  "x-amzn-requestid",
  "x-amz-request-id",
  "x-total-count",
  "x-page",
  "x-per-page",
  "x-next-page",
]);
const ALLOWED_RESPONSE_PREFIXES = [
  "x-ratelimit-",
  "ratelimit-",
  "anthropic-",
  "openai-",
  "x-openai-",
  "stripe-",
  "x-github-",
];

/**
 * The answer headers that go back: only allowlisted API metadata headers, plus strict sandbox/no-store headers so no
 * upstream response can act on the admin origin.
 */
export function downstreamHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of upstream) {
    if (
      ALLOWED_RESPONSE_HEADERS.has(name) ||
      ALLOWED_RESPONSE_PREFIXES.some((prefix) => name.startsWith(prefix))
    )
      headers.append(name, value);
  }
  headers.set("content-security-policy", "sandbox; default-src 'none'; frame-ancestors 'none'");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("cache-control", "no-store");
  return headers;
}

/**
 * The upstream URL of `rest` (the path after the card id, `""` or `/...`) and `search`, or null when it would leave
 * `baseUrl`. The request URL is already normalized, so `..` is gone; the check still holds for any other trick.
 */
export function upstreamUrl(baseUrl: string, rest: string, search: string): URL | null {
  if (rest !== "" && !rest.startsWith("/")) return null;
  const base = new URL(baseUrl);
  const basePath = base.pathname === "/" ? "" : base.pathname;
  // When the base URL pins a path prefix (such as `/v1`), refuse encoded path separators so an upstream that decodes
  // `%2f` or `%5c` before routing cannot be walked out of the prefix.
  if (basePath !== "" && /%2f|%5c/i.test(rest)) return null;
  const text = `${baseUrl}${rest}${search}`;
  if (!URL.canParse(text)) return null;
  const target = new URL(text);
  const inside =
    target.pathname === basePath || target.pathname.startsWith(`${basePath}/`) || basePath === "";
  return target.origin === base.origin && inside && target.username === "" && target.password === ""
    ? target
    : null;
}

export interface ProxyServeDeps {
  readonly verify: (request: Request) => Promise<VerifiedIdentity | null>;
  readonly resolve: (identity: VerifiedIdentity, cardId: string, method: string) => Promise<ProxyTarget>;
  readonly fetch: (request: Request) => Promise<Response>;
}

const isCardId = Schema.is(CardIdSchema);

const fail = (status: number, code: string, message: string) =>
  Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );

/**
 * Whether a browser sent this from another site: an `Origin` of another page, or a `Sec-Fetch-Site` of another site.
 * A CLI, an SDK or the loopback mesh of a daemon sends neither, or the admin origin.
 */
function fromOtherSite(request: Request, origin: string): boolean {
  const from = request.headers.get("origin");
  if (from !== null && from !== origin) return true;
  const site = request.headers.get("sec-fetch-site");
  return site === "cross-site" || site === "same-site";
}

/** Serves `/proxy/<cardId>` and `/proxy/<cardId>/<path>` on the admin host. */
export async function serveProxy(request: Request, deps: ProxyServeDeps): Promise<Response> {
  const url = new URL(request.url);
  const tail = url.pathname.slice(PROXY_ROUTE.length);
  const slash = tail.indexOf("/");
  const cardId = slash < 0 ? tail : tail.slice(0, slash);
  const rest = slash < 0 ? "" : tail.slice(slash);
  if (!isCardId(cardId)) return fail(404, "not-found", "Call /proxy/<cardId>/<path>.");
  // The admin login is a cookie of the whole host, so another site must not spend the key with it.
  if (fromOtherSite(request, url.origin))
    return fail(403, "refused", "A proxy answers no request from another site.");
  if (request.headers.get("upgrade") !== null)
    return fail(400, "invalid", "A proxy does not take WebSockets.");
  const identity = await deps.verify(request);
  if (identity === null) return fail(401, "refused", "Sign in first.");
  const target = await deps.resolve(identity, cardId, request.method);
  if (!target.ok) return fail(target.status, target.code, target.message);
  const upstream = upstreamUrl(target.baseUrl, rest, url.search);
  if (upstream === null) return fail(400, "invalid", `The path ${rest} leaves the proxy ${cardId}.`);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let answer: Response;
  try {
    answer = await deps.fetch(
      new Request(upstream, {
        method: request.method,
        headers: upstreamHeaders(request.headers, target.headers),
        // Never follow a redirect: the next host would get the key.
        redirect: "manual",
        // Never share Cloudflare's subrequest cache across authenticated callers/keys.
        cache: "no-store",
        // `duplex` lets Node stream a request body; workerd streams it anyway.
        ...(hasBody ? { body: request.body, duplex: "half" } : {}),
      }),
    );
  } catch {
    // The error text could name the request, so the caller gets none of it.
    return fail(502, "upstream", `The upstream of the proxy ${cardId} did not answer.`);
  }
  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers: downstreamHeaders(answer.headers),
  });
}
