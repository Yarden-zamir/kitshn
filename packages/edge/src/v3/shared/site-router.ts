// The `/_kitshn/*` routes of an Active Site host. The kernel resolved the site and its caller (`resolveActiveSite`), or
// the daemon did for a site on its machine (`plugins/site.ts` of the daemon); this module applies the guards (CSRF,
// Pause, level or row rule, and for hooks the hop count, rate limit, body cap and Turnstile) and hands storage, live,
// queued calls, rows and queries to the backend and upload bytes to the bucket. It needs no Worker runtime, so the
// daemon serves the same routes.
import { dailyLimit } from "../plan-limit.ts";
import { isSiteClosed } from "./site-closed.ts";
import { atLeast, type CardId, type Level, type MemberId } from "@kitshn/core/client";
import { canonicalJson, REQUEST_HEADER, REQUEST_ID, RECEIPT_TTL } from "@kitshn/core/client";
import { decodeJwt } from "jose";
import { createHash, type Hash } from "node:crypto";
import { removePlace, type PlaceRemover } from "@kitshn/core/photo-place";
import {
  ACTIVE_PREFIX,
  DEFAULT_PUBLIC_RATE_LIMIT,
  queryLevel,
  ASK_ROUTE,
  DEFAULT_HOOK_BODY_BYTES,
  DEFAULT_NOTIFY_RATE_LIMIT,
  INBOUND_ROUTE,
  INBOUND_SECRET_HEADER,
  NOTIFY_PATH,
  OP_ROUTE,
  SDK_PATH,
  DEFAULT_MAX_ATTEMPTS,
  HOOK_ROUTE,
  DEFAULT_LIST_LIMIT,
  FIELD_PATTERN,
  HOOK_TOTAL_FACTOR,
  HOP_HEADER,
  ACCESS_LOGOUT_PATH,
  LOGIN_PASSKEY_PATH,
  LOGIN_PATH,
  LOGOUT_PATH,
  MAX_HOPS,
  MAX_LIST_LIMIT,
  MAX_QUERY_PARAM_CHARS,
  MAX_BODY_BYTES,
  MAX_WHERE_FILTERS,
  ME_PARAM,
  ROW_ID_PATTERN,
  SHARED_SCOPE,
  STATE_KEY,
  TURNSTILE_HEADER,
  byteRange,
  byteRangeHeaders,
  contentDisposition,
  downloadsOnly,
  etagOf,
  envelopeOf,
  hookBody,
  ipBucket,
  isJsonObject,
  keyProblem,
  notifyMessage,
  parseHop,
  parseIfMatch,
  personalScope,
  rateLimitOf,
  readScope,
  rulesOf,
  ruleAllows,
  safeContentType,
  shownFilename,
  sortBy,
  takeTurnstile,
  uploadKey,
  uploadLimitsOf,
  uploadRulesOf,
  viewOf,
  type ActiveConfig,
  type ActiveFeature,
  type ActiveSiteBackend,
  type EntryView,
  type HookResolution,
  type HookDelivery,
  type HookDispatch,
  type Json,
  type KvChange,
  type RowChange,
  type RowListQuery,
  type RowRule,
  type RowWriteResult,
  type RuleCaller,
  type SiteOpAnswer,
  type ButtonProgress,
  type SiteRequest,
  type SiteRow,
  type SiteUpload,
  type SqlParam,
  MAX_VALUE_DEPTH,
  depthProblem,
  nestsDeeper,
} from "@kitshn/core/active-site";
import { visitorLimitsOf, visitorLimitText, type VisitorLimit } from "@kitshn/core/client";
import { accessLogout, forVisitor, pages } from "./visitor-page.ts";
import {
  ACCESS_JWT_HEADER,
  LOGIN_STEP_COOKIE,
  PASSKEY_STEP_COOKIE,
  type ContentLogin,
} from "./content-login.ts";
import { readLimited } from "./read-limited.ts";
import { RECEIPT_ACTOR_LIMIT } from "./site-receipts.ts";
import { deliver, verifyTurnstile, type Fetch } from "./site-hooks.ts";
import { SDK_SOURCE } from "./site-sdk.ts";

/** Who calls an Active Site route, as `/_kitshn/me` shows it. An anonymous visitor is the `everyone` leaf. */
export interface SiteCaller {
  readonly signedIn: boolean;
  /** The identity of the leaf, else the leaf itself; null for an anonymous visitor. */
  readonly principalId: MemberId | null;
  readonly leafId: MemberId;
  readonly name: string | null;
  /**
   * `identity` for a leaf inside an identity, else the verifier of the leaf (`everyone` when anonymous). `visitor` is a
   * login that no Member stands behind (a Wire to `Anyone who signs in`): its ids name no Member, so it runs no op.
   */
  readonly kind: string;
  /** The set Members that hold the leaf. */
  readonly sets: readonly MemberId[];
  /** The highest full level on the site card, or null with none. */
  readonly level: Level | null;
  /** The login proved a passkey (K-1723), so an op button runs under passkey Wires too. */
  readonly passkey: boolean;
  /** The level that a passkey login would give this caller; `level` for an anonymous visitor or a passkey login. */
  readonly passkeyLevel: Level | null;
}

/** One request of an Active Site: the site, its config and the proven caller. */
export interface ActiveSiteVisit {
  readonly kind: "site";
  readonly cardId: CardId;
  readonly config: ActiveConfig;
  /** K-1504: any Pause refuses every runtime write; reads keep working. */
  readonly paused: boolean;
  /** `everyone`, or anyone who signs in, holds `use` (not in Lockdown): a Member gets the default limit on hooks with none of their own. */
  readonly everyoneUses: boolean;
  /** The level of `everyone` on the site now (null in Lockdown or with no grant), so a public answer may be cached. */
  readonly everyoneLevel: Level | null;
  /** Which login apps the site has (`siteLogins`), so a refusal names the one to open. */
  readonly logins: { readonly plain: boolean; readonly passkey: boolean };
  readonly caller: SiteCaller;
}

type Site = ActiveSiteVisit;

/** Every mutating runtime call sends this header, which a plain cross-site form or link cannot send. */
export const REQUESTED_HEADER = "x-kitshn-requested";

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
  // The parsed path counts, because a `Location` with two slashes in front names a host.
  return target.origin === origin && !target.pathname.startsWith("//")
    ? `${target.pathname}${target.search}${target.hash}`
    : null;
}

const can = (level: Level | null, need: Level) => level !== null && atLeast(level, need);

/** Where an anonymous visitor signs in: the plain login app, else the passkey one when the site has only that. */
const signInPath = (site: Site) =>
  !site.logins.plain && site.logins.passkey ? LOGIN_PASSKEY_PATH : LOGIN_PATH;

/** A 401 that sends an anonymous visitor to sign in. */
const signIn = (site: Site, message: string) => fail(401, "sign-in", message, { login: signInPath(site) });

/** Whether a passkey login would give a signed-in caller without one a higher level on the site. */
const passkeyRaises = (site: Site) =>
  site.logins.passkey &&
  site.caller.signedIn &&
  !site.caller.passkey &&
  site.caller.passkeyLevel !== null &&
  !can(site.caller.level, site.caller.passkeyLevel);

/** An op or a webhook runs for a Member, and a login with no Member is none. */
const noMember = (what = "button") =>
  fail(403, "refused", `Only a Member of this kitshn can use this ${what}.`);

/** A 401 that sends a signed-in caller to prove a passkey (K-1723). */
const provePasskey = (what: string) =>
  fail(401, "passkey", `Sign in with a passkey to ${what}.`, { login: LOGIN_PASSKEY_PATH });

/**
 * 401 for a visitor who may sign in, or for a signed-in caller whom a passkey login lets in; else 403 for a signed-in
 * caller who lacks the level.
 */
function refuse(site: Site, need: Level): Response {
  if (!site.caller.signedIn) return signIn(site, `Sign in to ${need} this site.`);
  if (passkeyRaises(site) && can(site.caller.passkeyLevel, need)) return provePasskey(`${need} this site`);
  return fail(403, "refused", `This needs ${need} on the site.`);
}

// A precondition, never an authorization grant. Recompute it for the actual write.
function saveScope(site: Site) {
  const { leafId, principalId, signedIn } = site.caller;
  // The person counts: another login of the same identity keeps the editor.
  return createHash("sha256")
    .update(JSON.stringify([site.cardId, principalId ?? leafId, principalId, signedIn]))
    .digest("base64url");
}
function me(site: Site, url: URL, edge: boolean): Response {
  const { caller, config } = site;
  const actions = [
    ...(Object.keys(config.collections ?? {}).length ? ["row.create", "patch", "delete"] : []),
    ...(config.uploads?.enabled ? ["upload"] : []),
    ...(edge && Object.values(config.hooks ?? {}).some((h) => h.delivery === "queue") ? ["hook"] : []),
    ...(edge && caller.signedIn && caller.kind !== "visitor" && Object.keys(config.ops ?? {}).length
      ? ["op"]
      : []),
  ];
  return json({
    ...((site.caller.signedIn || url.protocol === "https:") && actions.length
      ? { recovery: { version: 1, actions, serverTime: Date.now() } }
      : {}),
    ...(site.config.state || site.config.kv ? { saveScope: saveScope(site) } : {}),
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
    passkey: caller.passkey,
  });
}

const entryResponse = (entry: EntryView) => json(entry, 200, { etag: etagOf(entry.version) });

