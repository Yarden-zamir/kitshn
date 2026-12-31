// The checks of a commit that need no Linux, no Docker and no daemon:
//
//   node scripts/checks.ts [part…]
//
// Without a name it runs all of them, one after the other. GitHub Actions gives each part a job of its own
// (.github/workflows/checks.yml).
import { spawn } from "node:child_process";

const shards = (name: string, count: number, run: (shard: string) => string) =>
  Array.from({ length: count }, (_, i): [string, string] => [`${name}-${i + 1}`, run(`${i + 1}/${count}`)]);

/** The command of each part. */
export const parts: Readonly<Record<string, string>> = Object.fromEntries([
  ...shards(
    "browser",
    2,
    (shard) =>
      `pnpm --filter @kitshn/ui overflow --shard ${shard}` +
      (shard.startsWith("1/") ? " && pnpm --filter @kitshn/ui site-worker" : ""),
  ),
  ...shards("workers", 5, (shard) => `KITSHN_WORKER_SHARD=${shard} pnpm --filter @kitshn/edge run test`),
  // Vitest starts a process for each processor, and then all of them wait for each other.
  [
    "packages",
    // The job `linux` of edge.yml has a real sshd.
    `pnpm --filter './packages/*' --filter '!@kitshn/edge' --filter '!@kitshn/daemon' --filter '!kitshn' run test &&
      VITEST_MAX_WORKERS=4 pnpm --filter kitshn run test --exclude 'src/v3/ssh-agent-real.test.ts'`,
  ],
  // The job `linux` of edge.yml runs the tests of the installer (packages/edge/scripts/left-out.mjs).
  ["edge", "KITSHN_INSTALLER_TESTS=0 pnpm --filter @kitshn/edge run test --project node --maxWorkers=2"],
  // Two versions of workerd in the lockfile mean that the tests and `wrangler dev` run different runtimes.
  [
    "static",
    `versions="$(grep -E '^  workerd@' pnpm-lock.yaml | sort -u)"
      echo "workerd lockstep: $versions" && test "$(echo "$versions" | wc -l)" -eq 1 &&
      pnpm run check:static &&
      sh -n packages/edge/public/install && sh -n packages/edge/public/join`,
  ],
]);

/**
 * The failed tests in the output of `bun test` and of Vitest, each with the first line of its error. Both print another
 * format in the checks, with colors and lines for GitHub, than for an agent.
 */
export function failedTests(log: string) {
  const failed: { test: string; error: string }[] = [];
  /** Empty in the list that `bun test` prints once more at the end. */
  let file = "";
  let error = "";
  /** Vitest names all tests with the same error first, and then the error. */
  let open: { test: string; error: string }[] = [];
  // oxlint-disable-next-line no-control-regex
  for (const line of log
    .replaceAll(/\u001B\[[0-9;]*m/g, "")
    .split("\n")
    .map((each) => each.trim())) {
    const vitest = /^FAIL\s+(?:\S+\s+)?(\S+\.test\.tsx?\b.*)$/.exec(line);
    const bun = /^\((fail|pass|skip|todo)\) (.+?)(?: \[[\d.]+ms\])?$/.exec(line);
    const header = /^(?:::group::)?(\S+\.test\.tsx?):$/.exec(line);
    const forGitHub = /^::error .*?title=(.*?)::/.exec(line);
    if (vitest || /^\W*Unhandled errors?\b/i.test(line)) {
      open.push({ test: vitest?.[1] ?? "An error outside of the tests", error: "" });
      failed.push(open.at(-1)!);
    } else if (open.length > 0) {
      // Bun shows the code around the error first.
      if (!/\w/.test(line) || /^\d+ \|/.test(line)) continue;
      for (const each of open) each.error = line;
      open = [];
    } else if (header) [file, error] = [header[1]!, ""];
    else if (/^\d+ tests? failed:$/.test(line)) file = "";
    else if (bun) {
      if (bun[1] === "fail" && file !== "") failed.push({ test: `${file} > ${bun[2]}`, error });
      error = "";
    } else if (line.startsWith("^ this test timed out") && file !== "") failed.at(-1)!.error = line.slice(2);
    else if (forGitHub)
      error = forGitHub[1]!.replaceAll("%2C", ",").replaceAll("%3A", ":").replaceAll("%25", "%");
    else if (error === "" && /^(error|\w*Error): /.test(line)) error = line;
  }
  return failed;
}
const MOST_NAMES = 40;
const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);
function nameFailed(failed: ReturnType<typeof failedTests>) {
  if (failed.length === 0) return;
  const more = failed.length > MOST_NAMES ? `, the first ${MOST_NAMES}` : "";
  console.log(`\nFailed tests (${failed.length}${more}):`);
  for (const { test, error } of failed.slice(0, MOST_NAMES)) console.log(`${clip(test)}\n    ${clip(error)}`);
}

/** Runs a part, shows what it prints and answers whether it passed. */
export const runPart = (command: string) =>
  new Promise<boolean>((resolve) => {
    // Nobody reads a note behind the name of a package.
    const env = { ...process.env, PNPM_CONFIG_REPORTER_HIDE_PREFIX: "true" };
    const child = spawn("sh", ["-c", command], { env, stdio: ["ignore", "pipe", "pipe"] });
    const printed: Buffer[] = [];
    for (const each of [child.stdout, child.stderr])
      each.on("data", (data: Buffer) => {
        printed.push(data);
        process.stdout.write(data);
      });
    child.on("close", (code) => {
      if (code !== 0) nameFailed(failedTests(Buffer.concat(printed).toString("utf8")));
      resolve(code === 0);
    });
  });

if (import.meta.main) {
  const names = process.argv.slice(2);
  const wrong = names.filter((name) => !Object.hasOwn(parts, name));
  if (wrong.length > 0)
    throw new Error(`No part ${wrong.join(", ")}. The parts: ${Object.keys(parts).join(", ")}`);
  const failed: string[] = [];
  for (const name of names.length > 0 ? names : Object.keys(parts))
    if (!(await runPart(parts[name]!))) failed.push(name);
  if (failed.length > 0) {
    console.log(`\nThese parts failed: ${failed.join(", ")}.`);
    process.exitCode = 1;
  }
}
