// Off-mesh proxy grant tokens (`/join/proxy/<proxyCardId>/*`): `kitshn_proxy_grant_<memberId>.<nonce>.<mac>`. The MAC
// is an HMAC-SHA256 under a key that HKDF derives from the Worker secret KITSHN_STORES_KEY with its own label, so the
// Worker checks a token before it calls the Durable Object, and a forged token costs no Durable Object request. The
// Durable Object then checks the token's Member, Wire and proxy (do.ts `proxyTokenCall`). Pure: no Worker binding.
import { PROXY_TOKEN_PREFIX } from "@kitshn/core";

/** The domain of the MAC and the HKDF label of its key, so no other kitshn key or token ever passes as one. */
export const PROXY_GRANT_DOMAIN = "kitshn-proxy-grant-v1";
/** The route of the token proxy on the admin host, below the public Access path `/join`. */
export const PROXY_TOKEN_ROUTE = "/join/proxy/";

const encoder = new TextEncoder();
/** A Member id or nonce in a token: what `crypto.randomUUID()` and `newProxyTokenNonce` make, and nothing with a dot. */
const PART = /^[A-Za-z0-9_-]{8,64}$/;
/** 32 bytes of HMAC-SHA256 in unpadded base64url. */
const MAC = /^[A-Za-z0-9_-]{43}$/;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** A new random nonce of one token: 24 bytes in base64url, 32 characters. */
export const newProxyTokenNonce = () => base64url(crypto.getRandomValues(new Uint8Array(24)));

const keys = new Map<string, Promise<CryptoKey>>();

/** The HMAC key of one kind of token, derived once per master key. `domain`: the HKDF label, one for each kind. */
export function hmacKey(masterKey: string, domain: string): Promise<CryptoKey> {
  const cached = `${domain}\n${masterKey}`;
  let key = keys.get(cached);
  if (key === undefined) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", encoder.encode(masterKey), "HKDF", false, [
        "deriveKey",
      ]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(domain) },
        base,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign"],
      );
    })();
    // A rejected derivation must not stay cached.
    key.catch(() => keys.delete(cached));
    keys.set(cached, key);
  }
  return key;
}

/** The MAC of one token: 43 characters of base64url. */
export async function proxyGrantMac(
  masterKey: string,
  proxyCardId: string,
  memberId: string,
  nonce: string,
): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(masterKey, PROXY_GRANT_DOMAIN),
    encoder.encode(`${PROXY_GRANT_DOMAIN}\n${proxyCardId}\n${memberId}\n${nonce}`),
  );
  return base64url(new Uint8Array(mac));
}

/** The whole token that `proxy.issue_token` returns once. kitshn stores only its Member and nonce. */
export async function signProxyGrant(
  masterKey: string,
  proxyCardId: string,
  memberId: string,
  nonce: string,
): Promise<string> {
  if (!PART.test(memberId) || !PART.test(nonce))
    throw new Error("a proxy token names a valid Member and nonce");
  return `${PROXY_TOKEN_PREFIX}${memberId}.${nonce}.${await proxyGrantMac(masterKey, proxyCardId, memberId, nonce)}`;
}

export interface ProxyGrantClaim {
  readonly memberId: string;
  readonly nonce: string;
  readonly mac: string;
}

/** The parts of a token of the right shape, or null. It checks no MAC. */
export function parseProxyGrant(token: string): ProxyGrantClaim | null {
  if (!token.startsWith(PROXY_TOKEN_PREFIX) || token.length > 256) return null;
  const parts = token.slice(PROXY_TOKEN_PREFIX.length).split(".");
  if (parts.length !== 3) return null;
  const [memberId, nonce, mac] = parts as [string, string, string];
  return PART.test(memberId) && PART.test(nonce) && MAC.test(mac) ? { memberId, nonce, mac } : null;
}

/** Whether `token` is a token of `proxyCardId` that this master key signed. Constant time in the MAC. */
export async function verifyProxyGrant(
  masterKey: string,
  proxyCardId: string,
  token: string,
): Promise<ProxyGrantClaim | null> {
  const claim = parseProxyGrant(token);
  if (claim === null) return null;
  const expected = encoder.encode(await proxyGrantMac(masterKey, proxyCardId, claim.memberId, claim.nonce));
  const given = encoder.encode(claim.mac);
  if (expected.byteLength !== given.byteLength || !crypto.subtle.timingSafeEqual(expected, given))
    return null;
  return claim;
}

/**
 * The proxy grant token of a request: `Authorization: Bearer <token>`, `x-api-key` or `x-goog-api-key`, so an SDK that
 * sends its API key in its own header works unchanged. Only a value with the token prefix counts; null otherwise.
 */
export function proxyGrantOf(headers: Headers): string | null {
  const authorization = headers.get("authorization");
  const bearer = authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  for (const value of [bearer, headers.get("x-api-key")?.trim(), headers.get("x-goog-api-key")?.trim()])
    if (value !== undefined && value !== null && value.startsWith(PROXY_TOKEN_PREFIX)) return value;
  return null;
}
