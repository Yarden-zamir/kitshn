// The `/_kitshn/*` routes of an Active Site host. The kernel resolved the site and its caller (`resolveActiveSite`);
// this module applies the guards (CSRF, Pause, level, and for hooks the hop count, rate limit, body cap and
// Turnstile) and hands storage, live and queued calls to the backend.
import { atLeast, type Level } from "@kitshn/core/client";
import type { ActiveSiteAnswer } from "../kernel/content.ts";
import {
  ACTIVE_PREFIX,
  DEFAULT_HOOK_BODY_BYTES,
  DEFAULT_MAX_ATTEMPTS,
  HOOK_ROUTE,
  HOOK_TOTAL_FACTOR,
  HOP_HEADER,
  LOGIN_PATH,
  MAX_HOPS,
  MAX_VALUE_BYTES,
  SHARED_SCOPE,
  STATE_KEY,
  TURNSTILE_HEADER,
  etagOf,
  hookBody,
  ipBucket,
  keyProblem,
  parseHop,
  parseIfMatch,
  personalScope,
  rateLimitOf,
  takeTurnstile,
  viewOf,
  type ActiveFeature,
  type ActiveSiteBackend,
  type EntryView,
  type HookResolution,
  type Json,
  type KvChange,
} from "../shared/active-site.ts";
import { deliver, verifyTurnstile, type Fetch } from "./hooks.ts";

type Site = Extract<ActiveSiteAnswer, { kind: "site" }>;

/** Every mutating runtime call sends this header, which a plain cross-site form or link cannot send. */
export const REQUESTED_HEADER = "x-kitshn-requested";

/** A request body holds at most a value and its JSON overhead; a larger one is refused before it is read. */
const MAX_BODY_BYTES = MAX_VALUE_BYTES + 1024;

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...HEADERS, ...headers } });

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  json({ error: { code, message }, ...extra }, status);

const MUTATING: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF: a mutating call comes from a page of the site itself, and sends `X-Kitshn-Requested: 1`. An `Origin` header
 * must name the site; without one, `Sec-Fetch-Site` must say same-origin. No route sends CORS headers, so no other
 * origin reads an answer.
 */
export function sameSiteWrite(request: Request, url: URL): boolean {
  if (request.headers.get(REQUESTED_HEADER) !== "1") return false;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  const origin = request.headers.get("origin");
  return origin !== null ? origin === url.origin : fetchSite === "same-origin";
}

/**
 * The same-origin path of a `next` parameter, or null for one that leaves the site (`//evil.com`, `https://evil.com`,
 * `/\evil.com`). No parameter is `/`.
 */
export function safeNext(next: string | null, origin: string): string | null {
  if (next === null || next === "") return "/";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /\p{Cc}/u.test(next))
    return null;
  let target: URL;
  try {
    target = new URL(next, origin);
  } catch {
    return null;
  }
  return target.origin === origin ? `${target.pathname}${target.search}${target.hash}` : null;
}

const can = (level: Level | null, need: Level) => level !== null && atLeast(level, need);

/** 401 for a visitor who may sign in, 403 for a signed-in caller who lacks the level. */
function refuse(site: Site, need: Level): Response {
  return site.caller.signedIn
    ? fail(403, "refused", `This needs ${need} on the site.`)
    : fail(401, "sign-in", `Sign in to ${need} this site.`, { login: LOGIN_PATH });
}

function me(site: Site): Response {
  const { caller } = site;
  return json({
    signedIn: caller.signedIn,
    principalId: caller.principalId,
    leafId: caller.leafId,
    name: caller.name,
    kind: caller.kind,
    sets: caller.sets,
    level: caller.level,
    canView: can(caller.level, "view"),
    canUse: can(caller.level, "use"),
    canControl: can(caller.level, "control"),
  });
}

const entryResponse = (entry: EntryView) => json(entry, 200, { etag: etagOf(entry.version) });

