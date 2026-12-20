// A long-lived Cloudflare pool starts losing isolated workerd instances after
// several files. Bound its lifetime without sharing globals or retrying failures.
// Focused runs and explicit Vitest options still use a single invocation.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
const args = process.argv.slice(2);
const run = (...options) => execFileSync(process.execPath, [bin, "run", ...options], { stdio: "inherit" });
if (args.length) run(...args);
else {
  run("--project", "node", "--maxWorkers=2");
  const shards = 8;
  for (let i = 1; i <= shards; i++) run("--project", "!node", `--shard=${i}/${shards}`, "--maxWorkers=2");
}
