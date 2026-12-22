// Build the App CLI and its ssh shim. Keep the optional SDK entry separate from the recipe module.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runTsc } from "../src/v3/recipe-dts-build.ts";
import { recipeDefines } from "./recipe-defines.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "dev";
rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
const define = recipeDefines("dist", version);
runTsc(root, ["-p", "tsconfig.discovery.json"]);
// K-618: only the standalone CLI travels without an installation or sibling files.
const dir = new URL("../skill/", import.meta.url);
define.KITSHN_GUIDES = JSON.stringify(
  Object.fromEntries(
    readdirSync(dir)
      .filter((file) => file.endsWith(".md"))
      .map((file) => [file, readFileSync(new URL(file, dir), "utf8")]),
  ),
);
execFileSync("bun", ["scripts/build.bun.ts"], {
  cwd: root,
  input: JSON.stringify(define),
  stdio: ["pipe", "inherit", "inherit"],
});
