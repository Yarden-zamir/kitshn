import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { Buffer } from "node:buffer";
import { forVisitor, pages } from "./shared/visitor-page.ts";

/** What `jose` finds wrong with a token itself. Any other error says nothing about it, such as keys that did not load. */
const TOKEN_ERRORS: ReadonlySet<string> = new Set(
  [
    errors.JWTExpired,
    errors.JWTClaimValidationFailed,
    errors.JWTInvalid,
    errors.JWSInvalid,
    errors.JWSSignatureVerificationFailed,
    errors.JOSEAlgNotAllowed,
    // The token names an algorithm that no key set has.
    errors.JOSENotSupported,
    errors.JWKSNoMatchingKey,
    errors.JWKSMultipleMatchingKeys,
  ].map((each) => each.code),
);
export const isTokenError = (error: unknown): boolean =>
  error instanceof errors.JOSEError && TOKEN_ERRORS.has(error.code);

/** kitshn could not check a login, so it knows neither that somebody is signed in nor that they are not. */
export class LoginUnchecked extends Error {}

/**
 * Whether the signature stands there in its one plain spelling. Others decode to the same bytes, and each has a digest of
 * its own. kitshn names a login by its digest, so it takes one spelling only.
 */
const isPlain = (token: string) => {
  const signature = token.slice(token.lastIndexOf(".") + 1);
  return Buffer.from(signature, "base64url").toString("base64url") === signature;
};

/** The claims of an Access token, or null when the token is wrong. Without the keys it throws `LoginUnchecked`. */
export async function accessClaims(
  token: string,
  config: { readonly teamDomain: string; readonly keys: JWTVerifyGetKey },
  audience: readonly string[],
): Promise<JWTPayload | null> {
  if (!isPlain(token)) return null;
  try {
    const { payload } = await jwtVerify(token, config.keys, {
      issuer: `https://${config.teamDomain}`,
      audience: [...audience],
      // Access and the Worker clocks can differ by a second; without slack a fresh token fails its nbf.
      clockTolerance: 60,
    });
    return payload;
  } catch (error) {
    if (isTokenError(error)) return null;
    throw new LoginUnchecked("The keys of Cloudflare Access did not load.", { cause: error });
  }
}

/** The answer where a login decides and kitshn could not check it. A client tries again. */
export function uncheckedResponse(request: Request): Response {
  const message =
    "kitshn could not check your login with Cloudflare. Signing in again does not help. Try again in a moment.";
  const init = { status: 503, headers: { "cache-control": "no-store", "retry-after": "10" } };
  return forVisitor(
    request,
    request.headers.get("accept")?.includes("text/html")
      ? new Response(message, init)
      : Response.json({ ok: false, error: { code: "login-unchecked", message } }, init),
    pages.unchecked(message),
  );
}
