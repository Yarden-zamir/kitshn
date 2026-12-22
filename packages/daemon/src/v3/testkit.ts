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

type Handle = ReturnType<typeof setInterval>;
type HeldTimers = Map<Handle | undefined, { readonly run: () => void; readonly repeats: boolean }>;
const realTimers = { setTimeout, setInterval, clearTimeout, clearInterval };
const heldTimers = new Map<number, HeldTimers>();

const hold =
  (real: typeof setTimeout | typeof setInterval, repeats: boolean) =>
  (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const held = ms === undefined ? undefined : heldTimers.get(ms);
    if (held === undefined) return real(run, ms, ...args);
    // A real handle, so `unref` works on it. It never runs `run` itself.
    const handle = realTimers.setInterval(() => {}, 2 ** 30);
    held.set(handle, { run: () => run(...args), repeats });
    return handle;
  };

const clear = (handle?: Handle) => {
  for (const held of heldTimers.values()) held.delete(handle);
  realTimers.clearTimeout(handle);
};

/**
 * Holds every `setTimeout` and `setInterval` of exactly `ms` until the end of the test: none comes due until the test
 * calls `fire`. A test of a deadline then decides what happens before it, instead of racing a short timer against real
 * work on a busy machine. Every other timer stays real, so give the deadline an `ms` that no other timer uses.
 */
export function holdTimers(ms: number) {
  const held: HeldTimers = heldTimers.get(ms) ?? new Map();
  heldTimers.set(ms, held);
  Object.assign(globalThis, {
    setTimeout: hold(realTimers.setTimeout, false),
    setInterval: hold(realTimers.setInterval, true),
    clearTimeout: clear,
    clearInterval: clear,
  });
  onTestFinished(() => {
    for (const handle of held.keys()) clear(handle);
    heldTimers.delete(ms);
    if (heldTimers.size === 0) Object.assign(globalThis, realTimers);
  });
  return {
    /** How many of these timers run now. */
    armed: () => held.size,
    /** Makes each of them due once. Fails when none runs, as the test would then prove nothing. */
    fire() {
      if (held.size === 0) throw new Error(`no timer of ${ms} ms runs`);
      // Only those that run now: a timer that `run` starts waits for the next call.
      const due = Array.from(held);
      for (const [handle, { run, repeats }] of due) {
        if (!repeats) clear(handle);
        run();
      }
    },
  };
}
