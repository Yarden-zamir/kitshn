// Writes the database that this version of kitshn leaves, for the tests of later versions (test/v3-older-kitshn.test.ts).
import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [name] = process.argv.slice(2);
if (!/^\d+\.\d+(\.\d+)?$/.test(name ?? "")) throw new Error("Name the supported version, such as 3.1.");
const folder = fileURLToPath(new URL("../test/databases/used/", import.meta.url));
const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
execFileSync(
  process.execPath,
  [vitest, "run", "test/v3-older-kitshn.test.ts", "-t", "leaves its database", "--update"],
  {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, KITSHN_LEAVES: name },
    stdio: "inherit",
  },
);
// The last three stay, and the one from kitshn 2, whose name is a date.
const byAge = (a, b) => a.localeCompare(b, "en", { numeric: true });
const versions = readdirSync(folder).filter((file) => /^\d+\.\d+(\.\d+)?\.sql$/.test(file));
for (const old of versions.sort((a, b) => byAge(a.slice(0, -4), b.slice(0, -4))).slice(0, -3))
  rmSync(folder + old);
console.log("Now add packages/edge/test/databases/used/ to the pull request.");
