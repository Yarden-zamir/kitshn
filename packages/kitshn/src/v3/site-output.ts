import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  EDGE_SITE_RULES_MAX_BYTES,
  isHiddenName,
  siteFallback,
  hasSiteRewrite,
  type SiteSpa,
} from "@kitshn/core/paths";
import { fail } from "../cli-error.ts";

/** The files of a site folder, without dot files (K-805), as paths relative to the folder with `/`. */
export function siteFiles(folder: string): string[] {
  if (!existsSync(folder)) return fail(`The site folder ${folder} does not exist. Did the build run?`);
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split("\\").join("/"))
    .filter((path) => !path.split("/").some(isHiddenName))
    .sort();
}

export function siteOutputProblem(folder: string, paths: readonly string[], spa: SiteSpa | undefined) {
  const fallback = siteFallback(spa);
  if (fallback && !paths.includes(fallback))
    return "Missing navigation fallback " + fallback + " in " + folder + ".";
  if (paths.includes("_redirects") && hasSiteRewrite(readFileSync(join(folder, "_redirects"), "utf8")))
    return "Site redirects do not support 200 rewrites. Use spa for document navigation.";
  return null;
}

/**
 * A root `_headers` or `_redirects` over the edge limit. Only place-edge reads these files. A machine Site applies none
 * of their rules, so check this only for a release that goes to place-edge.
 */
export function edgeSiteRulesProblem(folder: string, paths: readonly string[]): string | null {
  for (const name of ["_headers", "_redirects"]) {
    if (!paths.includes(name)) continue;
    const size = statSync(join(folder, name)).size;
    if (size > EDGE_SITE_RULES_MAX_BYTES)
      return `${name} is ${size} bytes. The edge limit is ${EDGE_SITE_RULES_MAX_BYTES} bytes (16 KiB). Shorten the rules.`;
  }
  return null;
}
