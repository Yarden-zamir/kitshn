// K-601: the launcher script that launchd starts on macOS (`macLauncher`).
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { macLauncher, macLauncherText } from "./service.ts";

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
