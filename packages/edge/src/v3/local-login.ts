// The sign-in of local development (docs/README.md, "Run kitshn on your computer"). No Cloudflare Access stands there, so
// kitshn signs the login of `DEV_IDENTITY` itself, and combined approvals read it like one of Access. It counts only
// where `DEV_IDENTITY` counts, and only for a kitshn whose own address is this computer. The installer writes none of it.
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT, type JWTVerifyGetKey } from "jose";
import type { AccessPolicy } from "./identity/access-policy.ts";
import { ACCESS_JWT_HEADER } from "./plugins/cf-access.ts";

interface LocalEnv {
  readonly DEV_IDENTITY?: string;
  readonly ACCESS_TEAM_DOMAIN: string;
  readonly KITSHN_HOST: string;
}
export const isLocalhost = (request: Request) => {
  const { hostname } = new URL(request.url);
  return hostname === "localhost" || hostname === "127.0.0.1";
};
/** The person who signs in without Cloudflare, or null. A kitshn behind Access never takes them. */
export function devIdentity(env: Pick<LocalEnv, "DEV_IDENTITY" | "ACCESS_TEAM_DOMAIN">): string | null {
  const email = env.DEV_IDENTITY?.trim().toLowerCase() ?? "";
  return email === "" || env.ACCESS_TEAM_DOMAIN.trim() !== "" ? null : email;
}

const ISSUER = "http://localhost";
const AUDIENCE = { login: "local-login", passkey: "local-passkey" };
/** An open tab keeps its login for this long. A new one comes each minute, as after a new sign-in. */
const LOGIN_S = 24 * 60 * 60;
/** The keys live as long as the object. After a restart, an open tab signs in again without a word. */
export class LocalLogin {
  private origin = "http://localhost:8787";
  private readonly pair = generateKeyPair("RS256");

  private constructor(private readonly email: string) {}
  static of(env: LocalEnv): LocalLogin | null {
    const email = devIdentity(env);
    return email === null || env.KITSHN_HOST !== "localhost" ? null : new LocalLogin(email);
  }

  /** The request with the login that Access would have put there. `passkey`: it came through the way of the passkey. */
  async sign(request: Request, passkey: boolean): Promise<Request> {
    if (!isLocalhost(request)) return request;
    this.origin = new URL(request.url).origin;
    const now = Math.floor(Date.now() / 1000);
    const at = passkey ? now : now - (now % 60);
    const token = await new SignJWT({ email: this.email })
      .setProtectedHeader({ alg: "RS256", kid: "local" })
      .setIssuer(ISSUER)
      .setAudience(passkey ? AUDIENCE.passkey : AUDIENCE.login)
      .setIssuedAt(at)
      .setExpirationTime(at + (passkey ? 600 : LOGIN_S))
      .sign((await this.pair).privateKey);
    const headers = new Headers(request.headers);
    headers.set(ACCESS_JWT_HEADER, token);
    return new Request(request, { headers });
  }

  bindings() {
    const keys: JWTVerifyGetKey = async (...call) => {
      const jwk = { ...(await exportJWK((await this.pair).publicKey)), kid: "local", alg: "RS256" };
      return createLocalJWKSet({ keys: [jwk] })(...call);
    };
    const { login: adminAudience, passkey: passkeyAudience } = AUDIENCE;
    return { origin: this.origin, issuer: ISSUER, adminAudience, passkeyAudience, keys };
  }
}
/** `DEV_IDENTITY` counts as a passkey login (`v3Verifier`), so there is no policy to compare. */
export const LOCAL_POLICY: Pick<AccessPolicy, "prepare" | "possible" | "confirmed"> = {
  prepare: () => Promise.resolve(),
  possible: () => true,
  confirmed: () => true,
};
