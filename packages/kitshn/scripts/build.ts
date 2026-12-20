// Build the App CLI and its ssh shim. Keep the optional SDK entry separate from the recipe module.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runTsc } from "../src/v3/recipe-dts-build.ts";
import { recipeDefines } from "./recipe-defines.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "dev";
rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
const define = recipeDefines("dist", version);
runTsc(root, ["-p", "tsconfig.discovery.json"]);
// The embedded skill exceeds the Windows command line limit.
execFileSync("bun", ["scripts/build.bun.ts"], {
  cwd: root,
  input: JSON.stringify(define),
  stdio: ["pipe", "inherit", "inherit"],
});
