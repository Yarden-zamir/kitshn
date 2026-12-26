import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { APP_HEADERS as headers } from "../shared/mcp-paths.ts";
import { APP_SCOPE } from "./discovery.ts";

const maxPayloadLength = 2048;

export type Client = { allowsRefresh: boolean; name: string; redirectUris: readonly string[] };

/** A program on the computer of the person gets the answer, so no certificate protects the address. */
export const isThisComputer = (url: URL) =>
  url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);

function callback(value: unknown, issuer: string): value is string {
  if (typeof value !== "string" || /[\s\\#\p{Cc}]|%(?![\da-f]{2})/iu.test(value)) return false;
  const authority = /^https?:\/\/([^/?]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.origin === issuer) return false;
  if (
    ["code", "state", "iss", "error", "error_description", "error_uri"].some((key) =>
      url.searchParams.has(key),
    )
  )
    return false;
  return url.protocol === "https:" || (isThisComputer(url) && url.host === authority.toLowerCase());
}

/**
 * Whether the app registered this address. It must be the same text. Only the port of a program on this computer may
 * differ, because the system gives such a program another one each time (RFC 8252, 7.3).
 */
export function registeredCallback(client: Client, value: string): boolean {
  if (client.redirectUris.includes(value)) return true;
  const portless = (text: string) => {
    const url = URL.canParse(text) ? new URL(text) : null;
    if (url === null || !isThisComputer(url)) return null;
    url.port = "";
    return url.href;
  };
  const asked = portless(value);
  return asked !== null && client.redirectUris.some((each) => portless(each) === asked);
}

function validName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    // Something that a person sees, and not only blanks and fillers.
    /[\p{L}\p{N}]/u.test(name.replace(/\p{Default_Ignorable_Code_Point}/gu, "")) &&
    name.length <= 128 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
  );
}

function callbacks(values: unknown, issuer: string): values is string[] {
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.length <= 5 &&
    new Set(values).size === values.length &&
    values.every((value) => callback(value, issuer))
  );
}

// The payload is public. Authenticate the version and issuer without putting either
// installation secrets or credentials in the client metadata.
async function tag(payload: string, issuer: string, key: CryptoKey) {
  if (
    key.algorithm.name !== "HMAC" ||
    (key.algorithm as { hash?: { name: string } }).hash?.name !== "SHA-256"
  )
    throw new TypeError("Registration requires an HMAC-SHA256 key");
  const input = new TextEncoder().encode(`dcr1\n${issuer}\n${payload}`);
  const mac = await crypto.subtle.sign("HMAC", key, input);
  return Buffer.from(mac, 0, 16).toString("base64url");
}

export async function registeredClient(
  clientId: string,
  issuer: string,
  key: CryptoKey,
): Promise<Client | null> {
  if (clientId.length > maxPayloadLength + 28) return null;
  const match = /^dcr1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{22})$/.exec(clientId);
  if (!match) return null;
  const payload = match[1]!;
  if (!timingSafeEqual(Buffer.from(match[2]!), Buffer.from(await tag(payload, issuer, key)))) return null;
  try {
    const [, name, redirectUris, allowsRefresh] = JSON.parse(Buffer.from(payload, "base64url").toString());
    return validName(name) && callbacks(redirectUris, issuer) && typeof allowsRefresh === "boolean"
      ? { name, redirectUris, allowsRefresh }
      : null;
  } catch {
    return null;
  }
}

const invalid = (error = "invalid_client_metadata") => Response.json({ error }, { status: 400, headers });

/** Answers a registration. It writes nothing: the client ID holds all of it, sealed with the key of this kitshn. */
export async function registerClient(body: unknown, issuer: string, key: CryptoKey): Promise<Response> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
  const data = body as Record<string, unknown>;
  const {
    client_name = "MCP client",
    redirect_uris,
    token_endpoint_auth_method = "none",
    grant_types = ["authorization_code"],
    response_types = ["code"],
    code_challenge_method = "S256",
  } = data;
  if (
    token_endpoint_auth_method !== "none" ||
    code_challenge_method !== "S256" ||
    "client_secret" in data ||
    "client_id" in data ||
    !Array.isArray(grant_types) ||
    !grant_types.includes("authorization_code") ||
    new Set(grant_types).size !== grant_types.length ||
    !grant_types.every((g) => g === "authorization_code" || g === "refresh_token") ||
    !Array.isArray(response_types) ||
    response_types.length !== 1 ||
    response_types[0] !== "code"
  )
    return invalid();

  const allowsRefresh = grant_types.includes("refresh_token");

  if (!validName(client_name)) return invalid();
  if (!callbacks(redirect_uris, issuer)) return invalid("invalid_redirect_uri");
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
  const payload = Buffer.from(JSON.stringify([nonce, client_name, redirect_uris, allowsRefresh])).toString(
    "base64url",
  );
  if (payload.length > maxPayloadLength) return invalid();
  return Response.json(
    {
      client_id: `dcr1.${payload}.${await tag(payload, issuer, key)}`,
      client_name,
      redirect_uris,
      token_endpoint_auth_method,
      scope: APP_SCOPE,
      grant_types,
      response_types,
    },
    { status: 201, headers },
  );
}
