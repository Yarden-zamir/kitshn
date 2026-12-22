// The processes of event handlers: a `command` handler and an offline trigger run their command line through the
// shell, and a `recipe` handler runs the callback with the machine's Bun or Node. A fence or cancellation kills the
// whole process group. Their output is never read or logged, as it
// may hold the secrets of the subscription.
import { SECRET_KEY_PATTERN } from "@kitshn/core";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import type { DeliveryHandler } from "./deliveries.ts";
import type { Argv } from "./run.ts";

export interface Spawned {
  /** The exit code, or null when a signal ended it. */
  readonly exited: Promise<number | null>;
  /** Ends the process and its group at once. */
  kill(): void;
}

export interface SpawnOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** Messages of a Bun or Node child (`process.send`); missing: no IPC channel. */
  readonly ipc?: (message: unknown) => void;
}

export type Spawn = (argv: Argv, options: SpawnOptions) => Spawned & { send?(message: unknown): void };

/**
 * Kills a process group. Known limit: Windows has no process groups, so `taskkill /T /F` ends the tree from the
 * process, and a child whose parent already ended is missed (as for Jobs, job-shim.ts).
 */
export function killGroup(pid: number) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is gone.
  }
}

export const spawnGroup: Spawn = (argv, options) => {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: { ...options.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: process.platform !== "win32",
    windowsHide: true,
    // `cmd.exe /s /c "<line>"` takes the line as written; Bun's quoting of each argument would break its quotes.
    windowsVerbatimArguments: process.platform === "win32" && argv[0] === "cmd.exe",
    ...(options.ipc === undefined
      ? {}
      : { ipc: (message: unknown) => options.ipc?.(message), serialization: "json" as const }),
  });
  return {
    exited: child.exited.then(() => child.exitCode),
    kill: () => killGroup(child.pid),
    send: (message: unknown) => {
      try {
        child.send(message);
      } catch {
        // The child ended or closed its channel; its exit settles the run.
      }
    },
  };
};

/** The argv that runs one command line through the shell of this platform. */
export const shellArgv = (run: string, platform: NodeJS.Platform = process.platform): Argv =>
  platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", `"${run}"`] : ["sh", "-c", run];

/**
 * The variables of one handler run: the secrets of its subscription, then the event (`KITSHN_EVENT_JSON`, the
 * delivery, the attempt, the checkpoint as JSON and the path of its file, each empty when none). A secret never replaces a `KITSHN_*` variable.
 * A key that is no variable name fails, which a vault card never holds (`SECRET_KEY_PATTERN`).
 */
export function eventVars(
  secrets: Readonly<Record<string, string>>,
  run: {
    readonly event: unknown;
    readonly deliveryId: string;
    readonly attempt: number;
    readonly checkpoint: unknown;
    readonly file?: string | null;
  },
): Record<string, string> {
  for (const key of Object.keys(secrets))
    if (!SECRET_KEY_PATTERN.test(key))
      throw new Error(`kitshn sent a secret whose key ${key} is no variable name`);
  return {
    ...secrets,
    KITSHN_EVENT_JSON: JSON.stringify(run.event),
    KITSHN_DELIVERY_ID: run.deliveryId,
    KITSHN_ATTEMPT: String(run.attempt),
    KITSHN_CHECKPOINT:
      run.checkpoint === null || run.checkpoint === undefined ? "" : JSON.stringify(run.checkpoint),
    // A visitor named the file. The command gets the path only as this variable, never as text inside the command.
    KITSHN_FILE: run.file ?? "",
  };
}

/** The environment of the daemon itself, with no unset entry. */
export function daemonEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  return env;
}

/**
 * Runs one command line to its end in the home folder, with the daemon's environment and `vars`. An abort kills its
 * process group. Resolves with the exit code (null for a signal or a kill); throws when it cannot start.
 */
export async function runCommandLine(
  run: string,
  vars: Readonly<Record<string, string>>,
  signal: AbortSignal,
  spawn: Spawn = spawnGroup,
): Promise<number | null> {
  if (signal.aborted) return null;
  const child = spawn(shellArgv(run), { env: { ...daemonEnv(), ...vars }, cwd: homedir() });
  const kill = () => child.kill();
  signal.addEventListener("abort", kill, { once: true });
  try {
    return await child.exited;
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

/** The `command` handler of a delivery: exit 0 acks, any other end retries. Only the exit reaches the log. */
export function commandHandler(log: (text: string) => void, spawn: Spawn = spawnGroup): DeliveryHandler {
  return async ({ lease, credentials, file, signal }) => {
    if (lease.handler.kind !== "command")
      throw new Error(`the command runner got a ${lease.handler.kind} handler`);
    const vars = eventVars(credentials.secrets, {
      event: lease.event,
      deliveryId: lease.deliveryId,
      attempt: lease.attempt,
      checkpoint: lease.checkpoint,
      file,
    });
    const code = await runCommandLine(lease.handler.run, vars, signal, spawn);
    log(`delivery ${lease.deliveryId} (attempt ${lease.attempt}): exit ${code ?? "by a signal"}`);
    return code === 0 ? { _tag: "ack" } : { _tag: "retry" };
  };
}
