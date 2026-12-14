// The static asset rules used by edge Sites. Only literal paths and one wildcard are supported.
function match(path: string, pattern: string) {
  const star = pattern.indexOf("*");
  if (star < 0) return path === pattern ? "" : null;
  if (pattern.lastIndexOf("*") !== star) return null;
  const end = pattern.slice(star + 1);
  return path.length >= pattern.length - 1 && path.startsWith(pattern.slice(0, star)) && path.endsWith(end)
    ? path.slice(star, path.length - end.length)
    : null;
}

export function staticRules(
  path: string,
  site: { headersFile?: string; redirectsFile?: string; public: boolean },
) {
  for (const line of site.redirectsFile?.split("\n") ?? []) {
    const [pattern, target, code = "302"] = line.trim().split(/\s+/);
    if (!pattern?.startsWith("/") || !target || !["301", "302", "303", "307", "308"].includes(code)) continue;
    const rest = match(path, pattern);
    if (rest === null) continue;
    const marker = target.indexOf(":splat");
    if (marker !== target.lastIndexOf(":splat")) continue;
    if (!target.startsWith("/")) {
      if (!target.startsWith("https://")) continue;
      const url = URL.parse(target);
      const start = target.indexOf("/", "https://".length);
      if (!url || url.username || url.password || target.startsWith("https:///")) continue;
      if (marker >= 0 && (start < 0 || marker < start)) continue;
    }
    const location = target.replace(":splat", () => rest);
    if (location.startsWith("//") || location.includes("\\") || /[^!-~]/.test(location)) continue;
    return new Response(null, { status: Number(code), headers: { location, "cache-control": "no-store" } });
  }
  const headers = new Headers();
  let applies = false;
  for (const line of site.headersFile?.split("\n") ?? []) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    if (text.startsWith("/")) {
      applies = match(path, text) !== null;
      continue;
    }
    const colon = text.indexOf(":");
    if (!applies || colon < 1) continue;
    const key = text.slice(0, colon).toLowerCase();
    const value = text.slice(colon + 1).trim();
    if (/[^ -~]/.test(value)) continue;
    if (
      (key === "content-disposition" && value === "attachment") ||
      (site.public && (key === "cache-control" || key === "access-control-allow-origin"))
    )
      headers.set(key, value);
  }
  return headers;
}
