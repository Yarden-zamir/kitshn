// The checks of a commit that need no Linux, no Docker and no daemon:
//
//   node scripts/checks.ts [part…]
//
// Without a name it runs all of them, as `kitshn / checks` does on a Mac (scripts/checks.sh). GitHub Actions gives each
// part a job of its own (.github/workflows/checks.yml).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";

interface Part {
  /** About how many processors it keeps busy. */
  readonly takes: number;
  readonly run: string;
}
const shards = (name: string, count: number, takes: number, run: (shard: string) => string) =>
  Array.from({ length: count }, (_, i): [string, Part] => [
    `${name}-${i + 1}`,
    { takes, run: run(`${i + 1}/${count}`) },
  ]);

/** The slowest come first, so that none of them runs alone in the end. */
export const parts: Readonly<Record<string, Part>> = Object.fromEntries<Part>([
  ...shards(
    "browser",
    2,
    2,
    (shard) =>
      `pnpm --filter @kitshn/ui overflow --shard ${shard}` +
      (shard.startsWith("1/") ? " && pnpm --filter @kitshn/ui site-worker" : ""),
  ),
  ...shards("workers", 5, 2, (shard) => `KITSHN_WORKER_SHARD=${shard} pnpm --filter @kitshn/edge run test`),
  // Vitest starts a process for each processor, and then all of them wait for each other.
  [
    "packages",
    {
      takes: 2,
      // A real sshd makes a fence of its own, and macOS allows none inside the fence of checks.sh.
      run: `pnpm --filter './packages/*' --filter '!@kitshn/edge' --filter '!@kitshn/daemon' --filter '!kitshn' run test &&
        VITEST_MAX_WORKERS=4 pnpm --filter kitshn run test --exclude 'src/v3/ssh-agent-real.test.ts'`,
    },
  ],
  // The job `linux` of edge.yml runs the tests of the installer (packages/edge/scripts/left-out.mjs).
  [
    "edge",
    {
      takes: 3,
      run: "KITSHN_INSTALLER_TESTS=0 pnpm --filter @kitshn/edge run test --project node --maxWorkers=2",
    },
  ],
  // Two versions of workerd in the lockfile mean that the tests and `wrangler dev` run different runtimes.
  [
    "static",
    {
      takes: 2,
      run: `versions="$(grep -E '^  workerd@' pnpm-lock.yaml | sort -u)"
        echo "workerd lockstep: $versions" && test "$(echo "$versions" | wc -l)" -eq 1 &&
        pnpm run check:static &&
        sh -n packages/edge/public/install && sh -n packages/edge/public/join`,
    },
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

/** A test ran out of time, as Vitest and `bun test` say it. */
const OUT_OF_TIME = /^(?:\w*Error: )?(?:Test|Hook) timed out in |^this test timed out after /;

/** Exit 75 gives the commit to the next machine (checks.sh). */
const NOT_HERE = 75;
const seconds = (since: number) => `${Math.round((performance.now() - since) / 1000)} s`;

/**
 * Runs the parts side by side on the processors that are free now, and on at most half of them, because people and agents
 * work on the same Mac.
 */
export async function runAll(
  names: readonly string[],
  all = parts,
  /** `lately`: the highest load on average over the last minute, 5 or 15 minutes. */
  machine = () => ({
    load: Math.round(loadavg()[0]!),
    lately: Math.round(Math.max(...loadavg())),
    processors: availableParallelism(),
  }),
) {
  const began = performance.now();
  const waiting = [...names];
  const alone = names.length === 1;
  const failed: { name: string; end: string; log: string; lately: number }[] = [];
  const start = machine();
  let free = Math.max(
    ...names.map((name) => all[name]!.takes),
    Math.min(Math.floor(start.processors / 2), start.processors - start.load),
  );

  const run = (name: string, { takes, run: command }: Part) =>
    new Promise<void>((resolve) => {
      const since = performance.now();
      // Side by side their lines would mix, so each part shows what it printed when it ends, and only if it failed.
      // Nobody reads a note behind the name of a package.
      const env = { ...process.env, PNPM_CONFIG_REPORTER_HIDE_PREFIX: "true" };
      const child = spawn("sh", ["-c", command], { env, stdio: ["ignore", "pipe", "pipe"] });
      const printed: Buffer[] = [];
      for (const each of [child.stdout, child.stderr])
        each.on("data", (data: Buffer) => {
          printed.push(data);
          if (alone) process.stdout.write(data);
        });
      child.on("close", (code) => {
        free += takes;
        if (code !== 0) {
          const log = Buffer.concat(printed).toString("utf8");
          if (!alone) console.log(log);
          const end = log
            .trimEnd()
            .split("\n")
            .filter((line) => !line.startsWith("::"))
            .slice(-30);
          failed.push({ name, end: end.join("\n"), log, lately: machine().lately });
        }
        console.log(`${code === 0 ? "passed" : "FAILED"}  ${name}  ${seconds(since)}`);
        resolve(more());
      });
    });
  const more = async () => {
    const now = [];
    for (const name of [...waiting]) {
      const part = all[name]!;
      if (part.takes > free) continue;
      free -= part.takes;
      waiting.splice(waiting.indexOf(name), 1);
      now.push(run(name, part));
    }
    await Promise.all(now);
  };
  await more();
  if (waiting.length > 0) throw new Error(`These parts did not run: ${waiting.join(", ")}`);

  const tests = failed.flatMap(({ log }) => failedTests(log));
  if (alone) {
    nameFailed(tests);
    return failed.length === 0 ? 0 : 1;
  }
  for (const { name, end } of failed) console.log(`\nThe end of ${name}:\n${end}`);
  // At a high load a failure can say more about the Mac than about the commit, in too many words to know them all. So the
  // next machine decides. The static checks wait for nothing, so their failure is one.
  // The load at the end can be low again, so for tests that all ran out of time the load while their part ran counts too.
  const { load, processors } = machine();
  const ranOut = (log: string) => {
    const errors = failedTests(log).map(({ error }) => error);
    return errors.length > 0 && errors.every((error) => OUT_OF_TIME.test(error));
  };
  const busyWith = failed.map(({ log, lately }) => (ranOut(log) ? Math.max(load, lately) : load));
  const busy =
    failed.length > 0 &&
    busyWith.every((each) => each > processors) &&
    failed.every(({ name }) => name !== "static");
  const says = busy
    ? `This Mac got too busy (load ${Math.max(...busyWith)}, ${processors} processors).`
    : failed.length === 0
      ? ""
      : `These parts failed: ${failed.map(({ name }) => name).join(", ")}.`;
  // kitshn shows the start of it beside the check.
  const which =
    busy || tests.length === 0 ? "" : ` Failed tests: ${tests.map(({ test }) => test).join("; ")}`;
  if (says !== "" && process.env.KITSHN_WHY) writeFileSync(process.env.KITSHN_WHY, says + which);
  console.log(
    `\n${seconds(began)}, load ${start.load} at the start and ${load} at the end. ${says || "All parts passed."}`,
  );
  nameFailed(tests);
  return busy ? NOT_HERE : failed.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  const names = process.argv.slice(2);
  const wrong = names.filter((name) => !Object.hasOwn(parts, name));
  if (wrong.length > 0)
    throw new Error(`No part ${wrong.join(", ")}. The parts: ${Object.keys(parts).join(", ")}`);
  process.exitCode = await runAll(names.length > 0 ? names : Object.keys(parts));
}
