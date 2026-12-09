// Where `kitshn login` finds cloudflared. A joined machine already has the copy that the daemon downloaded for its
// tunnel (K-603), and a shell that a GUI app or an agent starts often has a short PATH, so the lookup goes past PATH.
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { CliError } from "../cli-error.ts";

/** K-622: the name of the daemon's own cloudflared on Windows (`WINDOWS_CLOUDFLARED` of the daemon). */
export const WINDOWS_DAEMON_CLOUDFLARED = "kitshn-cloudflared.exe";

/** Where package managers put cloudflared, for a shell whose PATH misses them. */
const SYSTEM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** The data folder of this user's daemon: the same paths as `pathsFor(...).data` of the daemon (service.ts). */
export function machineDataDir(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  if (platform === "win32")
    return win32.join(env["LOCALAPPDATA"] || win32.join(home, "AppData", "Local"), "kitshn");
  if (platform === "darwin") return posix.join(home, "Library", "Application Support", "kitshn");
  return posix.join(env["XDG_DATA_HOME"] || posix.join(home, ".local", "share"), "kitshn");
}

export interface CloudflaredLookup {
  readonly env: Env;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  /** Whether a path is a file that this user may run. */
  readonly isExecutable: (path: string) => boolean;
}

/** Whether `path` is a file that this user may run. */
export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const systemLookup = (): CloudflaredLookup => ({
  env: process.env,
  platform: process.platform,
  home: homedir(),
  isExecutable: isExecutableFile,
});

/** The cloudflared that the daemon of this user downloaded for its tunnel (K-603). */
function daemonCopy(lookup: CloudflaredLookup): string {
  const windows = lookup.platform === "win32";
  const data = machineDataDir(lookup.env, lookup.platform, lookup.home);
  return windows ? win32.join(data, WINDOWS_DAEMON_CLOUDFLARED) : posix.join(data, "cloudflared");
}

/** The places to look, in order, after `KITSHN_CLOUDFLARED`: PATH, the daemon's copy, then the package manager folders. */
export function cloudflaredCandidates(lookup: CloudflaredLookup): readonly string[] {
  const windows = lookup.platform === "win32";
  const path = windows ? win32 : posix;
  const name = windows ? "cloudflared.exe" : "cloudflared";
  // Windows names the variable Path; the environment of Node keeps the name as the OS gives it.
  const pathVar = lookup.env["PATH"] ?? lookup.env["Path"] ?? "";
  const fromPath = pathVar
    .split(windows ? ";" : ":")
    .filter((dir) => dir !== "")
    .map((dir) => path.join(dir, name));
  const system = windows ? [] : SYSTEM_DIRS.map((dir) => posix.join(dir, name));
  return [...new Set([...fromPath, daemonCopy(lookup), ...system])];
}

/** How to install cloudflared on this platform, as commands to run. */
export function cloudflaredMissing(lookup: CloudflaredLookup): string {
  const install =
    lookup.platform === "darwin"
      ? "  brew install cloudflared"
      : lookup.platform === "win32"
        ? "  winget install --id Cloudflare.cloudflared"
        : "  https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/";
  return [
    "kitshn login needs cloudflared, and it is not on PATH or in the usual folders.",
    "Install it:",
    install,
    "Or point kitshn at a copy:",
    `  export KITSHN_CLOUDFLARED=${lookup.platform === "win32" ? "C:\\path\\to\\cloudflared.exe" : "/path/to/cloudflared"}`,
    `(A joined machine keeps one at ${daemonCopy(lookup)}.)`,
  ].join("\n");
}

/**
 * The cloudflared to run: `KITSHN_CLOUDFLARED`, else the first executable of `cloudflaredCandidates`. A
 * `KITSHN_CLOUDFLARED` that names no executable fails rather than fall back, so a typo never runs another copy.
 */
export function findCloudflared(lookup: CloudflaredLookup = systemLookup()): string {
  const named = lookup.env["KITSHN_CLOUDFLARED"];
  if (named) {
    if (lookup.isExecutable(named)) return named;
    throw new CliError(
      `KITSHN_CLOUDFLARED names ${named}, which is not a file that you can run. Fix it, or unset it:\n  unset KITSHN_CLOUDFLARED`,
    );
  }
  const found = cloudflaredCandidates(lookup).find((candidate) => lookup.isExecutable(candidate));
  if (found === undefined) throw new CliError(cloudflaredMissing(lookup));
  return found;
}
