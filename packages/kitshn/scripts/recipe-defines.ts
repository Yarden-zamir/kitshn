// Both single-file builds embed the release skill (K-618) and the recipe module (K-803).
// Bun AOT cannot run macros, so tsc produces the JavaScript and declarations before bundling.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTsc } from "../src/v3/recipe-dts-build.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export function recipeDefines(outDir: string, version: string): Record<string, string> {
  runTsc(root, ["-p", "tsconfig.build.json", "--outDir", outDir]);
  const read = (path: string) => JSON.stringify(readFileSync(path, "utf8"));
  return {
    KITSHN_VERSION: JSON.stringify(version),
    KITSHN_SKILL: read(resolve(root, "skill/SKILL.md")),
    KITSHN_RECIPE_RUNTIME: read(resolve(root, outDir, "index.js")),
    KITSHN_RECIPE_DTS: read(resolve(root, outDir, "index.d.ts")),
  };
}
