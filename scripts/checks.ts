// The checks of a commit that need no Linux, no Docker and no daemon:
//
//   node scripts/checks.ts [part…]
//
// Without a name it runs all parts, as `kitshn / checks` does on a Mac (scripts/checks.sh). GitHub Actions runs each part
// in a job of its own (.github/workflows/checks.yml).
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";

interface Part {
  /** About how many processors it keeps busy. */
  readonly takes: number;
  readonly run: string;
}
const WORKERS = 5;
const PAGES = 2;
const parts: Readonly<Record<string, Part>> = {
  // Two versions of workerd mean that the tests and `wrangler dev` run different runtimes.
  static: {
    takes: 2,
    run: `test "$(grep -E '^  workerd@' pnpm-lock.yaml | sort -u | wc -l)" -eq 1 &&
      pnpm run check:static && bun test scripts/delivery.test.ts &&
      sh -n packages/edge/public/install && sh -n packages/edge/public/join`,
  },
  packages: {
    takes: 3,
    run: "pnpm --filter './packages/*' --filter '!@kitshn/edge' --filter '!@kitshn/daemon' run test",
  },
  edge: { takes: 2, run: "pnpm --filter @kitshn/edge run test --project node --maxWorkers=2" },
  ...Object.fromEntries(
    Array.from({ length: WORKERS }, (_, i) => [
      `workers-${i + 1}`,
      { takes: 2, run: `KITSHN_WORKER_SHARD=${i + 1}/${WORKERS} pnpm --filter @kitshn/edge run test` },
    ]),
  ),
  ...Object.fromEntries(
    Array.from({ length: PAGES }, (_, i) => [
      `browser-${i + 1}`,
      { takes: 3, run: `pnpm --filter @kitshn/ui overflow --shard ${i + 1}/${PAGES}` },
    ]),
  ),
  "site-worker": { takes: 1, run: "pnpm --filter @kitshn/ui site-worker" },
};

const names = process.argv.slice(2);
const wrong = names.filter((name) => !Object.hasOwn(parts, name));
if (wrong.length > 0)
  throw new Error(`No part ${wrong.join(", ")}. The parts: ${Object.keys(parts).join(", ")}`);
const waiting = names.length > 0 ? names : Object.keys(parts);
const alone = waiting.length === 1;

// People and agents work on the same Mac, so half of it stays free.
let free = Math.max(3, Math.floor(availableParallelism() / 2));
const failed: { name: string; said: string }[] = [];
const seconds = (since: number) => `${Math.round((performance.now() - since) / 1000)} s`;

function start(name: string) {
  const { takes, run } = parts[name]!;
  const since = performance.now();
  free -= takes;
  // Parts that run together would mix their lines, so each one shows its output when it ends.
  const child = spawn("sh", ["-c", run], {
    stdio: ["ignore", alone ? "inherit" : "pipe", alone ? "inherit" : "pipe"],
  });
  const output: Buffer[] = [];
  child.stdout?.on("data", (data: Buffer) => output.push(data));
  child.stderr?.on("data", (data: Buffer) => output.push(data));
  child.on("close", (code) => {
    free += takes;
    const said = Buffer.concat(output).toString("utf8");
    if (code !== 0) {
      failed.push({ name, said });
      console.log(said);
    }
    console.log(`${code === 0 ? "passed" : "FAILED"}  ${name}  ${seconds(since)}`);
    next();
  });
}
function next() {
  for (const name of [...waiting])
    if (parts[name]!.takes <= free) {
      waiting.splice(waiting.indexOf(name), 1);
      start(name);
    }
}
const began = performance.now();
process.on("exit", () => {
  for (const { name, said } of failed) {
    // The notes on the lines were printed already.
    const lines = said
      .trimEnd()
      .split("\n")
      .filter((line) => !line.startsWith("::"));
    console.log(`\nFAILED  ${name}\n${lines.slice(-30).join("\n")}`);
  }
  console.log(
    `\n${failed.length === 0 ? "All parts passed" : `${failed.length} failed`} in ${seconds(began)}.`,
  );
  if (failed.length > 0) process.exitCode = 1;
});
next();
