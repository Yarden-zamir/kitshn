import { APP_HEADERS, MCP_ACCESS_PATHS } from "../shared/mcp-paths.ts";

const [protectedResource, authorizationServer, register, token, revoke, resource] = MCP_ACCESS_PATHS;

/** One neutral scope. The Wires of the Member say what an app may do, and a scope would only repeat or contradict them. */
export const APP_SCOPE = "mcp";
export const AUTHORIZE_PATH = "/oauth/authorize";
export const DISCOVERY_PATHS: readonly string[] = [
  protectedResource,
  authorizationServer,
  `${protectedResource}${resource}`,
];

export const appResource = (issuer: string) => issuer + resource;
export const resourceMetadataUrl = (issuer: string) => issuer + protectedResource + resource;

/**
 * Whether `value` names this resource. A client writes the host in any case. The first version of the protocol sent
 * none, and there is only one resource here.
 */
export const isAppResource = (value: string | null, issuer: string) =>
  value === null ||
  (URL.canParse(value) && !value.includes("#") && new URL(value).href === appResource(issuer));

/** The two documents that lead an app from the resource to the sign-in. `issuer`: `https://<host>`, with no slash. */
export function discovery(path: string, issuer: string): Response {
  const document =
    path === authorizationServer
      ? {
          issuer,
          authorization_endpoint: issuer + AUTHORIZE_PATH,
          registration_endpoint: issuer + register,
          token_endpoint: issuer + token,
          revocation_endpoint: issuer + revoke,
          authorization_response_iss_parameter_supported: true,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          revocation_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: [APP_SCOPE],
        }
      : {
          resource: appResource(issuer),
          authorization_servers: [issuer],
          bearer_methods_supported: ["header"],
          scopes_supported: [APP_SCOPE],
        };
  return Response.json(document, { headers: APP_HEADERS });
}
