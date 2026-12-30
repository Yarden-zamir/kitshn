// The Worker side of the kernel: it verifies the caller, applies the passkey route (K-1723), and forwards the
// request to the one Durable Object with the verified identity in a header that it alone sets.
import {
  ASK_WAIT_MOST_MS,
  CALLER_VERIFIERS,
  EVERYONE_MEMBER_ID,
  type CallerVerifier,
  type OpError,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { limitedRequest } from "../shared/read-limited.ts";
import { cfAccessPlugin, type CfAccessConfig } from "../plugins/cf-access.ts";
import type { IdentityVerifier, VerifiedIdentity } from "../plugins/contract.ts";
import { githubVerifier, type GithubVerifyConfig } from "../plugins/github.ts";

/** Only `holdRead` calls this path of the Durable Object. No request from outside gets there (`isKernelPath`). */
export const HELD_READ_PREFIX = "/held-read/";
/** An ID and a number. */
const ASK_READ_BYTES = 4096;
export const CALLER_HEADER = "x-kitshn-v3-caller";
export const PASSKEY_PREFIX = "/op/passkey/";
export const IDENTITY_PREFIX = "/api/identity/";
export const PROOF_PREFIX = PASSKEY_PREFIX + "identity/";
export const identityPath = (path: string) =>
  path.startsWith(IDENTITY_PREFIX) || path.startsWith(PROOF_PREFIX);
export const PASSKEY_START_PATH = `${PASSKEY_PREFIX}start`;
/**
 * "Sign out everywhere" (K-110), an owner route like the machine routes of join.ts: the second path sits behind the
 * passkey Access app, for a Wire on the top Room that needs a passkey (K-1723).
 */
export const PASSKEY_SIGN_OUT_PATH = `${PASSKEY_PREFIX}sessions/sign-out-all`;
export const isSignOutPath = (path: string) =>
  path === "/api/sessions/sign-out-all" || path === PASSKEY_SIGN_OUT_PATH;
/** The browser page of the CLI passkey login (passkey-cli.ts), behind the passkey Access app. */
export const PASSKEY_CLI_PATH = `${PASSKEY_PREFIX}cli`;
/** The CLI side of that login, behind the plain login: start a handoff, then poll it. */
export const PASSKEY_CLI_API_PATH = "/api/passkey/cli";
export const PASSKEY_CLI_POLL_PATH = `${PASSKEY_CLI_API_PATH}/poll`;
export const PASSKEY_READY_MESSAGE = "kitshn:passkey-ready";
export const PASSKEY_CHANNEL = "kitshn-passkey";
/**
 * The browser handshake of the plain login, behind the `kitshn admin` Access app: a top-level GET that lets Access
 * renew an expired session in a popup, so the map can retry a call instead of reloading.
 */
export const AUTH_START_PATH = "/api/auth/start";
export const AUTH_READY_MESSAGE = "kitshn:auth-ready";
export const AUTH_CHANNEL = "kitshn-auth";
/** GitHub Actions OIDC bypass path (Access has a public policy on `/deploy`, verified here by `githubVerifier`). */
export const DEPLOY_OP_PREFIX = "/deploy/op/";
/**
 * The ops of a visitor with no login. Every call here runs as `everyone`, whatever token it carries, so a signed-in
 * person never loses their identity on `/op`. The reconciler gives this path an Access Bypass while an `everyone`
 * Wire holds more than `view` or names `ops` (reconcile/plan.ts, K-413).
 */
export const PUBLIC_OP_PREFIX = "/public/op/";

/** What an identity verifier proved (plugin capability 8). */
export interface Identity {
  readonly verifier: CallerVerifier;
  readonly externalId: string;
  /** The session came through the passkey Access app. Only `/op/passkey/*` turns it into `passkey: true`. */
  readonly passkeyApp: boolean;
}

/**
 * Which verifiers a route takes. `deploy`: the GitHub Actions OIDC bypass paths (`/deploy/*`) take a repo token only,
 * never an Access login, so a person's cookie or JWT cannot act there.
 */
export type VerifyScope = "any" | "deploy";

/** An identity verifier with the preview flag of the call: `createV3Verifier` chains the edge plugins. */
export type Verify = (request: Request, scope?: VerifyScope) => Promise<VerifiedIdentity | null>;

export interface V3VerifierConfig {
  readonly access: CfAccessConfig;
  /** null: no GitHub owner is trusted yet, so no repo leaf can sign in. */
  readonly github: GithubVerifyConfig | null;
}

/**
 * The default verifier chain: `cf-access` (person and token), then `github` (repo). When `github.deferPreviewGate` is
 * true (as in `worker.ts`), the Worker verifies the OIDC JWT signature and `ownerIds`, and the Durable Object enforces
 * the PR preview actor gate against the `repo` card policy and `allowed_runs` table.
 */
export function createV3Verifier(config: V3VerifierConfig): Verify {
  const access = cfAccessPlugin(config.access).verifier;
  if (access === undefined) throw new Error("The cf-access plugin has no verifier");
  const github: IdentityVerifier[] = config.github === null ? [] : [githubVerifier(config.github)];
  const chain: IdentityVerifier[] = [access, ...github];
  return async (request, scope = "any") => {
    for (const verifier of scope === "deploy" ? github : chain) {
      const identity = await verifier.verify(request);
      if (identity !== null) return identity;
    }
    return null;
  };
}

/** The identity that the Durable Object trusts: the Worker is the only way in. */
export const ForwardedCaller = Schema.Struct({
  // Never `view`: nobody signs in as one.
  verifier: Schema.Literals(CALLER_VERIFIERS),
  externalId: Schema.String,
  passkey: Schema.Boolean,
  /** A pull request run (section 2.4): plugin ops get it in their caller and apply their preview rules. */
  preview: Schema.Boolean,
  /** Verified pull request number from a GitHub Actions OIDC token, when present. */
  oidcPr: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /** Verified pull request head branch (`head_ref`) from a GitHub Actions OIDC token, when present. */
  oidcHeadRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified numeric GitHub repository ID from OIDC, when present. */
  oidcRepoId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified GitHub Actions workflow run ID from OIDC, when present. */
  oidcRunId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Which attempt of that run this is, when present. */
  oidcRunAttempt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The commit that GitHub started the run for, when present. */
  oidcSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified GitHub actor login from OIDC, when present. */
  oidcActor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified numeric GitHub actor ID from OIDC, when present. */
  oidcActorId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified GitHub Actions event name from OIDC, when present. */
  oidcEvent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified GitHub repository owner login from OIDC, when present. */
  oidcOwner: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Verified git ref (`ref`) of a GitHub Actions run, when present: the repo card's `trustedRefs` read it. */
  oidcRef: Schema.optionalKey(Schema.NullOr(Schema.String)),
  oidcScopedRef: Schema.optionalKey(Schema.String),
  /** K-110: `iat` of a person's Access token, in seconds. A token from before the last sign-out acts as no one. */
  issuedAt: Schema.optionalKey(Schema.Number),
  /** The digest of that token. A login that signed out acts as no one, before its token ends too. */
  login: Schema.optionalKey(Schema.String),
});

/** Packs a verified Worker identity into the `ForwardedCaller` header/RPC shape for the Durable Object. */
export function toForwardedCaller(identity: VerifiedIdentity, passkey: boolean): typeof ForwardedCaller.Type {
  return {
    verifier: identity.verifier,
    externalId: identity.externalId,
    passkey,
    preview: identity.preview,
    ...(identity.oidcPr === undefined ? {} : { oidcPr: identity.oidcPr }),
    ...(identity.oidcHeadRef === undefined ? {} : { oidcHeadRef: identity.oidcHeadRef }),
    ...(identity.oidcRepoId === undefined ? {} : { oidcRepoId: identity.oidcRepoId }),
    ...(identity.oidcRunId === undefined ? {} : { oidcRunId: identity.oidcRunId }),
    ...(identity.oidcRunAttempt === undefined ? {} : { oidcRunAttempt: identity.oidcRunAttempt }),
    ...(identity.oidcSha === undefined ? {} : { oidcSha: identity.oidcSha }),
    ...(identity.oidcActor === undefined ? {} : { oidcActor: identity.oidcActor }),
    ...(identity.oidcActorId === undefined ? {} : { oidcActorId: identity.oidcActorId }),
    ...(identity.oidcEvent === undefined ? {} : { oidcEvent: identity.oidcEvent }),
    ...(identity.oidcOwner === undefined ? {} : { oidcOwner: identity.oidcOwner }),
    ...(identity.oidcScopedRef === undefined ? {} : { oidcScopedRef: identity.oidcScopedRef }),
    ...(identity.oidcRef === undefined ? {} : { oidcRef: identity.oidcRef }),
    ...(identity.issuedAt === undefined ? {} : { issuedAt: identity.issuedAt }),
    ...(identity.login === undefined ? {} : { login: identity.login }),
  };
}

export const STORE_CHECKS_PATH = "/api/stores/checks";
export const STATE_PATH = "/api/state";
export const LAYOUT_PATH = "/api/layout";
/** The same write behind the passkey application, for a share that needs one. */
export const PASSKEY_LAYOUT_PATH = `${PASSKEY_PREFIX}layout`;
export const ASKS_PREFIX = "/api/asks/";
/** The Ask route that `@kitshn/ui` reads (`ask/source.ts`); the Durable Object serves it as `ASKS_PREFIX`. */
export const ASKS_ALIAS_PREFIX = "/asks/";
/** The plugins, machines and runtime flags (`plugins.list`). */
export const PLUGINS_PATH = "/api/plugins";
/** The whole-system diagnosis (`diagnostics.read` without `cardId`) as a map read. */
export const DIAGNOSTICS_PATH = "/api/diagnostics";
/** The free-plan usage (usage.ts), under the rule of `DIAGNOSTICS_PATH`. */
export const USAGE_PATH = "/api/usage";
/** What Settings says about this installation (installation.ts), under the rule of `DIAGNOSTICS_PATH`. */
export const INSTALLATION_PATH = "/api/installation";
/** Read card metadata, the site favicon or the selected custom image. */
export const CARDS_PREFIX = "/api/cards/";
const SITE_ROUTES = ["meta", "favicon", "icon"] as const;
export type SiteRoute = { readonly cardId: string; readonly what: (typeof SITE_ROUTES)[number] };

/** The card and the route of a site metadata path, or null for any other path. */
export function siteRoute(path: string): SiteRoute | null {
  if (!path.startsWith(CARDS_PREFIX)) return null;
  const [encoded, what, ...rest] = path.slice(CARDS_PREFIX.length).split("/");
  const route = SITE_ROUTES.find((each) => each === what);
  if (encoded === undefined || encoded === "" || route === undefined || rest.length > 0) return null;
  try {
    return { cardId: decodeURIComponent(encoded), what: route };
  } catch {
    return null;
  }
}

/** The daemon WebSocket (connect.ts). */
export const CONNECT_PATH = "/connect";
/** The operational routes of parity.ts: each root and every path below it. */
export const PARITY_ROOTS = [
  "/api/changes",
  "/api/history",
  "/api/jobs",
  "/api/notifications",
  "/api/push",
  "/api/sessions",
  "/api/machines",
  "/api/addresses",
  "/api/library",
] as const;

export const isParityPath = (path: string) =>
  PARITY_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));

