// K-603: the tunnel watchdog. cloudflared can stay up with no connection to Cloudflare for days (every tunnel host
// answers error 1033) until someone restarts its service. The daemon restarts it when its metrics port says so for a
// while and the tunnel edge answers, so a network outage never restarts it, and waits longer after each restart, so a
// bad token or a Cloudflare outage never makes it restart in a loop.
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../mac-launcher.ts";
import { type Paths, type Platform, type Restart, type Step, tunnelCommands } from "../service.ts";
import { isTunnelRemoved } from "../tunnel.ts";
import { type Runner, errorText } from "./run.ts";
import type { TunnelState } from "./session-health.ts";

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
  const { recover } = tunnelCommands(platform, file, uid);
  return {
    installed: () => existsSync(file),
    restart: () => runRestart(runner, recover),
    policy: WATCH_POLICY,
    recheckMs: 15_000,
  };
}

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
    // K-622: the task file of Windows is UTF-16.
    const encoding = platform === "win32" ? "utf16le" : "utf8";
    const service = existsSync(tunnelService) ? readFileSync(tunnelService, encoding) : "";
    const text = service.replace(PIN_FLAGS, "");
    // kitshn 2 wrote its pin file first, so a stop between the two leaves a pin in the service alone.
    const pinned = text !== service || readFileSync(file, "utf8").includes('"edges"');
    if (pinned && service !== "" && !isTunnelRemoved(data)) {
      replaceFile(realpathSync(tunnelService), Buffer.from(text, encoding), 0o644);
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
