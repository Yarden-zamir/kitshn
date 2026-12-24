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
  ...shards("workers", 5, 1.5, (shard) => `KITSHN_WORKER_SHARD=${shard} pnpm --filter @kitshn/edge run test`),
  // Vitest starts a process for each processor, and then all of them wait for each other.
  [
    "packages",
    {
      takes: 2,
      run: "VITEST_MAX_WORKERS=4 pnpm --filter './packages/*' --filter '!@kitshn/edge' --filter '!@kitshn/daemon' run test",
    },
  ],
  // The tests of the installer start thousands of processes. A managed Mac needs 20 ms for each one, so GitHub runs them
  // (the job `linux` of edge.yml).
  [
    "edge",
    {
      takes: 2,
      run: `pnpm --filter @kitshn/edge run test --project node --maxWorkers=2 \\
        --exclude 'src/v3/install*.test.ts' --exclude 'src/v3/update.test.ts' --exclude 'src/v3/whole-way*.test.ts'`,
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

const seconds = (since: number) => `${Math.round((performance.now() - since) / 1000)} s`;

/**
 * What a run with these failed parts means. `load` is the highest load of the Mac while the part ran. Tests run out of
 * time on an overloaded Mac, so a failure there proves nothing, and exit 75 gives the commit to the next machine.
 */
export function resultOf(
  failed: readonly { readonly name: string; readonly load: number }[],
  processors: number,
) {
  const names = failed.map(({ name }) => name).join(", ");
  const least = Math.floor(Math.min(...failed.map(({ load }) => load)));
  if (failed.length === 0) return { code: 0, says: "All parts passed." };
  if (least <= 2 * processors) return { code: 1, says: `These parts failed: ${names}.` };
  return {
    code: 75,
    says: `This Mac was too busy (load ${least}, ${processors} processors): ${names} failed, so the next machine checks this commit.`,
  };
}

/** Runs the parts side by side on at most half of the processors, because people and agents work on the same Mac. */
async function runAll(names: readonly string[]) {
  const began = performance.now();
  const waiting = [...names];
  const alone = names.length === 1;
  const failed: { name: string; end: string; load: number }[] = [];
  const processors = availableParallelism();
  let free = Math.max(2, Math.floor(processors / 2));
  /** The highest load of the last minute that each running part saw. */
  const loads = new Map<string, number>();
  let highest = 0;
  const look = () => {
    const [load = 0] = loadavg();
    highest = Math.max(highest, load);
    for (const [name, before] of loads) loads.set(name, Math.max(before, load));
  };
  const looking = setInterval(look, 2000);

  const run = (name: string, { takes, run: command }: Part) =>
    new Promise<void>((resolve) => {
      const since = performance.now();
      loads.set(name, 0);
      // Side by side their lines would mix, so each part shows what it printed when it ends, and only if it failed.
      const stream = alone ? "inherit" : "pipe";
      // Nobody reads a note behind the name of a package.
      const env = { ...process.env, PNPM_CONFIG_REPORTER_HIDE_PREFIX: "true" };
      const child = spawn("sh", ["-c", command], { env, stdio: ["ignore", stream, stream] });
      const printed: Buffer[] = [];
      for (const each of [child.stdout, child.stderr]) each?.on("data", (data: Buffer) => printed.push(data));
      child.on("close", (code) => {
        free += takes;
        look();
        const load = loads.get(name) ?? 0;
        loads.delete(name);
        if (code !== 0) {
          const log = Buffer.concat(printed).toString("utf8");
          console.log(log);
          const end = log
            .trimEnd()
            .split("\n")
            .filter((line) => !line.startsWith("::"))
            .slice(-30);
          failed.push({ name, end: end.join("\n"), load });
        }
        console.log(`${code === 0 ? "passed" : "FAILED"}  ${name}  ${seconds(since)}`);
        resolve(more());
      });
    });
  const more = async () => {
    const now = [];
    for (const name of [...waiting]) {
      const part = parts[name]!;
      if (part.takes > free) continue;
      free -= part.takes;
      waiting.splice(waiting.indexOf(name), 1);
      now.push(run(name, part));
    }
    await Promise.all(now);
  };
  await more();
  clearInterval(looking);
  if (waiting.length > 0) throw new Error(`These parts did not run: ${waiting.join(", ")}`);

  if (alone) return failed.length;
  for (const { name, end } of failed) console.log(`\nThe end of ${name}:\n${end}`);
  const { code, says } = resultOf(failed, processors);
  if (code !== 0 && process.env.KITSHN_WHY) writeFileSync(process.env.KITSHN_WHY, says);
  console.log(`\n${seconds(began)}, load up to ${Math.round(highest)}. ${says}`);
  return code;
}

if (import.meta.main) {
  const names = process.argv.slice(2);
  const wrong = names.filter((name) => !Object.hasOwn(parts, name));
  if (wrong.length > 0)
    throw new Error(`No part ${wrong.join(", ")}. The parts: ${Object.keys(parts).join(", ")}`);
  process.exitCode = await runAll(names.length > 0 ? names : Object.keys(parts));
}
