// Reusing a Cloudflare pool can drop workerd during file startup even with one
// worker. Give each Worker file a fresh process and retain Vitest discovery.
// Focused runs and explicit Vitest options still use a single invocation.
import { execFileSync, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { leftOut } from "./left-out.mjs";

const bin = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
const args = process.argv.slice(2);
const without = leftOut(args);
function run(...options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "run", ...options], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code !== 0) {
        if (signal) console.error("Test process ended with", signal);
        process.exitCode = 1;
      }
      resolve();
    });
  });
}
const shard = process.env.KITSHN_WORKER_SHARD;
if (args.length) await run(...args, ...without);
else {
  const discovered = JSON.parse(
    execFileSync(process.execPath, [bin, "list", "--filesOnly", "--project", "!node", "--json"], {
      encoding: "utf8",
    }),
  );
  // Each runner discovers the same list, and deals it out by size, so that all take about as long. Keep the fresh
  // workerd process per file.
  const [index, count] = (shard ?? "1/1").split("/").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count)
    throw new Error("Invalid Worker shard");
  const files = discovered
    .map((each) => ({ ...each, size: statSync(each.file).size }))
    .sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1))
    .filter((_, i) => i % count === index - 1);
  if (!files.length) throw new Error("No Worker tests discovered");
  async function worker() {
    while (files.length) {
      const { projectName, file } = files.shift();
      await run("--project", projectName, file);
    }
  }
  await Promise.all([
    shard ? undefined : run("--project", "node", "--maxWorkers=2", ...without),
    worker(),
    worker(),
  ]);
}
