// The `cf-access` edge plugin: capability 8 for the `person` and `token` leaves, from the Cloudflare Access JWT that
// Access puts on every request it lets through.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Plugin, VerifiedIdentity } from "./contract.ts";

export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

export interface CfAccessConfig {
  /** The team domain, such as `team.cloudflareaccess.com`. */
  readonly teamDomain: string;
  /** The AUD tags of the Access apps whose sessions are plain logins. */
  readonly audiences: readonly string[];
  /**
   * K-1723: the AUD tags of the passkey Access app in front of `/op/passkey/*`: one, or two during a host move. Empty
   * until that app exists.
   */
  readonly passkeyAudiences: readonly string[];
  /** The signing keys. Default: the team's JWKS. Tests pass a local key set. */
  readonly keys?: JWTVerifyGetKey;
}

/** The identity in an Access JWT, or null when the token is missing, not valid, or names nobody. */
export async function verifyAccess(
  request: Request,
  config: CfAccessConfig & { readonly keys: JWTVerifyGetKey },
): Promise<VerifiedIdentity | null> {
  const token = request.headers.get(ACCESS_JWT_HEADER);
  if (!token) return null;
  const passkey = config.passkeyAudiences;
  let payload;
  try {
    ({ payload } = await jwtVerify(token, config.keys, {
      issuer: `https://${config.teamDomain}`,
      audience: [...config.audiences, ...passkey],
      // Access and the Worker clocks can differ by a second; without slack a fresh token fails its nbf.
      clockTolerance: 60,
    }));
  } catch {
    return null;
  }
  const tokenAudiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
  const email = typeof payload["email"] === "string" ? payload["email"] : "";
  // A service token has no email; Access puts its client id in `common_name`.
  const clientId = typeof payload["common_name"] === "string" ? payload["common_name"] : "";
  // K-1723: only the passkey app's AUD tag proves a passkey, never `amr`. Only a person can prove one (guardrail 1).
  const passkeyApp = passkey.some((tag) => tokenAudiences.includes(tag));
  // The importer stores person leaves in lower case.
  // K-110: the kernel refuses a person token from before the last "Sign out everywhere" (`issuedAt`).
  if (email !== "")
    return {
      verifier: "person",
      externalId: email.toLowerCase(),
      passkeyApp,
      preview: false,
      issuedAt: payload.iat ?? 0,
    };
  if (clientId !== "") return { verifier: "token", externalId: clientId, passkeyApp: false, preview: false };
  return null;
}

/** The signing keys of an Access team, from its JWKS. */
export const accessKeys = (teamDomain: string): JWTVerifyGetKey =>
  createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));

// ── content logins (K-1004) ─────────────────────────────────────────────────

/**
 * K-1004: the cookie where the v2 Worker kept the token of one login step of `pages.<zone>` or `files.<zone>`. An
 * Active Site keeps its passkey login token in the passkey one (`site/router.ts`).
 */
const stepCookie = (step: "login" | "passkey") => `__Host-kitshn-${step}-token`;
export const PASSKEY_STEP_COOKIE = stepCookie("passkey");

/** Every value of a cookie: a browser can send two with the same name (another path or a parent domain). */
const cookieValues = (header: string | null, name: string) =>
  (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));

/**
 * The Access tokens of a site/content request: the header, the step cookies, then the session cookie. Content reads
 * (GET/HEAD) and CSRF-guarded Active Site writes (`site/router.ts`) use these cookies.
 */
export function contentTokens(request: Request): string[] {
  const header = request.headers.get(ACCESS_JWT_HEADER);
  const cookies = request.headers.get("cookie");
  return [
    ...(header ? [header] : []),
    ...[stepCookie("passkey"), stepCookie("login"), "CF_Authorization"].flatMap((name) =>
      cookieValues(cookies, name),
    ),
  ].filter((token) => token !== "");
}

/** The Access apps whose tokens prove a content visitor. The audience of a token sets the level, never its cookie. */
export interface ContentAudiences {
  readonly login: readonly string[];
  /** The apps that add the passkey check; empty where no such app exists. */
  readonly passkey: readonly string[];
}

