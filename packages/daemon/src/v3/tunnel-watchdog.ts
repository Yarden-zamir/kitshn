// K-603: the tunnel watchdog. cloudflared can stay up with no connection to Cloudflare for days (every tunnel host
// answers error 1033) until someone restarts its service. The daemon restarts it when its metrics port says so for a
// while and the tunnel edge answers, so a network outage never restarts it, and waits longer after each restart, so a
// bad token or a Cloudflare outage never makes it restart in a loop.
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../mac-launcher.ts";
import { type Paths, type Platform, type Restart, type Step, tunnelCommands } from "../service.ts";
import { isTunnelRemoved } from "../tunnel.ts";
import { readJson } from "./plugins/common.ts";
import { writeJsonFile } from "./job-shim.ts";
import { type Runner, errorText } from "./run.ts";
import type { Passes, TunnelState } from "./session-health.ts";

export interface WatchPolicy {
  /** The tunnel is unhealthy on at least two probes in a row, this far apart, before the first restart. */
  readonly downMs: number;
  /** The wait after the nth restart before the next one; the last entry repeats. */
  readonly backoffMs: readonly [number, ...number[]];
}

const MINUTE = 60_000;
/** Max wait per restart step so a hung service manager never wedges the watchdog. */
export const RESTART_TIMEOUT_MS = MINUTE;
/** Known limit: backoff state lives in daemon memory only; revisit if daemon crashes repeat while the tunnel stays down. */
export const WATCH_POLICY: WatchPolicy = {
  downMs: MINUTE,
  backoffMs: [2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, 60 * MINUTE],
};

export interface WatchState {
  /** When the current run of unhealthy probes began; null when the last probe was not unhealthy. */
  readonly downSince: number | null;
  /** The unhealthy probes in the current run. */
  readonly probes: number;
  /** The restarts since the tunnel was last ready. */
  readonly restarts: number;
  /** No restart before this time. */
  readonly quietUntil: number;
}

export const CALM: WatchState = { downSince: null, probes: 0, restarts: 0, quietUntil: 0 };

export interface WatchFacts {
  readonly tunnel: TunnelState;
  /** `probeEdge`: whether TCP to the tunnel edge connects; null when the daemon did not try. */
  readonly edge: boolean | null;
  /** Whether kitshn installed the tunnel service here: a dev `kitshn run` has none to restart. */
  readonly installed: boolean;
  /** K-615: a tunnel removal marker prevents automatic restarts. */
  readonly removed: boolean;
  readonly now: number;
}

const HTTP2_FILE = "tunnel-http2.json";
const LARGE_EVERY_MS = 5 * MINUTE;
/** A machine that just woke or changed its network has no tunnel for a moment, so an unsure look comes again soon. */
const AGAIN_MS = MINUTE;
const TRIES = 3;

interface Changed {
  readonly at: number;
  readonly place: string;
}

export interface LargeDeps {
  readonly data: string;
  readonly large: () => Promise<Passes>;
  readonly small: () => Promise<boolean>;
  /** The start of the machine and its way to Cloudflare. HTTP/2 stays while both stay. null: no network. */
  readonly place: () => Promise<string | null>;
  readonly http2: TunnelWatch["http2"];
  readonly log: (text: string) => void;
  readonly waitMs?: number;
}

/**
 * #964: large answers can get lost in the tunnel while small ones pass, such as with QUIC through a VPN. `cloudflared`
 * sees no error then, and every page of the machine stays empty. Three looks in a row that say so change the tunnel to
 * HTTP/2, until the machine starts again or changes its network.
 */
export class LargeAnswers {
  #next = 0;
  #place: string | null = null;
  #busy = false;
  #since: number | null = null;
  #changed: Changed | null = null;
  readonly #file: string;

  constructor(private readonly deps: LargeDeps) {
    this.#file = join(deps.data, HTTP2_FILE);
    try {
      this.#changed = readJson(this.#file, null);
    } catch {
      deps.log(`${this.#file} is broken, so the tunnel keeps its protocol`);
    }
  }

  /** The next look does not wait for its time. */
  soon() {
    this.#next = 0;
  }

