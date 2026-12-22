// The rules of a proxy card that the Worker enforces and the map checks while a person types. Free of `effect`.

/** The op name that the rule checks for a proxied call, so a Wire with an op list can name it. */
export const PROXY_CALL_OP = "proxy.call";
/** The methods that a proxy may allow. A config without a list allows all of them. */
export const PROXY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ProxyMethod = (typeof PROXY_METHODS)[number];
export const MAX_FIXED_HEADERS = 16;
/** The most secret headers of one proxy, each read from its vault. */
export const MAX_AUTH_HEADERS = 4;
/** The most route rules of one proxy or one token. */
export const MAX_PROXY_RULES = 32;
/** The most response headers that a proxy exposes beyond the default allowlist (kernel/proxy.ts of the edge). */
export const MAX_EXPOSE_HEADERS = 32;
const MAX_RULE_PATH_CHARS = 512;

/** Response headers that would act on the admin origin. */
const EXPOSE_DENIED: ReadonlySet<string> = new Set([
  "set-cookie",
  "set-cookie2",
  "location",
  "refresh",
  "link",
  "content-security-policy",
  "content-security-policy-report-only",
  "strict-transport-security",
  "clear-site-data",
  "www-authenticate",
  "proxy-authenticate",
  "nel",
  "report-to",
  "reporting-endpoints",
  "alt-svc",
  "service-worker-allowed",
  // kitshn sets these three on every proxied answer itself.
  "x-frame-options",
  "x-content-type-options",
  "cache-control",
]);
/** Whether no proxy exposes this response header (in lower case), whatever its config. */
export const exposeDenied = (name: string) =>
  EXPOSE_DENIED.has(name) || name.startsWith("access-control-") || name.startsWith("x-kitshn-");

/**
 * Why `path` is no route rule path, or null. A rule names an exact path (`/v1/messages`) or a segment prefix
 * (`/v1/*`): it starts with `/`, holds no query, fragment, `;`, backslash, encoded separator or empty segment, and no
 * segment starts with `.` (so no `.`, `..` or `.env`), as the route check refuses such request paths anyway.
 */
export function proxyRulePathProblem(path: string): string | null {
  if (path.length < 1 || path.length > MAX_RULE_PATH_CHARS)
    return `A rule path has 1 to ${MAX_RULE_PATH_CHARS} characters.`;
  if (!path.startsWith("/")) return "A rule path starts with /.";
  if (/[?#;\\\s\p{Cc}]/u.test(path)) return "A rule path has no query, fragment, ;, backslash or space.";
  if (/%2f|%5c/i.test(path)) return "A rule path has no encoded / or \\.";
  const prefix = path.endsWith("/*");
  const body = prefix ? path.slice(0, -1) : path;
  if (body.includes("*")) return "A rule path is exact, or ends with /* for a segment prefix.";
  const segments = body.slice(1).split("/");
  // The last segment of a prefix (`/v1/`) is empty; every other one has text.
  const named = prefix ? segments.slice(0, -1) : segments;
  if (body !== "/" && named.some((segment) => segment === ""))
    return "A rule path has no empty segment (//).";
  if (segments.some((segment) => segment.startsWith(".") || /^%2e/i.test(segment)))
    return "A rule path has no segment that starts with a dot.";
  return null;
}
