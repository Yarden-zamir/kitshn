// Builds the `.d.ts` of the `kitshn` module that a recipe imports, with the tsc of this package. recipe-cli.ts calls it
// from the source on Node and in tests; Bun also runs it as a macro while it compiles the daemon (recipe-dts.bun.ts).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const buildRecipeDeclarations = (): string => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const out = mkdtempSync(join(tmpdir(), "kitshn-dts-"));
  try {
    execFileSync(
      join(root, "node_modules/.bin/tsc"),
      ["-p", "tsconfig.build.json", "--outDir", out, "--emitDeclarationOnly"],
      { cwd: root, stdio: "pipe" },
    );
    return readFileSync(join(out, "index.d.ts"), "utf8");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
};
