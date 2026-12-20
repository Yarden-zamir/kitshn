// Reusing a Cloudflare pool can drop workerd during file startup even with one
// worker. Give each Worker file a fresh process and retain Vitest discovery.
// Focused runs and explicit Vitest options still use a single invocation.
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
const args = process.argv.slice(2);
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
if (args.length) await run(...args);
else {
  const files = JSON.parse(
    execFileSync(process.execPath, [bin, "list", "--filesOnly", "--project", "!node", "--json"], {
      encoding: "utf8",
    }),
  );
  if (!files.length) throw new Error("No Worker tests discovered");
  async function worker() {
    while (files.length) {
      const { projectName, file } = files.shift();
      await run("--project", projectName, file);
    }
  }
  await Promise.all([run("--project", "node", "--maxWorkers=2"), worker(), worker()]);
}
