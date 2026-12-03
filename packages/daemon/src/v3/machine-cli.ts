// The machine commands of the daemon v3 binary: `status`, `state`, `ops`, and the v3 app CLI (`op`, `logs`, `deploy`,
// `check`, `share`, `try`). None of them uses the kitshn 2 socket. `status` asks the plugin socket of the running
// daemon; the others call kitshn with the machine's own token from machine.json. `main.ts` loads this file only for
// these commands, and `status` loads no `effect` and no app CLI, so it answers fast.
import type { CliIo } from "kitshn/v3";
import { CliError, errorText } from "kitshn/cli-error";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { parseArgs } from "node:util";
import type { Command, DaemonConfig } from "./main.ts";
import type { LocalStatus } from "./protocol.ts";

/** The join secrets of machine.json that the commands use (K-602). */
export interface MachineFile {
  readonly server: string;
  readonly machineId: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** The secrets in `file`, or null when the machine has not joined. A broken file throws. */
export function readMachine(file: string): MachineFile | null {
  if (!existsSync(file)) return null;
  const secrets: unknown = JSON.parse(readFileSync(file, "utf8"));
  const text = (name: keyof MachineFile) => {
    const value = typeof secrets === "object" && secrets !== null ? Reflect.get(secrets, name) : undefined;
    if (typeof value !== "string" || value === "")
      throw new CliError(`${file} has no ${name}. Join the machine again.`);
    return value;
  };
  const server = text("server");
  if (!URL.canParse(server)) throw new CliError(`${file} has the server ${server}, which is no address.`);
  return {
    server,
    machineId: text("machineId"),
    clientId: text("clientId"),
    clientSecret: text("clientSecret"),
  };
}

type Env = Readonly<Record<string, string | undefined>>;

const hasToken = (env: Env) =>
  Boolean(env["KITSHN_TOKEN"]) || Boolean(env["CF_ACCESS_CLIENT_ID"] && env["CF_ACCESS_CLIENT_SECRET"]);

/**
 * The environment of a command that calls kitshn. `KITSHN_SERVER` and `KITSHN_TOKEN` come from machine.json when they
 * are not set. The machine token goes only to the server of machine.json, never to another `--server`.
 */
export function machineEnv(server: string | null, env: Env, machine: MachineFile | null): Env {
  if (machine === null) return env;
  const target = server ?? env["KITSHN_SERVER"] ?? machine.server;
  const own = URL.canParse(target) && new URL(target).origin === new URL(machine.server).origin;
  return {
    ...env,
    KITSHN_SERVER: env["KITSHN_SERVER"] ?? machine.server,
    ...(own && !hasToken(env) ? { KITSHN_TOKEN: `${machine.clientId}:${machine.clientSecret}` } : {}),
  };
}

export interface MachineIo extends CliIo {
  /** The version of this binary. */
  readonly version: string;
  /** How long `status` waits for the daemon. */
  readonly statusTimeoutMs?: number;
}

export const processIo = (version: string): MachineIo => ({
  version,
  env: process.env,
  cwd: process.cwd(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  write: (bytes) => void process.stdout.write(bytes),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  const { fingerprintOf, parsePrivateKey } = await import("@kitshn/edge/machine");
  const key = parsePrivateKey(JSON.parse(readFileSync(keyFile, "utf8")));
  if (key === null)
    throw new CliError(
      `${keyFile} holds no Ed25519 key. Use Reset key on the map, then kitshn rekey <code>.`,
    );
  return fingerprintOf(key.x);
}

const notJoined = (config: DaemonConfig) =>
  new CliError(`this machine has not joined yet (${config.machineFile} is missing).`);

/** `kitshn status`: exits 1 when no daemon answers, after it prints what it knows. */
async function status(config: DaemonConfig, json: boolean, io: MachineIo): Promise<number> {
  const machine = readMachine(config.machineFile);
  if (machine === null) throw notJoined(config);
  const fingerprint = await keyFingerprint(config.keyFile);
  const pending = existsSync(`${config.keyFile}.rekey`);
  const daemon = await askStatus(config.pluginSocket, io.statusTimeoutMs ?? 2000);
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
      `daemon   ${daemon === null ? `not running (no answer on ${config.pluginSocket})` : `protocol ${daemon.protocol}`}`,
      ...(daemon === null
        ? []
        : [
            `kitshn   ${daemon.connected ? "connected" : "not connected"}`,
            `plugins  ${daemon.plugins.map((plugin) => `${plugin.plugin} ${plugin.version}${plugin.external ? " (external)" : ""}`).join(", ")}`,
            `cards    ${daemon.grantsCount}`,
          ]),
    ].join("\n"),
  );
  return daemon === null ? 1 : 0;
}

/** One request to kitshn with the credentials of the CLI. Returns the JSON body; a refusal throws. */
async function callKitshn(config: DaemonConfig, io: MachineIo, path: string, init: RequestInit) {
  const { credentials } = await import("kitshn/v3");
  const env = machineEnv(config.server, io.env, readMachine(config.machineFile));
  const server = config.server ?? env["KITSHN_SERVER"];
  if (server === undefined) throw notJoined(config);
  const fetcher = io.fetch ?? fetch;
  const headers = await credentials(server, env, fetcher)();
  const response = await fetcher(new URL(path, server), {
    ...init,
    headers: { ...headers, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok && body !== null) return body;
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"]["message"] : undefined;
  throw new CliError(
    `${path}: kitshn answered HTTP ${response.status}${typeof error === "string" ? `: ${error}` : "."}`,
  );
}

/** `kitshn state`: the state that kitshn shows this machine's identity. */
async function state(config: DaemonConfig, json: boolean, io: MachineIo): Promise<number> {
  const body = await callKitshn(config, io, "/api/state", { method: "GET" });
  io.out(json ? JSON.stringify(body) : JSON.stringify(body, null, 2));
  return 0;
}

/** `kitshn ops`: the MCP tools of kitshn, which are the ops that a JSON call reaches. */
async function ops(config: DaemonConfig, json: boolean, io: MachineIo): Promise<number> {
  const body = await callKitshn(config, io, "/mcp", {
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

/** A command of the v3 app CLI, with the server and the token of machine.json when the environment has none. */
async function app(argv: readonly string[], machineFile: string, io: MachineIo): Promise<number> {
  const { runCli } = await import("kitshn/v3");
  // runCli checks the flags itself; here only `--server` matters, so the token stays with its own server.
  const { values } = parseArgs({
    args: [...argv],
    strict: false,
    allowPositionals: true,
    options: { server: { type: "string" } },
  });
  const server = typeof values.server === "string" ? values.server : null;
  return runCli(argv, { ...io, env: machineEnv(server, io.env, readMachine(machineFile)) });
}

type MachineCommand = Extract<Command, { kind: "status" | "state" | "ops" | "app" }>;

/** Runs one machine command and returns its exit code. A `CliError` prints and exits 1. */
export async function runMachineCommand(command: MachineCommand, io: MachineIo): Promise<number> {
  try {
    switch (command.kind) {
      case "status":
        return await status(command.config, command.json, io);
      case "state":
        return await state(command.config, command.json, io);
      case "ops":
        return await ops(command.config, command.json, io);
      case "app":
        return await app(command.argv, command.machineFile, io);
    }
  } catch (error) {
    if (!(error instanceof CliError) && !(error instanceof SyntaxError)) throw error;
    io.err(`kitshn: ${errorText(error)}`);
    return 1;
  }
}
