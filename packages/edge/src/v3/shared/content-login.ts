// The content login of a site or content request (K-1004): what the Worker proves from an Access token, and the host
// cookies of a login step. The Worker (`plugins/cf-access.ts`) and the Active Site routes (`site-router.ts`) share
// them, and the daemon imports the routes, so this module needs no Worker runtime.

/**
 * K-1004: the cookie where the v2 Worker kept the token of one login step of `pages.<zone>` or `files.<zone>`. An
 * Active Site keeps its passkey login token in the passkey one (`site-router.ts`).
 */
export const stepCookie = (step: "login" | "passkey") => `__Host-kitshn-${step}-token`;
export const PASSKEY_STEP_COOKIE = stepCookie("passkey");

/** A person that a content token proves. */
export interface ContentLogin {
  readonly email: string;
  readonly passkey: boolean;
  /** Seconds, from `iat`; 0 when the token has none, so a K-110 sign-out refuses it. */
  readonly issuedAt: number;
  /** Seconds, from `exp`; 0 when the token has none. */
  readonly expiresAt: number;
  /** The verified token itself, so a route can keep it in a cookie (`site-router.ts`). */
  readonly token: string;
}

export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

/** Every value of a cookie: a browser can send two with the same name (another path or a parent domain). */
const cookieValues = (header: string | null, name: string) =>
  (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));

/**
 * The Access tokens of a site/content request: the header, the step cookies, then the session cookie. Content reads
 * (GET/HEAD) and CSRF-guarded Active Site writes (`shared/site-router.ts`) use these cookies.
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

/**
 * The login that counts, whatever the order of the tokens: the person with the newest token (so a stale passkey cookie of
 * one person never outranks a fresh login of another), and for that person a passkey login before a plain one (K-1004).
 */
export function bestLogin(logins: readonly ContentLogin[]): ContentLogin | null {
  const byEmail = new Map<string, { newest: number; best: ContentLogin }>();
  for (const visitor of logins) {
    const seen = byEmail.get(visitor.email);
    if (seen === undefined) {
      byEmail.set(visitor.email, { newest: visitor.issuedAt, best: visitor });
      continue;
    }
    const newest = Math.max(seen.newest, visitor.issuedAt);
    const better =
      visitor.passkey !== seen.best.passkey ? visitor.passkey : visitor.issuedAt > seen.best.issuedAt;
    byEmail.set(visitor.email, { newest, best: better ? visitor : seen.best });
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
