// Old build cache of Docker (#952). Nobody else removes it: the daemon keeps five releases of an app, but the cache of
// its builds grew to 35 GB on a machine.
import { realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { Runner } from "./run.ts";
import { errorText } from "./run.ts";

const DAY_MS = 24 * 60 * 60_000;
const PRUNE_MS = 10 * 60_000;

/**
 * Whether this is a rootless Docker with its data in the home of this user. A Docker of the whole computer and Docker
 * Desktop never are. A person can still build with the same account. It is only a cache, so they lose one slower build.
 */
async function ownDocker(runner: Runner, home: string): Promise<boolean> {
  const format = '{"options":{{json .SecurityOptions}},"root":{{json .DockerRootDir}}}';
  const ran = await runner.run(["docker", "info", "--format", format], { timeoutMs: 10_000 });
  if (ran.code !== 0) return false;
  const { options, root } = JSON.parse(ran.stdout) as { options: string[] | null; root: string };
  return (options ?? []).includes("name=rootless") && realpathSync(root).startsWith(realpathSync(home) + sep);
}

/** Removes build cache that no build used for a week, at most once a day, also over a restart. Never throws. */
export function cacheCleaner(
  { data, runner, log }: { data: string; runner: Runner; log: (text: string) => void },
  home = homedir(),
): () => Promise<void> {
  const file = join(data, "build-cache-cleaned");
  return async () => {
    try {
      if (!(await ownDocker(runner, home))) return;
      const last = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (Date.now() - last < DAY_MS) return;
      // Before the prune and with no wait since the look, so two builds start one, and one that fails waits a day too.
      writeFileSync(file, "", { mode: 0o600 });
      const argv = ["docker", "builder", "prune", "--force", "--filter", "until=168h"] as const;
      const ran = await runner.run(argv, { timeoutMs: PRUNE_MS });
      const total = ran.stdout.trim().split("\n").at(-1);
      log(ran.code === 0 ? `old build cache: ${total}` : `old build cache stays: ${ran.stderr.trim()}`);
    } catch (error) {
      log(`old build cache stays: ${errorText(error)}`);
    }
  };
}
