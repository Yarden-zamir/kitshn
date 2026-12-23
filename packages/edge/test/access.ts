import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { vi } from "vitest";

const TEAM = "https://team.example.com";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test", alg: "RS256" };

/** A second key pair that the team does not publish. */
export const strangerKeys = await generateKeyPair("RS256");

/**
 * An Access token signed by the test team key, as Access sends it in `Cf-Access-Jwt-Assertion`. `changes` makes a
 * token that the Worker must refuse.
 */
export const accessToken = (
  audience: string,
  claims: { email: string } | { common_name: string },
  changes: { key?: CryptoKey; issuer?: string; expiresAt?: number; issuedAt?: number } = {},
) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(changes.issuer ?? TEAM)
    .setAudience(audience)
    .setIssuedAt(changes.issuedAt)
    .setExpirationTime(changes.expiresAt ?? "5m")
    .sign(changes.key ?? keys.privateKey);

/** The key set that the team publishes. */
export const publishedKeys = () => ({ keys: [jwk] });

/** The Worker fetches only the team keys; any other outbound request fails the test. */
export function stubAccessCerts() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json(publishedKeys());
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

/**
 * The Worker env of a localhost request of the dev identity (owner@example.com): the Worker takes `DEV_IDENTITY` only
 * while no Access team is set, so the same env with Access on refuses it.
 */
export const devEnv = <E extends { readonly ACCESS_TEAM_DOMAIN: string }>(env: E): E => ({
  ...env,
  ACCESS_TEAM_DOMAIN: "",
});
