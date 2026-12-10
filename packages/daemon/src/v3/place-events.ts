// The built-in local events of a machine (`BUILT_IN_EVENTS` with `local: true`), about its own place card:
// - `place.boot`: once per boot of the OS. The daemon keeps the last boot it fired in `place-events.json` (0600), so a
//   restart or a self-update of the daemon never fires it again.
// - `place.login`: once per desktop login session of the daemon's user, kept the same way. An OS that shows no login
//   session gives no login events, with one log line.
// - `place.wake`: a timer that came far later than it was due, or a wall clock that moved far past the monotonic
//   clock, means the machine slept.
// Every probe and clock comes in `PlaceProbes`, so tests drive them.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CardId } from "@kitshn/core/client";
import { writeJsonFile } from "./job-shim.ts";
import type { LocalEvent } from "./outbox.ts";
import { type Runner, errorText } from "./run.ts";

export const PLACE_EVENTS_FILE = "place-events.json";

/** What the OS shows of the desktop login of this user. */
export type LoginProbe =
  | { readonly kind: "session"; readonly key: string }
  | { readonly kind: "none" }
  | { readonly kind: "unknown"; readonly why: string };

export interface PlaceProbes {
  /** A text that is new at each boot of the OS; null when this OS shows none. */
  bootKey(): Promise<string | null>;
  /** The login session: a key that is new at each login. */
  login(): Promise<LoginProbe>;
  /** The wall clock in ms. */
  wall(): number;
  /** A monotonic clock in ms. */
  mono(): number;
}

/** How often the daemon looks for a new login session. */
export const LOGIN_EVERY_MS = 60_000;
/** How often the wake timer ticks. */
export const WAKE_TICK_MS = 15_000;
/** A gap shorter than this is no sleep: a busy machine, or a small clock step. */
export const WAKE_MIN_MS = 60_000;

/**
 * The sleep between two ticks of the wake timer, or null for none. The monotonic clock of macOS and Linux stops during
 * sleep, so the wall clock moves past it; where it runs on (Windows), the tick itself comes late. Known limit: a wall
 * clock set forward by hand by more than `WAKE_MIN_MS` reads as a sleep.
 */
export function sleptMs(
  previous: { readonly wall: number; readonly mono: number },
  now: { readonly wall: number; readonly mono: number },
  tickMs: number,
): number | null {
  const wall = now.wall - previous.wall;
  const slept = Math.max(wall - (now.mono - previous.mono), wall - tickMs);
  return slept >= WAKE_MIN_MS ? Math.round(slept) : null;
}

/** The first 16 hex digits of the SHA-256 of `text`: an id part that names no machine detail. */
const hash16 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

interface Markers {
  boot?: string;
  login?: string;
  /** The `seq` of the last event of this place. */
  seq: number;
}

function readMarkers(file: string, log: (text: string) => void): Markers {
  if (!existsSync(file)) return { seq: 0 };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Markers>;
    return {
      ...(typeof raw.boot === "string" ? { boot: raw.boot } : {}),
      ...(typeof raw.login === "string" ? { login: raw.login } : {}),
      seq: Number.isSafeInteger(raw.seq) && raw.seq! >= 0 ? raw.seq! : 0,
    };
  } catch (error) {
    log(`${file} cannot be read, so this boot and login may fire once more: ${errorText(error)}`);
    return { seq: 0 };
  }
}

export interface PlaceWatchOptions {
  readonly data: string;
  readonly placeId: CardId;
  readonly probes: PlaceProbes;
  readonly emit: (event: LocalEvent) => void;
  readonly log: (text: string) => void;
  readonly loginEveryMs?: number;
  readonly tickMs?: number;
}

export class PlaceWatch {
  readonly #file: string;
  #markers: Markers;
  #bootId = "unknown";
  readonly #timers: ReturnType<typeof setInterval>[] = [];
  #stopped = false;
  /** The log line of an unknown login session went out. */
  #loginUnknownLogged = false;

  constructor(private readonly options: PlaceWatchOptions) {
    this.#file = join(options.data, PLACE_EVENTS_FILE);
    this.#markers = readMarkers(this.#file, options.log);
  }

