// The six addresses that apps use without a login, in the Worker. Everybody on the internet can call them, so each check
// that needs no stored row comes here: path, method, size, how often, and the seal of a token. Only what passes them
// all wakes the Durable Object.
import { MAX_INPUT_DEPTH, nestsDeeper } from "@kitshn/core/active-site";
import { ipBucket } from "@kitshn/core/active-site";
import { isRecord } from "@kitshn/core";
import { APP_HEADERS, MCP_ACCESS_PATHS, MCP_RESPONSE_HEADERS } from "../shared/mcp-paths.ts";
import { readLimited } from "../shared/read-limited.ts";
import type { TokenAnswer } from "./connections.ts";
import { APP_SCOPE, discovery, DISCOVERY_PATHS, isAppResource, resourceMetadataUrl } from "./discovery.ts";
import { registerClient } from "./registration.ts";
import { openToken, registrationKey, type Claim } from "./tokens.ts";
import { APP_VERSIONS } from "./tools.ts";

const [, , REGISTER, TOKEN, REVOKE, RESOURCE] = MCP_ACCESS_PATHS;

/** What the Durable Object answers for an app. `lockdown`: every address of this file is closed for now. */
export type AppsState = "on" | "off" | "lockdown";
/** null: the token does not count. `closed`: no app can call now, and no token says anything about that. */
export type AppReply = { readonly message: object | null } | "closed" | null;
export interface AppsKernel {
  appsState(): Promise<AppsState>;
  appExchange(
    claim: Claim,
    code: string,
    sent: { clientId: string; redirectUri: string | null; verifier: string },
  ): Promise<TokenAnswer>;
  appRenew(claim: Claim, token: string, clientId: string): Promise<TokenAnswer>;
  appRevoke(claim: Claim, clientId: string | null): Promise<void>;
  appCall(claim: Claim, message: unknown): Promise<AppReply>;
}
export interface AppsRoute {
  readonly issuer: string;
  /** null: without `KITSHN_STORES_KEY` nothing can be sealed, so every address stays closed. */
  readonly masterKey: string | null;
  readonly kernel: AppsKernel;
  readonly now: () => number;
}

const MAX_BODY = 64 * 1024;
const MAX_FORM = 16 * 1024;
/** Requests of one address of the internet in a minute, in this instance of the Worker. A call with a token counts apart. */
const STRANGER_LIMIT = 60;
const CALL_LIMIT = 600;
const MINUTE = 60_000;
/** How long an instance believes that apps are on or off. A token is checked in the Durable Object each time. */
const STATE_MS = 60_000;

const counts = new Map<string, { until: number; n: number }>();
/** Whether this sender may go on. In memory only: a stranger never writes a row. */
function allowed(request: Request, kind: "stranger" | "call", now: number): boolean {
  const key = `${kind}:${ipBucket(request.headers.get("cf-connecting-ip"))}`;
  let count = counts.get(key);
  if (count === undefined || count.until <= now) {
    if (counts.size >= 10_000) for (const [each, { until }] of counts) if (until <= now) counts.delete(each);
    // A flood from more addresses than this fits forgets the oldest, and never fills the memory.
    if (counts.size >= 10_000) counts.delete(counts.keys().next().value!);
    counts.set(key, (count = { until: now + MINUTE, n: 0 }));
  }
  count.n += 1;
  return count.n <= (kind === "call" ? CALL_LIMIT : STRANGER_LIMIT);
}

const states = new Map<string, { until: number; state: Promise<AppsState> }>();
export const forgetAppsState = () => {
  states.clear();
  counts.clear();
};
function stateOf({ issuer, kernel, now }: AppsRoute): Promise<AppsState> {
  const known = states.get(issuer);
  if (known !== undefined && known.until > now()) return known.state;
  // A kernel from before this version has no such method, and then no app connects.
  const state = Promise.resolve()
    .then(() => kernel.appsState())
    .catch((error: unknown) => {
      states.delete(issuer);
      console.error("v3 connected apps not checked", error);
      return "off" as const;
    });
  states.set(issuer, { until: now() + STATE_MS, state });
  return state;
}

const CLOSED = () => new Response(null, { status: 404, headers: MCP_RESPONSE_HEADERS });
const empty = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { ...APP_HEADERS, ...headers } });
const oauthError = (error: string, error_description: string, status = 400) =>
  Response.json({ error, error_description }, { status, headers: APP_HEADERS });
const wait = () => empty(429, { "retry-after": "60" });
const typeOf = (request: Request) => request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();

/**
 * Every fixed header that a client sends by the transport of MCP 2025-11-25 or 2026-07-28, and `Content-Type` and
 * `Authorization` for the call itself. `Mcp-Param-*` stands only for tools that ask for it, and none of ours does.
 */
const ALLOWED_HEADERS =
  "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID, Mcp-Method, Mcp-Name";

const methodsOf = (path: string) => (DISCOVERY_PATHS.includes(path) ? "GET, HEAD, OPTIONS" : "POST, OPTIONS");

/** Text of a body up to `max` bytes, or the answer that refuses it. */
async function bodyOf(request: Request, max: number): Promise<string | Response> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return empty(413);
  try {
    const bytes = await readLimited(request.body, max);
    if (bytes === null) return empty(413);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return empty(400);
  }
}
const parsed = (text: string): { readonly value: unknown } | null => {
  try {
    const value = JSON.parse(text) as unknown;
    return nestsDeeper(value, MAX_INPUT_DEPTH) ? null : { value };
  } catch {
    return null;
  }
};

