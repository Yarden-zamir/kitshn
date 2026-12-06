// The io of the CLI in a real process, for `kitshn` (bin.ts) and `kitshn-ssh` (ssh-bin.ts).
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import type { CliIo, LocalSignal } from "./common.ts";

const SIGNALS: readonly LocalSignal[] = ["INT", "TERM", "HUP"];

/** Resolves when `bytes` left the process, so a Session grants their credit only then. */
const writeTo = (stream: NodeJS.WriteStream) => (bytes: Uint8Array) =>
  new Promise<void>((done, failed) => stream.write(bytes, (error) => (error ? failed(error) : done())));

export function processIo(): CliIo & { readonly close: () => void } {
  let readsStdin = false;
  // `kitshn-ssh.mjs` sits next to `kitshn.mjs` in the package; elsewhere it is the one on the PATH.
  const sibling = join(dirname(fileURLToPath(import.meta.url)), "kitshn-ssh.mjs");
  return {
    env: process.env,
    cwd: process.cwd(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    write: writeTo(process.stdout),
    writeErr: writeTo(process.stderr),
    stdin: () => text(process.stdin),
    input: () => {
      readsStdin = true;
      return process.stdin;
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
      if (readsStdin) process.stdin.destroy();
    },
  };
}
