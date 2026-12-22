// K-601: the launcher script that launchd starts on macOS (`macLauncher`), and the change of an installed Mac to it.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { macLauncher, macLauncherText, withMacLauncher } from "./service.ts";

/** Replaces `file` in one step, also across a power loss: its reader gets the old file or the new one, never a part. */
export function replaceFile(file: string, content: string | Uint8Array, mode: number) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const open = openSync(temporary, "w", mode);
    try {
      writeFileSync(open, content);
      fsyncSync(open);
    } finally {
      closeSync(open);
    }
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Writes the launcher that starts `binary`, and returns its path. */
export function writeMacLauncher(home: string, binary: string): string {
  const file = macLauncher(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  replaceFile(file, macLauncherText(binary), 0o755);
  return file;
}

/**
 * Lets the plist of an installed Mac start the launcher. launchd reads the plist at the next login, so nothing stops
 * now. The plist changes last, and only after the launcher started this release, so a failure leaves the old one, which
 * works too. A plist that starts something else, or that this user may not write, belongs to its owner and stays.
 */
export function installMacLauncher(input: {
  /** The job that launchd started, from `XPC_SERVICE_NAME`. A daemon that somebody runs by hand changes no service. */
  readonly job: string | undefined;
  readonly home: string;
  readonly plist: string;
  readonly binary: string;
  readonly version: string;
  readonly log: (text: string) => void;
}): void {
  const { home, binary, version, log } = input;
  try {
    if (input.job !== "com.kitshn.daemon" || !existsSync(input.plist)) return;
    // The plist can be a link into a dotfiles folder; the link stays.
    const plist = realpathSync(input.plist);
    const next = () => withMacLauncher(readFileSync(plist, "utf8"), binary, home);
    if (next() === null) return;
    accessSync(plist, constants.W_OK);
    const launcher = writeMacLauncher(home, binary);
    const check = spawnSync(launcher, ["version"], { encoding: "utf8", timeout: 30_000 });
    if (check.status !== 0 || check.stdout.trim() !== version)
      throw new Error(`the launcher did not start edge-${version}`);
    // The owner can have changed the file during that start.
    const text = next();
    if (text === null) return;
    replaceFile(plist, text, statSync(plist).mode & 0o777);
    log(`launchd starts ${launcher} from the next login`);
  } catch (error) {
    log(`the launcher was not installed; the next start tries again (${String(error)})`);
  }
}