export async function appRoute(request: Request, path: string, route: AppsRoute): Promise<Response> {
  const { issuer, masterKey } = route;
  if (masterKey === null) return CLOSED();
  const state = await stateOf(route);
  if (state === "off") return CLOSED();
  if (request.method === "OPTIONS")
    return empty(204, {
      "access-control-allow-methods": methodsOf(path),
      "access-control-allow-headers": ALLOWED_HEADERS,
      "access-control-max-age": "600",
    });
  if (!methodsOf(path).split(", ").includes(request.method)) return empty(405, { allow: methodsOf(path) });
  if (path === RESOURCE) return call(request, route, masterKey, state);
  if (!allowed(request, "stranger", route.now())) return wait();
  if (state === "lockdown") return empty(503, { "retry-after": "600" });
  if (DISCOVERY_PATHS.includes(path)) {
    const answer = discovery(path, issuer);
    return request.method === "HEAD" ? new Response(null, answer) : answer;
  }
  const text = await bodyOf(request, MAX_FORM);
  if (typeof text !== "string") return text;
  if (path === REGISTER) {
    if (typeOf(request) !== "application/json") return empty(415);
    return registerClient(parsed(text)?.value, issuer, await registrationKey(masterKey));
  }
  if (typeOf(request) !== "application/x-www-form-urlencoded") return empty(415);
  const form = new URLSearchParams(text);
  if (new Set(form.keys()).size !== [...form.keys()].length)
    return oauthError("invalid_request", "One field came twice.");
  if (path === REVOKE) return revoke(form, route, masterKey);
  if (path === TOKEN) return token(form, route, masterKey);
  return CLOSED();
}

async function token(form: URLSearchParams, route: AppsRoute, masterKey: string): Promise<Response> {
  const { issuer, kernel } = route;
  const clientId = form.get("client_id");
  if (!clientId) return oauthError("invalid_client", "Name your client_id.");
  if (!isAppResource(form.get("resource"), issuer))
    return oauthError("invalid_target", "This is not the resource of this kitshn.");
  const reply = ({ status, body }: TokenAnswer) =>
    Response.json(body, {
      status,
      headers: { ...APP_HEADERS, ...(status === 503 ? { "retry-after": "2" } : {}) },
    });
  const over = () =>
    oauthError("invalid_grant", "This does not count any more. Connect the app to kitshn again.");
  switch (form.get("grant_type")) {
    case "authorization_code": {
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
        return oauthError("invalid_request", "Send the code_verifier.");
      const claim = await openToken("code", code, issuer, masterKey, route.now());
      if (claim === null) return over();
      const redirectUri = form.get("redirect_uri");
      return reply(await kernel.appExchange(claim, code, { clientId, redirectUri, verifier }));
    }
    case "refresh_token": {
      const refresh = form.get("refresh_token") ?? "";
      const claim = await openToken("refresh", refresh, issuer, masterKey, route.now());
      return claim === null ? over() : reply(await kernel.appRenew(claim, refresh, clientId));
    }
    default:
      return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }
}

/** RFC 7009: a token that nobody knows gets the same answer as one that ended now. */
async function revoke(form: URLSearchParams, route: AppsRoute, masterKey: string): Promise<Response> {
  const sent = form.get("token");
  if (!sent) return oauthError("invalid_request", "Send the token.");
  for (const kind of ["refresh", "access"] as const) {
    const claim = await openToken(kind, sent, route.issuer, masterKey, route.now());
    if (claim !== null) await route.kernel.appRevoke(claim, form.get("client_id"));
  }
  return empty(200);
}

/** One MCP message. Streamable HTTP without a session and without a stream, which the protocol allows. */
async function call(
  request: Request,
  route: AppsRoute,
  masterKey: string,
  state: AppsState,
): Promise<Response> {
  const { issuer, kernel } = route;
  // MCP demands this check against DNS rebinding. A token carries the right here, never a cookie, so each origin that names
  // itself may call, also one of an app shell such as `tauri://localhost`. `null` and garbage name nobody.
  const origin = request.headers.get("origin");
  if (origin !== null && !/^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]+$/i.test(origin)) return empty(403);
  const unauthorized = (invalid: boolean) =>
    Response.json(
      {
        error: invalid ? "invalid_token" : "unauthorized",
        error_description: invalid
          ? "Connect this app to kitshn again."
          : "Connect this app to kitshn first.",
      },
      {
        status: 401,
        headers: {
          ...APP_HEADERS,
          "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(issuer)}", scope="${APP_SCOPE}"${invalid ? ', error="invalid_token"' : ""}`,
        },
      },
    );
  const bearer = /^Bearer +([^ ]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const claim =
    bearer === undefined ? null : await openToken("access", bearer, issuer, masterKey, route.now());
  if (!allowed(request, claim === null ? "stranger" : "call", route.now())) return wait();
  if (claim === null) return unauthorized(bearer !== undefined);
  if (state === "lockdown") return empty(503, { "retry-after": "600" });
  if (typeOf(request) !== "application/json") return empty(415);
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !APP_VERSIONS.includes(version)) return empty(400);
  const text = await bodyOf(request, MAX_BODY);
  if (typeof text !== "string") return text;
  const message = parsed(text);
  if (message === null)
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } },
      { status: 400, headers: APP_HEADERS },
    );
  const reply = await kernel.appCall(claim, message.value);
  if (reply === null) return unauthorized(true);
  if (reply === "closed") return empty(503, { "retry-after": "600" });
  if (reply.message === null) return empty(202);
  const broken = isRecord(reply.message) && "error" in reply.message && reply.message["id"] === null;
  return Response.json(reply.message, { status: broken ? 400 : 200, headers: APP_HEADERS });
}
