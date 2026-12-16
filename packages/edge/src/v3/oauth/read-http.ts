import { MCP_RESPONSE_HEADERS } from "../shared/mcp-paths.ts";
import { sha256Hex } from "../shared/sha256.ts";
import type { Graph, PauseMode } from "@kitshn/core";
import { readLimited } from "../shared/read-limited.ts";
import { READ_SCOPE, readResource, resourceMetadataUrl } from "./discovery.ts";
import { currentSelection, type ReadConnection } from "./read-policy.ts";
import { handleReadMcp, readVersions } from "./read-tools.ts";

const maxRequestBytes = 16384;

const empty = (status: number) => new Response(null, { status, headers: MCP_RESPONSE_HEADERS });

// The authority resolves the digest against current token, connection and graph rows
// in one synchronous read. A null lookup denotes an unknown token.
export interface ReadAuthority {
  readonly issuer: string;
  /** Disabled takes precedence. When enabled, ordinary Pause permits reads. */
  availability(): "disabled" | PauseMode;
  now(): number;
  lookup(accessDigest: string): {
    graph: Graph;
    connection: ReadConnection;
    token: { issuer: string; resource: string; scope: string; expiresAt: number; revokedAt: number | null };
  } | null;
}

function unavailable(authority: ReadAuthority) {
  const state = authority.availability();
  if (state === "lockdown") return empty(423);
  return state === "off" || state === "pause" ? null : empty(404);
}

/** Stateless MCP transport. No production routing until the authority and owner controls ship. */
export async function readHttp(request: Request, authority: ReadAuthority): Promise<Response> {
  const { issuer } = authority;
  const resource = readResource(issuer);
  if (request.url !== resource) return empty(404);
  const closed = unavailable(authority);
  if (closed) return closed;
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== issuer) return empty(403);
  const unauthorized = (invalid = false) =>
    Response.json(
      {
        error: invalid ? "invalid_token" : "unauthorized",
        error_description: invalid
          ? "Reconnect this app to Kitshn."
          : "Connect this app to Kitshn with OAuth.",
      },
      {
        status: 401,
        headers: {
          ...MCP_RESPONSE_HEADERS,
          "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(issuer)}", scope="${READ_SCOPE}"${invalid ? ', error="invalid_token"' : ""}`,
        },
      },
    );
  const tokenValue = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!tokenValue) return unauthorized();
  if (!/^koat_[A-Za-z0-9_-]{43}$/.test(tokenValue)) return unauthorized(true);
  const method = request.method;
  const unsupported = () =>
    new Response(null, { status: 405, headers: { ...MCP_RESPONSE_HEADERS, allow: "POST, DELETE" } });
  if (!["GET", "POST", "DELETE"].includes(method)) return unsupported();
  let bytes: Uint8Array | undefined;
  if (method === "POST") {
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      return empty(415);
    const accept = request.headers.get("accept");
    if (
      accept &&
      !accept
        .split(",")
        .some((type) =>
          ["application/json", "application/*", "*/*"].includes(type.split(";")[0]!.trim().toLowerCase()),
        )
    )
      return empty(406);
    try {
      const data = await readLimited(request.body, maxRequestBytes);
      if (data === null) return empty(413);
      bytes = data;
    } catch {
      return empty(400);
    }
  }
  const digest = await sha256Hex(tokenValue);
  // Pause or disable can change while the request body or digest is pending.
  const changed = unavailable(authority);
  if (changed) return changed;
  const grant = authority.lookup(digest);
  const now = authority.now();
  if (!grant) return unauthorized(true);
  const { token, connection, graph } = grant;
  if (
    token.issuer !== issuer ||
    token.resource !== resource ||
    token.scope !== READ_SCOPE ||
    token.revokedAt !== null ||
    !Number.isFinite(token.expiresAt) ||
    token.expiresAt <= now ||
    !currentSelection(connection, now)
  )
    return unauthorized(true);
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !readVersions.includes(version)) return empty(400);
  if (method === "GET") return unsupported();
  if (method === "DELETE") return empty(204);
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } },
      { status: 400, headers: MCP_RESPONSE_HEADERS },
    );
  }
  const result = await handleReadMcp(message, graph, connection, now);
  if (result === null) return empty(202);
  return Response.json(result, {
    status: "error" in result && "id" in result && result.id === null ? 400 : 200,
    headers: MCP_RESPONSE_HEADERS,
  });
}
