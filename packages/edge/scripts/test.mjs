// One process runs a group of Worker files (groups.ts). Reusing a Cloudflare pool can drop workerd during file startup
// even with one worker, so each file without a result runs again in a process of its own, and there it counts.
// Focused runs and explicit Vitest options still use a single invocation.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { groups, runGroup } from "./groups.ts";
import { leftOut } from "./left-out.mjs";

const bin = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
const args = process.argv.slice(2);
const without = leftOut(args);
function run(...options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "run", ...options], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) console.error("Test process ended with", signal);
      resolve(code === 0);
    });
  });
}
const shard = process.env.KITSHN_WORKER_SHARD;
const must = (passed) => void (passed || (process.exitCode = 1));
if (args.length) must(await run(...args, ...without));
else {
  const discovered = JSON.parse(
    execFileSync(process.execPath, [bin, "list", "--filesOnly", "--project", "!node", "--json"], {
      encoding: "utf8",
    }),
  );
  // Each runner discovers the same list, and deals it out by size, so that all take about as long.
  const [index, count] = (shard ?? "1/1").split("/").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count)
    throw new Error("Invalid Worker shard");
  const files = discovered
    .map((each) => ({ ...each, size: statSync(each.file).size }))
    .sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1))
    .filter((_, i) => i % count === index - 1);
  if (!files.length) throw new Error("No Worker tests discovered");
  const reports = mkdtempSync(join(tmpdir(), "kitshn-tests-"));
  const inOneProcess = async (group) => {
    const out = join(reports, `${randomUUID()}.json`);
    const names = group.map(({ file }) => file);
    const reporters = ["--reporter=default", "--reporter=json", `--outputFile=${out}`];
    const passed = await run("--project", group[0].projectName, ...names, "--maxWorkers=1", ...reporters);
    return { passed, report: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null };
  };
  const waiting = groups(files);
  const done = [];
  async function worker() {
    while (waiting.length) done.push(await runGroup(waiting.shift(), inOneProcess));
  }
  await Promise.all([
    shard ? undefined : run("--project", "node", "--maxWorkers=2", ...without).then(must),
    worker(),
    worker(),
  ]);
  rmSync(reports, { recursive: true });
  const sum = (key) => done.reduce((all, each) => all + each[key], 0);
  console.log(`Worker tests: ${sum("files")} of ${files.length} files, ${sum("tests")} tests.`);
  must(sum("files") === files.length && done.every(({ ok }) => ok));
}
