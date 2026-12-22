// The machine commands of the daemon v3 binary: `status`, `state`, `ops`, `plugins`, `inspect`, and the v3 app CLI
// (`op`, `logs`, `deploy`, `check`, `share`, `try`). None of them uses the kitshn 2 socket. `status` asks the plugin socket of the running
// daemon. The commands that call kitshn need one identity (`machineEnv`): `KITSHN_ATTEST`, a token of their own,
// or `--as-machine` for the whole machine, so a local process never acts as the machine by default. `main.ts` loads this file only for
// these commands, and `status` loads no `effect` and no app CLI, so it answers fast. A user that cannot read
// machine.json, such as an agent user in the group of the plugin socket, sends its calls through the daemon instead
// (`forward` of socket.ts), with its attestation, and opens Sessions through the link proxy (`linkSocket`).
import { planMessage, planReset } from "@kitshn/core/usage";
import type { CliIo, Credentials, Fetch } from "kitshn/v3";
import { attestOf, type AttestSource } from "kitshn/attest-source";
import { CliError, UsageError, errorText } from "kitshn/cli-error";
import { expiredLoginMessage, shellLine, wantsColor } from "kitshn/help";
import { processInput } from "kitshn/process-io";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import type { Schema } from "effect";
import type { Platform } from "../service.ts";
import { defaultPluginSocket } from "./cli-shared.ts";
import type { Command, DaemonConfig } from "./main.ts";
import { selfCommand } from "./self.ts";
import type { LocalStatus } from "./protocol.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The join secrets of machine.json that the commands use (K-602). */
export interface MachineFile {
  readonly server: string;
  readonly machineId: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** machine.json of a joined machine, or why this user has none: the file is missing, or another user owns it. */
export type MachineRead =
  { readonly ok: true; readonly machine: MachineFile } | { readonly ok: false; readonly problem: string };

/** The secrets in `file`. A broken file throws. */
export function readMachine(file: string): MachineRead {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch (error) {
    const code = isRecord(error) ? error["code"] : undefined;
    if (code === "ENOENT" || code === "ENOTDIR")
      return { ok: false, problem: `this machine has not joined yet (${file} is missing)` };
    if (code === "EACCES" || code === "EPERM") return { ok: false, problem: `this user cannot read ${file}` };
    throw new CliError(`${file} cannot be read: ${errorText(error)}`);
  }
  const secrets: unknown = JSON.parse(content);
  const text = (name: keyof MachineFile) => {
    const value = typeof secrets === "object" && secrets !== null ? Reflect.get(secrets, name) : undefined;
    if (typeof value !== "string" || value === "")
      throw new CliError(`${file} has no ${name}. Join the machine again.`);
    return value;
  };
  const server = text("server");
  if (!URL.canParse(server)) throw new CliError(`${file} has the server ${server}, which is no address.`);
  const machine = {
    server,
    machineId: text("machineId"),
    clientId: text("clientId"),
    clientSecret: text("clientSecret"),
  };
  return { ok: true, machine };
}

type Env = Readonly<Record<string, string | undefined>>;

/** A credential of the caller's own: a service token, or the OIDC token of a GitHub Actions run. */
const hasOwnCredential = (env: Env) =>
  Boolean(env["KITSHN_TOKEN"]) ||
  Boolean(env["CF_ACCESS_CLIENT_ID"] && env["CF_ACCESS_CLIENT_SECRET"]) ||
  Boolean(env["ACTIONS_ID_TOKEN_REQUEST_URL"] && env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]);

/** The flag that says, on each call, to act as the whole machine. */
export const AS_MACHINE = "--as-machine";

/** Why a command with no identity of its own may act as the whole machine; null: it may not. */
export type ActsAsMachine = typeof AS_MACHINE | null;

/**
 * The environment of a command that calls kitshn on a joined machine, and `actedAs`: the reason when it acts as the
 * whole machine, else null, and the attestation (`attest`). `KITSHN_SERVER` comes from machine.json when it is not set.
 * The identity is, in this order:
 * 1. `KITSHN_ATTEST` or `KITSHN_ATTEST_FILE` (`attestOf`): the attested subject. The machine token goes with it only
 *    so Access lets the call in.
 * 2. A credential of the caller's own (`KITSHN_TOKEN`, the Access variables, GitHub Actions OIDC).
 * 3. `--as-machine` (`acts`): the whole machine, with a notice on stderr.
 * 4. With `login`, the `kitshn login` of a person: the caller checked that one lives (`routeOf`), and the app CLI
 *    reads its tokens itself (`systemStore` of `kitshn/v3`).
 * Else the command fails, so no local process acts as the machine by default. The machine token goes only to the
 * server of machine.json, never to another `--server`.
 */
