import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isHiddenName, siteFallback, hasSiteRewrite, type SiteSpa } from "@kitshn/core/paths";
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

/** The most bytes of a root `_headers` or `_redirects` that place-edge reads when it activates a Site release. */
export const EDGE_SITE_RULES_MAX_BYTES = 16 * 1024;

/**
 * A root `_headers` or `_redirects` over the edge limit. Only place-edge reads these files. A machine Site applies none
 * of their rules, so check this only for a release that goes to place-edge.
 */
export function edgeSiteRulesProblem(folder: string, paths: readonly string[]): string | null {
  for (const name of ["_headers", "_redirects"]) {
    if (!paths.includes(name)) continue;
    const size = statSync(join(folder, name)).size;
    if (size > EDGE_SITE_RULES_MAX_BYTES)
      return `${name} is ${(size / 1024).toFixed(1)} KiB. place-edge reads at most 16 KiB of it. Shorten the rules, for example with * and :splat.`;
  }
  return null;
}
