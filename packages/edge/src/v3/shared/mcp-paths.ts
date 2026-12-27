export const MCP_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

/**
 * The answers of these addresses to an app. A page of any website may read them: an app proves itself with a token in a
 * header, never with a cookie, so a browser brings nothing along that such a page does not have itself.
 */
export const APP_HEADERS = {
  ...MCP_RESPONSE_HEADERS,
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "WWW-Authenticate, Retry-After",
} as const;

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
  let path = pathname;
  // Check each layer before decoding again. Bound work even on deeply escaped input.
  for (let depth = 0; depth < 4; depth++) {
    if (reserved(path)) return "reserved";
    const decoded = path.replace(/%(?:25)*([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (decoded === path) return null;
    path = decoded;
  }
  return reserved(path) || /%[0-9a-f]{2}/i.test(path) ? "reserved" : null;
}

function reserved(path: string) {
  const segments: string[] = [];
  for (const raw of path.toLowerCase().split(/[\\/]+/)) {
    const part = raw.split(";", 1)[0]!;
    if (!part || part === ".") continue;
    if (part === "..") {
      segments.pop();
      continue;
    }
    segments.push(part);
    // Match before a later parent segment could erase a reserved prefix.
    if (segments.length === 2) {
      const prefix = "/" + segments.join("/");
      if (
        MCP_ACCESS_PATHS.some(
          (endpoint) => prefix.startsWith(endpoint) && !/^[a-z0-9._-]/.test(prefix.slice(endpoint.length)),
        )
      )
        return true;
    }
  }
  return false;
}