/** A person that a content token proves. */
export interface ContentLogin {
  readonly email: string;
  readonly passkey: boolean;
  /** Seconds, from `iat`; 0 when the token has none, so a K-110 sign-out refuses it. */
  readonly issuedAt: number;
  /** Seconds, from `exp`; 0 when the token has none. */
  readonly expiresAt: number;
  /** The verified token itself, so a route can keep it in a cookie (`site/router.ts`). */
  readonly token: string;
}

/**
 * The best content login of a request, independent of token order: pick the person with the newest token (so a stale
 * passkey cookie of one person never outranks a fresh login of another), and for that person prefer a passkey login
 * over a plain one (K-1004). A token from before the last "Sign out everywhere" (`signedOutAt`, in ms, K-110) counts
 * as no token, so a stale cookie never hides a fresh login. Null: an anonymous visitor.
 */
export async function verifyContentLogin(
  tokens: readonly string[],
  config: {
    readonly teamDomain: string;
    readonly keys: JWTVerifyGetKey;
    readonly audiences: ContentAudiences;
    readonly signedOutAt: number;
  },
): Promise<ContentLogin | null> {
  const { login, passkey } = config.audiences;
  const audience = [...login, ...passkey];
  if (audience.length === 0) return null;
  const byEmail = new Map<string, { newest: number; best: ContentLogin }>();
  for (const token of tokens) {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, config.keys, {
        issuer: `https://${config.teamDomain}`,
        audience,
        clockTolerance: 60,
      }));
    } catch {
      continue;
    }
    const email = typeof payload["email"] === "string" ? payload["email"].toLowerCase() : "";
    // A service token has no email; content opens to people only.
    if (email === "") continue;
    const tokenAudiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
    const visitor: ContentLogin = {
      email,
      passkey: passkey.some((tag) => tokenAudiences.includes(tag)),
      issuedAt: payload.iat ?? 0,
      expiresAt: payload.exp ?? 0,
      token,
    };
    if (visitor.issuedAt * 1000 < config.signedOutAt) continue;
    const seen = byEmail.get(email);
    if (seen === undefined) {
      byEmail.set(email, { newest: visitor.issuedAt, best: visitor });
      continue;
    }
    const newest = Math.max(seen.newest, visitor.issuedAt);
    const better =
      visitor.passkey !== seen.best.passkey ? visitor.passkey : visitor.issuedAt > seen.best.issuedAt;
    byEmail.set(email, { newest, best: better ? visitor : seen.best });
  }
  let winner: { newest: number; best: ContentLogin } | null = null;
  for (const entry of byEmail.values()) {
    if (
      winner === null ||
      entry.newest > winner.newest ||
      (entry.newest === winner.newest && entry.best.email < winner.best.email)
    )
      winner = entry;
  }
  return winner?.best ?? null;
}

/**
 * The client id of an Access service token in a request (`common_name`), for the content apps of `audiences`, or null.
 * Only an inbound webhook of an Active Site takes it; every other content route opens to people only.
 */
export async function verifyServiceLogin(
  tokens: readonly string[],
  config: {
    readonly teamDomain: string;
    readonly keys: JWTVerifyGetKey;
    readonly audiences: readonly string[];
  },
): Promise<string | null> {
  if (config.audiences.length === 0) return null;
  for (const token of tokens) {
    try {
      const { payload } = await jwtVerify(token, config.keys, {
        issuer: `https://${config.teamDomain}`,
        audience: [...config.audiences],
        clockTolerance: 60,
      });
      const email = typeof payload["email"] === "string" ? payload["email"] : "";
      const clientId = typeof payload["common_name"] === "string" ? payload["common_name"] : "";
      if (email === "" && clientId !== "") return clientId;
    } catch {
      continue;
    }
  }
  return null;
}

export function cfAccessPlugin(config: CfAccessConfig): Plugin {
  if (config.audiences.length === 0) throw new Error("cf-access needs at least one AUD tag.");
  if (config.passkeyAudiences.some((tag) => config.audiences.includes(tag)))
    // A shared tag would make every plain login count as a passkey login.
    throw new Error("The passkey AUD tag must differ from the plain login AUD tags (K-1723).");
  // One key set per plugin, so its key cache lives as long as the Worker isolate.
  const keys = config.keys ?? accessKeys(config.teamDomain);
  return {
    kind: "cf-access",
    verifier: { verify: (request) => verifyAccess(request, { ...config, keys }) },
  };
}
