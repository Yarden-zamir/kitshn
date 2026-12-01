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
  /** K-1723: the AUD tag of the passkey Access app in front of `/op/passkey/*`; null until that app exists. */
  readonly passkeyAudience: string | null;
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
  const passkey = config.passkeyAudience === null ? [] : [config.passkeyAudience];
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
  if (email !== "")
    return { verifier: "person", externalId: email.toLowerCase(), passkeyApp, preview: false };
  if (clientId !== "") return { verifier: "token", externalId: clientId, passkeyApp: false, preview: false };
  return null;
}

export function cfAccessPlugin(config: CfAccessConfig): Plugin {
  if (config.audiences.length === 0) throw new Error("cf-access needs at least one AUD tag.");
  if (config.passkeyAudience !== null && config.audiences.includes(config.passkeyAudience))
    // A shared tag would make every plain login count as a passkey login.
    throw new Error("The passkey AUD tag must differ from the plain login AUD tags (K-1723).");
  // One key set per plugin, so its key cache lives as long as the Worker isolate.
  const keys =
    config.keys ?? createRemoteJWKSet(new URL(`https://${config.teamDomain}/cdn-cgi/access/certs`));
  return {
    kind: "cf-access",
    verifier: { verify: (request) => verifyAccess(request, { ...config, keys }) },
  };
}
