// Source runs build declarations on demand. Release binaries embed KITSHN_RECIPE_DTS.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// TypeScript 7 exports its package metadata but hides the bin subpath. Avoid platform-specific .bin wrappers.
export function runTsc(cwd: string, args: string[], stdio: "inherit" | "pipe" = "inherit") {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("typescript/package.json");
  const { bin } = require(manifest) as { bin: { tsc: string } };
  execFileSync(process.execPath, [join(dirname(manifest), bin.tsc), ...args], { cwd, stdio });
}

export const buildRecipeDeclarations = (): string => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const out = mkdtempSync(join(tmpdir(), "kitshn-dts-"));
  try {
    runTsc(root, ["-p", "tsconfig.build.json", "--outDir", out, "--emitDeclarationOnly"], "pipe");
    return readFileSync(join(out, "index.d.ts"), "utf8");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
};
