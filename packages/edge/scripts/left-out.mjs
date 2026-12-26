// The tests of the installer start thousands of processes, and a managed Mac needs 20 ms for each one. So on macOS they
// run only when somebody names the file. KITSHN_INSTALLER_TESTS=1 runs them anywhere, and 0 leaves them out anywhere,
// also in scripts/checks.ts. The job `linux` of edge.yml names them.
import { readdirSync } from "node:fs";
import { basename } from "node:path";

const INSTALLER = /^(install.*|update|whole-way.*)\.test\.ts$/;
/** The word after one of these names no file. */
const TAKES_WORD = /^(-t|--(testNamePattern|exclude|project))$/;

/** The options of Vitest that leave these files out of a run with `args`. */
export function leftOut(args, env = process.env, platform = process.platform) {
  if ((env.KITSHN_INSTALLER_TESTS ?? (platform === "darwin" ? "0" : "1")) !== "0") return [];
  const named = args
    .filter((word, i) => !word.startsWith("-") && !TAKES_WORD.test(args[i - 1] ?? ""))
    .map((word) => basename(word));
  const left = readdirSync(new URL("../src/v3", import.meta.url)).filter(
    (file) => INSTALLER.test(file) && !named.some((word) => word !== "" && file.startsWith(word)),
  );
  // Whoever runs one other file need not know.
  if (left.length > 0 && !named.some((word) => word.includes(".test")))
    console.log(
      `Left out: ${left.join(", ")}. Name a file to run it, or set KITSHN_INSTALLER_TESTS=1 for all.`,
    );
  return left.flatMap((file) => ["--exclude", `src/v3/${file}`]);
}
