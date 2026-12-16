const protectedResource = "/.well-known/oauth-protected-resource";
const resource = "/oauth/mcp";

// Only these six destinations belong in Access. The resource-specific discovery
// endpoint is already covered by its parent.
export const MCP_ACCESS_PATHS = [
  protectedResource,
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
  resource,
] as const;

const endpoints = [...MCP_ACCESS_PATHS, `${protectedResource}${resource}`] as const;

// Only literal pathnames can select an endpoint. Normalize solely to refuse
// alternate spellings and descendants before they reach the map.
export function mcpRoute(pathname: string) {
  const exact = endpoints.find((path) => pathname === path);
  if (exact !== undefined) return exact;
  const normalized = pathname
    .replace(/%(?:25)*([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, "/")
    .toLowerCase();
  return MCP_ACCESS_PATHS.some(
    (path) => normalized.startsWith(path) && !/^[a-z0-9._-]/.test(normalized.slice(path.length)),
  )
    ? ("reserved" as const)
    : null;
}
