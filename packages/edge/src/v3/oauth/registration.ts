import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { MCP_ACCESS_PATHS, MCP_RESPONSE_HEADERS } from "../shared/mcp-paths.ts";
import { readLimited } from "../shared/read-limited.ts";
import { READ_SCOPE, validReadScope } from "./discovery.ts";

const registrationPath = MCP_ACCESS_PATHS[2];
const headers = { ...MCP_RESPONSE_HEADERS, "access-control-allow-origin": "*" };
const methods = "POST, OPTIONS";
const maxPayloadLength = 2048;

type Client = { allowsRefresh: boolean; name: string; redirectUris: readonly string[] };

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
  return url.protocol === "https:" || /^(127\.0\.0\.1|\[::1\])(:\d+)?$/.test(authority);
}

function validName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    !!name.trim() &&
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

export async function registerClient(request: Request, issuer: string, key: CryptoKey): Promise<Response> {
  if (request.url !== issuer + registrationPath)
    return new Response(null, { status: 404, headers: MCP_RESPONSE_HEADERS });
  if (request.method === "OPTIONS")
    return new Response(null, {
      status: 204,
      headers: {
        ...headers,
        "access-control-allow-methods": methods,
        "access-control-allow-headers": "Content-Type",
      },
    });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { ...headers, allow: methods } });
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return new Response(null, { status: 415, headers });

  let data: Record<string, unknown>;
  try {
    const bytes = await readLimited(request.body, 16384);
    if (!bytes) return new Response(null, { status: 413, headers });
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return invalid();
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return invalid();
  const {
    client_name = "MCP client",
    redirect_uris,
    token_endpoint_auth_method = "none",
    scope = READ_SCOPE,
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
  if (!validReadScope(scope, allowsRefresh)) return invalid();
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
      scope: READ_SCOPE,
      grant_types,
      response_types,
    },
    { status: 201, headers },
  );
}
