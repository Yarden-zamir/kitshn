// K-618. After the CLI build, pnpm pack --out dist/kitshn.tgz and the native daemon build,
// verify the release files in an empty home, away from the source skill and any login.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoSkill, showSkill, skillText, versionedSkill } from "../packages/kitshn/src/skill.ts";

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

// Serve a different release from the binary. No identity or real machine files are needed.
const run = promisify(execFile);
const version = "abcdef123456";
const guides = new URL("../packages/kitshn/skill/", import.meta.url);
const files = readdirSync(guides);
const server = createServer((request, response) => {
  const name = request.url?.split("/").pop();
  if (!name || !files.includes(name) || request.url !== "/join/skill/" + name) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "text/markdown", "x-kitshn-version": version });
  response.end(readFileSync(new URL(name, guides)));
});

try {
  const expected = skillText();
  const dist = new URL("../packages/kitshn/dist/", import.meta.url);
  const archive = fileURLToPath(new URL("kitshn.tgz", dist));
  for (const path of [...files.map((file) => "skill/" + file), "dist/kitshn.mjs"]) {
    const packed = execFileSync("tar", ["-xOf", archive, `package/${path}`], {
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.ok(packed.equals(readFileSync(new URL(`../${path}`, dist))), `Packed ${path} differs`);
  }
  copyFileSync(new URL("kitshn.mjs", dist), cli);
  copyFileSync(new URL(`../packages/daemon/dist/v3/kitshn-${target}`, import.meta.url), binary);
  const empty = await run(binary, ["skill", "show"], options);
  assert.match(empty.stderr, /no installed guide/);
  assert.match(empty.stdout, /kitshn <command>/);
  const bytes = readFileSync(binary);
  for (const file of files) {
    const body = readFileSync(new URL(file, guides), "utf8");
    // Match distinctive text even when the bundler escapes line breaks.
    const line = body.split("\n").find((line) => /^[a-zA-Z ]{32}/.test(line));
    if (line) assert.ok(!bytes.includes(line.slice(0, 32)), "The daemon embeds " + file);
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = join(
    home,
    process.platform === "darwin"
      ? "Library/Application Support"
      : process.platform === "win32"
        ? "AppData/Local"
        : ".config",
    "kitshn",
  );
  mkdirSync(config, { recursive: true });
  const url = "http://127.0.0.1:" + address.port;
  writeFileSync(join(config, "machine.json"), JSON.stringify({ server: url }));
  const read = async (guide: string) => (await run(binary, ["skill", "show", guide], options)).stdout;
  assert.match(await read("machines"), /kitshn skill show remote/);
  await run(binary, ["skill", "install"], options);
  const global = join(home, ".local/share/kitshn/skills/kitshn");
  assert.equal(readFileSync(join(global, "SKILL.md"), "utf8"), versionedSkill(expected, version));
  for (const name of [".claude", ".agents"]) {
    const link = join(home, name, "skills/kitshn");
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(realpathSync(link), realpathSync(global));
  }
  await run(binary, ["skill", "check"], options);
  const repo = { ...options, cwd: mkdtempSync(join(home, "repo-")) };
  execFileSync("git", ["init", "-q"], repo);
  await run(binary, ["skill", "install", "--repo"], repo);
  const link = join(repo.cwd, ".agents/skills/kitshn");
  assert.equal(readlinkSync(link), join("..", "..", ".claude", "skills", "kitshn"));
  assert.equal(readFileSync(join(link, "SKILL.md"), "utf8"), repoSkill(expected));
  await run(binary, ["skill", "check"], repo);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const offline = await run(binary, ["skill", "show"], options);
  assert.equal(offline.stdout, versionedSkill(expected, version));
  assert.match(offline.stderr, /showing the installed copy/);
  await assert.rejects(read("machines"), /guide is unavailable/);
  console.log(`Checked the CLI package and native ${target} skill installation.`);

  // Run each complete example through the standalone CLI's recipe loader and schema.
  const recipes = files
    .map((name) => readFileSync(new URL(name, guides), "utf8"))
    .join("\n")
    .split("```ts\n")
    .slice(1)
    .map((block) => block.split("\n```")[0])
    .filter((code) => code.includes("export default"));
  assert.ok(recipes.length, "The app skill has no recipe examples");
  writeFileSync(join(home, "compose.yaml"), "services:\n  app:\n    image: alpine\n");
  mkdirSync(join(home, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(home, ".github", "workflows", "mac-build.yml"),
    "on: { workflow_dispatch: { inputs: { sha: {}, tag: {} } } }\n",
  );
  for (const recipe of recipes) {
    writeFileSync(join(home, "kitshn.recipe.ts"), recipe);
    execFileSync(process.execPath, [cli, "check"], options);
  }
  console.log(`Checked ${recipes.length} recipe examples.`);
  for (const file of files) {
    const guide = file === "SKILL.md" ? undefined : file.slice(0, -3);
    const args = guide ? [guide] : [];
    const output = execFileSync(process.execPath, [cli, "skill", "show", ...args], options);
    assert.equal(output, await showSkill(guide, undefined, skillText, () => {}));
    assert.doesNotMatch(output, /\]\([a-zA-Z-]+\.md/);
  }
  console.log("Checked the standalone CLI skill.");
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