async function readBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<{ value: Json } | Response> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > maxBytes)
    return fail(413, "too-large", `A body holds at most ${maxBytes} bytes.`);
  const body = request.body;
  if (body === null) return fail(400, "invalid", "The body is not JSON.");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return fail(413, "too-large", `A body holds at most ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  try {
    return { value: JSON.parse(text) as Json };
  } catch {
    return fail(400, "invalid", "The body is not JSON.");
  }
}

/** One key: `/_kitshn/state`, `/_kitshn/kv/<key>` or `/_kitshn/kv/me/<key>`. */
async function kv(
  request: Request,
  url: URL,
  site: Site,
  backend: ActiveSiteBackend | null,
  target: { readonly personal: boolean; readonly key: string; readonly state: boolean },
): Promise<Response> {
  const method = request.method;
  const allowed = target.state ? ["GET", "PUT", "PATCH"] : ["GET", "PUT", "PATCH", "DELETE"];
  if (!allowed.includes(method)) return fail(405, "invalid", `Use ${allowed.join(", ")}.`);
  const problem = target.state ? null : keyProblem(target.key, target.personal ? "me" : "shared");
  if (problem !== null) return fail(400, "invalid", problem);
  const mutating = MUTATING.has(method);
  if (mutating && !sameSiteWrite(request, url))
    return fail(403, "csrf", `A write comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
  if (mutating && site.paused) return fail(503, "paused", "kitshn is paused, so the site takes no writes.");
  const { caller } = site;
  // A personal key needs a signed-in principal with use, for reads too: an anonymous visitor has no keys of its own.
  const need: Level = mutating || target.personal ? "use" : "view";
  if (target.personal && caller.principalId === null)
    return fail(401, "sign-in", "Sign in to keep keys of your own.", { login: LOGIN_PATH });
  if (!can(caller.level, need)) return refuse(site, need);
  if (backend === null) return fail(503, "internal", "This kitshn has no SITE_DO binding for Active Sites.");
  const scope = target.personal ? personalScope(caller.principalId as string) : SHARED_SCOPE;

  if (method === "GET") {
    const entry = await backend.read(scope, target.key);
    // The state document always exists to a reader: version 0 is "not written yet".
    if (entry === null && !target.state) return fail(404, "not-found", `No key ${target.key}.`);
    return entryResponse(viewOf(entry));
  }
  const ifMatch = parseIfMatch(request.headers.get("if-match"));
  if (ifMatch === "invalid") return fail(400, "invalid", 'If-Match takes "v<version>" or *.');
  let change: KvChange;
  if (method === "DELETE") change = { kind: "delete" };
  else {
    const body = await readBody(request);
    if (body instanceof Response) return body;
    change = method === "PUT" ? { kind: "put", value: body.value } : { kind: "patch", patch: body.value };
  }
  const result = await backend.write({ scope, key: target.key, change, ifMatch, by: caller.principalId });
  if (result.ok)
    return result.entry === null
      ? new Response(null, { status: 204, headers: HEADERS })
      : entryResponse(result.entry);
  switch (result.reason) {
    case "conflict":
      return fail(409, "conflict", "The key changed since that version.", { current: result.current });
    case "missing":
      return fail(404, "not-found", `No key ${target.key}.`);
    case "too-large":
      return fail(413, "too-large", result.message);
    case "invalid":
      return fail(400, "invalid", result.message);
  }
}

/**
 * `/_kitshn/live`: a browser WebSocket of the site itself (its `Origin`), for a caller who views the site. A Pause
 * keeps it open, as it keeps reads; `lockdown` drops the level of an anonymous visitor.
 */
function live(
  request: Request,
  url: URL,
  site: Site,
  backend: ActiveSiteBackend | null,
): Promise<Response> | Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return fail(426, "invalid", "Expected a WebSocket.");
  if (request.headers.get("origin") !== url.origin)
    return fail(403, "csrf", "Only a page of this site opens its live socket.");
  if (!can(site.caller.level, "view")) return refuse(site, "view");
  if (backend === null) return noBackend();
  return backend.live(request, { principalId: site.caller.principalId, name: site.caller.name });
}

/** What the routes need besides the request and the site. */
export interface SiteRuntime {
  /** The storage of the site, or null when no backend is bound. Calling it creates nothing. */
  readonly backend: () => ActiveSiteBackend | null;
  /** The kernel: where a hook goes now, and its Turnstile secret when asked. */
  readonly resolveHook: (hook: string, withTurnstile: boolean) => Promise<HookResolution>;
  readonly fetch: Fetch;
}

const noBackend = () => fail(503, "internal", "This kitshn has no SITE_DO binding for Active Sites.");

/**
 * `POST /_kitshn/hook/<name>`: the guards in order of cost (CSRF, Pause, level, hops, rate limit, body), then the
 * kernel resolves the target and the Turnstile secret, and the call goes now (`sync`) or into the queue (`queue`).
 */
