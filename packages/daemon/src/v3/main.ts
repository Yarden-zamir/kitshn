// The daemon v3 binary starts here (`node scripts/build.ts --v3`). K-629: the update gate runs before the daemon
// modules load, so a release that crashes while it loads or starts still rolls back. Keep the static imports small.
import { platform } from "node:os";
import { posix, win32 } from "node:path";
import { parseArgs } from "node:util";
import { exitLog, updateGate } from "../boot.ts";
import { type Platform, pathsFor } from "../service.ts";

declare const KITSHN_VERSION: string;
const VERSION = typeof KITSHN_VERSION === "string" ? KITSHN_VERSION : "dev";

export const USAGE = `usage: kitshn run [--data <folder>] [--config <machine.json>] [--server <url>] [--socket <path>]
       kitshn version
Environment: KITSHN_SERVER and KITSHN_LOCAL_SOCKET stand for --server and --socket; the flags win.`;

export interface DaemonConfig {
  readonly os: Platform;
  /** The private data folder of the daemon: markers, backups, the link socket. */
  readonly data: string;
  /** K-602: the machine secrets from the join. */
  readonly machineFile: string;
  /** K-1702: the private half of the machine key, next to `machineFile`. */
  readonly keyFile: string;
  /** The kitshn server, in place of the one in `machineFile`; null keeps that one. */
  readonly server: string | null;
  /** The plugin socket; null keeps the default of `startDaemon`. */
  readonly pluginSocket: string | null;
}

export type Command =
  | { readonly kind: "run"; readonly config: DaemonConfig }
  | { readonly kind: "version" }
  | { readonly kind: "usage"; readonly error: string };

const isPlatform = (os: string): os is Platform => os === "linux" || os === "darwin" || os === "win32";

/** The command of this start from its arguments and environment. The defaults are the paths of kitshn 2. */
export function parseCommand(
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
  os: string,
  home?: string,
): Command {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        data: { type: "string" },
        config: { type: "string" },
        server: { type: "string" },
        socket: { type: "string" },
      },
    });
  } catch (error) {
    return { kind: "usage", error: error instanceof Error ? error.message : String(error) };
  }
  const [name, ...rest] = parsed.positionals;
  if (rest.length > 0) return { kind: "usage", error: `unexpected argument ${rest.join(" ")}` };
  if (name === "version") return { kind: "version" };
  if (name !== "run") return { kind: "usage", error: name ? `unknown command ${name}` : "name a command" };
  if (!isPlatform(os)) return { kind: "usage", error: `kitshn has no daemon for ${os}` };

  const { values } = parsed;
  const server = values.server ?? env["KITSHN_SERVER"] ?? null;
  if (server !== null) {
    const protocol = URL.canParse(server) ? new URL(server).protocol : null;
    if (protocol !== "https:" && protocol !== "http:")
      return { kind: "usage", error: `the server ${server} is no http or https address` };
  }
  const paths = home === undefined ? pathsFor(os, env) : pathsFor(os, env, home);
  const path = os === "win32" ? win32 : posix;
  const machineFile = values.config ?? paths.config;
  return {
    kind: "run",
    config: {
      os,
      data: values.data ?? paths.data,
      machineFile,
      keyFile: path.join(path.dirname(machineFile), "machine.key"),
      server,
      pluginSocket: values.socket ?? env["KITSHN_LOCAL_SOCKET"] ?? null,
    },
  };
}

export interface Runtime {
  /** K-629: false when the previous daemon comes back, so this start ends. */
  readonly gate: (config: DaemonConfig) => Promise<boolean>;
  /** Starts the daemon and returns its stop function. */
  readonly start: (config: DaemonConfig) => Promise<() => void>;
  readonly onSignal: (signal: NodeJS.Signals, handler: () => void) => void;
  readonly exit: (code: number) => void;
  readonly log: (text: string) => void;
}

/** Runs the start gate, then the daemon, until SIGINT or SIGTERM. */
export async function runDaemon(config: DaemonConfig, runtime: Runtime): Promise<void> {
  if (!(await runtime.gate(config))) return;
  const stop = await runtime.start(config);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    runtime.onSignal(signal, () => {
      if (stopping) return;
      stopping = true;
      runtime.log(`${signal}: the daemon stops`);
      stop();
      runtime.exit(0);
    });
}

/** One JSON line per entry, so the service manager's log reads by field. */
const log = (text: string) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), version: VERSION, msg: text }));

async function main() {
  const command = parseCommand(process.argv.slice(2), process.env, platform());
  switch (command.kind) {
    case "version":
      // K-629: the start check of an update reads this line.
      console.log(VERSION);
      return;
    case "usage":
      // C6 of the UX audit: bad arguments exit 2, with the next step.
      console.error(`kitshn: ${command.error}\n${USAGE}`);
      process.exit(2);
      return;
    case "run": {
      const { config } = command;
      exitLog(config.os, config.data, VERSION, log);
      log(`kitshn ${VERSION} starts (${process.execPath})`);
      try {
        await runDaemon(config, {
          gate: () => updateGate(config.os, config.data, VERSION, log),
          start: async () => (await import("./daemon.ts")).startMachine(config, VERSION, log),
          onSignal: (signal, handler) => process.on(signal, handler),
          exit: (code) => process.exit(code),
          log,
        });
      } catch (error) {
        // K-629: the exit log keeps this line as the reason of the exit.
        console.error(`kitshn: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      }
    }
  }
}

if (import.meta.main) await main();