  /** Fires `place.boot` and `place.login` when they are new, then watches for logins and wakes. */
  async start(): Promise<void> {
    await this.#checkBoot();
    await this.checkLogin();
    if (this.#stopped) return;
    const { probes } = this.options;
    const tickMs = this.options.tickMs ?? WAKE_TICK_MS;
    let last = { wall: probes.wall(), mono: probes.mono() };
    this.#timers.push(
      setInterval(() => {
        const now = { wall: probes.wall(), mono: probes.mono() };
        const slept = sleptMs(last, now, tickMs);
        last = now;
        if (slept !== null) this.#fire("place.wake", `wake-${now.wall}`, { sleptMs: slept });
      }, tickMs),
      setInterval(() => void this.checkLogin(), this.options.loginEveryMs ?? LOGIN_EVERY_MS),
    );
    for (const timer of this.#timers) timer.unref?.();
  }

  stop() {
    this.#stopped = true;
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers.length = 0;
  }

  async #checkBoot() {
    let key: string | null;
    try {
      key = await this.options.probes.bootKey();
    } catch (error) {
      key = null;
      this.options.log(`the boot of this machine cannot be read: ${errorText(error)}`);
    }
    if (key === null) {
      this.options.log("this OS shows no boot id, so this machine fires no place.boot");
      return;
    }
    this.#bootId = hash16(key);
    if (this.#markers.boot === this.#bootId) return;
    this.#markers.boot = this.#bootId;
    this.#fire("place.boot", `boot-${this.#bootId}`, { bootId: this.#bootId });
  }

  /** Fires `place.login` for a login session that it has not fired yet. */
  async checkLogin() {
    let probe: LoginProbe;
    try {
      probe = await this.options.probes.login();
    } catch (error) {
      probe = { kind: "unknown", why: errorText(error) };
    }
    if (probe.kind === "unknown") {
      if (!this.#loginUnknownLogged) this.options.log(`this machine fires no place.login: ${probe.why}`);
      this.#loginUnknownLogged = true;
      return;
    }
    if (probe.kind === "none") return;
    const login = hash16(probe.key);
    if (this.#markers.login === login) return;
    this.#markers.login = login;
    this.#fire("place.login", `login-${login}`, { bootId: this.#bootId });
  }

  #fire(type: LocalEvent["type"], id: string, data: Record<string, string | number>) {
    this.#markers.seq += 1;
    // The marker goes to disk before the event goes out, so a crash right after never fires it twice.
    try {
      writeJsonFile(this.#file, this.#markers);
    } catch (error) {
      this.options.log(
        `${this.#file} was not written, so a restart may fire ${type} again: ${errorText(error)}`,
      );
    }
    const { placeId, probes } = this.options;
    this.options.emit({
      id,
      type,
      subject: placeId,
      seq: this.#markers.seq,
      time: probes.wall(),
      data: { placeId, ...data },
    });
  }
}

/** The probes of this OS. Every command has a short timeout; a probe that fails reads as unknown. */
export function osProbes(runner: Runner, platform: NodeJS.Platform = process.platform): PlaceProbes {
  const run = async (argv: readonly [string, ...string[]]) => {
    const ran = await runner.run(argv, { timeoutMs: 10_000 });
    if (ran.code !== 0) throw new Error(`${argv[0]} failed (${ran.code ?? "no exit"})`);
    return ran.stdout.trim();
  };
  const powershell = (script: string) =>
    run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
  return {
    wall: () => Date.now(),
    mono: () => performance.now(),
    async bootKey() {
      if (platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
      if (platform === "darwin") {
        // A new uuid at each boot. `kern.boottime` moves when NTP steps the clock, so it is only the fallback of a
        // macOS that has no `kern.bootsessionuuid`.
        const uuid = await run(["sysctl", "-n", "kern.bootsessionuuid"]).catch(() => "");
        return uuid || (await run(["sysctl", "-n", "kern.boottime"])) || null;
      }
      if (platform === "win32")
        return (
          (await powershell(
            "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
          )) || null
        );
      return null;
    },
    async login() {
      try {
        if (platform === "darwin") {
          // The user's own loginwindow starts with each login session.
          const lines = (await run(["ps", "-x", "-o", "pid=,lstart=,comm="])).split("\n");
          const line = lines.find(
            (each) => each.trim().endsWith("/loginwindow") || each.trim().endsWith(" loginwindow"),
          );
          return line === undefined ? { kind: "none" } : { kind: "session", key: line.trim() };
        }
        if (platform === "linux") {
          const uid = String(process.getuid?.() ?? "");
          const session = await run(["loginctl", "show-user", uid, "-p", "Display", "--value"]);
          if (session === "") return { kind: "none" };
          const since = await run(["loginctl", "show-session", session, "-p", "Timestamp", "--value"]);
          return { kind: "session", key: `${session} ${since}` };
        }
        if (platform === "win32") {
          // The StartTime of another user's explorer cannot be read without admin rights, so only ours answers.
          // Known limit: explorer.exe that restarts after a crash reads as a new login.
          const first = (
            await powershell(
              "Get-Process explorer -ErrorAction SilentlyContinue | ForEach-Object { try { \"$($_.Id) $($_.StartTime.ToUniversalTime().ToString('o'))\" } catch {} }",
            )
          ).split("\n")[0];
          return first === undefined || first.trim() === ""
            ? { kind: "none" }
            : { kind: "session", key: first.trim() };
        }
        return { kind: "unknown", why: `kitshn reads no login session on ${platform}` };
      } catch (error) {
        return { kind: "unknown", why: `the login session cannot be read: ${errorText(error)}` };
      }
    },
  };
}
