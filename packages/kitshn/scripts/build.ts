// Builds the App CLI `kitshn.mjs` and its ssh shim `kitshn-ssh.mjs` with Bun; the release and its skill go in (K-617,
// K-618). tsc first writes the `kitshn` module of recipes (`dist/index.js` and its `.d.ts`), which the CLI carries
// inside, so `kitshn.recipe.ts` (K-803) and `kitshn types` need no file beside the single-file CLI.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const version = (process.env["KITSHN_SHA"] ?? process.env["GITHUB_SHA"])?.slice(0, 12) ?? "dev";
const skill = readFileSync(new URL("../skill/SKILL.md", import.meta.url), "utf8");
execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.build.json"], { stdio: "inherit", cwd: root });
// The optional SDK entry ships separately. Keep the in-memory recipe module self-contained.
execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.discovery.json"], { stdio: "inherit", cwd: root });
execFileSync("node_modules/.bin/tsc", ["-p", "tsconfig.browser.json"], { stdio: "inherit", cwd: root });
const runtime = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const declarations = readFileSync(new URL("../dist/index.d.ts", import.meta.url), "utf8");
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
      `--define=KITSHN_RECIPE_RUNTIME=${JSON.stringify(runtime)}`,
      `--define=KITSHN_RECIPE_DTS=${JSON.stringify(declarations)}`,
    ],
    { stdio: "inherit", cwd: root },
  );