export function machineEnv(
  server: string | null,
  env: Env,
  machine: MachineFile,
  acts: ActsAsMachine,
  notice: (line: string) => void,
  login = false,
): { readonly env: Env; readonly actedAs: ActsAsMachine; readonly attest: AttestSource | null } {
  const target = server ?? (env["KITSHN_SERVER"] || machine.server);
  const own = URL.canParse(target) && new URL(target).origin === new URL(machine.server).origin;
  const withServer = { ...env, KITSHN_SERVER: env["KITSHN_SERVER"] || machine.server };
  const machineToken = (reason: string) => {
    if (!own)
      throw new CliError(`${reason} sends the machine token only to ${machine.server}, not to ${target}.`);
    return { ...withServer, KITSHN_TOKEN: `${machine.clientId}:${machine.clientSecret}` };
  };
  const attest = attestOf(env);
  if (attest !== null) return { env: machineToken("KITSHN_ATTEST"), actedAs: null, attest };
  if (hasOwnCredential(env)) return { env: withServer, actedAs: null, attest };
  if (acts !== null) {
    const machineEnv = machineToken(acts);
    notice(`kitshn: acting as machine ${machine.machineId} (${acts})`);
    return { env: machineEnv, actedAs: acts, attest };
  }
  if (login) return { env: withServer, actedAs: null, attest };
  throw new CliError(
    `no identity for ${machine.server}. Pass ${AS_MACHINE} to act as this machine, or set KITSHN_TOKEN, KITSHN_ATTEST or KITSHN_ATTEST_FILE.`,
  );
}

/**
 * The words of a command with the value of each `--env K=V` of kitshn itself as `<value>`, so a secret passed that way
 * never lands in a terminal log or CI output. The words after `--` belong to the remote command and stay.
 */
export function maskEnv(words: readonly string[]): string[] {
  const split = words.indexOf("--");
  const own = split < 0 ? words : words.slice(0, split);
  const masked = own.map((word, index) => {
    const pair = word.startsWith("--env=")
      ? word.slice("--env=".length)
      : own[index - 1] === "--env"
        ? word
        : null;
    if (pair === null) return word;
    const equals = pair.indexOf("=");
    const hidden = equals < 0 ? pair : `${pair.slice(0, equals)}=<value>`;
    return word.startsWith("--env=") ? `--env=${hidden}` : hidden;
  });
  return split < 0 ? masked : [...masked, ...words.slice(split)];
}

/** Whether a `kitshn login` of a person to a server lives, ended, or never happened. */
export type LoginState = "live" | "ended" | "none";

/**
 * The message of a command that has no identity: how to sign in, and, on a joined machine, the exact command again with
 * `--as-machine` (`rerun`: the words after `kitshn`). The variables for scripts come last, so a person sees the two
 * commands first.
 */
export function signInMessage(
  target: string,
  state: Exclude<LoginState, "live">,
  rerun: readonly string[] | null,
  server: string | null = null,
): string {
  if (state === "ended") return expiredLoginMessage(target);
  const login = server === null ? ["login"] : ["login", "--server", server];
  return [
    `not signed in to ${target}.`,
    "",
    "Sign in as yourself:",
    `  kitshn ${shellLine(login)}`,
    ...(rerun === null
      ? []
      : [
          "",
          "Or run this command as this machine:",
          `  kitshn ${shellLine([AS_MACHINE, ...maskEnv(rerun)])}`,
        ]),
    "",
    "(Scripts and CI: set KITSHN_TOKEN, KITSHN_ATTEST or KITSHN_ATTEST_FILE instead.)",
  ].join("\n");
}

export interface MachineIo extends CliIo {
  /** The version of this binary. */
  readonly version: string;
  /** How long `status` waits for the daemon. */
  readonly statusTimeoutMs?: number;
  /** Whether a socket path exists, for `daemonSocketOf`; `existsSync` when it is not set. */
  readonly exists?: (path: string) => boolean;
}

/** The local signals that a remote command gets (`onSignal` of `CliIo`). */
const LOCAL_SIGNALS = ["INT", "TERM", "HUP"] as const;

/** Resolves when `bytes` left the process, so a Session gives their credit back only then. */
const writeTo = (stream: NodeJS.WriteStream) => (bytes: Uint8Array) =>
  new Promise<void>((done, failed) => stream.write(bytes, (error) => (error ? failed(error) : done())));

