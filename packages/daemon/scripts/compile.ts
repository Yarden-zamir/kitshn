// scripts/build.ts and binary.test.ts compile the same release binary.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recipeDefines } from "../../kitshn/scripts/recipe-defines.ts";
import type { CompileJob } from "./compile.bun.ts";

export function releaseDefines(version: string): Record<string, string> {
  const out = mkdtempSync(join(tmpdir(), "kitshn-recipe-"));
  try {
    return recipeDefines(out, version);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** AOT can only build for this machine. */
export const nativeTarget = (): string =>
  `bun-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;

export function compileDaemon(
  target: Bun.Build.CompileTarget | null,
  outfile: string,
  define: Record<string, string>,
  options: {
    readonly bundleOnly?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdio?: "inherit" | "pipe";
  } = {},
): void {
  // The skill alone approaches Linux's per-argument limit and exceeds the Windows command line limit.
  const job: CompileJob = {
    entry: "src/v3/main.ts",
    bundleOnly: options.bundleOnly ?? false,
    outfile,
    define,
    target: target === nativeTarget() ? null : target,
  };
  const stdio = options.stdio ?? "inherit";
  execFileSync("bun", ["scripts/compile.bun.ts"], {
    input: JSON.stringify(job),
    stdio: ["pipe", stdio, stdio],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: options.env ?? process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
}
