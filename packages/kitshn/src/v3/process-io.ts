// The io of the CLI in a real process, for `kitshn` (bin.ts) and `kitshn-ssh` (ssh-bin.ts).
import { createReadStream, existsSync, fstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { CliError, errorText } from "../cli-error.ts";
import type { CliIo, LocalSignal } from "./common.ts";
import { wantsColor } from "./help.ts";

const SIGNALS: readonly LocalSignal[] = ["INT", "TERM", "HUP"];

/**
 * Resolves when `bytes` left the process, so a Session grants their credit only then. A reader that went away, such as
 * `| head` (EPIPE), fails the command with a `CliError`: the write callback says it, and the `error` event of the
 * stream, which would end the process, is left to it.
 */
export function writeTo(stream: NodeJS.WritableStream): (bytes: Uint8Array) => Promise<void> {
  stream.on("error", () => {});
  return (bytes) =>
    new Promise<void>((done, failed) =>
      stream.write(bytes, (error) =>
        error ? failed(new CliError(`the local output closed: ${errorText(error)}`)) : done(),
      ),
    );
}

// Bun's process.stdin can reopen a regular file at byte zero. Reading fd 0 without a start
// position preserves the caller's offset, including EOF. Keep the usual stream for pipes and terminals.
export function processInput() {
  if (process.versions["bun"] && fstatSync(0).isFile())
    return createReadStream("", { fd: 0, autoClose: false });
  return process.stdin;
}

/** A closed stdin has no file. */
export function stdinIsFile(): boolean {
  try {
    const input = fstatSync(0);
    return input.isFile() && input.size > 0;
  } catch {
    return false;
  }
}

export function processIo(): CliIo & { readonly close: () => void } {
  let input: ReturnType<typeof processInput> | undefined;
  // `kitshn-ssh.mjs` sits next to `kitshn.mjs` in the package; elsewhere it is the one on the PATH.
  const sibling = join(dirname(fileURLToPath(import.meta.url)), "kitshn-ssh.mjs");
  return {
    env: process.env,
    color: wantsColor(process.stdout, process.env),
    stdoutTTY: process.stdout.isTTY === true,
    cwd: process.cwd(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    write: writeTo(process.stdout),
    writeErr: writeTo(process.stderr),
    stdin: () => text(processInput()),
    stdinTTY: process.stdin.isTTY === true,
    stdinFile: stdinIsFile(),
    input: () => {
      input ??= processInput();
      return input;
    },
    onSignal: (handler) => {
      const listeners = SIGNALS.map((name) => [`SIG${name}`, () => handler(name)] as const);
      for (const [signal, listener] of listeners) process.on(signal, listener);
      return () => {
        for (const [signal, listener] of listeners) process.off(signal, listener);
      };
    },
    sshCommand: existsSync(sibling) ? [process.execPath, sibling] : ["kitshn-ssh"],
    // A stdin that a remote command read keeps the process alive after the command ends.
    close: () => {
      input?.destroy();
    },
  };
}