async function readBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<{ value: Json } | Response> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > maxBytes)
    return fail(413, "too-large", `A body holds at most ${maxBytes} bytes.`);
  const bytes = await readLimited(request.body, maxBytes);
  if (bytes === null) return fail(413, "too-large", `A body holds at most ${maxBytes} bytes.`);
  const text = new TextDecoder().decode(bytes);
  let value: Json;
  try {
    value = JSON.parse(text) as Json;
  } catch {
    return fail(400, "invalid", "The body is not JSON.");
  }
  return nestsDeeper(value, MAX_VALUE_DEPTH) ? fail(400, "invalid", depthProblem()) : { value };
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
    return signIn(site, "Sign in to keep keys of your own.");
  if (!can(caller.level, need)) return refuse(site, need);
  if (backend === null) return fail(503, "internal", "This kitshn has no SITE_DO binding for Active Sites.");
  const scope = target.personal ? personalScope(caller.principalId as string) : SHARED_SCOPE;

  if (method === "GET") {
    const entry = await backend.read(scope, target.key);
    // The state document always exists to a reader: version 0 is "not written yet".
    if (entry === null && !target.state)
      return fail(
        404,
        url.pathname.startsWith(ACTIVE_PREFIX + "autosave/") ? "missing-key" : "not-found",
        `No key ${target.key}.`,
      );
    return entryResponse(viewOf(entry));
  }
  const ifMatch = parseIfMatch(request.headers.get("if-match"));
  if (ifMatch === "invalid") return fail(400, "invalid", 'If-Match takes a revision, "v<version>" or *.');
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
  const { caller } = site;
  const tables = url.searchParams.getAll("table");
  if (tables.length) {
    if (site.paused) return fail(503, "paused", "Visitor choices are paused.");
    const table = tables[0]!;
    if (tables.length !== 1 || !/^[0-9a-f]{32}$/.test(table))
      return fail(400, "invalid", "Expected one 32-character lowercase hex table id.");
    return backend.live(request, {
      principalId: caller.principalId,
      name: null,
      level: caller.level,
      player: { table, id: crypto.randomUUID(), choice: 0, windowStart: 0, changes: 0 },
    });
  }
  return backend.live(request, { principalId: caller.principalId, name: caller.name, level: caller.level });
}

/**
 * Where upload bytes live: R2 on place-edge (`r2UploadBucket`), a folder on a machine. `put` gets a body of exactly
 * `length` bytes, or a stream that errors.
 */
export interface UploadBucket {
  put(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: { readonly contentType: string; readonly length: number },
  ): Promise<unknown>;
  /** The bytes of `key`, or only the `length` bytes from `offset` (a `Range` request). */
  get(
    key: string,
    range?: { readonly offset: number; readonly length: number },
  ): Promise<{ readonly body: ReadableStream<Uint8Array> } | null>;
  delete(key: string): Promise<void>;
}

/** What the routes need besides the request and the site. */
export type SiteRuntime = {
  /** The Access login that the Worker verified for this request, or null. */
  readonly login: ContentLogin | null | { readonly unavailable: string };
  /** The storage of the site, or null when no backend is bound. Calling it creates nothing. */
  readonly backend: () => ActiveSiteBackend | null;
  /** The R2 bucket of uploads, or null when none is bound. */
  readonly bucket: UploadBucket | null;
  /** Keeps work running after the client disconnects. A process that never cancels a request omits it. */
  readonly waitUntil?: (work: Promise<unknown>) => void;
  /** A machine: kitshn answers some requests of this Site (`atKitshn`), with these same routes. */
  readonly behindKitshn?: boolean;
  /** The kernel: whether `token` is the secret of an inbound webhook (compared in constant time). */
  readonly inboundSecretMatches: (name: string, token: string) => Promise<boolean>;
} & (
  SiteServices | { readonly unavailable: string; readonly localHooks?: ReadonlyMap<string, HookDispatch> }
);

export interface SiteServices {
  readonly inboundSecretMatches: (name: string, token: string) => Promise<boolean>;
  /** The kernel: where a hook goes now, and its Turnstile secret when asked. */
  readonly resolveHook: (hook: string, withTurnstile: boolean) => Promise<HookResolution>;
  readonly fetch: Fetch;
  /** The kernel: one op button call, as the caller of the request. */
  readonly runOp: (
    button: string,
    given: Json,
    action?: { id: string; config: string },
  ) => Promise<SiteOpAnswer>;
  readonly opProgress: (button: string, id: string) => Promise<ButtonProgress>;
  /** The kernel: the state of an Ask that the caller of the request made, else null. */
  readonly askState: (askId: string) => Promise<string | null>;
  /** The kernel: one Web Push to the configured recipients; how many devices took it. */
  readonly notify: (message: {
    readonly title: string;
    readonly body: string;
    readonly path: string;
  }) => Promise<number>;
}

const unsupported = (message: string) => fail(501, "unsupported", message);

const noBackend = () => fail(503, "internal", "This kitshn has no SITE_DO binding for Active Sites.");

/** `key`: how `leftOut` calls it. */
const hasNo = (site: Site, key: string, name: string, what: string) =>
  own(site.config.leftOut, `${key}:${name}`)
    ? fail(403, "refused", `This preview has no ${key} ${name}, because it belongs to another card.`)
    : fail(404, "not-found", `This site has no ${what} ${name} (site.configure).`);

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
  const config = own(site.config.hooks, name);
  if (config === undefined) return hasNo(site, "hook", name, "hook");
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
  const limit = rateLimitOf(config, site.everyoneUses && !isVisitor(site));
  const queued = config.delivery === "queue";
  const handle = url.pathname.startsWith(ACTIVE_PREFIX + "recovery/hook/")
    ? recoverable(request, site, url, "hook", name)
    : null;
  if (handle instanceof Response) return handle;
  if (handle && !queued) return fail(409, "invalid", "This hook no longer queues calls.");
  const backend = limit !== null || queued ? runtime.backend() : null;
  if ((limit !== null || queued) && backend === null) return noBackend();
  if (handle) {
    const refused = await commitLimited(backend!, request, site, "hook", name);
    if (refused) return refused;
  }
  const ip = request.headers.get("cf-connecting-ip");
  if (limit !== null) {
    const refused = await limited(backend!, name, visitorOf(request, site), limit);
    if (refused !== null) return refused;
  }
  const body = await readBody(request, config.maxBodyBytes ?? DEFAULT_HOOK_BODY_BYTES);
  if (body instanceof Response) return body;
  const turnstile = config.turnstile !== undefined && config.turnstile !== false;
  const { token, payload } = turnstile
    ? takeTurnstile(request.headers.get(TURNSTILE_HEADER), body.value)
    : { token: null, payload: body.value };
  let resolution: HookResolution;
  const send = "unavailable" in runtime ? fetch : runtime.fetch;
  if ("unavailable" in runtime) {
    const dispatch = runtime.localHooks?.get(name);
    if (!dispatch || queued || turnstile) return unsupported(runtime.unavailable);
    resolution = { ok: true, dispatch, targetCard: null, targetPlace: null, turnstileSecret: null };
  } else resolution = await runtime.resolveHook(name, turnstile);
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
    if (secret === null || !(await verifyTurnstile(secret, token, ip, send)))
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
      ...(handle ? { request: { ...handle, payload } } : {}),
      siteId: site.cardId,
      hook: name,
      body: text,
      envelope: envelopeOf(config.envelope),
      hop,
      maxAttempts: config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      targetCard: resolution.ok ? resolution.targetCard : (held?.targetCard ?? null),
      targetPlace: resolution.ok ? resolution.targetPlace : (held?.targetPlace ?? null),
      createdBy: caller.principalId,
      onMachine: resolution.onMachine === true,
    });
    if (delivery === "invalid") return fail(409, "invalid", "Check the saved action before retrying.");
    if (delivery === "recovery-limit") return recoveryLimit();
    if (delivery === null) return fail(429, "queue-full", "This site has too many calls waiting; try later.");
    return json(
      { ...(handle ? { saved: true } : {}), deliveryId: delivery.id, status: delivery.status },
      202,
    );
  }
  if (!resolution.ok) return fail(503, "hook-unavailable", "Hook target unavailable");
  const outcome = await deliver(resolution.dispatch, text, hop, send, envelopeOf(config.envelope));
  return outcome.ok
    ? json({
        status: "delivered",
        upstreamStatus: outcome.status,
        body: outcome.body,
        truncated: outcome.truncated,
      })
    : json({ status: "failed", upstreamStatus: outcome.status, error: "Hook delivery failed" }, 502);
}

/** A named entry of a config record; a name like `constructor` is no entry. */
const own = <T>(record: Readonly<Record<string, T>> | undefined, name: string): T | undefined =>
  record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined;

const ruleCaller = (site: Site): RuleCaller => ({
  level: site.caller.level,
  principalId: site.caller.principalId,
});

/**
 * 401 for a visitor who may sign in, or for a signed-in caller whose level a passkey login raises (the rule may then
 * let them in); else 403 for a signed-in caller whom the rule does not let in.
 */
const refuseRule = (site: Site, what: string) =>
  !site.caller.signedIn
    ? signIn(site, `Sign in to ${what}.`)
    : passkeyRaises(site)
      ? provePasskey(what)
      : fail(403, "refused", `The rules of this site do not let you ${what}.`);