/** The io of this binary, as `processIo` of the app CLI makes it; `kitshn ssh-shim` is its `kitshn-ssh`. */
export const processIo = (version: string): MachineIo => ({
  version,
  env: process.env,
  color: wantsColor(process.stdout, process.env),
  stdoutTTY: process.stdout.isTTY === true,
  stdinTTY: process.stdin.isTTY === true,
  scope: "daemon",
  cwd: process.cwd(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  write: writeTo(process.stdout),
  writeErr: writeTo(process.stderr),
  stdin: () => text(processInput()),
  input: processInput,
  onSignal: (handler) => {
    const listeners = LOCAL_SIGNALS.map((name) => [`SIG${name}`, () => handler(name)] as const);
    for (const [signal, listener] of listeners) process.on(signal, listener);
    return () => {
      for (const [signal, listener] of listeners) process.off(signal, listener);
    };
  },
  sshCommand: [...selfCommand(), "ssh-shim"],
});

function isLocalStatus(value: unknown): value is LocalStatus {
  return (
    isRecord(value) &&
    typeof value["version"] === "string" &&
    typeof value["connected"] === "boolean" &&
    typeof value["machineId"] === "string" &&
    typeof value["server"] === "string" &&
    Array.isArray(value["plugins"]) &&
    typeof value["grantsCount"] === "number"
  );
}

/**
 * The status of the daemon on the plugin socket, or null when no daemon answers within `timeoutMs`. A daemon that
 * answers with something else throws.
 */
export function askStatus(socket: string, timeoutMs: number): Promise<LocalStatus | null> {
  return new Promise((resolve, reject) => {
    const client = connect(socket);
    let buffer = "";
    const done = (value: LocalStatus | null, error?: Error) => {
      clearTimeout(timer);
      client.destroy();
      if (error === undefined) resolve(value);
      else reject(error);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    client.setEncoding("utf8");
    client.on("connect", () => client.write(`${JSON.stringify({ type: "status", id: "status" })}\n`));
    // A missing socket or a refused connection: no daemon runs.
    client.on("error", () => done(null));
    client.on("close", () => done(null));
    client.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let reply: unknown;
      try {
        reply = JSON.parse(buffer.slice(0, newline));
      } catch {
        return done(null, new CliError(`the daemon on ${socket} answered with no JSON.`));
      }
      if (isRecord(reply) && reply["ok"] === true && isLocalStatus(reply["data"])) return done(reply["data"]);
      const error = isRecord(reply) && typeof reply["error"] === "string" ? `: ${reply["error"]}` : "";
      done(null, new CliError(`the daemon on ${socket} answered no status${error}. Update it.`));
    });
  });
}

/** K-1702: the fingerprint of `machine.key`, or null when it is missing. */
async function keyFingerprint(keyFile: string): Promise<string | null> {
  if (!existsSync(keyFile)) return null;
  const { fingerprintOf, parsePrivateKey } = await import("@kitshn/core/machine");
  const key = parsePrivateKey(JSON.parse(readFileSync(keyFile, "utf8")));
  if (key === null)
    throw new CliError(
      `${keyFile} holds no Ed25519 key. Use Reset key on the map, then kitshn rekey <code>.`,
    );
  return fingerprintOf(key.x);
}

/** How long the CLI waits for the status of the daemon, which pings kitshn first (`STATUS_PING_MS` of daemon.ts). */
const STATUS_TIMEOUT_MS = 4000;

/** How long ago a time was, in words. */
function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 120) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** The `kitshn` line of `status`: the live check of the link, as the daemon measured it for this call. */
export function linkLine(daemon: LocalStatus, now: number): string {
  const link = daemon.link;
  const heard =
    link?.lastHeardAt == null ? "kitshn never answered" : `last answer ${ago(link.lastHeardAt, now)}`;
  if (!daemon.connected) return `not connected (${heard})`;
  return link?.pingMs == null ? "connected" : `connected (ping ${link.pingMs} ms)`;
}

/** `kitshn status`: exits 1 when no daemon answers, after it prints what it knows. */
async function status(config: DaemonConfig, json: boolean, io: MachineIo): Promise<number> {
  const read = readMachine(config.machineFile);
  if (!read.ok) throw new CliError(`${read.problem}.`);
  const { machine } = read;
  // The split-user setup: the daemon of another OS user listens on GROUP_PLUGIN_SOCKET.
  const socket = daemonSocketOf(config, io.exists);
  const daemon = await askStatus(socket, io.statusTimeoutMs ?? STATUS_TIMEOUT_MS);
  if (daemon !== null && daemon.machineId !== machine.machineId)
    throw new CliError(
      "The daemon and machine.json identify different machines. Use --config with the selected daemon's machine.json.",
    );
  const fingerprint = await keyFingerprint(config.keyFile);
  const pending = existsSync(`${config.keyFile}.rekey`);
  if (json) {
    io.out(
      JSON.stringify({
        version: io.version,
        machineId: machine.machineId,
        server: daemon?.server ?? machine.server,
        fingerprint,
        pendingKey: pending,
        daemon,
      }),
    );
    return daemon === null ? 1 : 0;
  }
  const key = fingerprint ?? "none (kitshn rekey <code>)";
  io.out(
    [
      `version  ${io.version}${daemon === null || daemon.version === io.version ? "" : ` (the daemon runs ${daemon.version})`}`,
      `machine  ${machine.machineId}`,
      `server   ${daemon?.server ?? machine.server}`,
      `key      ${key}${pending ? " (a key from a code waits in machine.key.rekey until kitshn names it)" : ""}`,
      `daemon   ${daemon === null ? `not running (no answer on ${socket})` : `protocol ${daemon.protocol}`}`,
      ...(daemon === null
        ? []
        : [
            `kitshn   ${linkLine(daemon, Date.now())}`,
            ...(daemon.sessionProblem === undefined
              ? []
              : [
                  `sessions ${daemon.sessionProblem ?? "route not checked from this client"}`,
                  `ssh      ${daemon.sshProblem ?? "ready"}`,
                ]),
            `plugins  ${daemon.plugins.map((plugin) => `${plugin.plugin} ${plugin.version}${plugin.external ? " (external)" : ""}`).join(", ")}`,
            `cards    ${daemon.grantsCount}`,
            ...(daemon.mesh === undefined ? [] : [`mesh     ${meshLine(daemon.mesh)}`]),
            ...statusContainmentLines(daemon),
          ]),
    ].join("\n"),
  );
  return daemon === null ? 1 : 0;
}