  state(): { readonly since: number | null; readonly changedAt: number | null } {
    return { since: this.#since, changedAt: this.#changed?.at ?? null };
  }

  /** `ready`: the tunnel has a connection. Without one, the watchdog above decides. */
  async look(ready: boolean, now = Date.now()): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      await this.#look(ready, now);
    } catch (error) {
      this.deps.log(`the tunnel did not change its protocol: ${errorText(error)}`);
    } finally {
      this.#busy = false;
    }
  }

  async #look(ready: boolean, now: number) {
    const { deps } = this;
    const place = await deps.place();
    // A network that just came can go again, so only one that stayed for a round counts.
    const stays = place === this.#place;
    this.#place = place;
    if (place === null) return;
    if (!stays) return this.soon();
    if (this.#changed !== null && this.#changed.place !== place) {
      this.#since = null;
      this.soon();
      const back = await deps.http2(false);
      this.#keep(null);
      if (back) deps.log("the machine or its network is new: the tunnel tries QUIC again");
      return;
    }
    if (!ready || now < this.#next) return;
    this.#next = now + LARGE_EVERY_MS;
    const passes = await this.#passes();
    if (passes === "unsure") this.#next = now + AGAIN_MS;
    if (passes === "yes") this.#since = null;
    if (passes !== "no") return;
    if (this.#since === null) deps.log("large answers do not get through the tunnel, but small ones do");
    this.#since ??= now;
    const before = this.#changed;
    // First on disk, so a stop in the middle never leaves HTTP/2 for good.
    this.#keep({ at: now, place });
    // False too when it runs with HTTP/2 already and that did not help.
    if (!(await deps.http2(true))) return this.#keep(before);
    deps.log("the tunnel changed its protocol from QUIC to HTTP/2");
    this.#since = null;
    this.#next = now + AGAIN_MS;
  }

  #keep(changed: Changed | null) {
    if (changed === null) rmSync(this.#file, { force: true });
    else writeJsonFile(this.#file, changed);
    this.#changed = changed;
  }

  async #passes(): Promise<Passes> {
    for (let tries = 0; tries < TRIES; tries++) {
      if (tries > 0) await Bun.sleep(this.deps.waitMs ?? 10_000);
      const large = await this.deps.large();
      if (large !== "no") return large;
      // Nothing passes at all: that is the network.
      if (!(await this.deps.small())) return "unsure";
    }
    return "no";
  }
}

/** One probe of the watchdog: the next state, and whether to restart the tunnel service now. */
export function watchTunnel(
  state: WatchState,
  facts: WatchFacts,
  policy: WatchPolicy = WATCH_POLICY,
): { readonly state: WatchState; readonly restart: boolean } {
  if (facts.tunnel === "ready") {
    // Only clear backoff once the tunnel stays healthy past the quiet window, so a flapping tunnel keeps backing off.
    const next = facts.now >= state.quietUntil ? CALM : { ...state, downSince: null, probes: 0 };
    return { state: next, restart: false };
  }
  const unhealthy =
    (facts.tunnel === "down" || facts.tunnel === "stopped") &&
    facts.edge === true &&
    facts.installed &&
    !facts.removed;
  // The backoff stays until the tunnel is ready again, so an outage between two restarts does not reset it.
  if (!unhealthy) return { state: { ...state, downSince: null, probes: 0 }, restart: false };
  const downSince = state.downSince ?? facts.now;
  const probes = state.probes + 1;
  const due = probes >= 2 && facts.now - downSince >= policy.downMs && facts.now >= state.quietUntil;
  if (!due) return { state: { ...state, downSince, probes }, restart: false };
  const restarts = state.restarts + 1;
  const wait = policy.backoffMs[Math.min(restarts, policy.backoffMs.length) - 1] ?? policy.backoffMs[0];
  return { state: { downSince: null, probes: 0, restarts, quietUntil: facts.now + wait }, restart: true };
}

/** What the daemon needs to restart the tunnel service; tests inject a fake one. */
export interface TunnelWatch {
  readonly installed: () => boolean;
  readonly restart: () => Promise<{ readonly ok: boolean; readonly output: string }>;
  readonly stop: () => Promise<unknown>;
  /** Restarts the tunnel with HTTP/2 in place of QUIC, or back. False: the service has a protocol of its owner. */
  readonly http2: (on: boolean) => Promise<boolean>;
  readonly policy: WatchPolicy;
  /** The daemon probes again this long after a restart, so `kitshn status` and the map clear soon. */
  readonly recheckMs: number;
}