async function hook(
  request: Request,
  url: URL,
  site: Site,
  name: string,
  runtime: SiteRuntime,
): Promise<Response> {
  const config = site.config.hooks?.[name];
  if (config === undefined) return fail(404, "not-found", `This site has no hook ${name} (site.configure).`);
  if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
  if (!sameSiteWrite(request, url))
    return fail(403, "csrf", `A hook call comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
  if (site.paused) return fail(503, "paused", "kitshn is paused, so the site takes no hook calls.");
  const need: Level = config.level ?? "use";
  if (!can(site.caller.level, need)) return refuse(site, need);
  const hop = parseHop(request.headers.get(HOP_HEADER));
  if (hop === "invalid") return fail(400, "invalid", `${HOP_HEADER} is a whole number.`);
  if (hop >= MAX_HOPS)
    return fail(508, "loop", `This call already passed ${hop} hooks; the limit is ${MAX_HOPS}.`);
  const limit = rateLimitOf(config, site.everyoneUses);
  const queued = config.delivery === "queue";
  const backend = limit !== null || queued ? runtime.backend() : null;
  if ((limit !== null || queued) && backend === null) return noBackend();
  const ip = request.headers.get("cf-connecting-ip");
  if (limit !== null) {
    const visitor = site.caller.principalId ?? `ip:${ipBucket(ip)}`;
    const buckets = [
      { key: `${name}\n${visitor}`, max: limit.max },
      // All visitors together: rotating addresses cannot flood one hook past this ceiling.
      { key: `${name}\n*`, max: limit.max * HOOK_TOTAL_FACTOR },
    ];
    if (!(await backend!.rateLimit(buckets, limit.windowSec)))
      return json(
        { error: { code: "rate-limited", message: `At most ${limit.max} calls in ${limit.windowSec} s.` } },
        429,
        { "retry-after": String(limit.windowSec) },
      );
  }
  const body = await readBody(request, config.maxBodyBytes ?? DEFAULT_HOOK_BODY_BYTES);
  if (body instanceof Response) return body;
  const turnstile = config.turnstile !== undefined && config.turnstile !== false;
  const { token, payload } = turnstile
    ? takeTurnstile(request.headers.get(TURNSTILE_HEADER), body.value)
    : { token: null, payload: body.value };
  const resolution = await runtime.resolveHook(name, turnstile);
  // A queue hook takes a call while the machine is offline or its token is pending; the call waits in the queue.
  const held = !resolution.ok && queued ? (resolution.held ?? null) : null;
  // A visitor sees no URL, store, card address or fetch error; `site.deliveries` shows the details to control.
  if (!resolution.ok && held === null)
    return resolution.permanent
      ? fail(500, "hook-config", "Hook configuration error")
      : fail(503, "hook-unavailable", "Hook target unavailable");
  if (turnstile) {
    if (token === null)
      return fail(403, "turnstile", `This hook needs a Turnstile token (${TURNSTILE_HEADER}).`);
    const secret = resolution.ok ? resolution.turnstileSecret : (held?.turnstileSecret ?? null);
    if (secret === null || !(await verifyTurnstile(secret, token, ip, runtime.fetch)))
      return fail(403, "turnstile", "Turnstile did not accept the token.");
  }
  const { caller } = site;
  const text = JSON.stringify(
    hookBody(config.envelope, {
      actor: { principalId: caller.principalId, name: caller.name, kind: caller.kind, sets: caller.sets },
      cardId: site.cardId,
      hook: name,
      at: Date.now(),
      payload,
    }),
  );
  if (queued) {
    const delivery = await backend!.enqueue({
      siteId: site.cardId,
      hook: name,
      body: text,
      hop,
      maxAttempts: config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      targetCard: resolution.ok ? resolution.targetCard : (held?.targetCard ?? null),
      targetPlace: resolution.ok ? resolution.targetPlace : (held?.targetPlace ?? null),
      createdBy: caller.principalId,
    });
    if (delivery === null) return fail(429, "queue-full", "This site has too many calls waiting; try later.");
    return json({ deliveryId: delivery.id, status: delivery.status }, 202);
  }
  if (!resolution.ok) return fail(503, "hook-unavailable", "Hook target unavailable");
  const outcome = await deliver(resolution.dispatch, text, hop, runtime.fetch);
  return outcome.ok
    ? json({ status: "delivered", upstreamStatus: outcome.status, body: outcome.body })
    : json({ status: "failed", upstreamStatus: outcome.status, error: "Hook delivery failed" }, 502);
}

const featureOff = (feature: ActiveFeature) =>
  fail(404, "not-found", `This site does not turn on ${feature} (site.configure).`);

/** The route of a `/_kitshn/*` request on an Active Site. */
export async function routeActiveSite(request: Request, site: Site, runtime: SiteRuntime): Promise<Response> {
  const { backend } = runtime;
  const url = new URL(request.url);
  const path = url.pathname.slice(ACTIVE_PREFIX.length);
  const { config } = site;
  if (path === "me") return request.method === "GET" ? me(site) : fail(405, "invalid", "Use GET.");
  if (path === "login") {
    // Access guards this path for use Members; once it sets the host cookie, the visitor goes back to the page.
    if (request.method !== "GET") return fail(405, "invalid", "Use GET.");
    const next = safeNext(url.searchParams.get("next"), url.origin);
    if (next === null) return fail(400, "invalid", "next is a path of this site.");
    return new Response(null, { status: 302, headers: { ...HEADERS, location: next } });
  }
  if (path.startsWith(HOOK_ROUTE)) return hook(request, url, site, path.slice(HOOK_ROUTE.length), runtime);
  if (path === "live") return config.live === true ? live(request, url, site, backend()) : featureOff("live");
  if (path === "state")
    return config.state === true
      ? kv(request, url, site, backend(), { personal: false, key: STATE_KEY, state: true })
      : featureOff("state");
  for (const [prefix, personal] of [
    ["kv/me/", true],
    ["kv/", false],
  ] as const) {
    if (!path.startsWith(prefix)) continue;
    if (config.kv !== true) return featureOff("kv");
    let key: string;
    try {
      key = decodeURIComponent(path.slice(prefix.length));
    } catch {
      return fail(400, "invalid", "The key is not valid URL encoding.");
    }
    return kv(request, url, site, backend(), { personal, key, state: false });
  }
  return fail(404, "not-found", `No route ${url.pathname}.`);
}
