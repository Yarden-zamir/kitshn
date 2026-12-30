// The build cache of Docker (#952). Nobody else removes it: the daemon keeps five releases of an app, but the cache of its
// builds grew to 35 GB on a machine. The card of the machine says how much may stay (`place.set_build_cache`).
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  buildCacheFor,
  storageText,
  type BuildCache,
  type BuildCacheReport,
  type MachineDocker,
} from "@kitshn/core/client";
import { readJson, writeJson } from "./plugins/common.ts";
import type { Runner } from "./run.ts";
import { errorText } from "./run.ts";

const LOOK_MS = 10_000;
const PRUNE_MS = 10 * 60_000;
/** The option for a size, since Buildx 0.18. */
const OPTION = "--max-used-space";
/** How Buildx refuses the option for a BuildKit older than 0.17. It removes nothing then. */
const REFUSED = "is required for max-used-space";

type Last = NonNullable<BuildCacheReport["last"]>;

/** The bytes in the last line of a clean-up, such as `Total:\t26.4GB`. Docker counts in steps of 1,000. */
function freedBytes(output: string): number | null {
  const found = /([\d.]+)\s*([kMGT]?)B\s*$/.exec(output);
  if (found === null) return null;
  const bytes = Math.round(Number(found[1]) * 1000 ** ["", "k", "M", "G", "T"].indexOf(found[2]!));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** A broken file only means that the card names no clean-up until the next one. */
function readLast(file: string): Last | null {
  try {
    return readJson<Last | null>(file, null);
  } catch {
    return null;
  }
}

export interface BuildCacheDeps {
  readonly data: string;
  readonly runner: Runner;
  readonly log: (text: string) => void;
  /** What the card says; null when nobody set it, undefined before kitshn said anything. */
  readonly set: () => BuildCache | null | undefined;
  /** `report` changed. */
  readonly onChanged: () => void;
  readonly home?: string;
}

export class BuildCacheKeeper {
  readonly #file: string;
  #docker: MachineDocker | null = null;
  /** This Docker has no such option. */
  #without = false;
  /** Its BuildKit refused the option at the last clean-up. */
  #refused = false;
  #last: Last | null;
  #cleaning: Promise<void> | null = null;
  #again = false;

  constructor(private readonly deps: BuildCacheDeps) {
    this.#file = join(deps.data, "build-cache.json");
    this.#last = readLast(this.#file);
  }

  /** For the card of the machine. Null before the first look at Docker. */
  report(): BuildCacheReport | null {
    if (this.#docker === null) return null;
    return {
      docker: this.#docker,
      ...((this.#without || this.#refused) && { old: true }),
      ...(this.#last !== null && { last: this.#last }),
    };
  }

  /** Looks whose Docker this is, and whether it can keep a size. Never throws. */
  async look(): Promise<void> {
    const before = JSON.stringify(this.report());
    const run = (...argv: string[]) =>
      this.deps.runner.run(["docker", ...argv], { timeoutMs: LOOK_MS }).catch(() => null);
    const format = '{"options":{{json .SecurityOptions}},"root":{{json .DockerRootDir}}}';
    const info = await run("info", "--format", format);
    if (info?.code !== 0) {
      this.#docker = "none";
      this.#without = false;
    } else {
      this.#without = !(await run("builder", "prune", "--help"))?.stdout.includes(OPTION);
      this.#docker = this.#owner(info.stdout);
    }
    if (JSON.stringify(this.report()) !== before) this.deps.onChanged();
  }

  /**
   * `own` only for a rootless Docker with its data in the home of this user. A Docker of the whole computer and Docker
   * Desktop never are. A person can still build with the same account, so the card says that their cache goes too.
   */
  #owner(info: string): MachineDocker {
    try {
      const { options, root } = JSON.parse(info) as { options: string[] | null; root: string };
      const home = realpathSync(this.deps.home ?? homedir()) + sep;
      return (options ?? []).includes("name=rootless") && realpathSync(root).startsWith(home)
        ? "own"
        : "shared";
    } catch {
      return "shared";
    }
  }

  /** After a build: removes what was used longest ago and least often until the rest fits. Builds that end meanwhile share one more run. */
  clean(): Promise<void> {
    this.#again = true;
    this.#cleaning ??= (async () => {
      while (this.#again) {
        this.#again = false;
        await this.#clean().catch((error: unknown) =>
          this.deps.log(`the clean-up of the build cache failed: ${errorText(error)}`),
        );
      }
    })().finally(() => (this.#cleaning = null));
    return this.#cleaning;
  }

  async #clean() {
    await this.look();
    const set = this.deps.set();
    if (set === undefined || this.#docker === null || this.#docker === "none" || this.#without) return;
    const keep = buildCacheFor(set, this.#docker);
    if (keep === "off") return;
    // In bytes, because Docker reads `10GB` here as 10 GiB. What a running build or an image uses stays.
    const argv = ["docker", "builder", "prune", "--force", OPTION, String(keep * 1e9)] as const;
    const ran = await this.deps.runner
      .run(argv, { timeoutMs: PRUNE_MS })
      .catch((error: unknown) => ({ code: 1, stdout: "", stderr: errorText(error) }));
    this.#refused = ran.code !== 0 && ran.stderr.includes(REFUSED);
    if (this.#refused) return this.deps.onChanged();
    const freed = ran.code === 0 ? freedBytes(ran.stdout) : null;
    this.deps.log(
      freed === null
        ? `the clean-up of the build cache failed: ${(ran.stderr || ran.stdout).trim()}`
        : `build cache: ${storageText(freed)} removed, at most ${keep} GB stay`,
    );
    this.#last = { at: Date.now(), freed };
    writeJson(this.#file, this.#last);
    this.deps.onChanged();
  }
}
