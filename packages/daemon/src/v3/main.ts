// The daemon binary starts here (`node scripts/build.ts`). K-629: the update gate runs before the daemon
// modules load, so a release that crashes while it loads or starts still rolls back. Keep the static imports small:
// every command but `run` and `version` loads its modules when it runs.
import {
  commandFirst,
  commandIndex,
  INTENT_FLAG,
  WAIT_FLAG,
  withDefaults,
  isAppRun,
  isServerUrl,
  serverUrlError,
  readSocketProblem,
} from "kitshn/commands";
import { platform } from "node:os";
import { posix, win32 } from "node:path";
import { parseArgs } from "node:util";
import { exitLog, isServed, updateGate } from "../boot.ts";
import { adopt, holds, stopForGood } from "../kept.ts";
import { type Platform, pathsFor, versionJson } from "../service.ts";
import { defaultPluginSocket } from "./cli-shared.ts";

declare const KITSHN_VERSION: string;
const VERSION = typeof KITSHN_VERSION === "string" ? KITSHN_VERSION : "dev";

/** The commands that read kitshn through an op: `state.read`, `plugins.list`, `diagnostics.read`, `/mcp`. */
const READ_COMMANDS = ["state", "ops", "plugins", "inspect"] as const;
type ReadCommand = (typeof READ_COMMANDS)[number];
const isReadCommand = (name: string): name is ReadCommand =>
  (READ_COMMANDS as readonly string[]).includes(name);

/** The commands that set a machine up (setup-cli.ts). */
export const SETUP_COMMANDS = ["join", "service", "skill", "servers", "ssh"] as const;
export type SetupCommand = (typeof SETUP_COMMANDS)[number];
const isSetupCommand = (name: string): name is SetupCommand =>
  (SETUP_COMMANDS as readonly string[]).includes(name);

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
  /** The plugin socket: `plugins.sock` in `data`, or the `kitshn-plugins` pipe on Windows. */
  readonly pluginSocket: string;
  /** An explicit selector on a read must never result in a direct call. */
  readonly requireDaemon?: boolean;
  /** A flag or KITSHN_PLUGINS_SOCKET selected the socket, so never try another. */
  readonly pluginSocketNamed: boolean;
}

export type Command =
  | { readonly kind: "run"; readonly config: DaemonConfig }
  | { readonly kind: "status" | "mesh"; readonly config: DaemonConfig; readonly json: boolean }
  /**
   * `asMachine`: `--as-machine`, the explicit choice to act as the whole machine. `cardId`: the card of `inspect`;
   * null for the whole kitshn and for the other commands. `argv`: the words after `kitshn`, for the message that
   * names the same command with `--as-machine`.
   */
  | {
      readonly kind: ReadCommand;
      readonly config: DaemonConfig;
      readonly json: boolean;
      readonly asMachine: boolean;
      /** The seconds of `--wait-for-approval`. */
      readonly wait?: string;
      /** Why it asks. Without it a read asks nobody. */
      readonly intent?: string;
      /** The operation of `kitshn ops <name>`. */
      readonly op?: string;
      readonly cardId: string | null;
      readonly argv: readonly string[];
    }
  /**
   * A command of the v3 app CLI, with the machine file that gives it the server and the token, and the plugin socket
   * of the daemon for a user that cannot read the machine file.
   */
  | {
      readonly kind: "app";
      readonly originalArgv?: readonly string[];
      readonly argv: readonly string[];
      readonly machineFile: string;
      readonly pluginSocket: string;
      readonly pluginSocketNamed: boolean;
      /** The data folder of the daemon, for `ssh-agent init` (`daemonData` of the app CLI). */
      readonly data?: string;
    }
  | { readonly kind: "version"; readonly json: boolean }
  /** `command`: the command of `kitshn <command> --help` or `kitshn help <command>`; null for the overview. */
  | { readonly kind: "help"; readonly command: string | null }
  | { readonly kind: "setup"; readonly name: SetupCommand; readonly args: ReadonlyArray<string> }
  /** The job-shim of one Job (job-shim.ts): the daemon starts it, never a person. */
  | { readonly kind: "job-shim"; readonly folder: string }
  /** The TLS of the streams to other machines (tls-helper.ts): the daemon starts it, never a person. */
  | { readonly kind: "tls-helper" }
  /**
   * `kitshn ssh-shim`: the `kitshn-ssh` of the app CLI in this binary, for `GIT_SSH_COMMAND`, `rsync -e` and the
   * ProxyCommand of `kitshn ssh`.
   */
  | {
      readonly kind: "ssh-shim";
      readonly argv: readonly string[];
      readonly machineFile: string;
      readonly pluginSocket: string;
      readonly pluginSocketNamed: boolean;
      /** The data folder of the daemon, for `ssh-agent init` (`daemonData` of the app CLI). */
      readonly data?: string;
    }
  /** `command`: the command whose synopsis follows the error; null for none. */
  | { readonly kind: "usage"; readonly error: string; readonly command: string | null };

