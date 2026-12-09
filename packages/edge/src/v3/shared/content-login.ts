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