/** The `mesh` line of `status`. */
export function meshLine(mesh: NonNullable<LocalStatus["mesh"]>): string {
  if (mesh.port === null) return "off (KITSHN_MESH_PORT=off, or turned off on the map)";
  const count = mesh.routes.length;
  return `http://<card>.kitshn.localhost:${mesh.port} (${count} ${count === 1 ? "card" : "cards"}; kitshn mesh lists them)`;
}

/** Lightweight zero-effect containment lines for `kitshn status` and `kitshn mesh` (matches remote.ts). */
function statusContainmentLines(daemon: Pick<LocalStatus, "protocol" | "mesh" | "composeGuard">): string[] {
  const [major = 0, minor = 0] = daemon.protocol.split(".").map(Number);
  if (!(major > 4 || (major === 4 && minor >= 6)))
    return [
      `compose  unguarded: daemon protocol ${daemon.protocol} runs any Compose file that a deploy sends. Update the daemon.`,
    ];
  const lines: string[] = [];
  const mode = daemon.mesh?.mode;
  if (mode !== undefined)
    lines.push(
      `mesh map ${mode === "off" ? "off (turned off on the map or by KITSHN_MESH_PORT=off)" : "loopback"}`,
    );
  const uid = daemon.mesh?.uidCheck;
  if (uid === "enforced")
    lines.push(
      "users    Blocks other OS users. Processes of this OS user, and containers that run as it, still reach the mesh (K-1702).",
    );
  else if (uid === "unsupported")
    lines.push(
      "users    Other OS users not checked: any local user reaches the mesh with this machine's token. Turn the mesh off on a shared machine.",
    );
  if (daemon.composeGuard !== undefined)
    lines.push(
      daemon.composeGuard
        ? "compose  guarded: a risky Compose setting runs only when the machine owner allowed it exactly (hostAccess)"
        : "compose  unguarded: this daemon runs any Compose file that a deploy sends",
    );
  return lines;
}

/** `kitshn mesh`: the URL of each peer card on the loopback mesh. Exits 1 when no daemon answers or the mesh is off. */
async function mesh(config: DaemonConfig, json: boolean, io: MachineIo): Promise<number> {
  const socket = daemonSocketOf(config, io.exists);
  const daemon = await askStatus(socket, io.statusTimeoutMs ?? STATUS_TIMEOUT_MS);
  if (daemon === null) throw new CliError(`no daemon answers on ${socket}.`);
  if (daemon.mesh === undefined)
    throw new CliError(`the daemon runs ${daemon.version}, which has no mesh. Update it.`);
  const { port, routes } = daemon.mesh;
  if (json) {
    io.out(JSON.stringify(daemon.mesh));
    return port === null ? 1 : 0;
  }
  if (port === null) {
    io.out(
      "the loopback mesh is off: remove KITSHN_MESH_PORT=off from the daemon service (or set a free port; the default is 4783), or check the daemon log if it failed to bind.",
    );
    return 1;
  }
  if (routes.length === 0)
    io.out(`this machine reaches no card yet: wire one to it on the map (port ${port}).`);
  const width = Math.max(0, ...routes.map((route) => route.url.length));
  for (const route of routes)
    io.out(
      `${route.url.padEnd(width)}  →  ${route.address} (${route.cardId}${route.ambiguous ? `; ${route.slug} names more than one card` : ""})`,
    );
  for (const line of statusContainmentLines(daemon)) io.out(line);
  return 0;
}

/**
 * The plugin socket of the daemon of another OS user, for an agent user in the socket group (docs/v3/architecture.md,
 * "Socket access for a second OS user"). This is the path of the split-user setup.
 */
export const GROUP_PLUGIN_SOCKET = "/run/kitshn-plugins/plugins.sock";

