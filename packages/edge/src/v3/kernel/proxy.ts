// The proxy of `proxy` cards (plugins/proxy.ts): `/proxy/<cardId>/<path>` on the admin host goes to
// `<baseUrl>/<path>` with the API keys that the kernel reads from the vault of the card (itself, or its `uses` link).
// The kernel decides who may call, where the call goes and which headers to add (`resolveProxy`, `proxyTarget`); the
// Worker streams both bodies (`serveProxy`, and `serveProxyToken` for `/join/proxy/<cardId>/<path>`).
// The key never reaches the caller: no redirect is followed, and the caller's own credentials never go upstream.
import {
  PROXY_CALL_OP,
  PROXY_METHODS,
  cardTarget,
  secretReadOp,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type PauseMode,
  type ProxyMethod,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { Schema } from "effect";
import {
  PROXY_ROUTE,
  proxyAuthsOf,
  proxyConfigOf,
  proxyVaultOf,
  normalizeBaseUrl,
  ruleMatches,
  type ProxyRouteRule,
} from "../plugins/proxy.ts";
import { CardIdSchema, PluginError } from "../plugins/contract.ts";
import { grantRuns, type SecretRef } from "@kitshn/core/active-site";
import type { VerifiedIdentity } from "../plugins/contract.ts";
import { fromOtherSite } from "./router.ts";
import { PROXY_TOKEN_ROUTE, proxyGrantOf, verifyProxyGrant } from "./proxy-tokens.ts";

/** A header that kitshn adds to an endpoint call. An object, not a tuple, so it keeps its type over RPC. */
export interface InjectedHeader {
  readonly name: string;
  readonly value: string;
}

/**
 * Where a call goes, or why it does not. `url` is the whole upstream URL, already checked against the routes of the
 * proxy; `headers` go on last, so no caller header overrides them; `exposeHeaders` are the extra answer headers.
 */
export type ProxyTarget =
  | {
      readonly ok: true;
      readonly baseUrl: string;
      readonly url: string;
      readonly headers: readonly InjectedHeader[];
      readonly exposeHeaders?: readonly string[];
    }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

/** The path after the card id (`""` or `/...`) and the query of one call. */
export interface ProxyRoute {
  readonly rest: string;
  readonly search: string;
}
const ROOT: ProxyRoute = { rest: "", search: "" };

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

/** The refusal of a caller that may not call `cardId`, which reads the same for a card that does not exist. */
export const notAllowed = (cardId: string) => refuse(403, "refused", `Refused: needs use on card:${cardId}.`);

/**
 * Why an upstream path cannot be checked against route rules, or null: a `;` (a Tomcat or Spring `..;` walks out of a
 * prefix), a segment that starts with a dot (`.`, `..`, `.env`, or its encoded `%2e`), or an encoded separator.
 */
export function routePathProblem(pathname: string): string | null {
  if (pathname.includes(";")) return "a path with ; reaches no route";
  if (/%2f|%5c/i.test(pathname) || pathname.includes("\\"))
    return "a path with an encoded / or \\ reaches no route";
  if (
    pathname
      .split("/")
      .slice(1)
      .some((segment) => segment.startsWith(".") || /^%2e/i.test(segment))
  )
    return "a path with a segment that starts with a dot reaches no route";
  return null;
}

/**
 * Whether `caller` may send a call to the proxy `cardId` now. The caller needs full `use` (or a Wire that names
 * `proxy.call`) with no passkey and no Ask, because a streamed call cannot wait for either.
 */
export function proxyCallRefusal(
  graph: Graph,
  caller: MemberId,
  cardId: string,
  now: number,
): ProxyTarget | null {
  const decision = evaluateRule(
    graph,
    {
      caller,
      passkey: false,
      requirements: [{ ...cardTarget(cardId as CardId), level: "use", op: PROXY_CALL_OP }],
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
      : notAllowed(cardId);
  return null;
}

/**
 * Whether `caller` may send `method` to the proxy `cardId` on `route` now, and with which headers (`proxyTarget`).
 * The caller's rule comes first (`proxyCallRefusal`), so a caller with no `use` cannot probe which cards exist.
 */
export async function resolveProxy(
  deps: ProxyResolveDeps,
  caller: MemberId,
  cardId: string,
  method: string,
  route: ProxyRoute = ROOT,
): Promise<ProxyTarget> {
  const { graph, now } = deps;
  if (deps.pauseMode !== "off") return refuse(503, "paused", "kitshn is paused, so no proxy answers.");
  const card = graph.cards.get(cardId as CardId);
  if (card === undefined) return notAllowed(cardId);
  const refused = proxyCallRefusal(graph, caller, cardId, now);
  if (refused !== null) return refused;
  return proxyTarget(deps, card, method, route, null);
}

/**
 * The upstream call of an authorized caller: the URL of `route` below the base URL, checked against the routes of the
 * proxy (`rules`, else its `methods`) and against `narrower` rules too (those of a token), and the secret headers.
 * The Member who configured the proxy must still read each key on the vault (`secrets.read.<KEY>`), so a `uses` link
 * never reaches past the Wires of the vault.
 */
export async function proxyTarget(
  deps: ProxyResolveDeps,
  card: Card,
  method: string,
  route: ProxyRoute,
  narrower: readonly ProxyRouteRule[] | null,
): Promise<ProxyTarget> {
  const { graph, now } = deps;
  const cardId = card.id;
  const proxy = card.capabilities.proxy;
  if (proxy === undefined) return refuse(404, "not-found", `No proxy ${cardId}.`);
  const config = proxyConfigOf(card);
  if (config === null)
    return refuse(409, "invalid", `The proxy ${cardId} has no config: run proxy.configure first.`);
  const base = normalizeBaseUrl(config.baseUrl, deps.reservedHosts, deps.reservedZones ?? []);
  if ("problem" in base) return refuse(502, "unsafe", base.problem);
  const upstream = upstreamUrl(base.url, route.rest, route.search);
  if (upstream === null) return refuse(400, "invalid", `The path ${route.rest} leaves the proxy ${cardId}.`);
  if (!isMethod(method)) return refuse(405, "invalid", `The proxy ${cardId} takes no ${method}.`);
  const basePath = new URL(base.url).pathname;
  if (config.rules !== undefined || narrower !== null || (basePath !== "" && basePath !== "/")) {
    // Rules and a non-empty base path match the final upstream path, so nothing an upstream decodes later may walk out.
    const problem = routePathProblem(upstream.pathname);
    if (problem !== null) return refuse(400, "invalid", `The proxy ${cardId}: ${problem}.`);
  }
  if (config.rules !== undefined) {
    if (!config.rules.some((rule) => ruleMatches(rule, method, upstream.pathname)))
      return refuse(403, "route", `The proxy ${cardId} takes no ${method} ${upstream.pathname}.`);
  } else {
    const methods: readonly string[] = config.methods ?? PROXY_METHODS;
    if (!methods.includes(method))
      return refuse(405, "invalid", `The proxy ${cardId} takes ${methods.join(", ")}, not ${method}.`);
  }
  if (narrower !== null && !narrower.some((rule) => ruleMatches(rule, method, upstream.pathname)))
    return refuse(403, "route", `This token takes no ${method} ${upstream.pathname}.`);
  const headers: InjectedHeader[] = Object.entries(config.headers ?? {}).map(([name, value]) => ({
    name,
    value,
  }));
  const auths = proxyAuthsOf(config);
  if (auths.length > 0) {
    const vaultId = proxyVaultOf(card);
    if (!graph.cards.has(vaultId) || proxy.grantedBy === null)
      return refuse(502, "store", `The proxy ${cardId} is misconfigured.`);
    for (const auth of auths) {
      if (!grantRuns(graph, proxy.grantedBy, vaultId, "control", secretReadOp(auth.key), now))
        return refuse(
          403,
          "refused",
          // A `use` caller never learns the name of the key (as `http-action.ts`).
          `The Member who configured ${cardId} no longer reads its secret; run proxy.configure again.`,
        );
    }
    for (const auth of auths) {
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
  }
  return {
    ok: true,
    baseUrl: base.url,
    url: upstream.href,
    headers,
    ...(config.exposeHeaders === undefined ? {} : { exposeHeaders: config.exposeHeaders }),
  };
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
 * Caller headers that never go upstream: its credentials (the Access token and cookie, any `authorization` or API key
 * header), what Cloudflare and kitshn add about it, the browser's view of the admin host, and method overrides, which
 * would let an upstream run another method than the routes allow.
 */
const CALLER_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "cookie",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "origin",
  "referer",
  "forwarded",
  "x-real-ip",
  "kitshn-audit-name",
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
]);
const CALLER_PREFIXES = ["cf-", "x-forwarded-", "x-kitshn-"];
/** A kitshn proxy token in any caller header never goes upstream, whatever the header's name. */
const TOKEN_MARK = /kitshn_proxy_/i;

/** The request headers that go upstream: the caller's minus `CALLER_HEADERS`, then the config's, which win. */
export function upstreamHeaders(incoming: Headers, inject: readonly InjectedHeader[]): Headers {
  const injected = new Set(inject.map(({ name }) => name.toLowerCase()));
  const headers = new Headers();
  for (const [name, value] of incoming) {
    if (HOP_HEADERS.has(name) || CALLER_HEADERS.has(name) || injected.has(name)) continue;
    if (CALLER_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    if (TOKEN_MARK.test(value)) continue;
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
 * The answer headers that go back: only allowlisted API metadata headers and the proxy's `exposeHeaders` (which its
 * config check keeps off cookies, CORS, CSP and the like), plus strict sandbox/no-store headers so no upstream
 * response can act on the admin origin.
 */
export function downstreamHeaders(upstream: Headers, expose: readonly string[] = []): Headers {
  const extra = new Set(expose.map((name) => name.toLowerCase()));
  const headers = new Headers();
  for (const [name, value] of upstream) {
    if (
      ALLOWED_RESPONSE_HEADERS.has(name) ||
      ALLOWED_RESPONSE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
      extra.has(name)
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

/** One proxied call as the Worker hands it to the kernel. */
export interface ProxyCall {
  readonly cardId: string;
  readonly method: string;
  readonly route: ProxyRoute;
  /** `ATTEST_HEADER`: the call acts as an attested subject of the machine (`K-701`). */
  readonly attest: string | null;
  /** `CARD_CALL_HEADER`: the machine sends the call for one of its Compose cards (signed card delegation). */
  readonly cardCall: string | null;
}

export interface ProxyServeDeps {
  readonly verify: (request: Request) => Promise<VerifiedIdentity | null>;
  readonly resolve: (identity: VerifiedIdentity, call: ProxyCall) => Promise<ProxyTarget>;
  readonly fetch: (request: Request) => Promise<Response>;
}

const isCardId = Schema.is(CardIdSchema);

const fail = (status: number, code: string, message: string) =>
  Response.json(
    { ok: false, error: { code, message } },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );

/** `<cardId>` and the rest of a proxy path below `prefix`. */
function splitPath(pathname: string, prefix: string): { readonly cardId: string; readonly rest: string } {
  const tail = pathname.slice(prefix.length);
  const slash = tail.indexOf("/");
  return { cardId: slash < 0 ? tail : tail.slice(0, slash), rest: slash < 0 ? "" : tail.slice(slash) };
}

/** Sends the call to `target.url` and streams the answer back with only the allowed headers. */
async function forward(
  request: Request,
  target: Extract<ProxyTarget, { ok: true }>,
  cardId: string,
  fetcher: (request: Request) => Promise<Response>,
): Promise<Response> {
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let answer: Response;
  try {
    answer = await fetcher(
      new Request(target.url, {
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
    headers: downstreamHeaders(answer.headers, target.exposeHeaders ?? []),
  });
}

/** Serves `/proxy/<cardId>` and `/proxy/<cardId>/<path>` on the admin host. */
export async function serveProxy(request: Request, deps: ProxyServeDeps): Promise<Response> {
  const url = new URL(request.url);
  const { cardId, rest } = splitPath(url.pathname, PROXY_ROUTE);
  if (!isCardId(cardId)) return fail(404, "not-found", "Call /proxy/<cardId>/<path>.");
  // The admin login is a cookie of the whole host, so another site must not spend the key with it.
  if (fromOtherSite(request, url.origin))
    return fail(403, "refused", "A proxy answers no request from another site.");
  if (request.headers.get("upgrade") !== null)
    return fail(400, "invalid", "A proxy does not take WebSockets.");
  const identity = await deps.verify(request);
  if (identity === null) return fail(401, "refused", "Sign in first.");
  const target = await deps.resolve(identity, {
    cardId,
    method: request.method,
    route: { rest, search: url.search },
    attest: request.headers.get("x-kitshn-attest"),
    cardCall: request.headers.get("x-kitshn-card-call"),
  });
  if (!target.ok) return fail(target.status, target.code, target.message);
  return forward(request, target, cardId, deps.fetch);
}

/** The one answer of `/join/proxy/*` to any refusal before the upstream, so it tells nothing about cards or tokens. */
export const tokenRefusal = () => fail(403, "refused", "Refused.");

/** What the Worker proved of a token: its MAC is right for this proxy card. The kernel checks the rest. */
export interface ProxyTokenClaim {
  readonly proxyCardId: string;
  readonly memberId: string;
  readonly nonce: string;
}

export interface ProxyTokenServeDeps {
  /** KITSHN_STORES_KEY. Null: no token is valid. */
  readonly masterKey: string | null;
  readonly resolve: (
    claim: ProxyTokenClaim,
    call: Omit<ProxyCall, "attest" | "cardCall">,
  ) => Promise<ProxyTarget>;
  readonly fetch: (request: Request) => Promise<Response>;
}

/**
 * Serves `/join/proxy/<cardId>` and `/join/proxy/<cardId>/<path>` for a `proxy_token` (`proxy.issue_token`). The
 * Worker checks the MAC of the token before anything else, so a forged or scanned token never reaches the Durable
 * Object. The admin login plays no part: the Access cookie and assertion are ignored and never go upstream.
 */
export async function serveProxyToken(request: Request, deps: ProxyTokenServeDeps): Promise<Response> {
  const url = new URL(request.url);
  const { cardId, rest } = splitPath(url.pathname, PROXY_TOKEN_ROUTE);
  if (!isCardId(cardId)) return tokenRefusal();
  // K-416: a browser on another site never spends a token, even one that it holds.
  if (fromOtherSite(request, url.origin)) return tokenRefusal();
  if (request.headers.get("upgrade") !== null) return tokenRefusal();
  const token = proxyGrantOf(request.headers);
  if (token === null || deps.masterKey === null) return tokenRefusal();
  const claim = await verifyProxyGrant(deps.masterKey, cardId, token);
  if (claim === null) return tokenRefusal();
  const target = await deps.resolve(
    { proxyCardId: cardId, memberId: claim.memberId, nonce: claim.nonce },
    { cardId, method: request.method, route: { rest, search: url.search } },
  );
  if (!target.ok) return fail(target.status, target.code, target.message);
  return forward(request, target, cardId, deps.fetch);
}
