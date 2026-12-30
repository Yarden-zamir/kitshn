// The build cache of Docker (#952). Nobody else removes it: the daemon keeps five releases of an app, but the cache of its
// builds grew to 35 GB on a machine. The card of the machine says how much may stay (`place.set_build_cache`).
import { existsSync, realpathSync } from "node:fs";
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
/** The total comes last. */
const KEPT = 4000;
/** The option for a size, since Buildx 0.18. */
const OPTION = "--max-used-space";
/** How Buildx refuses the option for a BuildKit older than 0.17. It removes nothing then. */
const REFUSED = "is required for max-used-space";

type Found = { readonly docker: "own" | "shared"; readonly builder: string };
type Last = NonNullable<BuildCacheReport["last"]>;

/** The bytes in the last line of a clean-up, such as `Total:\t26.4GB`. Docker counts in steps of 1,000. */
function freedBytes(output: string): number | null {
  const found = /([\d.]+)\s*([kMGT]?)B\s*$/.exec(output);
  if (found === null) return null;
  const bytes = Math.round(Number(found[1]) * 1000 ** ["", "k", "M", "G", "T"].indexOf(found[2]!));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** A broken file only means that the card names no clean-up until the next one. kitshn hangs up on a wrong report. */
function readLast(file: string): Last | null {
  try {
    const last = readJson<Partial<Last> | null>(file, null);
    if (!whole(last?.at) || (last!.freed !== null && !whole(last!.freed))) return null;
    return { at: last!.at!, freed: last!.freed! };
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
  /** For the card only. A clean-up takes what its own look found. */
  #docker: MachineDocker | null = null;
  /** This Docker has no such option. */
  #without = false;
  /** Its BuildKit refused the option at the last clean-up. */
  #refused = false;
  #last: Last | null;
  #cleaning: Promise<void> | null = null;
  #again = false;
  /** The clean-up that runs, the size that it keeps and whose Docker it found. */
  #running: {
    readonly keep: number;
    readonly docker: MachineDocker;
    readonly stop: AbortController;
  } | null = null;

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

  /**
   * Whose Docker this is and the name of its builder, both from one answer, because somebody can change the context between
   * two. Null when a part is missing. The card keeps what a slow Docker does not say. Never throws.
   */
  async look(): Promise<Found | null> {
    const before = JSON.stringify(this.report());
    const run = (...argv: string[]) => this.deps.runner.run(["docker", ...argv], { timeoutMs: LOOK_MS });
    const format =
      '{"options":{{json .SecurityOptions}},"root":{{json .DockerRootDir}},"builder":{{json .ClientInfo.Context}}}';
    const [info, help] = await Promise.all([
      run("info", "--format", format),
      run("buildx", "prune", "--help"),
    ]);
    const found = info.code === 0 ? this.#found(info.stdout) : null;
    if (!help.timedOut) this.#without = !help.stdout.includes(OPTION);
    if (!info.timedOut) this.#docker = found?.docker ?? "none";
    if (JSON.stringify(this.report()) !== before) this.deps.onChanged();
    return found?.builder ? found : null;
  }

  /**
   * `own` only for a rootless Docker with its data in the home of this user. A Docker of the whole computer and Docker
   * Desktop never are. A person can still build with the same account, so the card says that this goes too.
   */
  #found(info: string): Found {
    try {
      const { options, root, builder } = JSON.parse(info) as Record<"root" | "builder", string> & {
        options: string[] | null;
      };
      const home = realpathSync(this.deps.home ?? homedir()) + sep;
      const rootless = options?.includes("name=rootless") && existsSync(root);
      return { docker: rootless && realpathSync(root).startsWith(home) ? "own" : "shared", builder };
    } catch {
      return { docker: "shared", builder: "" };
    }
  }

  /**
   * After a build: removes what was used longest ago and least often until the rest fits. Builds that end meanwhile share
   * one more run.
   */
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

  /** The card can say something else now. A clean-up that runs for another size stops, and a new size starts again. */
  settingChanged(): void {
    const [running, set] = [this.#running, this.deps.set()];
    // Only the card counts here. A Docker that answers nothing meanwhile changed no setting.
    if (running === null || set === undefined || buildCacheFor(set, running.docker) === running.keep) return;
    this.#again = true;
    running.stop.abort();
  }

  async #clean() {
    const [found, set] = [await this.look(), this.deps.set()];
    if (set === undefined || found === null || this.#without) return;
    const { docker, builder } = found;
    const keep = buildCacheFor(set, docker);
    if (keep === "off") return;
    // In bytes, because Docker reads `10GB` here as 10 GiB. What a running build or an image uses stays.
    const size = [OPTION, String(keep * 1e9)] as const;
    const argv = ["docker", "buildx", "prune", "--builder", builder, "--force", ...size] as const;
    const stop = new AbortController();
    const slow = AbortSignal.timeout(PRUNE_MS);
    const ran = { stdout: "", stderr: "" };
    const text = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    this.#running = { keep, docker, stop };
    let code: number | null = null;
    try {
      code = await this.deps.runner.stream(
        argv,
        (bytes, output) => {
          ran[output] = (ran[output] + text[output].decode(bytes, { stream: true })).slice(-KEPT);
        },
        AbortSignal.any([stop.signal, slow]),
      );
    } catch (error) {
      ran.stderr = errorText(error);
    } finally {
      this.#running = null;
    }
    if (stop.signal.aborted)
      return this.deps.log("the clean-up of the build cache stopped, because the setting changed");
    this.#refused = code !== 0 && ran.stderr.includes(REFUSED);
    if (this.#refused) return this.deps.onChanged();
    const freed = code === 0 ? freedBytes(ran.stdout) : null;
    if (freed !== null) return this.#ended(freed, `at most ${keep} GB stay`);
    this.#ended(null, slow.aborted ? "it took too long" : (ran.stderr || ran.stdout).trim());
  }

  /** For the card and the log. `freed` null: it did not work, and `detail` says why. */
  #ended(freed: number | null, detail: string) {
    this.deps.log(
      freed === null
        ? `the clean-up of the build cache failed: ${detail}`
        : `build cache: ${storageText(freed)} removed, ${detail}`,
    );
    this.#last = { at: Date.now(), freed };
    writeJson(this.#file, this.#last);
    this.deps.onChanged();
  }
}
