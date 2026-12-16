import { createPublicKey, verify } from "node:crypto";

const decode = (segment) => JSON.parse(Buffer.from(segment, "base64url").toString());

// One verifier per process. Never choose the issuer or key URL from a request.
export function serviceVerifier(env, fetchKeys = fetch) {
  const domain = env.KITSHN_ACCESS_TEAM_DOMAIN;
  const issuer = `https://${domain}`;
  const audiences = env.KITSHN_ACCESS_AUDIENCES?.split(",").filter(Boolean);
  const client = env.RECEIVER_HOOK_CLIENT_ID;
  let keys;
  let refreshAt = 0;

  return async (token) => {
    if (!domain || !audiences?.length || !client) return 503;
    if (!token || token.split(".").length !== 3) return 403;
    const [header, body, signature] = token.split(".");
    try {
      const { alg, kid } = decode(header);
      const claims = decode(body);
      const now = Date.now() / 1000;
      if (
        alg !== "RS256" ||
        typeof kid !== "string" ||
        !kid ||
        claims.iss !== issuer ||
        !Number.isFinite(claims.exp) ||
        claims.exp <= now ||
        (claims.nbf !== undefined && !(Number.isFinite(claims.nbf) && claims.nbf <= now)) ||
        ![claims.aud].flat().some((aud) => audiences.includes(aud)) ||
        claims.common_name !== client ||
        (claims.email != null && claims.email !== "")
      )
        return 403;

      if (now >= refreshAt) {
        refreshAt = now + 60;
        keys = fetchKeys(`${issuer}/cdn-cgi/access/certs`, {
          redirect: "error",
          signal: AbortSignal.timeout(3000),
        }).then(async (response) => {
          if (!response.ok) throw new Error();
          return (await response.json()).keys;
        });
      }
      const trusted = await keys.catch(() => null);
      if (!Array.isArray(trusted)) return 503;
      const key = trusted.find((k) => k.kid === kid && k.kty === "RSA");
      if (!key) return 403;
      const valid = verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${body}`),
        createPublicKey({ key, format: "jwk" }),
        Buffer.from(signature, "base64url"),
      );
      return valid && claims.exp > Date.now() / 1000 ? 200 : 403;
    } catch {
      return 403;
    }
  };
}
