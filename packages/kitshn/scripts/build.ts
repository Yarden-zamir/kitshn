// Builds the App CLI `kitshn.mjs` with Bun; the release and its skill go in (K-617, K-618). `--v3` builds the v3 CLI
// to `kitshn-v3.mjs` instead, so both can ship until the cutover makes v3 the default.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { v3: { type: "boolean", default: false } } });
const [entry, outfile] = values.v3 ? ["src/v3/bin.ts", "kitshn-v3.mjs"] : ["src/cli.ts", "kitshn.mjs"];
const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "dev";
const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8");
execFileSync(
  "bun",
  [
    "build",
    entry,
    "--target=node",
    `--outfile=dist/${outfile}`,
    `--define=KITSHN_VERSION="${version}"`,
    `--define=KITSHN_SKILL=${JSON.stringify(skill)}`,
  ],
  { stdio: "inherit", cwd: new URL("..", import.meta.url).pathname },
);