const isPlatform = (os: string): os is Platform => os === "linux" || os === "darwin" || os === "win32";

/** The plugin socket of the daemon: `KITSHN_PLUGINS_SOCKET` when it is not empty, else `defaultPluginSocket`. */
const pluginSocketOf = (os: Platform, env: Record<string, string | undefined>, data: string) =>
  env["KITSHN_PLUGINS_SOCKET"] || defaultPluginSocket(os, data);
/** `--help` or `-h` among the words before `--`: after it, they belong to a remote command. */
const isHelp = (args: readonly string[]) => {
  const split = args.indexOf("--");
  const own = split < 0 ? args : args.slice(0, split);
  return own.includes("--help") || own.includes("-h");
};
const AS_MACHINE = "--as-machine";
/** The command of this start from its arguments and environment. The defaults are the paths of kitshn 2. */
export function parseCommand(
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
  os: string,
  home?: string,
): Command {
  const words = commandFirst(withDefaults(argv));
  const [name, ...rest] = words;
  if (name === "--version" || name === "-v" || name === "version") {
    if (name === "version" && isHelp(rest)) return { kind: "help", command: "version" };
    const json = rest.length === 1 && rest[0] === "--json" && name === "version";
    if (rest.length > 0 && !json)
      return { kind: "usage", error: `unexpected argument ${rest.join(" ")}`, command: "version" };
    return { kind: "version", json };
  }
  if (name?.startsWith("-") && isHelp(words)) {
    const args = words.filter((word) => word !== "--help" && word !== "-h");
    const index = commandIndex(args);
    return { kind: "help", command: index === undefined ? null : args[index]! };
  }
  if (name === AS_MACHINE && rest.length > 0)
    return { kind: "usage", command: null, error: "Name a command after --as-machine." };
  if (name === undefined || name === AS_MACHINE || name === "--help" || name === "-h")
    return { kind: "help", command: null };
  if (name === "help" && rest.filter((word) => !word.startsWith("-")).length > 1)
    return { kind: "usage", command: "help", error: "help takes one command." };
  if (name === "help") {
    if (
      rest.some((word) => word.startsWith("-") && !["--help", "-h", AS_MACHINE].includes(word)) ||
      rest.filter((word) => word === AS_MACHINE).length > 1
    )
      return { kind: "usage", command: "help", error: "Use kitshn help [command]." };
    // `kitshn help --help` is the help of help; `kitshn help --as-machine run` the help of run.
    const target = rest.find((word) => !word.startsWith("-"));
    return { kind: "help", command: target ?? (isHelp(rest) ? "help" : null) };
  }
  if (name === "tls-helper" && rest.length === 0) return { kind: "tls-helper" };
  if (name === "job-shim")
    return rest.length === 1 && rest[0] !== ""
      ? { kind: "job-shim", folder: rest[0]! }
      : { kind: "usage", error: "job-shim takes one folder", command: null };
  const setup = (isSetupCommand(name) && name !== "ssh") || (name === "ssh" && rest[0] === "install");
  if (setup && isHelp(rest)) return { kind: "help", command: name };
  if (name === "ssh" && rest[0] === "install") return { kind: "setup", name: "ssh", args: rest.slice(1) };
  if (name !== "ssh" && isSetupCommand(name)) return { kind: "setup", name, args: rest };
  // Every other name goes to the app CLI, which owns its list (`COMMANDS` of `kitshn/v3`, checked in
  // machine-cli.ts): that module is too large for the start of the daemon (K-629).
  const daemonCommand =
    name === "run" ? !isAppRun(rest) : name === "status" || name === "mesh" || isReadCommand(name);
  if (!daemonCommand) {
    // The app CLI answers `--help` of its own commands itself, before it asks for an identity (machine-cli.ts).
    if (!isPlatform(os))
      return { kind: "usage", error: `kitshn has no machine paths for ${os}`, command: null };
    const paths = home === undefined ? pathsFor(os, env) : pathsFor(os, env, home);
    const files = {
      machineFile: paths.config,
      pluginSocket: pluginSocketOf(os, env, paths.data),
      pluginSocketNamed: Boolean(env["KITSHN_PLUGINS_SOCKET"]),
      data: paths.data,
    };
    return name === "ssh-shim"
      ? { kind: "ssh-shim", argv: rest, ...files }
      : { kind: "app", argv: words, ...(words === argv ? {} : { originalArgv: argv }), ...files };
  }
  if (isHelp(rest)) return { kind: "help", command: name };
  const usage = (error: string): Command => ({ kind: "usage", error, command: name });
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      tokens: true,
      allowPositionals: true,
      options: {
        data: { type: "string" },
        config: { type: "string" },
        server: { type: "string" },
        socket: { type: "string" },
        json: { type: "boolean" },
        "as-machine": { type: "boolean" },
        [WAIT_FLAG]: { type: "string" },
        [INTENT_FLAG]: { type: "string" },
      },
    });
  } catch {
    return usage("Invalid flag or missing value.");
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind === "option-terminator") return usage(`${name} takes no command after --.`);
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) return usage(`Pass --${token.name} only once.`);
    seen.add(token.name);
    if (token.value === "") return usage(`--${token.name} needs a value.`);
  }
  if ((name === "status" || name === "mesh") && seen.has("server"))
    return usage(`${name} takes no --server.`);
  if (name === "mesh" && seen.has("config"))
    return usage("mesh takes no --config. Use --socket to select the daemon.");
  for (const flag of [WAIT_FLAG, INTENT_FLAG])
    if (seen.has(flag) && (!isReadCommand(name) || name === "ops"))
      return usage(`${name} takes no --${flag}.`);
  const positionals = name === "inspect" || name === "ops" ? parsed.positionals.slice(1) : parsed.positionals;
  if (positionals.length > 0) return usage(`${name} takes no extra arguments.`);
  const { values } = parsed;
  if (name === "run" && values.json !== undefined) return usage("run takes no --json");
  if ((name === "run" || name === "status" || name === "mesh") && values["as-machine"] !== undefined)
    return usage(`${name} takes no --as-machine`);
  if (!isPlatform(os)) return usage(`kitshn has no daemon for ${os}`);

  const readData = name !== "run" && values.data !== undefined;
  if (name !== "run") {
    const problem = readSocketProblem(seen);
    if (problem) return usage(problem);
    if (readData && os === "win32") return usage("Use --socket to select a daemon on Windows.");
  }
  const server = values.server ?? (env["KITSHN_SERVER"] || null);
  if (server !== null && !isServerUrl(server))
    return usage(serverUrlError(values.server === undefined ? "KITSHN_SERVER" : "--server"));
  const paths = home === undefined ? pathsFor(os, env) : pathsFor(os, env, home);
  const path = os === "win32" ? win32 : posix;
  const machineFile = values.config ?? paths.config;
  const data = values.data ?? paths.data;
  const config: DaemonConfig = {
    os,
    data,
    machineFile,
    keyFile: path.join(path.dirname(machineFile), "machine.key"),
    server,
    // `KITSHN_LOCAL_SOCKET` names the kitshn 2 socket (`kitshn.sock`), never the plugin socket.
    pluginSocket: values.socket ?? (readData ? defaultPluginSocket(os, data) : pluginSocketOf(os, env, data)),
    pluginSocketNamed: readData || values.socket !== undefined || Boolean(env["KITSHN_PLUGINS_SOCKET"]),
    ...(isReadCommand(name) && (readData || values.socket !== undefined) ? { requireDaemon: true } : {}),
  };
  if (name === "run") return { kind: "run", config };
  if (name === "status" || name === "mesh") return { kind: name, config, json: values.json ?? false };
  // Only a read command is left here; the check tells the compiler so.
  if (!isReadCommand(name)) return usage(`kitshn does not know ${name}`);
  return {
    kind: name,
    config,
    json: values.json ?? false,
    asMachine: values["as-machine"] ?? false,
    ...(values[WAIT_FLAG] === undefined ? {} : { wait: values[WAIT_FLAG] }),
    ...(values[INTENT_FLAG] === undefined ? {} : { intent: values[INTENT_FLAG] }),
    cardId: name === "inspect" ? (parsed.positionals[0] ?? null) : null,
    ...(name === "ops" && parsed.positionals[0] !== undefined ? { op: parsed.positionals[0] } : {}),
    argv: words.filter((word) => word !== AS_MACHINE),
  };
}

