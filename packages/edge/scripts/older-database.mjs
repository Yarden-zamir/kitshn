// Writes the databases that this version leaves, of kitshn and of a Site, for the tests of later versions
// (test/v3-older-kitshn.test.ts and test/v3-older-site.test.ts).
import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [name] = process.argv.slice(2);
if (!/^\d+\.\d+(\.\d+)?$/.test(name ?? "")) throw new Error("Name the supported version, such as 3.1.");
const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
execFileSync(process.execPath, [vitest, "run", "test/v3-older-", "-t", "leaves its database", "--update"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: { ...process.env, KITSHN_LEAVES: name },
  stdio: "inherit",
});
// The last three stay, and the one from kitshn 2, whose name is a date.
const byAge = (a, b) => a.localeCompare(b, "en", { numeric: true });
for (const kind of ["databases/used", "databases/sites", "copies/used"]) {
  const folder = fileURLToPath(new URL(`../test/${kind}/`, import.meta.url));
  const versions = readdirSync(folder).filter((file) => /^\d+\.\d+(\.\d+)?\.(sql|txt)$/.test(file));
  for (const old of versions.sort((a, b) => byAge(a.slice(0, -4), b.slice(0, -4))).slice(0, -3))
    rmSync(folder + old);
}
console.log("Now add packages/edge/test/databases/ and packages/edge/test/copies/used/ to the pull request.");
