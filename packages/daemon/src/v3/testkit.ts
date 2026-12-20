// Test helpers for daemon v3. Not imported by the daemon.
import type { CardId } from "@kitshn/core/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import type { Caller } from "./protocol.ts";
import type { Argv, Ran, RunOptions, Runner } from "./run.ts";

export const C = (id: string) => id as CardId;

export const owner: Caller = {
  leafId: "owner" as Caller["leafId"],
  verifier: "person",
  externalId: "owner@example.com",
};

/** A temporary folder that is removed after the test. Short, so socket paths fit (K-607). */
export function tempFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "k3-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export interface Call {
  readonly argv: Argv;
  readonly options: RunOptions | undefined;
}

/**
 * A runner that records each call and answers from `answer`, which sees the argv as one string. A missing answer is
 * a success with no output.
 */
export function fakeRunner(answer: (command: string, call: Call) => Partial<Ran> | void = () => {}) {
  const calls: Call[] = [];
  const runner: Runner = {
    async run(argv, options) {
      const call = { argv, options };
      calls.push(call);
      const ran = answer(argv.join(" "), call) ?? {};
      return {
        code: ran.code === undefined ? 0 : ran.code,
        stdout: ran.stdout ?? "",
        stderr: ran.stderr ?? "",
      };
    },
    async stream(argv, onChunk, signal, options) {
      const call = { argv, options };
      calls.push(call);
      const ran = answer(argv.join(" "), call) ?? {};
      if (ran.stdout) await onChunk(new TextEncoder().encode(ran.stdout), "stdout");
      if (ran.stderr) await onChunk(new TextEncoder().encode(ran.stderr), "stderr");
      if (signal.aborted) return null;
      return ran.code === undefined ? 0 : ran.code;
    },
  };
  return { runner, calls, commands: () => calls.map((call) => call.argv.join(" ")) };
}

/**
 * A test that starts a job-shim starts a new process, which can take seconds on a busy machine: it waits up to
 * `waitMs` for it, within a test timeout of `timeout`.
 */
export const SHIM = { waitMs: 20_000, timeout: 30_000 } as const;

/** Waits until `check` holds, for at most `timeoutMs`. */
export async function until(check: () => boolean, what = "the condition", timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