/** The files of a command that calls kitshn (`DaemonConfig`, or the app command of main.ts). */
interface MachineFiles {
  readonly requireDaemon?: boolean;
  readonly machineFile: string;
  readonly pluginSocket: string;
  readonly pluginSocketNamed: boolean;
}

/**
 * The plugin socket of the daemon route: `pluginSocket`, or `GROUP_PLUGIN_SOCKET` when no flag or variable named the
 * socket, `pluginSocket` (this user's own default) is missing and the group socket exists.
 */
export function daemonSocketOf(
  files: Pick<MachineFiles, "pluginSocket" | "pluginSocketNamed">,
  exists: (path: string) => boolean = existsSync,
): string {
  if (files.pluginSocketNamed || exists(files.pluginSocket) || !exists(GROUP_PLUGIN_SOCKET))
    return files.pluginSocket;
  return GROUP_PLUGIN_SOCKET;
}

/**
 * The plugin socket where a daemon v3 of `machineId` answers, or null. `kitshn rekey` (setup-cli.ts) asks it,
 * because a daemon v3 promotes `machine.key.rekey` itself and a rename would race it. It tries every socket that a
 * daemon v3 of this machine can have: `KITSHN_PLUGINS_SOCKET`, the default socket or pipe, and the group socket of the
 * split-user setup. A daemon that answers with no status still counts as running.
 */
export async function runningV3Daemon(
  os: Platform,
  env: Record<string, string | undefined>,
  data: string,
  machineId: string,
  timeoutMs = STATUS_TIMEOUT_MS,
): Promise<string | null> {
  const named = env["KITSHN_PLUGINS_SOCKET"];
  const sockets = new Set([
    ...(named ? [named] : []),
    defaultPluginSocket(os, data),
    ...(os === "win32" ? [] : [GROUP_PLUGIN_SOCKET]),
  ]);
  const found = await Promise.all(
    [...sockets].map(async (socket) => {
      try {
        const status = await askStatus(socket, timeoutMs);
        return status !== null && status.machineId === machineId ? socket : null;
      } catch {
        return socket;
      }
    }),
  );
  return found.find((socket) => socket !== null) ?? null;
}

/**
 * How a command reaches kitshn. With a readable machine.json, straight, with the identity of `machineEnv`. Else with
 * a credential of the caller's own, or, with `KITSHN_ATTEST` or `KITSHN_ATTEST_FILE`, through the daemon on the plugin
 * socket (`daemonFetch`), which adds the machine's Access service token. With `login`, a command with no identity
 * goes on to the `kitshn login` of a person (`machineEnv`): `live` only while that login lives, so a joined machine with
 * no login names `--as-machine`; `any` for `kitshn login` itself. Else the command fails with the next step.
 */
interface Route {
  readonly env: Env;
  /** The daemon route: the `fetch` of every request. */
  readonly fetch?: Fetch;
  /** The daemon route: no credentials of the CLI. An attested caller: its token, read again for each call. */
  readonly credentials?: Credentials;
  /** The daemon route: Sessions dial their session host through the link proxy, which adds the machine token. */
  readonly linkSocket?: string;
}

async function routeOf(
  server: string | null,
  files: MachineFiles,
  acts: ActsAsMachine,
  io: MachineIo,
  login: "no" | "any" | "live" = "no",
  rerun: readonly string[] | null = null,
): Promise<Route> {
  const read = readMachine(files.machineFile);
  const attested = Boolean(io.env["KITSHN_ATTEST"] || io.env["KITSHN_ATTEST_FILE"]);
  /** The route of a caller with a service token: `attest`, read once already, goes with it. */
  const direct = async (env: Env, attest: AttestSource | null): Promise<Route> => {
    if (attest === null) return { env };
    const { credentials } = await import("kitshn/v3");
    return {
      env,
      credentials: credentials(server ?? env["KITSHN_SERVER"] ?? "", env, io.fetch, null, attest),
    };
  };
  if (files.requireDaemon && (read.ok || acts === AS_MACHINE || hasOwnCredential(io.env) || !attested))
    throw new UsageError(
      "--socket and --data require an attested call through the daemon. Omit them for a direct call.",
    );
  if (read.ok) {
    // The keychain is read only when nothing else names an identity (the order of `machineEnv`).
    const bare = acts === null && !attested && !hasOwnCredential(io.env);
    if (login === "live" && bare) {
      const target = server ?? (io.env["KITSHN_SERVER"] || read.machine.server);
      const state = await loginState(target, io);
      if (state !== "live") throw new CliError(signInMessage(originOf(target), state, rerun, server));
    }
    const { env, attest } = machineEnv(server, io.env, read.machine, acts, io.err, login !== "no");
    return direct(env, attest);
  }
  if (acts === AS_MACHINE) throw new CliError(`${AS_MACHINE} needs a joined machine, but ${read.problem}.`);
  // attestOf runs first, so an unreadable or empty KITSHN_ATTEST_FILE fails with any credential.
  const attest = attestOf(io.env);
  if (hasOwnCredential(io.env)) return direct(io.env, attest);
  // A login needs a server; with none, the next step is the identity of this machine.
  if (attest === null && login !== "no" && (server ?? io.env["KITSHN_SERVER"])) return { env: io.env };
  if (attest === null)
    throw new CliError(
      `${read.problem}, and no identity is set. Sign in as yourself:\n  kitshn login --server https://kitshn.example.com\n` +
        "(Scripts: set KITSHN_TOKEN, or KITSHN_ATTEST or KITSHN_ATTEST_FILE with KITSHN_PLUGINS_SOCKET to call through the daemon.)",
    );
  const socket = daemonSocketOf(files, io.exists);
  const daemon = await askStatus(socket, io.statusTimeoutMs ?? STATUS_TIMEOUT_MS);
  if (daemon === null)
    throw new CliError(
      `${read.problem}, and no daemon answers on ${socket}. Set KITSHN_PLUGINS_SOCKET to the plugin socket of the daemon.`,
    );
  const target = server ?? (io.env["KITSHN_SERVER"] || daemon.server);
  if (!URL.canParse(target) || new URL(target).origin !== new URL(daemon.server).origin)
    throw new CliError(`the daemon on ${socket} sends requests only to ${daemon.server}, not to ${target}.`);
  const { daemonFetch } = await import("./daemon-fetch.ts");
  return {
    env: { ...io.env, KITSHN_SERVER: daemon.server },
    fetch: daemonFetch(socket, daemon.server, attest),
    credentials: async () => ({}),
    ...(daemon.linkSocket === undefined ? {} : { linkSocket: daemon.linkSocket }),
  };
}

