// Builds the App CLI `kitshn.mjs` and its ssh shim `kitshn-ssh.mjs` with Bun; the release and its skill go in (K-617,
// K-618).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "dev";
const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8");
for (const [entry, outfile] of [
  ["src/v3/bin.ts", "dist/kitshn.mjs"],
  ["src/v3/ssh-bin.ts", "dist/kitshn-ssh.mjs"],
])
  execFileSync(
    "bun",
    [
      "build",
      entry,
      "--target=node",
      `--outfile=${outfile}`,
      `--define=KITSHN_VERSION="${version}"`,
      `--define=KITSHN_SKILL=${JSON.stringify(skill)}`,
    ],
    { stdio: "inherit", cwd: new URL("..", import.meta.url).pathname },
  );