/** K-1617: the cards that a device token reaches (devices.ts). */
export const DEVICE_MACHINES_PATH = "/device/machines";

export const isKernelPath = (path: string) =>
  path.startsWith(IDENTITY_PREFIX) ||
  path.startsWith("/op/") ||
  path === DEVICE_MACHINES_PATH ||
  path.startsWith(DEPLOY_OP_PREFIX) ||
  path.startsWith(PUBLIC_OP_PREFIX) ||
  path === "/mcp" ||
  path === "/ws" ||
  path === CONNECT_PATH ||
  path === STATE_PATH ||
  path === STORE_CHECKS_PATH ||
  path === LAYOUT_PATH ||
  path === PLUGINS_PATH ||
  path === DIAGNOSTICS_PATH ||
  path === USAGE_PATH ||
  path === INSTALLATION_PATH ||
  path === PASSKEY_CLI_API_PATH ||
  path === PASSKEY_CLI_POLL_PATH ||
  path === AUTH_START_PATH ||
  path.startsWith(CARDS_PREFIX) ||
  path.startsWith(ASKS_PREFIX) ||
  path.startsWith(ASKS_ALIAS_PREFIX) ||
  isParityPath(path);

/** The error answer of every kernel route. */
export const error = (status: number, code: OpError["code"], message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

const refuse = (status: number, code: "refused" | "passkey", message: string) =>
  Response.json({ ok: false, error: { code, message } }, { status });

/**
 * Whether a browser sent this from another site: an `Origin` of another page, or a `Sec-Fetch-Site` of another site.
 * A CLI, an SDK or the loopback mesh of a daemon sends neither, or the admin origin. Another host of the same zone
 * counts as another site: the Access cookie of the admin host goes with a same-site request.
 */
export function fromOtherSite(request: Request, origin: string): boolean {
  const from = request.headers.get("origin");
  if (from !== null && from !== origin) return true;
  const site = request.headers.get("sec-fetch-site");
  return site === "cross-site" || site === "same-site";
}

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
/** The body types of a browser write. A form or a fetch with no CORS preflight cannot send either. */
const BROWSER_WRITE_TYPES: ReadonlySet<string> = new Set(["application/json", "application/octet-stream"]);

/**
 * C1: the CSRF guard of every kernel write that a login cookie can carry. A write or a WebSocket from another site is
 * refused; a browser write (it sends `Origin` or `Sec-Fetch-Site`) must carry a JSON or bytes body, or none. The CLI
 * passkey page posts its own form, which holds a one-time form token (passkey-cli.ts). Null: the request may go on.
 */
export function browserWriteRefusal(request: Request, url: URL): Response | null {
  const upgrade = request.headers.get("upgrade") !== null;
  if (SAFE_METHODS.has(request.method) && !upgrade) return null;
  if (fromOtherSite(request, url.origin))
    return refuse(403, "refused", "kitshn takes no write from another site.");
  const browser = request.headers.has("origin") || request.headers.has("sec-fetch-site");
  const type = request.headers.get("content-type");
  if (!browser || upgrade || type === null || url.pathname === PASSKEY_CLI_PATH) return null;
  const base = (type.split(";")[0] ?? "").trim().toLowerCase();
  if (BROWSER_WRITE_TYPES.has(base)) return null;
  return error(
    415,
    "invalid",
    "Send a browser write as application/json, or application/octet-stream for bytes.",
  );
}

/** The popup page of a login handshake, once Access has minted its cookie: it tells the opener, then closes. */
const authPopupHtml = (readyMessage: string, channel: string, title: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body><p>${title}. You can close this window.</p><script>
var msg = { type: ${JSON.stringify(readyMessage)} };
if (window.opener && !window.opener.closed) {
  window.opener.postMessage(msg, window.location.origin);
}
try {
  var ch = new BroadcastChannel(${JSON.stringify(channel)});
  ch.postMessage(msg);
  ch.close();
} catch (e) {}
window.close();
</script></body></html>`;

/** The identity of every call on `PUBLIC_OP_PREFIX`: the built-in `everyone` Member. */
export const EVERYONE_IDENTITY: VerifiedIdentity = {
  verifier: "everyone",
  externalId: EVERYONE_MEMBER_ID,
  passkeyApp: false,
  preview: false,
};

/** Forwards a kernel request to `stub`, or returns null for a path the kernel does not own. */
export async function routeKernel(
  request: Request,
  stub: { fetch(request: Request): Promise<Response> },
  verify: Verify,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!isKernelPath(path)) return null;
  if (path.startsWith(PUBLIC_OP_PREFIX)) {
    if (path.startsWith(`${PUBLIC_OP_PREFIX}passkey/`))
      return refuse(403, "passkey", "Passkey ops cannot run through /public/op.");
    return forwardCaller(request, stub, toForwardedCaller(EVERYONE_IDENTITY, false));
  }
  const csrf = browserWriteRefusal(request, url);
  if (csrf !== null) return csrf;
  const deploy = path.startsWith(DEPLOY_OP_PREFIX);
  if (deploy && path.startsWith(`${DEPLOY_OP_PREFIX}passkey/`))
    return refuse(403, "passkey", "Passkey ops cannot run through /deploy/op.");
  const identity = await verify(request, deploy ? "deploy" : "any");
  if (identity === null) return refuse(401, "refused", "Sign in first.");
  // H2: Access bypasses `/deploy`, so only a GitHub Actions OIDC token acts there, never an Access login.
  if (deploy && identity.verifier !== "repo")
    return refuse(
      403,
      "refused",
      "/deploy/op takes a GitHub Actions OIDC token only. Call /op with a login.",
    );
  const passkeyRoute = path.startsWith(PASSKEY_PREFIX);
  // K-1723: an Access JWT does not tell a passkey login from an OTP one, so only the passkey app's route counts.
  if (identityPath(path) && (identity.verifier !== "person" || identity.passkeyApp !== passkeyRoute))
    return refuse(403, "refused", "Use the matching Access application.");
  if (passkeyRoute && !identity.passkeyApp)
    return refuse(403, "passkey", "This route needs a session of the passkey Access app.");
  // Browser handshakes: a top-level GET lets Cloudflare Access finish its login (MFA for the passkey app) and set its
  // cookie, avoiding CORS failures on redirected fetch() calls.
  if (path === PASSKEY_START_PATH)
    return authStart(
      request,
      url,
      authPopupHtml(PASSKEY_READY_MESSAGE, PASSKEY_CHANNEL, "Passkey confirmed"),
    );
  if (path === AUTH_START_PATH)
    return authStart(request, url, authPopupHtml(AUTH_READY_MESSAGE, AUTH_CHANNEL, "Signed in"));
  const caller = toForwardedCaller(identity, passkeyRoute);
  if (request.method === "POST" && (path === "/op/ask.read" || path === DEPLOY_OP_PREFIX + "ask.read"))
    return holdRead(request, stub, caller);
  return forwardCaller(request, stub, caller);
}

const holdsIn = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ holds: Schema.Literal(true) }) })),
);
const waitOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ askId: Schema.String, waitMs: Schema.Finite })),
);
/**
 * A read that waits: a request that is still open is read once more after its next change, and not at all without one.
 * The Worker waits, over a socket that lets the Durable Object sleep, so nobody pays for the time.
 */
async function holdRead(
  request: Request,
  stub: { fetch(request: Request): Promise<Response> },
  caller: typeof ForwardedCaller.Type,
): Promise<Response> {
  const read = await limitedRequest(request, ASK_READ_BYTES);
  if (read === null) return error(413, "invalid", "The input of this call is too large.");
  const wait = Option.getOrNull(waitOf(await read.clone().text()));
  const first = await forwardCaller(read.clone(), stub, caller);
  // Only this answer says that the caller may read the request, so nothing is held before it.
  if (!wait?.waitMs || !first.ok || Option.isNone(holdsIn(await first.clone().text()))) return first;
  const url = new URL(HELD_READ_PREFIX + encodeURIComponent(wait.askId), request.url);
  const { webSocket } = await stub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
  if (webSocket) {
    webSocket.accept();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = await new Promise<boolean>((done) => {
      webSocket.addEventListener("close", () => done(true));
      webSocket.addEventListener("error", () => done(true));
      timer = setTimeout(() => done(false), Math.min(wait.waitMs, ASK_WAIT_MOST_MS));
    });
    clearTimeout(timer);
    webSocket.close(1000);
    if (!changed) return first;
  }
  return forwardCaller(read, stub, caller);
}

/** A verified login handshake: the popup page on `?popup=1`, else a redirect to the map. */
function authStart(request: Request, url: URL, popupHtml: string): Response {
  if (request.method !== "GET") return error(405, "invalid", `Open ${url.pathname} with GET.`);
  if (url.searchParams.get("popup") === "1") {
    return new Response(popupHtml, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "frame-ancestors 'none'",
      },
    });
  }
  // A page that asked for the passkey goes on where it was.
  const back = ["client", "oauth"].flatMap((kind) => {
    const id = url.searchParams.get(kind);
    return id && /^[a-f0-9-]{36}$/.test(id) ? [`/ask/${kind}-${id}`] : [];
  });
  const path = (url.pathname === PASSKEY_START_PATH && back[0]) || "/";
  return new Response(null, {
    status: 302,
    headers: { location: new URL(path, url.origin).toString(), "cache-control": "no-store" },
  });
}

/** Forwards a verified request to `stub` with the caller header, which the Worker alone sets (it replaces any copy). */
export function forwardCaller(
  request: Request,
  stub: { fetch(request: Request): Promise<Response> },
  caller: typeof ForwardedCaller.Type,
): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set(CALLER_HEADER, JSON.stringify(caller));
  return stub.fetch(new Request(request, { headers }));
}
