import { existsSync, readFileSync, readdirSync } from "node:fs";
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