export interface Runtime {
  /** K-629: false when the previous daemon comes back, so this start ends. */
  readonly gate: (config: DaemonConfig) => Promise<boolean>;
  /** Starts the daemon and returns its stop function. */
  readonly start: (config: DaemonConfig) => Promise<() => void | Promise<void>>;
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
    runtime.onSignal(signal, async () => {
      if (stopping) return;
      stopping = true;
      stopForGood();
      runtime.log(`${signal}: the daemon stops`);
      try {
        await stop();
      } catch {
        runtime.log("The daemon could not finish shutdown.");
        runtime.exit(1);
        return;
      }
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
      // K-629: the start check of an update reads the plain line. K-1714: tools tell kitshn 3 by the JSON. The
      // protocol module loads `effect`, so only the JSON loads it.
      console.log(
        command.json ? versionJson(VERSION, (await import("./protocol.ts")).V3_PROTOCOL, 3) : VERSION,
      );
      return;
    case "help": {
      // The help module imports only the command registry, so help answers fast and with no login.
      const help = await import("kitshn/help");
      const color = help.wantsColor(process.stdout, process.env);
      if (command.command === null) return console.log(help.overview("daemon", color));
      const text = help.commandHelp(command.command, "daemon", color);
      if (text !== null) return console.log(text);
      console.error(`kitshn: ${help.unknownCommand(command.command, "daemon")}`);
      process.exit(2);
      return;
    }
    case "status":
    case "mesh":
    case "state":
    case "ops":
    case "plugins":
    case "inspect":
    case "app":
    case "ssh-shim": {
      const cli = await import("./machine-cli.ts");
      process.exit(await cli.runMachineCommand(command, cli.processIo(VERSION)));
      return;
    }
    case "setup": {
      const { validateCommand } = await import("kitshn/grammar");
      const problem = validateCommand(process.argv.slice(2), "daemon");
      if (problem !== null) {
        console.error(`kitshn: ${problem} Run kitshn ${command.name} --help.`);
        process.exit(2);
      }
      // It loads only here, so `kitshn run` keeps its small start (K-629).
      await (await import("./setup-cli.ts")).runSetupCommand(command.name, command.args);
      return;
    }
    case "job-shim":
      await (await import("./job-shim.ts")).runJobShim(command.folder);
      process.exit(0);
      return;
    case "tls-helper":
      return (await import("./tls-helper.ts")).runTlsHelper();
    case "usage": {
      // C6 of the UX audit: bad arguments exit 2, with the synopsis of the command as the next step.
      const { usageHint } = await import("kitshn/help");
      console.error(
        `kitshn: ${command.error}${command.command === null ? "" : `\n${usageHint(command.command, "daemon")}`}`,
      );
      process.exit(2);
      return;
    }
    case "run": {
      const { config } = command;
      adopt();
      // A socket that this daemon kept over its update answers too.
      if (!holds({ path: config.pluginSocket }) && (await isServed(config.pluginSocket))) {
        const { usageHint } = await import("kitshn/help");
        console.error(
          `kitshn: the kitshn service already runs on this machine. To restart it, run: kitshn service restart\n${usageHint("run", "daemon")}`,
        );
        process.exit(1);
        return;
      }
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

// No top-level await: a module that the entry loads would wait for the entry, which waits for it (self.ts).
if (import.meta.main)
  main().catch((error: unknown) => {
    console.error(`kitshn: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
