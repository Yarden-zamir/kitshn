// The rules of a proxy card that the Worker enforces and the map checks while a person types. Free of `effect`.

const MAX_RULE_PATH_CHARS = 512;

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
