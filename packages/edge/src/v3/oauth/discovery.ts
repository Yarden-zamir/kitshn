import { MCP_ACCESS_PATHS, MCP_RESPONSE_HEADERS } from "../shared/mcp-paths.ts";

const [protectedResource, authorizationServer, register, token, revoke, resource] = MCP_ACCESS_PATHS;
const methods = "GET, HEAD, OPTIONS";
export const READ_SCOPE = "mcp:read";
const scopes = [READ_SCOPE];

// offline_access requests renewal, never a second tool permission.
export function validReadScope(scope: unknown, allowsRefresh: boolean): boolean {
  return (
    scope === READ_SCOPE ||
    (allowsRefresh && (scope === READ_SCOPE + " offline_access" || scope === "offline_access " + READ_SCOPE))
  );
}
export const authorizationEndpoint = (issuer: string) => issuer + "/oauth/authorize";

export function readResource(issuer: string): string {
  return issuer + resource;
}

export function resourceMetadataUrl(issuer: string): string {
  return issuer + protectedResource + resource;
}

// The caller supplies the installation's canonical HTTPS origin, without a trailing slash.
export function discovery(request: Request, issuer: string): Response {
  const server = request.url === issuer + authorizationServer;
  if (!server && request.url !== issuer + protectedResource && request.url !== resourceMetadataUrl(issuer)) {
    return new Response(null, { status: 404, headers: MCP_RESPONSE_HEADERS });
  }

  const headers = new Headers({
    "Access-Control-Allow-Origin": "*",
    ...MCP_RESPONSE_HEADERS,
  });
  if (request.method === "OPTIONS") {
    headers.set("Access-Control-Allow-Methods", methods);
    headers.set("Access-Control-Allow-Headers", "MCP-Protocol-Version");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("Allow", methods);
    return new Response(null, { status: 405, headers });
  }

  headers.set("Content-Type", "application/json");
  if (request.method === "HEAD") return new Response(null, { headers });
  return Response.json(
    server
      ? {
          issuer,
          authorization_endpoint: authorizationEndpoint(issuer),
          registration_endpoint: issuer + register,
          token_endpoint: issuer + token,
          revocation_endpoint: issuer + revoke,
          authorization_response_iss_parameter_supported: true,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          revocation_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: scopes,
        }
      : {
          resource: readResource(issuer),
          authorization_servers: [issuer],
          bearer_methods_supported: ["header"],
          scopes_supported: scopes,
        },
    { headers },
  );
}
