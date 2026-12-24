// The attestation of a command (`KITSHN_ATTEST` or `KITSHN_ATTEST_FILE`), for the app CLI and the daemon binary. It
// imports nothing heavy, so `kitshn status` starts fast.
import { readFileSync } from "node:fs";
import { CliError, errorText } from "./cli-error.ts";

/** The token to send with the next call. */
export type AttestSource = () => string;

/**
 * The attestation: `KITSHN_ATTEST`, else the trimmed token in the file that `KITSHN_ATTEST_FILE` names. A plugin renews
 * that file while a command runs, so each call reads it again. The first read is here: a file that cannot be read or is
 * empty throws, so a command never falls back to another identity. Later such a file is one that the plugin writes at
 * this moment, and the last good token stands. null: neither is set.
 */
export function attestOf(env: Readonly<Record<string, string | undefined>>): AttestSource | null {
  const fixed = env["KITSHN_ATTEST"];
  if (fixed) return () => fixed;
  const file = env["KITSHN_ATTEST_FILE"];
  if (!file) return null;
  const read = () => readFileSync(file, "utf8").trim();
  let token: string;
  try {
    token = read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new CliError(
        `the identity of this thread has ended. The program that started the thread renews it in ${file} (KITSHN_ATTEST_FILE), and that file is gone. Start the thread again in that program, or ask the person to.`,
      );
    throw new CliError(`KITSHN_ATTEST_FILE names ${file}, which cannot be read: ${errorText(error)}`);
  }
  if (token === "") throw new CliError(`KITSHN_ATTEST_FILE names ${file}, which is empty.`);
  return () => {
    try {
      token = read() || token;
    } catch {
      // The last good token stands.
    }
    return token;
  };
}
