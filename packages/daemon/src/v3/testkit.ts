// Test helpers for daemon v3. Not imported by the daemon.
import type { CardId } from "@kitshn/core/client";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, onTestFinished } from "vitest";
import type { Checkouts } from "./event-checkout.ts";
import { type JobEvent, Jobs } from "./jobs.ts";
import { withLastingPort } from "./lasting-port.ts";
import type { PluginHost } from "./plugin.ts";
import type { Caller, DeployReport } from "./protocol.ts";
import type { Argv, Ran, RunOptions, Runner } from "./run.ts";
import { selfCommand } from "./self.ts";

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

/** A port for the recipe of an app in `data`, which no other program gets while the app is stopped. */
export const recipePort = (data: string, ...others: number[]) =>
  withLastingPort(data, (port) => port, others);

/** Jobs in `data` with real job-shims. `reports` holds what kitshn heard. */
export function testJobs(data = tempFolder()) {
  const reports: { jobId: string; event: JobEvent }[] = [];
  const jobs = new Jobs({
    data,
    shimCommand: async () => selfCommand(),
    log: () => {},
    report: (jobId, event) => reports.push({ jobId, event }) > 0,
  });
  onTestFinished(() => jobs.close());
  return { jobs, reports };
}

/** git with no config of this user or system, so their hooks never run. */
export const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "maintenance.auto=false", ...args],
    {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  )
    .toString()
    .trim();

/** A repository that Git makes once for a test file, at its top. Each call gives a copy of its own. */
export function repoOnce<T>(make: (dir: string) => T) {
  const master = mkdtempSync(join(tmpdir(), "k3-"));
  afterAll(() => rmSync(master, { recursive: true, force: true }));
  let made: { readonly facts: T } | undefined;
  return (dir = tempFolder()) => {
    made ??= { facts: make(master) };
    cpSync(master, dir, { recursive: true });
    return { ...made.facts, dir };
  };
}

/**
 * For tests of what happens in a checkout: each commit is its files by name, and no Git starts. Which commit a run gets, who
 * may read it and what stays in the mirror is for tests with `checkouts`.
 */
export const fakeCheckouts =
  (data: string, commits: Record<string, Record<string, string>>): Checkouts =>
  async ({ revision }, work) => {
    const files = commits[revision];
    if (files === undefined) throw new Error(`no commit ${revision}`);
    mkdirSync(join(data, "event-runs"), { recursive: true });
    const folder = mkdtempSync(join(data, "event-runs", "r-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text);
    try {
      return await work(folder, `commit-of-${revision}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };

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
        ...(ran.timedOut ? { timedOut: ran.timedOut } : {}),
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

export function makeTarGz(
  entries: ReadonlyArray<{ name: string; type?: string; link?: string; body?: string }>,
) {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const data = new TextEncoder().encode(entry.body ?? "");
    header.set(new TextEncoder().encode(entry.name), 0);
    header.set(new TextEncoder().encode(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    header[156] = (entry.type ?? "0").charCodeAt(0);
    if (entry.link) header.set(new TextEncoder().encode(entry.link), 157);
    header.set(new TextEncoder().encode("ustar\0"), 257);
    blocks.push(header);
    if (data.length > 0) {
      const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
      padded.set(data);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((sum, b) => sum + b.length, 0);
  const tar = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    tar.set(b, off);
    off += b.length;
  }
  return new Uint8Array(gzipSync(tar));
}

/**
 * Deploys an app through the Session op, as the CLI does. Rejects with the output of a deploy that failed. `compose` is
 * the text of its Compose file, `files` the text of the others, and `hostname` a short form of `hostnames`.
 */
export async function deployApp(
  host: PluginHost,
  { cardId, caller, input }: { cardId: CardId | null; caller: Caller; input: unknown },
) {
  const { compose, files, env, secretKeys, hostname, ...rest } = input as Record<string, unknown>;
  const route = host.session("compose.deploy_bundle");
  if (route.kind !== "builtIn") throw new Error("compose is built in");
  let out = "";
  const { code, deploy } = await route.open(
    {
      cardId,
      caller,
      // As it comes over the wire, where a missing value has no key.
      input: JSON.parse(
        JSON.stringify({
          file: "compose.yaml",
          hostnames: [hostname],
          recipeKey: "app",
          environment: "prod",
          envNames: Object.keys(env as object),
          ...rest,
        }),
      ) as unknown,
    },
    {
      write: async (bytes) => void (out += new TextDecoder().decode(bytes)),
      stdin: (async function* () {
        yield new TextEncoder().encode(`${JSON.stringify({ env, secretKeys })}\n`);
        yield makeTarGz(
          Object.entries({ ...(files as Record<string, string>), "compose.yaml": compose as string }).map(
            ([name, body]) => ({ name, body }),
          ),
        );
      })(),
      signal: new AbortController().signal,
    },
  );
  if (code !== 0) throw new Error(out);
  return { deploy: deploy as DeployReport, out };
}

/**
 * A test that starts a job-shim starts a new process, which can take seconds on a busy machine: it waits up to
 * `waitMs` for it, within a test timeout of `timeout`.
 */
export const SHIM = { waitMs: 20_000, timeout: 30_000 } as const;

/** For a run that puts nothing into a release. */
export const noPublish = () => Promise.reject(new Error("no release"));
/** A machine without Bun and Node. */
export const noFunctions = { runtime: () => null, zone: () => null };

/**
 * Waits until `check` holds. A slow computer needs seconds for what takes a moment on others, so give `timeoutMs` only
 * where the test is about how long it takes.
 */
export async function until(check: () => boolean, what = "the condition", timeoutMs = 15_000): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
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