/** The watchdog of the tunnel service of this platform, whose service file is `file` (`Paths.tunnelService`). */
export function serviceTunnelWatch(
  platform: Platform,
  file: string,
  uid: number,
  runner: Runner,
): TunnelWatch {
  const { recover, restart, stop } = tunnelCommands(platform, file, uid);
  return {
    installed: () => existsSync(file),
    restart: () => runRestart(runner, recover),
    stop: () => runRestart(runner, { steps: stop, fallback: [] }),
    http2: async (on) => {
      const text = readService(platform, file);
      // The unit of Linux speaks of the flag in a comment too.
      if (on && text.replace(/^#.*$/gm, "").includes("--protocol")) return false;
      const [flag, before] =
        platform === "darwin"
          ? ["<string>--protocol</string><string>http2</string>", "<string>run</string>"]
          : ["--protocol http2 ", "run --token-file"];
      const next = on ? text.replace(before, flag + before) : text.replace(flag + before, before);
      if (next === text) return false;
      writeService(platform, file, next);
      // The watchdog itself tries again when this fails.
      const { ok, output } = await runRestart(runner, { steps: restart, fallback: [] });
      if (!ok) throw new Error(output);
      return true;
    },
    policy: WATCH_POLICY,
    recheckMs: 15_000,
  };
}

// K-622: the task file of Windows is UTF-16.
const encodingOf = (platform: Platform) => (platform === "win32" ? "utf16le" : "utf8");
const readService = (platform: Platform, file: string) => readFileSync(file, encodingOf(platform));
const writeService = (platform: Platform, file: string, text: string) =>
  replaceFile(realpathSync(file), Buffer.from(text, encodingOf(platform)), 0o644);

/** The edge pin in a service file: arguments of a command line, or strings of a launchd plist. */
const PIN_FLAGS =
  /(?: --edge [\d.:]+)+ --protocol http2|(?:<string>--edge<\/string>\s*<string>[\d.:]+<\/string>\s*)+<string>--protocol<\/string>\s*<string>http2<\/string>/;

/**
 * K-632: takes the edge pin that kitshn 2 left out of the tunnel service, once per machine. It runs at the start of the
 * daemon: the end of the old daemon has just closed every Session and every visit through the tunnel. The pin file goes
 * last, so a restart that failed runs again at the next start.
 */
export async function dropPin(
  platform: Platform,
  { data, tunnelService }: Pick<Paths, "data" | "tunnelService">,
  uid: number,
  runner: Runner,
  log: (text: string) => void,
): Promise<void> {
  const file = join(data, "tunnel-pin.json");
  try {
    if (!existsSync(file)) return;
    const service = existsSync(tunnelService) ? readService(platform, tunnelService) : "";
    const text = service.replace(PIN_FLAGS, "");
    // kitshn 2 wrote its pin file first, so a stop between the two leaves a pin in the service alone.
    const pinned = text !== service || readFileSync(file, "utf8").includes('"edges"');
    if (pinned && service !== "" && !isTunnelRemoved(data)) {
      writeService(platform, tunnelService, text);
      const steps = tunnelCommands(platform, tunnelService, uid).restart;
      const { ok, output } = await runRestart(runner, { steps, fallback: [] });
      if (!ok)
        return log(`the edge pin of the tunnel stays for now, and the next start tries again: ${output}`);
      log("removed the edge pin of the tunnel and restarted it");
    }
    rmSync(file, { force: true });
  } catch (error) {
    log(`the edge pin of the tunnel stays for now, and the next start tries again: ${errorText(error)}`);
  }
}

/** Runs the steps of a restart, and its fallback when a step fails. */
export async function runRestart(
  runner: Runner,
  { steps, fallback }: Restart,
  timeoutMs = RESTART_TIMEOUT_MS,
): Promise<{ readonly ok: boolean; readonly output: string }> {
  const failed = await firstFailure(runner, steps, timeoutMs);
  if (failed === null) return { ok: true, output: "" };
  if (fallback.length === 0) return { ok: false, output: failed };
  const fallbackFailed = await firstFailure(runner, fallback, timeoutMs);
  return fallbackFailed === null
    ? { ok: true, output: "" }
    : { ok: false, output: `${failed}; ${fallbackFailed}` };
}

async function firstFailure(
  runner: Runner,
  steps: ReadonlyArray<Step>,
  timeoutMs: number,
): Promise<string | null> {
  for (const { argv, mayFail } of steps) {
    const [program, ...rest] = argv;
    if (program === undefined) throw new Error("a service step has no program");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ran = await Promise.race([
      runner.run([program, ...rest], { timeoutMs }),
      new Promise<{ readonly code: null; readonly stdout: string; readonly stderr: string }>((resolve) => {
        timer = setTimeout(
          () => resolve({ code: null, stdout: "", stderr: `timed out after ${timeoutMs}ms` }),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    if (ran.code !== 0 && !mayFail)
      return `${argv.join(" ")} failed (${String(ran.code)}): ${ran.stderr.trim().slice(-500)}`;
  }
  return null;
}