const originOf = (target: string) => (URL.canParse(target) ? new URL(target).origin : target);

/** Whether a `kitshn login` of a person to the server `target` still works (`liveToken` of `kitshn/v3`). */
async function loginState(target: string, io: MachineIo): Promise<LoginState> {
  if (!URL.canParse(target)) return "none";
  const { liveToken, systemStore } = await import("kitshn/v3");
  const tokens = await (io.login ?? systemStore(io.env)).read(new URL(target).origin);
  if (tokens === null) return "none";
  return liveToken(tokens.kitshn) === null ? "ended" : "live";
}

/** One request to kitshn with the credentials of the CLI. Returns the JSON body; a refusal throws. */
async function callKitshn(command: ReadCall, io: MachineIo, path: string, init: RequestInit) {
  const { config, asMachine } = command;
  const { credentials, systemStore } = await import("kitshn/v3");
  const route = await routeOf(config.server, config, asMachine ? AS_MACHINE : null, io, "live", command.argv);
  const { env } = route;
  const server = config.server ?? (env["KITSHN_SERVER"] || undefined);
  if (server === undefined)
    throw new CliError(
      "no kitshn server named. Pass --server <url>, or set it once for this shell:\n  export KITSHN_SERVER=https://kitshn.example.com",
    );
  const fetcher = route.fetch ?? io.fetch ?? fetch;
  const headers = await (
    route.credentials ?? credentials(server, env, fetcher, io.login ?? systemStore(io.env))
  )();
  const response = await fetcher(new URL(path, server), {
    ...init,
    headers: { ...headers, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok && body !== null) return body;
  const reset = planReset(response, isRecord(body) ? body["error"] : null);
  if (reset !== null) throw new CliError(planMessage(reset));
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"]["message"] : undefined;
  throw new CliError(
    `${path}: kitshn answered HTTP ${response.status}${typeof error === "string" ? `: ${error}` : "."}`,
  );
}

/**
 * The data of a read op, decoded with the schema of its answer. An Ask or an answer of another shape throws, so an
 * old CLI never prints half of a newer answer.
 */
async function readOp<T>(
  command: ReadCall,
  io: MachineIo,
  name: string,
  input: object,
  schema: Schema.Decoder<T>,
): Promise<T> {
  const body = await callKitshn(command, io, `/op/${name}`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (isRecord(body) && typeof body["askId"] === "string") {
    const { askLink } = await import("kitshn/v3");
    const server =
      command.config.server ?? (io.env["KITSHN_SERVER"] || readMachineServer(command.config.machineFile));
    const link = server === null ? `the Ask ${body["askId"]} on the map` : askLink(server, body["askId"]);
    throw new CliError(
      `${name} waits for the Ask ${body["askId"]}. Approve it here: ${link}\n` +
        `Then run the same command again. To wait for the answer first:\n  kitshn asks wait ${body["askId"]}`,
    );
  }
  const data = isRecord(body) && body["ok"] === true ? body["data"] : undefined;
  const { Option, Schema } = await import("effect");
  const decoded = Schema.decodeUnknownOption(schema)(data);
  if (Option.isNone(decoded))
    throw new CliError(
      `kitshn answered ${name} in a shape that this CLI does not know. Update kitshn on this machine.`,
    );
  return decoded.value;
}

/** A read command: `kitshn state`, `plugins`, `inspect` or `ops`. */
type ReadCall = Extract<Command, { cardId: string | null }>;

/** The server of machine.json, or null when this user cannot read it. */
function readMachineServer(file: string): string | null {
  try {
    const read = readMachine(file);
    return read.ok ? read.machine.server : null;
  } catch {
    return null;
  }
}

/** `kitshn state`, `kitshn plugins`, `kitshn inspect` and `kitshn ops`: a read, as text or as its JSON answer. */
async function read(command: ReadCall, io: MachineIo): Promise<number> {
  const { json } = command;
  if (command.kind === "ops") return ops(command, io);
  const { Diagnostics, PluginsList, StateSummary } = await import("@kitshn/edge/reads");
  const text = await import("./reads-text.ts");
  const print = <T>(data: T, render: (value: T) => string) =>
    io.out(json ? JSON.stringify(data) : render(data));
  switch (command.kind) {
    case "state":
      print(await readOp(command, io, "state.read", {}, StateSummary), text.stateText);
      return 0;
    case "plugins":
      print(await readOp(command, io, "plugins.list", {}, PluginsList), text.pluginsText);
      return 0;
    case "inspect": {
      const input = command.cardId === null ? {} : { cardId: command.cardId };
      print(await readOp(command, io, "diagnostics.read", input, Diagnostics), text.diagnosticsText);
      return 0;
    }
  }
}

/** `kitshn ops`: the MCP tools of kitshn, which are the ops that a JSON call reaches. */
async function ops(command: ReadCall, io: MachineIo): Promise<number> {
  const { json } = command;
  const body = await callKitshn(command, io, "/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const result = isRecord(body) ? body["result"] : undefined;
  const tools = isRecord(result) ? result["tools"] : undefined;
  if (!Array.isArray(tools) || !tools.every((tool) => isRecord(tool) && typeof tool["name"] === "string"))
    throw new CliError("/mcp answered tools/list with no tool list.");
  if (json) io.out(JSON.stringify(tools));
  else for (const tool of tools as Array<{ name: string }>) io.out(tool.name);
  return 0;
}

/**
 * A command of the v3 app CLI, with the server and an identity from `machineEnv` for a command that calls kitshn
 * (`SERVER_COMMANDS`). `main.ts` sends every name that the daemon does not know here, so the list of `kitshn/v3`
 * decides. `shim`: `kitshn ssh-shim`, which runs its command with `kitshn run`.
 */
async function app(
  argv: readonly string[],
  files: MachineFiles & { readonly data?: string },
  io: MachineIo,
  shim = false,
  originalArgv = argv,
): Promise<number> {
  if (!shim) {
    const { validateCommand } = await import("kitshn/grammar");
    const problem = validateCommand(originalArgv, "daemon");
    if (problem !== null) {
      const { usageHint } = await import("kitshn/help");
      const hint = argv[0] && !argv[0].startsWith("-") ? usageHint(argv[0], "daemon", argv[1]) : "";
      io.err(`kitshn: ${problem}${hint ? "\n" + hint : ""}`);
      return 2;
    }
  }
  const { runCli, runSshShim, COMMANDS, COMPLETE_COMMAND, SERVER_COMMANDS, SSH_PROXY_FLAG, isLocalSshAgent } =
    await import("kitshn/v3");
  // The ProxyCommand of `kitshn ssh` joins the Session of its parent, so it needs no identity.
  if (shim && argv[0] === SSH_PROXY_FLAG) return runSshShim(argv, io);
  const own = wordsBeforeDash(argv);
  if (!shim && own[0] === COMPLETE_COMMAND) return complete(argv, files, { ...io, scope: "daemon" });
  // `--as-machine` counts before `--` only: after it, the word belongs to the remote command. runCli checks the flags
  // itself and knows no --as-machine.
  const asMachine = own.includes(AS_MACHINE);
  const args = asMachine ? [...own.filter((arg) => arg !== AS_MACHINE), ...argv.slice(own.length)] : argv;
  // Here only `--server` matters, so the token stays with its own server.
  const { values, positionals } = parseArgs({
    args: wordsBeforeDash(args),
    strict: false,
    allowPositionals: true,
    options: { server: { type: "string" } },
  });
  const command = shim ? "run" : (positionals[0] ?? "");
  if (!shim && !COMMANDS.has(command)) {
    const { unknownCommand } = await import("kitshn/help");
    io.err(
      `kitshn: ${command === "" ? "name a command. Run kitshn --help to see all commands." : unknownCommand(command, "daemon")}`,
    );
    return 2;
  }
  const run = (routed: MachineIo) =>
    shim
      ? runSshShim(args, routed)
      : runCli(args, {
          ...routed,
          scope: "daemon",
          ...(files.data === undefined ? {} : { daemonData: files.data }),
        });
  // Help, completion and the local ssh-agent commands need no identity, so a person who is not signed in gets them too.
  const help = own.includes("--help") || own.includes("-h");
  const listReady = command === "ready" && positionals.length === 1 && !args.includes("--");
  if (!SERVER_COMMANDS.has(command) || isLocalSshAgent(args) || listReady || (help && !shim)) return run(io);
  const server = shim || typeof values.server !== "string" ? null : values.server;
  const route = await routeOf(
    server,
    files,
    asMachine ? AS_MACHINE : null,
    io,
    command === "login" ? "any" : "live",
    shim ? null : args,
  ).catch(async (error: unknown) => {
    // `asks wait` ends with 1 only when kitshn says that the Ask was denied or expired. Here nothing asked it yet.
    const unread = error instanceof CliError || error instanceof SyntaxError;
    if (command !== "asks" || positionals[1] !== "wait" || !unread || error instanceof UsageError)
      throw error;
    const { EXIT, askStaysOpen } = await import("kitshn/v3");
    io.err(`kitshn: ${askStaysOpen(error.message)}`);
    return EXIT.asked;
  });
  if (typeof route === "number") return route;
  return run({ ...io, ...route });
}

/** The words before the first `--`. */
const wordsBeforeDash = (argv: readonly string[]) => {
  const split = argv.indexOf("--");
  return split < 0 ? argv : argv.slice(0, split);
};

/**
 * `kitshn __complete --shell <shell> -- <words...>` on a joined machine. The words are parsed once, by
 * `planCompletion`, and that parse decides both the server and `--as-machine`. A Tab that needs no names from kitshn
 * reads no machine.json, no attestation and no keychain. One that does takes the identity that the completed line
 * would use (`routeOf`, which sends the machine token and `KITSHN_ATTEST` only to the server of machine.json), and every
 * request goes to that one server. It never prints: with no identity it completes commands and flags only.
 */
async function complete(argv: readonly string[], files: MachineFiles, io: MachineIo): Promise<number> {
  const { runCli, planCompletion, stripAmbientCredentials } = await import("kitshn/v3");
  const words = argv.slice(wordsBeforeDash(argv).length + 1);
  const quiet: MachineIo = { ...io, err: () => {} };
  const noIdentity: MachineIo = {
    ...quiet,
    credentials: async () => {
      throw new CliError("no identity");
    },
  };
  const plan = planCompletion(words, "daemon");
  if (plan.dynamic === null) return runCli(argv, noIdentity);
  let routed: MachineIo;
  try {
    // On Tab, ambient env credentials go only to the ambient server (`KITSHN_SERVER` or `machine.json`), never to an
    // arbitrary `--server` typed on the command line.
    let routeIo = quiet;
    if (plan.server !== null) {
      const read = readMachine(files.machineFile);
      const ambient = quiet.env["KITSHN_SERVER"] || (read.ok ? read.machine.server : "");
      const sameAmbient =
        URL.canParse(plan.server) &&
        URL.canParse(ambient) &&
        new URL(plan.server).origin === new URL(ambient).origin;
      if (!sameAmbient) routeIo = { ...quiet, env: stripAmbientCredentials(quiet.env) };
    }
    const route = await routeOf(plan.server, files, plan.asMachine ? AS_MACHINE : null, routeIo, "live");
    const target = plan.server ?? route.env["KITSHN_SERVER"] ?? "";
    if (!URL.canParse(target)) return runCli(argv, noIdentity);
    const origin = new URL(target).origin;
    const send = route.fetch ?? io.fetch ?? fetch;
    routed = {
      ...routeIo,
      ...route,
      // Defense in depth: whatever the app CLI makes of the words, a credential goes only to the routed server.
      fetch: (url, init) =>
        url.origin === origin
          ? send(url, init)
          : Promise.reject(new CliError(`completion goes only to ${origin}`)),
    };
  } catch {
    routed = noIdentity;
  }
  return runCli(argv, routed);
}

type MachineCommand = Extract<
  Command,
  { kind: "status" | "mesh" | "state" | "ops" | "plugins" | "inspect" | "app" | "ssh-shim" }
>;

/** Runs one machine command and returns its exit code. A `CliError` prints and exits 1. */
export async function runMachineCommand(command: MachineCommand, io: MachineIo): Promise<number> {
  try {
    switch (command.kind) {
      case "status":
        return await status(command.config, command.json, io);
      case "mesh":
        return await mesh(command.config, command.json, io);
      case "state":
      case "ops":
      case "plugins":
      case "inspect":
        return await read(command, io);
      case "app":
        return await app(command.argv, command, io, false, command.originalArgv);
      case "ssh-shim":
        return await app(command.argv, command, io, true);
    }
  } catch (error) {
    if (!(error instanceof CliError) && !(error instanceof SyntaxError)) throw error;
    io.err(`kitshn: ${error.message}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