/** CSRF, then Pause: the guards of every write. Null when the write may go on. */
function writeGuard(request: Request, url: URL, site: Site): Response | null {
  if (!sameSiteWrite(request, url))
    return fail(403, "csrf", `A write comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
  if (site.paused) return fail(503, "paused", "kitshn is paused, so the site takes no writes.");
  return null;
}

const rowResponse = (row: SiteRow, status = 200) => json(row, status, { etag: etagOf(row.version) });

const RECOVERY_COOKIE = "__Host-kitshn-recovery";
function browserContext(request: Request) {
  return request.headers
    .get("cookie")
    ?.match(/(?:^|;[ \t]*)__Host-kitshn-recovery=([a-f0-9]{32})(?:;|$)/)?.[1];
}
function recoveryScope(site: Site, url: URL, collection: string, context?: string) {
  const actor = site.caller.signedIn
    ? JSON.stringify([site.caller.leafId, site.caller.principalId])
    : context
      ? "guest-" + createHash("sha256").update(context).digest("hex")
      : null;
  return actor ? { site: site.cardId, origin: url.origin, actor, collection } : null;
}
// A colon cannot appear in a collection slug. Keep legacy create handles in their original scope.
function actionScope(action: string, name: string) {
  return action === "create" ? name : action + ":" + name;
}
function recoverable(
  request: Request,
  site: Site,
  url: URL,
  action: string,
  name: string,
): SiteRequest | Response {
  const scope = recoveryScope(site, url, actionScope(action, name), browserContext(request));
  const id = request.headers.get(REQUEST_HEADER);
  if (!scope || !id || !REQUEST_ID.test(id) || (!site.caller.signedIn && url.protocol !== "https:"))
    return fail(400, "invalid", "Prepare this action first.");
  return { scope, id, quota: visitorOf(request, site) };
}
/** A commit spends the visitor's rate limit as `prepare` does, so one visitor cannot fill the receipts quickly. */
const commitLimited = (
  backend: ActiveSiteBackend,
  request: Request,
  site: Site,
  action: string,
  name: string,
) => limited(backend, `!recovery:${action}:${name}`, visitorOf(request, site), usualLimit(site));
const recoveryLimit = () =>
  fail(
    429,
    "recovery-limit",
    `You saved ${RECEIPT_ACTOR_LIMIT.toLocaleString("en-US")} recoverable actions in the last 7 days, the most for one visitor of a Site. Submit without recovery, or try again later.`,
  );
function progress({ id, hook, status, attempts, lastStatus, updatedAt }: HookDelivery) {
  return { id, hook, status, attempts, lastStatus, updatedAt };
}

async function deliveryStatus(site: Site, backend: ActiveSiteBackend | null, id: string) {
  const row = ROW_ID_PATTERN.test(id) && backend ? await backend.delivery(id) : null;
  if (
    !row ||
    (site.caller.level !== "control" &&
      (!row.createdBy || row.createdBy !== site.caller.principalId || actionAccess(site, "hook", row.hook)))
  )
    return fail(404, "not-found", "No such delivery.");
  return json(progress(row));
}

function actionAccess(site: Site, action: string, name: string): Response | null {
  if (action === "upload" && name === "" && site.config.uploads?.enabled) {
    const need = uploadRulesOf(site.config.uploads).create;
    return can(site.caller.level, need) ? null : refuse(site, need);
  }
  if (action === "op" || action === "hook") {
    const config = action === "op" ? own(site.config.ops, name) : own(site.config.hooks, name);
    if (!config || (action === "hook" && own(site.config.hooks, name)?.delivery !== "queue"))
      return fail(404, "not-found", "No such recoverable action.");
    if (action === "op" && !site.caller.signedIn) return signIn(site, "Sign in to use this button.");
    if (action === "op" && site.caller.kind === "visitor") return noMember();
    const need = config.level ?? "use";
    return can(site.caller.level, need) ? null : refuse(site, need);
  }
  const collection = own(site.config.collections, name);
  if (!collection || !["create", "patch", "delete"].includes(action))
    return fail(404, "not-found", "Unknown collection or action.");
  const rules = rulesOf(collection);
  const rule = action === "create" ? rules.create : action === "patch" ? rules.update : rules.delete;
  return readScope(rule, ruleCaller(site)) === "none" ? refuseRule(site, "change this collection") : null;
}
async function recovery(
  request: Request,
  url: URL,
  site: Site,
  runtime: SiteRuntime,
  init: boolean,
  legacy: boolean,
) {
  const backend = runtime.backend();
  if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
  if (!sameSiteWrite(request, url)) return fail(403, "csrf", "Use a same-origin Site request.");
  if (init && site.paused) return fail(503, "paused", "The Site is paused.");

  if (!backend) return noBackend();
  const body = await readBody(request, 1024);
  if (body instanceof Response) return body;
  if (!isJsonObject(body.value)) return fail(400, "invalid", "Name the action.");
  const action = legacy ? "create" : body.value["action"];
  const name = body.value[legacy ? "collection" : "name"];
  if (typeof action !== "string" || typeof name !== "string") return fail(400, "invalid", "Name the action.");
  if ((action === "hook" || action === "op") && "unavailable" in runtime)
    return unsupported(runtime.unavailable);
  const denied = actionAccess(site, action, name);
  if (denied) return denied;
  if (!site.caller.signedIn && url.protocol !== "https:")
    return unsupported("Anonymous recovery requires HTTPS. Use an HTTPS Site or submit without recovery.");
  const idInput = body.value["id"];
  if (!init && (typeof idInput !== "string" || !REQUEST_ID.test(idInput)))
    return fail(400, "invalid", "Supply the action ID.");
  const limitedResponse = await limited(
    backend,
    `!recovery:${init ? "init" : "status"}:${name}`,
    visitorOf(request, site),
    usualLimit(site),
  );
  if (limitedResponse) return limitedResponse;
  const context =
    browserContext(request) ??
    (init && !site.caller.signedIn ? crypto.randomUUID().replaceAll("-", "") : undefined);
  const scope = recoveryScope(site, url, actionScope(action, name), context);
  if (!scope) return json({ status: "unknown" });
  if (init) {
    const headers: Record<string, string> = {};
    if (!site.caller.signedIn)
      headers["set-cookie"] =
        `${RECOVERY_COOKIE}=${context}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${RECEIPT_TTL / 1000}`;
    const handle = await backend.issueRequest(scope);
    return json(legacy ? handle : { ...handle, action, name }, 200, headers);
  }
  const proof = await backend.receipt(scope, idInput as string);
  if (proof?.kind === "row" && proof.action === action && proof.collection === name)
    return json({ status: "committed", id: proof.id });
  if (proof?.kind === "op" && action === "op" && !("unavailable" in runtime))
    return json(await runtime.opProgress(name, idInput as string));
  if (proof?.kind === "queued" && action === "hook") {
    const delivery = await backend.delivery(proof.deliveryId);
    const latest = delivery ? progress(delivery) : proof.final;
    return json({ saved: true, deliveryId: proof.deliveryId, ...(latest ?? { status: "saved" }) });
  }
  if (proof?.kind === "upload" && action === "upload") {
    const upload = await backend.getUpload(proof.id);
    if (upload) {
      const attachment = await backend.attachment(proof.id);
      if (attachment !== "removed")
        return json({ status: "committed", upload: uploadView(upload), attachment });
    }
    return json({ status: "removed", id: proof.id });
  }
  return json({ status: "unknown" });
}

const isScalar = (value: Json): value is SqlParam => value === null || typeof value !== "object";

/** Parse one collection page and its optional matching total. */
function listQuery(
  url: URL,
): Omit<RowListQuery, "collection" | "scope" | "principalId" | "indexes"> | Response {
  const params = url.searchParams;
  const where: { field: string; value: SqlParam }[] = [];
  const whereText = params.get("where");
  if (whereText !== null) {
    let parsed: Json;
    try {
      parsed = JSON.parse(whereText) as Json;
    } catch {
      return fail(400, "invalid", "where is a JSON object of field values.");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return fail(400, "invalid", "where is a JSON object of field values.");
    for (const [field, value] of Object.entries(parsed)) {
      if (!FIELD_PATTERN.test(field)) return fail(400, "invalid", `where: ${field} is not a field name.`);
      if (!isScalar(value))
        return fail(400, "invalid", `where: ${field} matches a string, number, boolean or null.`);
      where.push({ field, value });
    }
    if (where.length > MAX_WHERE_FILTERS)
      return fail(400, "invalid", `where holds at most ${MAX_WHERE_FILTERS} fields.`);
  }
  const total = params.getAll("includeTotal");
  if (total.length > 1 || (total.length === 1 && total[0] !== "true" && total[0] !== "false"))
    return fail(400, "invalid", "Supply includeTotal once as true or false.");
  const by = sortBy(params.get("sort") ?? "createdAt");
  if (by === null) return fail(400, "invalid", "sort is createdAt, updatedAt or data.<field>.");
  const dir = params.get("dir") ?? "desc";
  if (dir !== "asc" && dir !== "desc") return fail(400, "invalid", "dir is asc or desc.");
  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_LIST_LIMIT : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT)
    return fail(400, "invalid", `limit is a whole number from 1 to ${MAX_LIST_LIMIT}.`);
  return {
    where,
    sort: { by, dir },
    limit,
    cursor: params.get("cursor"),
    includeTotal: total[0] === "true",
  };
}

/** `/_kitshn/data/<name>` (list, create) and `/_kitshn/data/<name>/<id>` (read, patch, delete), under the row rules. */
async function data(
  request: Request,
  url: URL,
  site: Site,
  rest: string,
  backend: ActiveSiteBackend | null,
): Promise<Response> {
  const slash = rest.indexOf("/");
  const name = slash === -1 ? rest : rest.slice(0, slash);
  const id = slash === -1 ? null : rest.slice(slash + 1);
  const collection = own(site.config.collections, name);
  if (collection === undefined)
    return fail(404, "not-found", `This site has no collection ${name} (site.configure).`);
  if (id !== null && !ROW_ID_PATTERN.test(id))
    return fail(400, "invalid", "A row id has 1 to 64 letters, digits, _ or -.");
  const method = request.method;
  const allowed = id === null ? ["GET", "POST"] : ["GET", "PATCH", "DELETE"];
  if (!allowed.includes(method)) return fail(405, "invalid", `Use ${allowed.join(", ")}.`);
  if (MUTATING.has(method)) {
    const refused = writeGuard(request, url, site);
    if (refused !== null) return refused;
  }
  if (backend === null) return noBackend();
  const rules = rulesOf(collection);
  const caller = ruleCaller(site);
  const indexes = collection.indexes ?? [];

  if (method === "GET" && id === null) {
    const scope = readScope(rules.read, caller);
    if (scope === "none") return refuseRule(site, `read ${name}`);
    const query = listQuery(url);
    if (query instanceof Response) return query;
    const page = await backend.listRows({
      ...query,
      compoundIndexes: collection.compoundIndexes,
      collection: name,
      scope,
      principalId: caller.principalId,
      indexes,
    });
    return "problem" in page ? fail(400, "invalid", page.problem) : json(page);
  }
  if (method === "GET") {
    const row = await backend.getRow(name, id!);
    // As `writeRow`: an author-only reader is refused whether the row exists or not, so ids of others never leak.
    if (row === null)
      return ruleAllows(rules.read, caller, null)
        ? fail(404, "not-found", `No row ${id} in ${name}.`)
        : refuseRule(site, `read ${name}`);
    return ruleAllows(rules.read, caller, row.createdBy)
      ? rowResponse(row)
      : refuseRule(site, `read ${name}`);
  }
  const ifMatch = parseIfMatch(request.headers.get("if-match"));
  if (ifMatch === "invalid") return fail(400, "invalid", 'If-Match takes a revision, "v<version>" or *.');
  let change: RowChange;
  const requestId = url.pathname.startsWith(ACTIVE_PREFIX + "recovery/")
    ? (request.headers.get(REQUEST_HEADER) ?? "")
    : null;
  let scope: SiteRequest["scope"] | null = null;
  let action: string;
  let allow: RowRule;
  if (method === "DELETE") {
    change = { kind: "delete", id: id! };
    action = `delete this row of ${name}`;
    allow = rules.delete;
  } else if (method === "PATCH") {
    const body = await readBody(request);
    if (body instanceof Response) return body;
    change = { kind: "patch", id: id!, patch: body.value };
    action = `change this row of ${name}`;
    allow = rules.update;
  } else {
    action = `add rows to ${name}`;
    allow = rules.create;
    const { createRateLimit, maxCreateBodyBytes } = collection;
    // Check the same rule as writeRow before a request can spend the collection's quota.
    if (
      (requestId !== null || createRateLimit || maxCreateBodyBytes !== undefined) &&
      !ruleAllows(allow, caller, undefined)
    )
      return refuseRule(site, action);
    if (requestId !== null) {
      if (!site.caller.signedIn && url.protocol !== "https:")
        return unsupported(
          "Anonymous recovery requires HTTPS. Use an HTTPS Site or submit without recovery.",
        );
      scope = recoveryScope(site, url, name, browserContext(request));
      if (!scope || !REQUEST_ID.test(requestId))
        return fail(400, "invalid", "Initialize a recoverable create before sending it.");
      const refused = await limited(
        backend,
        `!recovery:create:${name}`,
        visitorOf(request, site),
        usualLimit(site),
      );
      if (refused) return refused;
    } else if (createRateLimit) {
      const refused = await limited(backend, `!create:${name}`, visitorOf(request, site), createRateLimit);
      if (refused !== null) return refused;
    }
    const body = await readBody(request, maxCreateBodyBytes);
    if (body instanceof Response) return body;
    const chosen = url.searchParams.get("id");
    if (chosen !== null && !ROW_ID_PATTERN.test(chosen))
      return fail(400, "invalid", "A row id has 1 to 64 letters, digits, _ or -.");
    if (!isJsonObject(body.value)) return fail(400, "invalid", "A row is a JSON object.");
    change = { kind: "create", id: chosen, data: body.value };
  }
  if (requestId !== null && change.kind !== "create") {
    const denied = actionAccess(site, change.kind, name);
    if (denied) return denied;
    const handle = recoverable(request, site, url, change.kind, name);
    if (handle instanceof Response) return handle;
    const refused = await commitLimited(backend, request, site, change.kind, name);
    if (refused) return refused;
    scope = handle.scope;
    if (ifMatch?.kind !== "revision") return fail(400, "invalid", "Use the original row revision.");
  }
  const rate = change.kind === "create" && collection.createRateLimit;
  const limit =
    rate && requestId !== null
      ? {
          buckets: rateBuckets(`!create:${name}`, visitorOf(request, site), rate.max),
          windowSec: rate.windowSec,
        }
      : undefined;
  const result: RowWriteResult = await backend.writeRow({
    ...(collection.shape ? { shape: collection.shape } : {}),
    ...(scope && requestId !== null
      ? { request: { scope, id: requestId, quota: visitorOf(request, site), ...(limit ? { limit } : {}) } }
      : {}),
    collection: name,
    change,
    ifMatch,
    guard: { caller, allow, read: rules.read },
    indexes,
  });
  if (result.ok && requestId !== null)
    return json(
      { status: "committed", id: result.replayId ?? id ?? result.row!.id },
      result.replayId || id ? 200 : 201,
    );
  if (result.ok)
    return result.row === null
      ? new Response(null, { status: 204, headers: HEADERS })
      : rowResponse(result.row, change.kind === "create" ? 201 : 200);
  switch (result.reason) {
    case "refused":
      return refuseRule(site, action);
    case "missing":
      return fail(404, "not-found", `No row ${id} in ${name}.`);
    case "exists":
      return fail(409, "exists", `${name} already holds a row with that id.`);
    case "conflict":
      return fail(409, "conflict", "The row changed since that version.", { current: result.current });
    case "rate-limited":
      return json({ error: { code: "rate-limited", message: "Collection create limit reached." } }, 429, {
        "retry-after": String(result.windowSec),
      });
    case "full":
      return fail(409, "full", result.message);
    case "recovery-limit":
      return recoveryLimit();
    case "too-large":
      return fail(413, "too-large", result.message);
    case "invalid":
      return fail(400, "invalid", result.message);
  }
}

/**
 * `/_kitshn/query/<name>`: a declared read-only query, for callers with its level. `GET` takes its parameters from the
 * URL; `POST` (CSRF-checked, as any POST) takes `{ "params": { ... } }`. `:me` is always the caller.
 */
async function query(
  request: Request,
  url: URL,
  site: Site,
  name: string,
  backend: ActiveSiteBackend | null,
): Promise<Response> {
  const config = own(site.config.queries, name);
  if (config === undefined) return fail(404, "not-found", `This site has no query ${name} (site.configure).`);
  if (request.method !== "GET" && request.method !== "POST") return fail(405, "invalid", "Use GET or POST.");
  if (request.method === "POST" && !sameSiteWrite(request, url))
    return fail(403, "csrf", `A POST comes from the site itself and sends ${REQUESTED_HEADER}: 1.`);
  const need = queryLevel(config);
  if (!can(site.caller.level, need)) return refuse(site, need);
  if (backend === null) return noBackend();
  let given: [string, Json][];
  if (request.method === "GET") given = [...url.searchParams.entries()];
  else {
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const params = isJsonObject(body.value) ? (body.value["params"] ?? {}) : null;
    if (params === null || !isJsonObject(params))
      return fail(400, "invalid", 'The body is {"params": {...}}.');
    given = Object.entries(params);
  }
  const declared = new Set(config.params ?? []);
  const params: Record<string, SqlParam> = {};
  for (const [param, value] of given) {
    if (!declared.has(param)) return fail(400, "invalid", `The query ${name} takes no parameter ${param}.`);
    if (!isScalar(value)) return fail(400, "invalid", `${param} is a string, number, boolean or null.`);
    if (typeof value === "string" && value.length > MAX_QUERY_PARAM_CHARS)
      return fail(400, "invalid", `${param} has at most ${MAX_QUERY_PARAM_CHARS} characters.`);
    params[param] = value;
  }
  params[ME_PARAM] = site.caller.principalId;
  const result = await backend.runQuery(config.sql, params);
  if ("problem" in result) {
    const detail = can(site.caller.level, "control") ? `: ${result.problem}` : ".";
    return fail(500, "query", `The query ${name} failed${detail}`);
  }
  return json(result);
}

/** The upload id of a URL: a UUID that kitshn made, or any other id that cannot leave its R2 folder. */
const UPLOAD_ID_PATTERN = ROW_ID_PATTERN;

export const uploadView = (upload: SiteUpload) => ({
  id: upload.id,
  url: `${ACTIVE_PREFIX}uploads/${upload.id}`,
  filename: upload.filename,
  contentType: upload.contentType,
  sizeBytes: upload.sizeBytes,
  createdBy: upload.createdBy,
  createdAt: upload.createdAt,
});

/** The file name of an upload: `X-Kitshn-Filename` (URL-encoded when it is not ASCII), else `?filename=`. */
function uploadName(request: Request, url: URL): string | null {
  const header = request.headers.get("x-kitshn-filename");
  if (header === null) return url.searchParams.get("filename");
  try {
    return decodeURIComponent(header);
  } catch {
    return header;
  }
}

/**
 * Passes on a body of exactly `length` bytes and errors for any other. `seen` counts its bytes. `short` is set only
 * when the body ended too early. Then no bucket can hold the object, because it waits for the rest. `remover` changes
 * the bytes after `hash` took them, so the same file sent again has the same digest.
 */
export function exactBody(
  body: ReadableStream<Uint8Array>,
  length: number,
  hash: Hash | null,
  remover: PlaceRemover | null = null,
) {
  const state = { seen: 0, short: false };
  const send = (bytes: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (bytes.length > 0) controller.enqueue(bytes);
  };
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      state.seen += chunk.byteLength;
      hash?.update(chunk);
      if (state.seen > length) controller.error(new Error("The body is longer than its Content-Length."));
      else send(remover === null ? chunk : remover.change(chunk), controller);
    },
    flush(controller) {
      if (state.seen === length) return void (remover && send(remover.end(), controller));
      state.short = true;
      controller.error(new Error("The body is shorter than its Content-Length."));
    },
  });
  return { state, stream: body.pipeThrough(counter) };
}

/**
 * `POST /_kitshn/uploads`: streams the body to the bucket, then records it. The body needs a Content-Length within the
 * cap, and the stream errors past the cap or short of that length, so a body cannot send other bytes than it declared.
 */
async function upload(
  request: Request,
  url: URL,
  site: Site,
  backend: ActiveSiteBackend,
  bucket: UploadBucket,
): Promise<Response> {
  const uploads = site.config.uploads!;
  const need = uploadRulesOf(uploads).create;
  if (!can(site.caller.level, need)) return refuse(site, need);
  const { file: cap, total: maxTotalBytes } = uploadLimitsOf(uploads);
  const lengthText = request.headers.get("content-length");
  const length = Number(lengthText);
  if (lengthText === null || !Number.isSafeInteger(length) || length < 0)
    return fail(411, "invalid", "An upload sends a Content-Length.");
  if (length > cap) return fail(413, "too-large", `An upload holds at most ${cap} bytes.`);
  if (request.body === null || length === 0) return fail(400, "invalid", "This file is empty.");
  const name = uploadName(request, url);
  const contentType = safeContentType(request.headers.get("content-type"));
  const id = crypto.randomUUID();
  const key = uploadKey(site.cardId, id, name);
  const record: SiteUpload = {
    id,
    r2Key: key,
    filename: shownFilename(name),
    contentType,
    sizeBytes: length,
    createdBy: site.caller.principalId,
    createdAt: Date.now(),
  };
  const handle =
    url.pathname === ACTIVE_PREFIX + "recovery/upload" ? recoverable(request, site, url, "upload", "") : null;
  if (handle instanceof Response) return handle;
  if (handle) {
    const refused = await commitLimited(backend, request, site, "upload", "");
    if (refused) return refused;
  }
  const hash = handle ? createHash("sha256") : null;
  let replay = false;
  await sweepUploads(backend, bucket);
  if (handle) {
    let stage = await backend.stageUpload(handle, record, maxTotalBytes);
    // A full stage fences the earlier attempts of this handle. Remove their objects, then try once more.
    if (stage === "full" || stage === "busy") {
      await sweepUploads(backend, bucket);
      stage = await backend.stageUpload(handle, record, maxTotalBytes);
    }
    if (stage === "invalid") return fail(400, "invalid", "Unknown upload handle.");
    if (stage === "full") return fail(409, "full", "No space to stage this upload.");
    if (stage === "busy")
      return fail(429, "busy", "You already have 4 uploads in progress. Wait for one to finish.");
    if (stage === "recovery-limit") return recoveryLimit();
    replay = stage === "replay";
  }
  const { state, stream } = exactBody(
    request.body,
    length,
    hash,
    uploads.keepLocation === true ? null : removePlace(),
  );
  try {
    if (replay) await stream.pipeTo(new WritableStream());
    else await bucket.put(key, stream, { contentType, length });
  } catch (error) {
    if (handle && !replay) await releaseAttempt(backend, bucket, key, state.short);
    if (state.seen > cap) return fail(413, "too-large", `An upload holds at most ${cap} bytes.`);
    if (state.seen !== length) return fail(400, "invalid", "The body does not match its Content-Length.");
    console.error(`v3 site upload of ${site.cardId} failed`, error);
    return fail(502, "storage", "kitshn could not store the file.");
  }
  // Without its row, an object would be an orphan that no route reaches, so it goes again.
  const drop = () =>
    bucket.delete(key).catch((error: unknown) => {
      console.error(`v3 site upload ${key} not removed`, error);
    });
  if (handle && hash) {
    const result = await backend.finishUpload(handle, record, hash.digest("hex"), maxTotalBytes);
    if (!replay && (typeof result === "string" || result.id !== record.id)) {
      await bucket.delete(key);
      await backend.retireUploads([key]);
    }
    if (typeof result !== "string") return json(uploadView(result), result.id === record.id ? 201 : 200);
    return fail(409, result, "This upload could not be committed. Check its status.");
  }
  let recorded: "ok" | "quota";
  try {
    recorded = await backend.recordUpload(record, maxTotalBytes, visitorOf(request, site));
  } catch (error) {
    if (dailyLimit(error)) throw error;
    if (isSiteClosed(error)) {
      await drop();
      throw error;
    }
    // A lost acknowledgement can mean the row committed. Never discard its object here.
    console.error(`v3 site upload of ${site.cardId} not recorded`, error);
    return fail(500, "internal", "kitshn could not record the file.");
  }
  // During an update the Site object can be older and answer something else.
  if (recorded !== "ok") {
    await drop();
    return fail(413, "too-large", "This site reached its upload storage quota.");
  }
  return json(uploadView(record), 201);
}

/**
 * A short body frees its slot at once. After a storage error the object may exist, so the slot stays charged until
 * a bucket delete succeeds, here or in a later sweep. An older backend without the call keeps the one-hour fence.
 * The delete comes first: a Site that goes back in time refuses every call and forgets the attempt.
 */
export async function releaseAttempt(
  backend: ActiveSiteBackend,
  bucket: UploadBucket,
  key: string,
  absent: boolean,
) {
  const failed = (error: unknown) => {
    console.error(`v3 site upload attempt ${key} not released`, error);
    return false;
  };
  const gone = absent || (await bucket.delete(key).then(() => true, failed));
  await backend.abandonUpload(key, gone).catch(failed);
}

// Cleanup never decides an upload. During a rollout the Site object can predate these calls.
export async function sweepUploads(backend: ActiveSiteBackend, bucket: UploadBucket) {
  try {
    const removed: string[] = [];
    for (const key of await backend.retireUploads([])) {
      try {
        await bucket.delete(key);
        removed.push(key);
      } catch {
        /* retry on the next upload */
      }
    }
    if (removed.length) await backend.retireUploads(removed);
  } catch (error) {
    if (isSiteClosed(error)) throw error;
    console.error("v3 site upload sweep failed", error);
  }
}

/** `/_kitshn/uploads` (POST) and `/_kitshn/uploads/<id>` (GET, HEAD, DELETE). */
async function uploads(
  request: Request,
  url: URL,
  site: Site,
  rest: string,
  runtime: SiteRuntime,
): Promise<Response> {
  const config = site.config.uploads;
  if (config?.enabled !== true)
    return fail(404, "not-found", "This site does not turn on uploads (site.configure).");
  const method = request.method;
  const allowed = rest === "" ? ["POST"] : ["GET", "HEAD", "DELETE"];
  if (!allowed.includes(method)) return fail(405, "invalid", `Use ${allowed.join(", ")}.`);
  if (rest !== "" && !UPLOAD_ID_PATTERN.test(rest)) return fail(404, "not-found", "No such upload.");
  if (MUTATING.has(method)) {
    const refused = writeGuard(request, url, site);
    if (refused !== null) return refused;
  }
  const backend = runtime.backend();
  const bucket = runtime.bucket;
  if (backend === null || bucket === null)
    return fail(503, "internal", "This kitshn has no SITE_DO or BUCKET binding for uploads.");
  if (method === "POST") {
    // A client that drops mid-body must still release its staged slot, finish a stored file or remove its object.
    const work = upload(request, url, site, backend, bucket);
    runtime.waitUntil?.(work.catch(() => {}));
    return work;
  }
  const rules = uploadRulesOf(config);
  if (method === "DELETE") {
    let result = await backend.deleteUpload(rest, rules.delete, ruleCaller(site));
    if (!result.ok && result.reason === "full") {
      await sweepUploads(backend, bucket);
      result = await backend.deleteUpload(rest, rules.delete, ruleCaller(site));
      if (!result.ok && result.reason === "full")
        return fail(503, "full", "File cleanup is busy. Try again later.");
    }
    if (!result.ok)
      return result.reason === "attached"
        ? fail(409, "attached", "A row still references this upload.")
        : result.reason === "missing"
          ? fail(404, "not-found", "No such upload.")
          : refuseRule(site, "delete this upload");
    await sweepUploads(backend, bucket);
    return new Response(null, { status: 204, headers: HEADERS });
  }
  if (!can(site.caller.level, rules.read)) return refuse(site, rules.read);
  const record = await backend.getUpload(rest);
  if (record === null) return fail(404, "not-found", "No such upload.");
  // A browser seeks a video with `Range`, and Safari plays no video without it. The size is that of the row, which
  // the upload wrote after the bucket took exactly that many bytes.
  const size = record.sizeBytes;
  const range = byteRange(request.headers, size);
  if (range.status === 416)
    return new Response(null, { status: 416, headers: { ...HEADERS, ...byteRangeHeaders(range, size) } });
  // A HEAD answers from the row alone: the row exists only while its object does.
  const object =
    method === "HEAD" ? null : await bucket.get(record.r2Key, range.status === 206 ? range : undefined);
  if (method === "GET" && object === null) return fail(404, "not-found", "No such upload.");
  // The file is served on the site's own origin, so it may never run there: no scripts, no plugins, no frames.
  const publicRead = can(site.everyoneLevel, rules.read);
  const disposition = downloadsOnly(record.contentType) ? "attachment" : "inline";
  return new Response(object?.body ?? null, {
    status: range.status,
    headers: {
      ...byteRangeHeaders(range, size),
      "content-type": record.contentType,
      "content-disposition": contentDisposition(disposition, record.filename),
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": publicRead ? "private, max-age=3600" : "no-store",
    },
  });
}

/**
 * Counts one call against a per-visitor bucket and a bucket of all visitors together, so rotating addresses cannot
 * flood one route past `HOOK_TOTAL_FACTOR` times its limit. A 429 when either is full, else null. Hook keys are slugs;
 * other routes start with `!`, which no slug holds.
 */
function rateBuckets(key: string, visitor: string, max: number) {
  return [
    { key: `${key}\n${visitor}`, max },
    { key: `${key}\n*`, max: max * HOOK_TOTAL_FACTOR },
  ];
}
async function limited(
  backend: ActiveSiteBackend,
  key: string,
  visitor: string,
  /** null: none. */
  limit: { readonly max: number; readonly windowSec: number } | null,
): Promise<Response | null> {
  if (limit === null) return null;
  const buckets = rateBuckets(key, visitor, limit.max);
  if (await backend.rateLimit(buckets, limit.windowSec)) return null;
  return json(
    { error: { code: "rate-limited", message: `At most ${limit.max} calls in ${limit.windowSec} s.` } },
    429,
    { "retry-after": String(limit.windowSec) },
  );
}

/** Whether the route of a write limits each caller itself. A limit that the Site turned off counts as none. */
function limitsItself(site: Site, method: string, path: string): boolean {
  // Notify has a limit of its own also when the Site sets none.
  if (path === NOTIFY_PATH) return site.config.notify !== undefined && site.config.notify.rateLimit !== false;
  if (path.startsWith(HOOK_ROUTE))
    return Boolean(own(site.config.hooks, path.slice(HOOK_ROUTE.length))?.rateLimit);
  const name = method === "POST" && path.startsWith("data/") ? path.slice("data/".length) : null;
  return name !== null && Boolean(own(site.config.collections, name)?.createRateLimit);
}
/** Nobody signed in, or a login that no Member stands behind. `visitorLimits` hold for these. */
const isVisitor = ({ caller }: Site) => !caller.signedIn || caller.kind === "visitor";
/** The limit of a route that sets none: `visitorLimits` hold a visitor already. */
const usualLimit = (site: Site) => (isVisitor(site) ? null : DEFAULT_PUBLIC_RATE_LIMIT);

const WRITE_ROUTES = ["state", "kv", "data", "uploads", "hook", "op", "notify"];
const RECOVERY_CHECKS = ["init", "status", "prepare", "check"];
const RECOVERY_WRITES = ["create", "edit", "upload", "cleanup", "hook", "op"];

/** The minute bucket of a write, by its route. All unknown paths share one, so they cannot fill the rate windows. */
function writeBucket(path: string): string {
  const [head = "", step = ""] = path.replace(/^autosave\//, "").split("/");
  // One write with recovery makes several calls, so each step has a bucket of its own.
  if (head === "recovery" && [...RECOVERY_CHECKS, ...RECOVERY_WRITES].includes(step))
    return `recovery:${step}`;
  return WRITE_ROUTES.includes(head) ? head : "unknown";
}

const refuseVisitor = (which: VisitorLimit, limit: number, retryAfter: number) =>
  json({ error: { code: "rate-limited", message: visitorLimitText(which, limit) } }, 429, {
    "retry-after": String(retryAfter),
  });

/**
 * `access/signed-in`: `visitorLimits`, around every route at once, so no route can miss them. Only a write that the Site
 * accepted counts for the day, so refused calls take nothing from the others.
 */
async function limitVisitor(
  request: Request,
  url: URL,
  site: Site,
  path: string,
  backend: () => ActiveSiteBackend | null,
  route: () => Promise<Response>,
): Promise<Response> {
  // A query reads, a webhook takes no such caller or knows them by its secret only, and anybody may sign out.
  if (!MUTATING.has(request.method) || path.startsWith("query/") || path.startsWith(INBOUND_ROUTE))
    return route();
  if ([LOGIN_PATH, LOGIN_PASSKEY_PATH, LOGOUT_PATH].includes(url.pathname)) return route();
  // The route refuses these before it does anything.
  if (site.paused || !sameSiteWrite(request, url)) return route();
  const data = backend();
  if (data === null) return noBackend();
  const { perMinute, perDay, perVisitorPerDay } = visitorLimitsOf(site.config);
  const visitor = visitorOf(request, site);
  if (perMinute !== false && !limitsItself(site, request.method, path)) {
    // `perDay` limits all of them together.
    const own = { key: `!visitor:${writeBucket(path)}\n${visitor}`, max: perMinute };
    if (!(await data.rateLimit([own], 60))) return refuseVisitor("perMinute", perMinute, 60);
  }
  // These steps change no row. The write that follows them counts.
  if (RECOVERY_CHECKS.some((step) => path === `recovery/${step}`)) return route();
  if (perDay !== false || perVisitorPerDay !== false) {
    const day = await data.visitorDay(visitor);
    const nextDay = () => Math.ceil((86_400_000 - (Date.now() % 86_400_000)) / 1000);
    if (perDay !== false && day.writes >= perDay) return refuseVisitor("perDay", perDay, nextDay());
    if (perVisitorPerDay !== false && day.own >= perVisitorPerDay)
      return refuseVisitor("perVisitorPerDay", perVisitorPerDay, nextDay());
  }
  const answer = await route();
  // An upload takes its place before its bytes come, so one that breaks off wrote rows too.
  const brokeOff = path === "recovery/upload" && [400, 409, 413, 502].includes(answer.status);
  // The write is saved by now. An error here would make the visitor send it again.
  if (answer.ok || brokeOff)
    await data
      .countVisitorWrite(visitor)
      .catch((error: unknown) => console.error(`v3 write of a visitor on ${site.cardId} not counted`, error));
  return answer;
}

/** The rate-limit visitor of a request: its principal, else its address (an IPv6 /64 counts as one). */
const visitorOf = (request: Request, site: Site) =>
  site.caller.principalId ?? `ip:${ipBucket(request.headers.get("cf-connecting-ip"))}`;

/**
 * `POST /_kitshn/op/<name>`: CSRF, Pause, a signed-in caller with the button's level on the site, then the kernel runs
 * the op as that caller. 202 with the Approval page when the op asks.
 */
async function opButton(
  request: Request,
  url: URL,
  site: Site,
  name: string,
  runtime: SiteRuntime,
): Promise<Response> {
  const config = own(site.config.ops, name);
  if (config === undefined) return hasNo(site, "button", name, "op button");
  if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
  const refused = writeGuard(request, url, site);
  if (refused !== null) return refused;
  if (!site.caller.signedIn) return signIn(site, "Sign in to use this button.");
  if (site.caller.kind === "visitor") return noMember();
  const need: Level = config.level ?? "use";
  if (!can(site.caller.level, need)) return refuse(site, need);
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (!isJsonObject(body.value)) return fail(400, "invalid", "The input of an op button is a JSON object.");
  if ("unavailable" in runtime) return unsupported(runtime.unavailable);
  let action;
  if (url.pathname.startsWith(ACTIVE_PREFIX + "recovery/op/")) {
    const handle = recoverable(request, site, url, "op", name);
    if (handle instanceof Response) return handle;
    const backend = runtime.backend();
    if (!backend) return noBackend();
    const refused = await commitLimited(backend, request, site, "op", name);
    if (refused) return refused;
    const bound = await backend.bindOp(handle, canonicalJson([config, body.value]));
    if (bound === "recovery-limit") return recoveryLimit();
    if (!bound) return fail(409, "invalid", "Check the original button action.");
    action = { id: handle.id, config: canonicalJson(config) };
  }
  const answer = await runtime.runOp(name, body.value, action);
  switch (answer.status) {
    case "progress":
      return json(answer.progress);
    case "ok":
      return json({ status: "ok", data: answer.data ?? null });
    case "ask":
      return json({ status: "ask", askId: answer.askId, url: answer.url }, 202);
    case "error":
      return fail(answer.httpStatus, answer.code, answer.message);
  }
}

const ASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** `GET /_kitshn/ask/<askId>`: the state of an Ask, only for the signed-in caller who made it. */
async function askStatus(
  request: Request,
  site: Site,
  askId: string,
  runtime: SiteRuntime,
): Promise<Response> {
  if (request.method !== "GET") return fail(405, "invalid", "Use GET.");
  if (!site.caller.signedIn) return signIn(site, "Sign in to read your Asks.");
  if ("unavailable" in runtime) return unsupported(runtime.unavailable);
  const state = ASK_ID_PATTERN.test(askId) ? await runtime.askState(askId) : null;
  return state === null ? fail(404, "not-found", "No such Ask of yours.") : json({ status: state });
}

/** The secret of an inbound call: `Authorization: Bearer <token>` or `X-Kitshn-Secret`. */
function inboundToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header !== null && header.toLowerCase().startsWith("bearer ")) {
    const token = header.slice("bearer ".length).trim();
    return token === "" ? null : token;
  }
  const secret = request.headers.get(INBOUND_SECRET_HEADER)?.trim() ?? "";
  return secret === "" ? null : secret;
}

/**
 * A browser call from another site: an `Origin` of another host or a cross-site `Sec-Fetch-Site`. A server sends
 * neither, so an inbound webhook refuses such calls; with a JSON content type a cross-site form cannot reach it either.
 */
function crossSiteBrowser(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return true;
  const fetchSite = request.headers.get("sec-fetch-site");
  return fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none";
}

/**
 * `POST /_kitshn/in/<name>`: a server writes one row or one KV key. `wire` takes a kitshn login with `use` on the site;
 * a secret store takes its secret as a bearer token. Rows that a secret makes have no author.
 */
async function inbound(
  request: Request,
  url: URL,
  site: Site,
  name: string,
  runtime: SiteRuntime,
): Promise<Response> {
  const config = own(site.config.inbound, name);
  if (config === undefined) return hasNo(site, "webhook", name, "inbound webhook");
  if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
  if (crossSiteBrowser(request, url))
    return fail(403, "csrf", "An inbound webhook takes calls from servers, not from other sites.");
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))
    return fail(415, "invalid", "An inbound webhook takes Content-Type: application/json.");
  if (site.paused) return fail(503, "paused", "kitshn is paused, so the site takes no writes.");
  const backend = runtime.backend();
  if (backend === null) return noBackend();
  // Throttle before auth/store lookup so wrong secret guesses cannot hammer the kernel or secret store.
  const limit = rateLimitOf(config, true);
  if (limit !== null) {
    const refused = await limited(backend, `!in:${name}`, visitorOf(request, site), limit);
    if (refused !== null) return refused;
  }
  let by: string | null;
  if (config.auth === "wire") {
    if (!site.caller.signedIn) return fail(401, "sign-in", "This webhook needs a signed-in kitshn caller.");
    if (site.caller.kind === "visitor") return noMember("webhook");
    if (!can(site.caller.level, "use")) return refuse(site, "use");
    by = site.caller.principalId;
  } else {
    const token = inboundToken(request);
    if (token === null || !(await runtime.inboundSecretMatches(name, token)))
      return fail(401, "secret", "This webhook needs its secret as a bearer token.");
    by = null;
  }
  const body = await readBody(request, config.maxBodyBytes ?? DEFAULT_HOOK_BODY_BYTES);
  if (body instanceof Response) return body;
  const { target } = config;
  if (target.kind === "kv") {
    if (site.config.kv !== true) return featureOff("kv");
    const change: KvChange =
      target.mode === "patch" ? { kind: "patch", patch: body.value } : { kind: "put", value: body.value };
    const result = await backend.write({ scope: SHARED_SCOPE, key: target.key, change, ifMatch: null, by });
    if (result.ok)
      return result.entry === null ? fail(500, "internal", "No entry.") : entryResponse(result.entry);
    return result.reason === "too-large"
      ? fail(413, "too-large", result.message)
      : fail(400, "invalid", "message" in result ? result.message : "The write did not apply.");
  }
  const collection = own(site.config.collections, target.collection);
  if (collection === undefined)
    return fail(
      500,
      "config",
      `The collection ${target.collection} of this webhook is gone (site.configure).`,
    );
  if (!isJsonObject(body.value)) return fail(400, "invalid", "A row is a JSON object.");
  // The config allows this write, so the guard passes any create rule; the read rule still decides who sees it live.
  const result = await backend.writeRow({
    collection: target.collection,
    ...(collection.shape ? { shape: collection.shape } : {}),
    change: { kind: "create", id: null, data: body.value },
    ifMatch: null,
    guard: {
      caller: { level: "control", principalId: by },
      allow: "control",
      read: rulesOf(collection).read,
    },
    indexes: collection.indexes ?? [],
  });
  if (result.ok && result.row !== null) return rowResponse(result.row, 201);
  if (
    !result.ok &&
    (result.reason === "full" || result.reason === "too-large" || result.reason === "invalid")
  )
    return fail(
      result.reason === "too-large" ? 413 : result.reason === "full" ? 409 : 400,
      result.reason,
      result.message,
    );
  return fail(500, "internal", "The row was not written.");
}

/**
 * `POST /_kitshn/notify`: CSRF, Pause, the level and a rate limit, then a Web Push to the configured recipients. The
 * caller names only the text and a path of the site.
 */
async function notify(request: Request, url: URL, site: Site, runtime: SiteRuntime): Promise<Response> {
  const config = site.config.notify;
  if (config?.enabled !== true)
    return fail(404, "not-found", "This site does not turn on notify (site.configure).");
  if (request.method !== "POST") return fail(405, "invalid", "Use POST.");
  const refused = writeGuard(request, url, site);
  if (refused !== null) return refused;
  const need: Level = config.level ?? "use";
  if (!can(site.caller.level, need)) return refuse(site, need);
  // Always apply a default rate limit unless explicitly disabled with `rateLimit: false`.
  const limit = rateLimitOf(config, true, DEFAULT_NOTIFY_RATE_LIMIT);
  if (limit !== null) {
    const backend = runtime.backend();
    if (backend === null) return noBackend();
    const refused = await limited(backend, "!notify", visitorOf(request, site), limit);
    if (refused !== null) return refused;
  }
  const body = await readBody(request, 4096);
  if (body instanceof Response) return body;
  const message = notifyMessage(body.value);
  if ("problem" in message) return fail(400, "invalid", message.problem);
  if ("unavailable" in runtime) return unsupported(runtime.unavailable);
  return json({ sent: await runtime.notify(message) });
}

/** `GET /_kitshn/sdk.js`: the client module. It holds no data of the site, so any visitor and any cache may keep it. */
function sdk(request: Request): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "invalid", "Use GET.");
  return new Response(request.method === "HEAD" ? null : SDK_SOURCE, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    },
  });
}

const featureOff = (feature: ActiveFeature) =>
  fail(404, "not-found", `This site does not turn on ${feature} (site.configure).`);

/** The host cookie of a login step, with the token and how many seconds it may live. */
const hostCookie = (name: string, token: string, maxAge: number) =>
  `${name}=${token}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
/** The same for a login that the Worker verified. It lives no longer than its token. */
const loginCookie = (name: string, { token, expiresAt }: ContentLogin) =>
  hostCookie(name, token, Math.max(0, Math.floor(expiresAt - Date.now() / 1000)));

/** Sends a person to the passkey login of the Site, and from there to `next`. */
export const toPasskeyLogin = (next: string) =>
  new Response(null, {
    status: 302,
    headers: { ...HEADERS, location: `${LOGIN_PASSKEY_PATH}?next=${encodeURIComponent(next)}` },
  });
const passkeyNotReady = (request: Request, next: string, login: ContentLogin | null) =>
  forVisitor(
    request,
    fail(
      403,
      "passkey",
      "Passkey sign-in is not ready on this address yet, or belongs to a different account. Sign out at /_kitshn/logout and try again.",
    ),
    pages.passkeyNotReady(new URL(request.url), next, login?.email ?? null),
  );
/**
 * The login that Access just made on the plain path. `verified` can be an older passkey login of the same person, which
 * has a cookie of its own already and can end sooner.
 */
function plainLogin(request: Request, verified: ContentLogin): ContentLogin {
  const token = request.headers.get(ACCESS_JWT_HEADER);
  if (!verified.passkey || token === null || token === verified.token) return verified;
  return { ...verified, passkey: false, token, expiresAt: decodeJwt(token).exp ?? 0 };
}

/** Back to `next` after a login, which goes along in the cookie of the host. */
function signedIn(next: string, verified: ContentLogin | null) {
  const headers = new Headers({ ...HEADERS, location: next });
  if (verified !== null)
    headers.append(
      "set-cookie",
      loginCookie(verified.passkey ? PASSKEY_STEP_COOKIE : LOGIN_STEP_COOKIE, verified),
    );
  return new Response(null, { status: 302, headers });
}

/**
 * `GET /_kitshn/login` and `/_kitshn/login/passkey` (K-415): Access guards each path for the Members of its app
 * (`siteLogins`) and lets them through once it has signed them in; the Worker then sends them back to `next`.
 * `/_kitshn/login` sends a caller on to the passkey path when only a passkey login helps them, so `kitshn.login()` works
 * on every site. Each path copies the token that the Worker verified to a host cookie that lives no longer than the token,
 * and the Worker checks it again on each request. A public Site has no other proof: Access names nobody outside of these
 * paths, and its own cookie is not bound to one host.
 */
function login(request: Request, url: URL, site: Site, verified: ContentLogin | null): Response {
  if (request.method !== "GET") return fail(405, "invalid", "Use GET.");
  const next = safeNext(url.searchParams.get("next"), url.origin);
  if (next === null) return fail(400, "invalid", "next is a path of this site.");
  const passkeyPath = url.pathname === LOGIN_PASSKEY_PATH;
  const onward =
    !passkeyPath && (site.caller.signedIn ? passkeyRaises(site) : signInPath(site) === LOGIN_PASSKEY_PATH);
  if (onward) return toPasskeyLogin(next);
  if (
    passkeyPath &&
    !site.caller.passkey &&
    (passkeyRaises(site) || (!site.caller.signedIn && site.logins.passkey))
  )
    return passkeyNotReady(request, next, verified);
  if (passkeyPath) return signedIn(next, site.caller.passkey ? verified : null);
  return signedIn(next, verified && plainLogin(request, verified));
}

/**
 * `GET /_kitshn/logout`: drops the host cookies of both logins and the path-scoped `CF_Authorization` cookie of the passkey
 * login app, then the Access logout ends the Access session of the host. A plain link works, and a forged one only
 * signs the visitor out. With `next`, Access comes back to that path of the Site, and so to its login.
 */
function logout(request: Request): Response {
  if (request.method !== "GET") return fail(405, "invalid", "Use GET.");
  const url = new URL(request.url);
  const asked = url.searchParams.get("next");
  const next = safeNext(asked, url.origin);
  if (next === null) return fail(400, "invalid", "next is a path of this site.");
  const location = asked === null ? ACCESS_LOGOUT_PATH : accessLogout(url.origin, next);
  const headers = new Headers({ ...HEADERS, location });
  for (const name of [PASSKEY_STEP_COOKIE, LOGIN_STEP_COOKIE])
    headers.append("set-cookie", hostCookie(name, "", 0));
  if (browserContext(request))
    headers.append("set-cookie", `${RECOVERY_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`);
  headers.append(
    "set-cookie",
    `CF_Authorization=; Max-Age=0; Path=${LOGIN_PASSKEY_PATH}; Secure; HttpOnly; SameSite=Lax`,
  );
  return new Response(null, { status: 302, headers });
}

/**
 * The login routes of a private Site that turns on no Active Site feature, or null for any other path. `reads`: the
 * verified login opens the Site. `passkeyLogin`: a passkey login would.
 */
export function readerLoginRoute(
  request: Request,
  url: URL,
  { reads, passkeyLogin }: { readonly reads: boolean; readonly passkeyLogin: boolean },
  verified: ContentLogin | null,
): Response | null {
  const { pathname } = url;
  if (pathname === LOGOUT_PATH) return logout(request);
  if (pathname !== LOGIN_PATH && pathname !== LOGIN_PASSKEY_PATH) return null;
  if (request.method !== "GET") return fail(405, "invalid", "Use GET.");
  const next = safeNext(url.searchParams.get("next"), url.origin);
  if (next === null) return fail(400, "invalid", "next is a path of this site.");
  if (pathname === LOGIN_PATH && passkeyLogin) return toPasskeyLogin(next);
  // Without a proof it never goes back to `next`, which would send the visitor here again.
  if (pathname === LOGIN_PASSKEY_PATH && !reads) return passkeyNotReady(request, next, verified);
  return signedIn(next, pathname === LOGIN_PASSKEY_PATH ? verified : null);
}

const AT_KITSHN = /^(notify$|(op|ask|hook|delivery|recovery\/(op|hook))\/)/;

/** Whether kitshn answers this request for a Site on a machine, because the hooks, their keys and their queue are there. */
export async function atKitshn(request: Request): Promise<boolean> {
  const path = new URL(request.url).pathname.slice(ACTIVE_PREFIX.length);
  if (path !== "recovery/prepare" && path !== "recovery/check") return AT_KITSHN.test(path);
  // Which action it recovers stands in the body.
  const bytes = await readLimited(request.clone().body, 1024);
  try {
    const { action } = JSON.parse(new TextDecoder().decode(bytes ?? undefined)) as { action?: unknown };
    return action === "hook" || action === "op";
  } catch {
    return false;
  }
}

/** The route of a `/_kitshn/*` request on an Active Site. */
export async function routeActiveSite(request: Request, site: Site, runtime: SiteRuntime): Promise<Response> {
  const { backend } = runtime;
  const url = new URL(request.url);
  const path = url.pathname.slice(ACTIVE_PREFIX.length);
  if (path === "me")
    return request.method === "GET"
      ? me(site, url, runtime.behindKitshn === true || !("unavailable" in runtime))
      : fail(405, "invalid", "Use GET.");
  if (path === SDK_PATH) return sdk(request);
  // A Member goes on in this turn: an upload must register its cleanup before its client can go away.
  if (!isVisitor(site)) return routeFeature(request, url, site, path, runtime);
  const work = limitVisitor(request, url, site, path, backend, () =>
    routeFeature(request, url, site, path, runtime),
  );
  // A client that goes away after its write must not escape the count.
  runtime.waitUntil?.(work.catch(() => {}));
  return work;
}

async function routeFeature(
  request: Request,
  url: URL,
  site: Site,
  path: string,
  runtime: SiteRuntime,
): Promise<Response> {
  const { backend } = runtime;
  const { config } = site;
  if (path === "recovery/init" || path === "recovery/status")
    return recovery(request, url, site, runtime, path === "recovery/init", true);
  if (path === "recovery/prepare" || path === "recovery/check")
    return recovery(request, url, site, runtime, path === "recovery/prepare", false);
  if (path.startsWith("recovery/edit/") && (request.method === "PATCH" || request.method === "DELETE"))
    return data(request, url, site, path.slice("recovery/edit/".length), backend());
  // A rollback to a server without recovery must never turn a retry into an ordinary create.
  if (path.startsWith("recovery/create/")) {
    const name = path.slice("recovery/create/".length);
    if (request.method !== "POST" || name.includes("/"))
      return fail(400, "invalid", "Use POST with an initialized action ID.");
    return data(request, url, site, name, backend());
  }
  if (path.startsWith("recovery/op/"))
    return opButton(request, url, site, path.slice("recovery/op/".length), runtime);
  if (path.startsWith(OP_ROUTE)) return opButton(request, url, site, path.slice(OP_ROUTE.length), runtime);
  if (path.startsWith(ASK_ROUTE)) return askStatus(request, site, path.slice(ASK_ROUTE.length), runtime);
  if (path.startsWith(INBOUND_ROUTE))
    return inbound(request, url, site, path.slice(INBOUND_ROUTE.length), runtime);
  if (path === NOTIFY_PATH) return notify(request, url, site, runtime);
  if (url.pathname === LOGIN_PATH || url.pathname === LOGIN_PASSKEY_PATH || url.pathname === LOGOUT_PATH) {
    if (runtime.login !== null && "unavailable" in runtime.login)
      return unsupported(runtime.login.unavailable);
    return url.pathname === LOGOUT_PATH ? logout(request) : login(request, url, site, runtime.login);
  }
  if (path.startsWith("recovery/hook/"))
    return hook(request, url, site, path.slice("recovery/hook/".length), runtime);
  if (path.startsWith("delivery/") && request.method === "GET")
    return deliveryStatus(site, backend(), path.slice("delivery/".length));
  if (path.startsWith(HOOK_ROUTE)) return hook(request, url, site, path.slice(HOOK_ROUTE.length), runtime);
  if (path.startsWith("data/")) return data(request, url, site, path.slice("data/".length), backend());
  if (path.startsWith("query/")) return query(request, url, site, path.slice("query/".length), backend());
  if (path === "recovery/upload" && request.method === "POST")
    return uploads(request, url, site, "", runtime);
  if (path.startsWith("recovery/cleanup/") && request.method === "DELETE")
    return uploads(request, url, site, path.slice("recovery/cleanup/".length), runtime);
  if (path === "uploads" || path.startsWith("uploads/"))
    return uploads(request, url, site, path.slice("uploads/".length), runtime);
  if (path === "live") {
    const feature = url.searchParams.has("table") ? "visitorChoices" : "live";
    return config[feature] === true ? live(request, url, site, backend()) : featureOff(feature);
  }
  // A prior server must refuse a guarded write rather than ignore the extra header.
  const guarded = path.startsWith("autosave/");
  const keyPath = guarded ? path.slice("autosave/".length) : path;
  if (
    guarded &&
    (keyPath === "state" || keyPath.startsWith("kv/")) &&
    request.headers.get("x-kitshn-scope") !== saveScope(site)
  )
    return site.caller.signedIn
      ? fail(409, "identity-changed", "The Site or account changed. Open a new editor.")
      : signIn(site, "Sign in to go on with this editor.");
  if (keyPath === "state")
    return config.state === true
      ? kv(request, url, site, backend(), { personal: false, key: STATE_KEY, state: true })
      : featureOff("state");
  for (const [prefix, personal] of [
    ["kv/me/", true],
    ["kv/", false],
  ] as const) {
    if (!keyPath.startsWith(prefix)) continue;
    if (config.kv !== true) return featureOff("kv");
    let key: string;
    try {
      key = decodeURIComponent(keyPath.slice(prefix.length));
    } catch {
      return fail(400, "invalid", "The key is not valid URL encoding.");
    }
    return kv(request, url, site, backend(), { personal, key, state: false });
  }
  return fail(404, "not-found", `No route ${url.pathname}.`);
}
