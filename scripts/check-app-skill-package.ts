// K-618. After the CLI build, pnpm pack --out dist/kitshn.tgz and the native daemon build,
// verify the release files in an empty home, away from the source skill and any login.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skillText, versionedSkill } from "../packages/kitshn/src/skill.ts";

const home = mkdtempSync(join(tmpdir(), "kitshn-app-skill-"));
const cli = join(home, "kitshn.mjs");
const target = process.platform === "win32" ? "windows-x64.exe" : `${process.platform}-${process.arch}`;
const binary = join(home, `kitshn-${target}`);
const options = {
  cwd: home,
  env: {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  },
  encoding: "utf8",
} as const;

try {
  const expected = skillText();
  const dist = new URL("../packages/kitshn/dist/", import.meta.url);
  const archive = fileURLToPath(new URL("kitshn.tgz", dist));
  for (const path of ["skill/SKILL.md", "dist/kitshn.mjs"]) {
    const packed = execFileSync("tar", ["-xOf", archive, `package/${path}`], {
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.ok(packed.equals(readFileSync(new URL(`../${path}`, dist))), `Packed ${path} differs`);
  }
  copyFileSync(new URL("kitshn.mjs", dist), cli);
  copyFileSync(new URL(`../packages/daemon/dist/v3/kitshn-${target}`, import.meta.url), binary);
  const version = execFileSync(binary, ["version"], options).trim();
  execFileSync(binary, ["skill", "install"], options);
  const global = join(home, ".local/share/kitshn/skills/kitshn");
  assert.equal(readFileSync(join(global, "SKILL.md"), "utf8"), versionedSkill(expected, version, "global"));
  for (const name of [".claude", ".agents"]) {
    const link = join(home, name, "skills/kitshn");
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(realpathSync(link), realpathSync(global));
  }
  execFileSync(binary, ["skill", "check"], options);
  const repo = { ...options, cwd: mkdtempSync(join(home, "repo-")) };
  execFileSync("git", ["init", "-q"], repo);
  execFileSync(binary, ["skill", "install", "--repo"], repo);
  const link = join(repo.cwd, ".agents/skills/kitshn");
  assert.equal(readlinkSync(link), join("..", "..", ".claude", "skills", "kitshn"));
  assert.equal(readFileSync(join(link, "SKILL.md"), "utf8"), versionedSkill(expected, version, "repo"));
  execFileSync(binary, ["skill", "check"], repo);
  console.log(`Checked the CLI package and native ${target} skill installation.`);

  // Run each complete example through the standalone CLI's recipe loader and schema.
  const recipes = expected
    .split("```ts\n")
    .slice(1)
    .map((block) => block.split("\n```")[0])
    .filter((code) => code.includes("export default"));
  assert.ok(recipes.length, "The app skill has no recipe examples");
  writeFileSync(join(home, "compose.yaml"), "services:\n  app:\n    image: alpine\n");
  for (const recipe of recipes) {
    writeFileSync(join(home, "kitshn.recipe.ts"), recipe);
    execFileSync(process.execPath, [cli, "check"], options);
  }
  console.log(`Checked ${recipes.length} recipe examples.`);
  assert.equal(execFileSync(process.execPath, [cli, "skill", "show"], options), expected);
  console.log("Checked the standalone CLI skill.");
} finally {
  rmSync(home, { recursive: true, force: true });
}
