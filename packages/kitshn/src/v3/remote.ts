// The remote commands of the CLI (plan #401 section 8): `run`, `do`, `ssh`, `forward`, `connect`, `cp`, `jobs`,
// `asks`, `login` and the Session of `logs --live`. Each calls one op, and a Pass in its answer opens a Session
// (session.ts). A machine name resolves to its place card through `state.read`.
import { ACTION_NAME } from "@kitshn/core";
import type { SessionGrant } from "@kitshn/core/client";
import { SESSION_CLOSE, sessionHostname } from "@kitshn/core/client";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { constants, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import type { Writable } from "node:stream";
import { CliError, errorText, fail } from "../cli-error.ts";
import { hasOidc, opClient, serviceToken, type CallOptions, type Fetch, type OpClient } from "./client.ts";
import { EXIT, callData, isRecord, usage, type CliIo, type LocalSignal } from "./common.ts";
import { ACCESS_TOKEN_HEADER, jwtClaims, liveToken, type LoginStore } from "./login.ts";
import {
  Session,
  SessionError,
  bridgeDial,
  closeText,
  directProblem,
  pumpJob,
  sessionKey,
  webSocket,
  type JobExit,
  type SessionKey,
  type SessionRoute,
  type Sink,
} from "./session.ts";

export interface Remote {
  readonly client: OpClient;
  readonly io: CliIo;
  readonly fetch: Fetch;
  readonly login: LoginStore;
  /** `--intent` and `--passkey` of the command, for each op that it calls. */
  readonly call: CallOptions;
}

// ── Machines and cards ──────────────────────────────────────────────────────

interface Place {
  readonly placeId: string;
  readonly name: string;
}
interface CardRef {
  readonly id: string;
  readonly kind: string;
  readonly placeId: string | null;
  readonly body: unknown;
}
interface AskRef {
  readonly id: string;
  readonly op: string;
  readonly text: string;
  readonly callerName: string;
  readonly approverName: string;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

/** The parts of `state.read` that the remote commands read. The Worker owns its schema, so this reads loosely. */
async function readState(client: OpClient) {
  const state = await callData(client, "state.read", {});
  if (!isRecord(state)) return fail("state.read answered with no state.");
  const asks = (value: unknown): AskRef[] =>
    list(value).map((ask) => ({
      id: text(ask["id"]),
      op: text(ask["op"]),
      text: text(ask["text"]),
      callerName: text(ask["callerName"]),
      approverName: text(ask["approverName"]),
    }));
  return {
    places: list(state["places"]).map((place): Place => ({
      placeId: text(place["placeId"]),
      name: text(place["name"]),
    })),
    cards: list(state["cards"]).map((card): CardRef => ({
      id: text(card["id"]),
      kind: text(card["kind"]),
      placeId: typeof card["placeId"] === "string" ? card["placeId"] : null,
      body: card["body"],
    })),
    myAsks: asks(state["myAsks"]),
    asksToAnswer: asks(state["asksToAnswer"]),
  };
}

/** The place card of `target`: its id, or the name of the machine (exact, then in any case). */
function findPlace(places: readonly Place[], target: string): Place | null {
  const byId = places.find((place) => place.placeId === target);
  if (byId !== undefined) return byId;
  for (const same of [
    (name: string) => name === target,
    (name: string) => name.toLowerCase() === target.toLowerCase(),
  ]) {
    const named = places.filter((place) => same(place.name));
    if (named.length === 1) return named[0]!;
    if (named.length > 1)
      return usage(
        `${named.length} machines are named ${target}: name one by id (${named.map((place) => place.placeId).join(", ")}).`,
      );
  }
  return null;
}

/** The place card of a machine name or place card id. Any other card fails with what it is. */
export async function placeOf(client: OpClient, target: string): Promise<string> {
  const { places, cards } = await readState(client);
  const place = findPlace(places, target);
  if (place !== null) return place.placeId;
  const card = cards.find((entry) => entry.id === target);
  if (card !== undefined) {
    const host = places.find((entry) => entry.placeId === card.placeId);
    return usage(
      `${target} is a ${card.kind} card, not a machine.${host === undefined ? "" : ` It runs on ${host.name}.`}`,
    );
  }
  const known = places.map((entry) => `${entry.name} (${entry.placeId})`).join(", ");
  return usage(`No machine is named ${target}. The machines that you reach: ${known || "none"}.`);
}

/** A machine name becomes its place card; any other card id stays as it is. */
async function cardOf(client: OpClient, target: string): Promise<string> {
  return findPlace((await readState(client)).places, target)?.placeId ?? target;
}

// ── Sessions ────────────────────────────────────────────────────────────────

/** How this caller reaches a session host: the link socket of the daemon, a service token, or a person's login. */
export async function sessionRoute(remote: Remote): Promise<SessionRoute> {
  const { io } = remote;
  if (io.linkSocket !== undefined) return { kind: "link", socket: io.linkSocket };
  const token = serviceToken(io.env);
  if (token !== null) return { kind: "direct", headers: token };
  if (io.env["KITSHN_ATTEST"] || io.env["KITSHN_ATTEST_FILE"])
    return fail(
      "an attested caller opens Sessions through the link socket of its daemon, and this daemon names none. Update kitshn on this machine.",
    );
  const origin = new URL(remote.client.server).origin;
  const sessions = liveToken((await remote.login.read(origin))?.sessions ?? null);
  if (sessions !== null) return { kind: "direct", headers: { [ACCESS_TOKEN_HEADER]: sessions } };
  if (hasOidc(io.env))
    return fail(
      "a GitHub Actions run has no route to the session host of a machine. Use kitshn run --json, which waits on kitshn and needs no Session.",
    );
  return fail(`opening a Session needs KITSHN_TOKEN, or kitshn login as a person to ${origin}.`);
}

/** The Pass of an answer, or a failure that names the op. */
function grantOf(name: string, data: unknown): SessionGrant {
  if (
    isRecord(data) &&
    data["kind"] === "session" &&
    ["jobId", "placeId", "pass", "direct", "relay"].every((field) => typeof data[field] === "string")
  )
    return data as unknown as SessionGrant;
  return fail(`${name} answered no Pass for a Session.`);
}

export function openSession(
  remote: Remote,
  grant: SessionGrant,
  key: SessionKey,
  route: SessionRoute,
): Promise<Session> {
  return Session.open(grant, key, route, remote.io.openSocket ?? webSocket, (failure) =>
    route.kind === "direct"
      ? directProblem(grant.direct, route.headers, remote.fetch, grant.placeId)
      : Promise.resolve(
          `the link proxy of the daemon did not open the Session${failure === null ? "" : ` (${failure})`}. This machine may not reach ${grant.placeId}.`,
        ),
  );
}

const decoder = () => new TextDecoder();

/** Where the stderr of a remote command goes: its bytes, or their text when the io takes no bytes. */
function stderrOf(io: CliIo): Sink {
  if (io.writeErr !== undefined) return io.writeErr;
  const text = decoder();
  return (bytes) => {
    const line = text.decode(bytes, { stream: true });
    if (line !== "") io.err(line.endsWith("\n") ? line.slice(0, -1) : line);
  };
}

/** A shell's exit code: the code, or 128 and the number of the signal that ended the process. */
export function exitCodeOf(exit: Pick<JobExit, "code" | "signal">): number {
  if (exit.code !== null) return exit.code;
  const number =
    exit.signal === null
      ? undefined
      : constants.signals[`SIG${exit.signal}` as keyof typeof constants.signals];
  return number === undefined ? EXIT.remote : 128 + number;
}

/** A command that could not start (for example a missing program), as a shell answers it. */
const NOT_STARTED = 127;
/** A command that the caller ended with a second Ctrl-C, as a shell answers SIGINT. */
const INTERRUPTED = 130;

/**
 * Streams a Job Session to this process: stdout, stderr, stdin when `stdin`, and the local signals. The first INT goes
 * to the Job; a second one closes the Session, which stops the Job.
 */
export async function runJobSession(io: CliIo, session: Session, stdin: boolean): Promise<number> {
  let interrupts = 0;
  const stop =
    io.onSignal?.((name: LocalSignal) => {
      if (name === "INT" && ++interrupts > 1)
        return session.close(SESSION_CLOSE.ended, "closed by the caller");
      if (name === "INT") io.err("kitshn: sent INT to the command; press Ctrl-C again to close the Session.");
      session.send({ channel: "signal", stream: 0, name });
    }) ?? (() => {});
  try {
    const exit = await pumpJob(session, {
      stdout: io.write,
      stderr: stderrOf(io),
      stdin: stdin ? (io.input?.() ?? null) : null,
    });
    if (exit.error === undefined) return exitCodeOf(exit);
    io.err(`kitshn: the command did not start: ${exit.error}`);
    return NOT_STARTED;
  } catch (error) {
    if (interrupts > 1 && error instanceof SessionError) return INTERRUPTED;
    throw error;
  } finally {
    stop();
  }
}

// ── run and do ──────────────────────────────────────────────────────────────

export interface RunFlags {
  readonly cwd: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  /** Send this process's stdin to the command, over the Session. */
  readonly stdin: boolean;
  readonly detach: boolean;
  readonly notify: boolean;
  /** Wait on kitshn for the end (`wait: true`), with no Session, and print the result as JSON. */
  readonly json: boolean;
  readonly timeoutMs: number | null;
}

/** The input fields of `exec.run` and `action.<name>` besides the target, and the Session key when one opens. */
async function runInput(flags: RunFlags) {
  const session = !flags.json && !flags.detach;
  const key = session ? await sessionKey() : null;
  const input = {
    ...(flags.cwd === null ? {} : { cwd: flags.cwd }),
    ...(Object.keys(flags.env).length === 0 ? {} : { env: flags.env }),
    ...(flags.secrets.length === 0 ? {} : { secrets: flags.secrets }),
    stdin: session && flags.stdin,
    ...(flags.detach ? { detach: true } : flags.json ? { wait: true } : {}),
    ...(flags.json && !flags.detach && flags.timeoutMs !== null ? { timeoutMs: flags.timeoutMs } : {}),
    ...(flags.notify ? { notify: true } : {}),
    ...(key === null ? {} : { key: key.thumbprint }),
  };
  return { input, key };
}

/** What `exec.run` and `action.<name>` answered: a Session, the end of the Job (`wait`), or the started Job. */
async function finishRun(
  remote: Remote,
  name: string,
  cardId: string,
  data: unknown,
  key: SessionKey | null,
  route: SessionRoute | null,
  flags: RunFlags,
): Promise<number> {
  const { io } = remote;
  if (!isRecord(data)) return fail(`${name} answered no result.`);
  if (data["kind"] === "done") {
    const exitCode = typeof data["exitCode"] === "number" ? data["exitCode"] : null;
    const signal = typeof data["signal"] === "string" ? data["signal"] : null;
    if (flags.json) io.out(JSON.stringify(data));
    else {
      await io.write(new TextEncoder().encode(text(data["stdout"])));
      await stderrOf(io)(new TextEncoder().encode(text(data["stderr"])));
    }
    if (data["truncated"] === true)
      io.err(`kitshn: the output was longer than ${name} keeps; read it all with kitshn jobs logs.`);
    return exitCodeOf({ code: exitCode, signal });
  }
  if (data["kind"] === "started") {
    const jobId = text(data["jobId"]);
    io.out(flags.json ? JSON.stringify({ jobId }) : jobId);
    io.err(`kitshn: the Job runs. Read it with kitshn jobs logs ${cardId} ${jobId}.`);
    return EXIT.ok;
  }
  const grant = grantOf(name, data);
  if (key === null || route === null)
    return fail(`${name} answered a Session that this call did not ask for.`);
  return runJobSession(io, await openSession(remote, grant, key, route), flags.stdin);
}

/** `kitshn run <machine|card> -- <command...>`: `exec.run` on the place card. */
export async function run(remote: Remote, target: string, argv: readonly string[], flags: RunFlags) {
  if (argv.length === 0) return usage("run needs a command after --, such as kitshn run box -- uname -a.");
  const cardId = await placeOf(remote.client, target);
  const route = flags.json || flags.detach ? null : await sessionRoute(remote);
  const { input, key } = await runInput(flags);
  const data = await callData(remote.client, "exec.run", { cardId, argv, ...input }, remote.call);
  return finishRun(remote, "exec.run", cardId, data, key, route, flags);
}

/** `kitshn do <card> <action> [name=value...]`: `action.<name>`, with the argv that the card body holds. */
export async function doAction(
  remote: Remote,
  cardId: string,
  action: string,
  pairs: readonly string[],
  flags: RunFlags,
) {
  // The name goes into the op path, so it must never carry `/` or `#`.
  if (!ACTION_NAME.test(action)) return usage(`${action} is no Action name (${ACTION_NAME.source}).`);
  const params: Record<string, string> = {};
  for (const pair of pairs) {
    const equals = pair.indexOf("=");
    if (equals < 1) return usage(`An Action param is name=value, not ${pair}.`);
    params[pair.slice(0, equals)] = pair.slice(equals + 1);
  }
  const name = `action.${action}`;
  const route = flags.json || flags.detach ? null : await sessionRoute(remote);
  const { input, key } = await runInput(flags);
  const data = await callData(remote.client, name, { cardId, params, ...input }, remote.call);
  return finishRun(remote, name, cardId, data, key, route, flags);
}

// ── ssh ─────────────────────────────────────────────────────────────────────

/** The port that `kitshn ssh` dials. The daemon allows only the ports of the job spec, which for `exec.ssh` is sshd. */
export const SSH_PORT = 22;
/** The variable that tells `kitshn-ssh proxy` the socket of its `kitshn ssh`. */
export const SSH_SOCKET_ENV = "KITSHN_SSH_SOCKET";

/** One word of a ProxyCommand: in double quotes, with `%` escaped, because ssh expands `%h` and its kin. */
const proxyWord = (word: string) => `"${word.replaceAll("%", "%%").replaceAll('"', '\\"')}"`;

/** The arguments of the system `ssh` for `kitshn ssh`: the short-lived key and certificate, and the ProxyCommand. */
export function sshArgs(options: {
  readonly dir: string;
  readonly placeId: string;
  readonly user: string;
  readonly sshCommand: readonly string[];
  readonly command: readonly string[];
}): string[] {
  const { dir, placeId } = options;
  return [
    "-i",
    join(dir, "id"),
    "-o",
    `CertificateFile="${join(dir, "id-cert.pub")}"`,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    `ProxyCommand=${[...options.sshCommand, "proxy", placeId].map(proxyWord).join(" ")}`,
    // The host key of the machine, under a name that no other host shares.
    "-o",
    `HostKeyAlias=kitshn-${placeId}`,
    "-l",
    options.user,
    placeId,
    ...options.command,
  ];
}

const tool = (command: string, args: readonly string[]) =>
  new Promise<void>((done, reject) =>
    execFile(command, [...args], (error) =>
      error === null ? done() : reject(new CliError(`${command} failed: ${errorText(error)}`)),
    ),
  );

/** Waits for a child process and answers its exit code; a missing program fails with `missing`. */
function exitOf(child: ChildProcess, missing: string): Promise<number> {
  return new Promise((done, reject) => {
    child.on("error", (error: NodeJS.ErrnoException) =>
      reject(new CliError(error.code === "ENOENT" ? missing : errorText(error))),
    );
    child.on("close", (code, signal) => done(code ?? exitCodeOf({ code: null, signal })));
  });
}

function listen(server: Server, at: string | { readonly host: string; readonly port: number }) {
  return new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(typeof at === "string" ? at : { host: at.host, port: at.port }, () => {
      server.off("error", reject);
      done();
    });
  });
}

/**
 * `kitshn ssh [user@]<machine> [-- command...]`: a short-lived key, `exec.ssh` for its certificate and a Pass, then the
 * system `ssh` with `kitshn-ssh proxy` as ProxyCommand. The proxy reaches this process on a private socket, and each
 * of its connections becomes a `dial` stream to sshd.
 */
export async function ssh(remote: Remote, target: string, user: string | null, command: readonly string[]) {
  const at = target.lastIndexOf("@");
  const login = user ?? (at > 0 ? target.slice(0, at) : userInfo().username);
  const placeId = await placeOf(remote.client, at > 0 ? target.slice(at + 1) : target);
  const route = await sessionRoute(remote);
  const dir = mkdtempSync(join(tmpdir(), "kitshn-ssh-"));
  let session: Session | null = null;
  const server = createServer((socket) => {
    if (session !== null) bridgeDial(session, socket, SSH_PORT, remote.io.err);
    else socket.destroy();
  });
  const stop = remote.io.onSignal?.(() => {}) ?? (() => {});
  try {
    await tool("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "kitshn", "-f", join(dir, "id")]);
    const key = await sessionKey();
    const sshPublicKey = readFileSync(join(dir, "id.pub"), "utf8").trim();
    const data = await callData(
      remote.client,
      "exec.ssh",
      { cardId: placeId, user: login, sshPublicKey, key: key.thumbprint },
      remote.call,
    );
    const cert = isRecord(data) ? data["cert"] : undefined;
    if (typeof cert !== "string" || cert === "") return fail("exec.ssh answered no certificate.");
    writeFileSync(join(dir, "id-cert.pub"), `${cert.trim()}\n`, { mode: 0o600 });
    session = await openSession(remote, grantOf("exec.ssh", data), key, route);
    const socket =
      process.platform === "win32" ? `\\\\.\\pipe\\kitshn-ssh-${randomUUID()}` : join(dir, "proxy.sock");
    await listen(server, socket);
    const args = sshArgs({
      dir,
      placeId,
      user: login,
      sshCommand: remote.io.sshCommand ?? ["kitshn-ssh"],
      command,
    });
    const child = spawn("ssh", args, { stdio: "inherit", env: { ...process.env, [SSH_SOCKET_ENV]: socket } });
    return await exitOf(child, "kitshn ssh needs OpenSSH: install ssh.");
  } finally {
    stop();
    server.close();
    session?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── forward and connect ─────────────────────────────────────────────────────

/** Serves local TCP connections on `local`, each one a `dial` to `port`, until a local signal or the Session ends. */
async function serveDials(io: CliIo, session: Session, port: number, local: number, fallback: boolean) {
  const server = createServer((socket) => bridgeDial(session, socket, port, io.err));
  try {
    await listen(server, { host: "127.0.0.1", port: local });
  } catch (error) {
    if (!fallback || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
      session.close();
      return fail(`cannot listen on localhost:${local}: ${errorText(error)}`);
    }
    await listen(server, { host: "127.0.0.1", port: 0 });
  }
  const address = server.address();
  io.out(`connect to localhost:${typeof address === "object" && address !== null ? address.port : local}`);
  let stop = () => {};
  const signal = new Promise<"signal">((done) => (stop = io.onSignal?.(() => done("signal")) ?? (() => {})));
  try {
    const end = await Promise.race([signal, session.ended]);
    if (end === "signal") return EXIT.ok;
    io.err(`kitshn: ${closeText(end.code, end.reason)}`);
    return EXIT.failed;
  } finally {
    stop();
    server.close();
    session.close();
  }
}

const portOf = (value: string, what: string) => {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? port
    : usage(`${what} takes a port from 1 to 65535, not ${value}.`);
};

/** `kitshn forward <machine> <port>[:<local>]`: `exec.forward`, served on localhost. */
export async function forward(remote: Remote, target: string, ports: string) {
  const [remotePort = "", localPort] = ports.split(":");
  const port = portOf(remotePort, "forward");
  const local = localPort === undefined ? port : portOf(localPort, "forward");
  const cardId = await placeOf(remote.client, target);
  const route = await sessionRoute(remote);
  const key = await sessionKey();
  const data = await callData(
    remote.client,
    "exec.forward",
    { cardId, port, key: key.thumbprint },
    remote.call,
  );
  const session = await openSession(remote, grantOf("exec.forward", data), key, route);
  return serveDials(remote.io, session, port, local, false);
}

/** `kitshn connect <port card> [--port <local>]`: one Session of `ports.connect`, each local connection a stream. */
export async function connect(remote: Remote, cardId: string, local: number | null) {
  const card = (await readState(remote.client)).cards.find((entry) => entry.id === cardId);
  if (card === undefined || card.kind !== "port") return usage(`${cardId} is no port card that you reach.`);
  const body = isRecord(card.body) ? card.body : {};
  if (body["protocol"] === "udp") return usage(`${cardId} is a UDP port; kitshn connect carries TCP only.`);
  const port =
    typeof body["port"] === "number" ? body["port"] : fail(`the port card ${cardId} names no port.`);
  const route = await sessionRoute(remote);
  const key = await sessionKey();
  const data = await callData(remote.client, "ports.connect", { cardId, key: key.thumbprint }, remote.call);
  const session = await openSession(remote, grantOf("ports.connect", data), key, route);
  return serveDials(remote.io, session, port, local ?? port, local === null);
}

// ── cp ──────────────────────────────────────────────────────────────────────

type CpEnd =
  | { readonly kind: "local"; readonly path: string }
  | { readonly kind: "remote"; readonly target: string; readonly path: string };

/** `<machine>:<path>`, or a local path. A one-letter name before `:` is a Windows drive, not a machine. */
export function cpEnd(arg: string, cwd: string): CpEnd {
  const colon = arg.indexOf(":");
  const target = colon > 1 ? arg.slice(0, colon) : "";
  if (target !== "" && !target.includes("/") && !target.includes("\\"))
    return { kind: "remote", target, path: arg.slice(colon + 1) || "." };
  return { kind: "local", path: resolve(cwd, arg) };
}

/** The remote argv that writes `path` (a file or a folder) as a tar stream on stdout. */
export const tarCreate = (path: string) => [
  "tar",
  "-cf",
  "-",
  "-C",
  posix.dirname(path),
  posix.basename(path),
];
/** The remote argv that unpacks a tar stream from stdin into the folder `dir`, which it makes when missing. */
export const tarExtract = (dir: string) => [
  "sh",
  "-c",
  'mkdir -p -- "$1" && exec tar -xf - -C "$1"',
  "kitshn-cp",
  dir,
];

/** Bytes that one side pushes and the other reads, one chunk at a time: a push resolves when the chunk is taken. */
function channel() {
  const items: Array<{ readonly bytes: Uint8Array; readonly taken: () => void }> = [];
  let ended = false;
  let wake: (() => void) | null = null;
  return {
    push: (bytes: Uint8Array) =>
      new Promise<void>((taken) => {
        items.push({ bytes, taken });
        wake?.();
      }),
    end: () => {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const item = items.shift();
        if (item !== undefined) {
          item.taken();
          yield item.bytes;
          continue;
        }
        if (ended) return;
        await new Promise<void>((done) => (wake = done));
        wake = null;
      }
    },
  };
}

async function writeAll(bytes: AsyncIterable<Uint8Array>, into: Writable) {
  for await (const chunk of bytes) if (!into.write(chunk)) await once(into, "drain");
  into.end();
}

/**
 * `kitshn cp <from> <to>`: copies a file or a folder into the folder `to`, as a tar stream. Each machine side is one
 * `exec.run` Session. Known limit: from one machine to another, the bytes pass through this client; revisit with a
 * direct stream between the two machines if large copies need it.
 */
export async function cp(remote: Remote, from: string, to: string) {
  const source = cpEnd(from, remote.io.cwd);
  const sink = cpEnd(to, remote.io.cwd);
  if (source.kind === "local" && sink.kind === "local")
    return usage("kitshn cp copies to or from a machine: name one side as <machine>:<path>.");
  const route = await sessionRoute(remote);
  // Both calls first, so an Ask of either opens no Session; both Passes then open within their 60 s.
  const start = async (target: string, argv: readonly string[], stdin: boolean) => {
    const cardId = await placeOf(remote.client, target);
    const key = await sessionKey();
    const input = { cardId, argv, stdin, key: key.thumbprint };
    return { key, grant: grantOf("exec.run", await callData(remote.client, "exec.run", input, remote.call)) };
  };
  const reading = source.kind === "remote" ? await start(source.target, tarCreate(source.path), false) : null;
  const writing = sink.kind === "remote" ? await start(sink.target, tarExtract(sink.path), true) : null;
  const stderr = stderrOf(remote.io);
  const missingTar = "kitshn cp needs tar on this machine.";

  const sessions: Session[] = [];
  try {
    const open = async (side: typeof reading) => {
      if (side === null) return null;
      const session = await openSession(remote, side.grant, side.key, route);
      sessions.push(session);
      return session;
    };
    const readSession = await open(reading);
    const writeSession = await open(writing);
    const bytes = channel();
    let produced: Promise<number>;
    if (readSession === null) {
      const tar = spawn("tar", ["-cf", "-", "-C", dirname(source.path), basename(source.path)], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      produced = exitOf(tar, missingTar);
      void (async () => {
        for await (const chunk of tar.stdout!) await bytes.push(chunk as Uint8Array);
      })().finally(bytes.end);
    } else
      produced = pumpJob(readSession, { stdout: bytes.push, stderr, stdin: null })
        .then(exitCodeOf)
        .finally(bytes.end);
    let consumed: Promise<number>;
    if (writeSession === null) {
      mkdirSync(sink.path, { recursive: true });
      const tar = spawn("tar", ["-xf", "-", "-C", sink.path], { stdio: ["pipe", "inherit", "inherit"] });
      consumed = Promise.all([exitOf(tar, missingTar), writeAll(bytes, tar.stdin!)]).then(([code]) => code);
    } else
      consumed = pumpJob(writeSession, { stdout: remote.io.write, stderr, stdin: bytes }).then(exitCodeOf);
    const [read, written] = await Promise.all([produced, consumed]);
    return read !== 0 ? read : written;
  } finally {
    for (const session of sessions) session.close();
  }
}

// ── jobs ────────────────────────────────────────────────────────────────────

const JOB_COMMANDS = ["logs", "attach", "stop"] as const;
type JobCommand = (typeof JOB_COMMANDS)[number];
export const isJobCommand = (value: string | undefined): value is JobCommand =>
  JOB_COMMANDS.some((command) => command === value);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** How often `jobs logs --follow` and `asks wait` read again. */
const POLL_MS = 2000;

/**
 * `kitshn jobs <card> [<jobId>]`, `kitshn jobs logs|attach|stop <card> <jobId>`. A machine name stands for its place
 * card. `logs` reads the spool of the machine; `--follow` reads until the Job ends.
 */
export async function jobs(
  remote: Remote,
  command: JobCommand | null,
  args: readonly string[],
  flags: { readonly json: boolean; readonly follow: boolean; readonly stdin: boolean },
) {
  const { client, io } = remote;
  const [target, jobId] = args;
  if (target === undefined) return usage("jobs needs a machine or a card.");
  const cardId = await cardOf(client, target);
  if (command === null && jobId === undefined) {
    const data = await callData(client, "jobs.list", { cardId });
    const rows = isRecord(data) ? list(data["jobs"]) : [];
    if (flags.json) io.out(JSON.stringify(rows));
    else
      for (const job of rows) {
        const end = typeof job["exitCode"] === "number" ? ` exit ${job["exitCode"]}` : "";
        const when = typeof job["createdAt"] === "number" ? new Date(job["createdAt"]).toISOString() : "";
        io.out(
          [
            text(job["jobId"]),
            text(job["kind"]),
            `${text(job["state"])}${end}`,
            text(job["callerName"]),
            when,
            text(job["summary"]),
          ]
            .filter((part) => part !== "")
            .join("  "),
        );
      }
    return EXIT.ok;
  }
  if (jobId === undefined) return usage(`jobs ${command} needs a Job id.`);
  switch (command) {
    case null:
      io.out(JSON.stringify(await callData(client, "jobs.get", { cardId, jobId }), null, 2));
      return EXIT.ok;
    case "stop":
      await callData(client, "jobs.stop", { cardId, jobId }, remote.call);
      io.err(`kitshn: stopped ${jobId}.`);
      return EXIT.ok;
    case "attach": {
      const route = await sessionRoute(remote);
      const key = await sessionKey();
      const data = await callData(client, "jobs.attach", { cardId, jobId, key: key.thumbprint }, remote.call);
      return runJobSession(
        io,
        await openSession(remote, grantOf("jobs.attach", data), key, route),
        flags.stdin,
      );
    }
    case "logs": {
      const encoder = new TextEncoder();
      const stderr = stderrOf(io);
      let from = { out: 0, err: 0 };
      for (;;) {
        const data = await callData(client, "jobs.output", { cardId, jobId, from }, remote.call);
        if (!isRecord(data) || !isRecord(data["next"])) return fail("jobs.output answered no output.");
        const out = text(data["out"]);
        const err = text(data["err"]);
        if (out !== "") await io.write(encoder.encode(out));
        if (err !== "") await stderr(encoder.encode(err));
        from = { out: Number(data["next"]["out"]), err: Number(data["next"]["err"]) };
        if (data["done"] === true) return EXIT.ok;
        if (out === "" && err === "") {
          if (!flags.follow) return EXIT.ok;
          await sleep(POLL_MS);
        }
      }
    }
  }
}

// ── asks ────────────────────────────────────────────────────────────────────

/** The id of an Ask, or of the `/ask/<askId>` link that a command printed. */
export function askIdOf(value: string): string {
  if (!URL.canParse(value)) return value;
  const parts = new URL(value).pathname.split("/");
  return decodeURIComponent(parts[parts.indexOf("ask") + 1] ?? "") || usage(`${value} is no /ask link.`);
}

/** `kitshn asks`: your pending Asks and the Asks that you can answer. */
export async function asks(remote: Remote, json: boolean) {
  const { myAsks, asksToAnswer } = await readState(remote.client);
  if (json) return void remote.io.out(JSON.stringify({ myAsks, asksToAnswer }));
  const line = (ask: AskRef) =>
    `${ask.id}  ${ask.op}  ${ask.text}  (${ask.callerName} → ${ask.approverName})`;
  remote.io.out(myAsks.length === 0 ? "Your Asks: none" : "Your Asks:");
  for (const ask of myAsks) remote.io.out(`  ${line(ask)}`);
  remote.io.out(asksToAnswer.length === 0 ? "To answer: none" : "To answer:");
  for (const ask of asksToAnswer) remote.io.out(`  ${line(ask)}`);
}

/**
 * `kitshn asks wait <askId|link> [--timeout <s>]`: reads `ask.read` until the Ask is answered. Exits 0 when approved
 * (run the same command again), 1 when denied or expired, and 3 when it still waits at the timeout.
 */
export async function waitAsk(remote: Remote, value: string, timeoutMs: number | null, json: boolean) {
  const askId = askIdOf(value);
  const until = timeoutMs === null ? null : Date.now() + timeoutMs;
  for (;;) {
    const data = await callData(remote.client, "ask.read", { askId });
    const state = isRecord(data) ? text(data["state"]) : "";
    const expiresAt = isRecord(data) && typeof data["expiresAt"] === "number" ? data["expiresAt"] : 0;
    const deadline = Math.min(until ?? expiresAt, expiresAt);
    if (state !== "pending" || Date.now() >= deadline) {
      remote.io.out(json ? JSON.stringify(data) : `${state}: ${isRecord(data) ? text(data["next"]) : ""}`);
      return state === "approved" ? EXIT.ok : state === "pending" ? EXIT.asked : EXIT.failed;
    }
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

// ── login ───────────────────────────────────────────────────────────────────

/** The session host of the first machine that has one: any of them gives the token of the `kitshn sessions` app. */
function anySessionHost(plugins: unknown): string | null {
  if (!isRecord(plugins) || !isRecord(plugins["runtime"])) return null;
  const zone = plugins["runtime"]["zone"];
  if (typeof zone !== "string") return null;
  for (const machine of list(plugins["machines"])) {
    const host = sessionHostname(text(machine["placeId"]), zone);
    if (host !== null) return host;
  }
  return null;
}

/**
 * `kitshn login [--passkey]`: the Access login of a person to the kitshn host, then to the `kitshn sessions` app (one
 * app for every session host, so one token opens a Session to each), and with `--passkey` to the passkey route.
 */
export async function login(
  server: string,
  io: CliIo,
  fetcher: Fetch,
  store: LoginStore,
  accessLogin: (url: string) => Promise<string>,
  passkey: boolean,
) {
  const origin = new URL(server).origin;
  io.err(`kitshn: log in to ${origin} in the browser.`);
  const kitshn = await accessLogin(`${origin}/`);
  const client = opClient(server, async () => ({ [ACCESS_TOKEN_HEADER]: kitshn }), fetcher);
  const host = anySessionHost(await callData(client, "plugins.list", {}));
  const sessions = host === null ? null : await accessLogin(`https://${host}/`);
  const passkeyToken = passkey ? await accessLogin(`${origin}/op/passkey/`) : null;
  const where = await store.write(origin, { kitshn, sessions, passkey: passkeyToken });
  const email = jwtClaims(kitshn).email;
  io.out(
    `kitshn: logged in to ${origin}${email === null ? "" : ` as ${email}`}. The tokens are in ${where}.`,
  );
  if (host === null)
    io.err(
      "kitshn: no machine has a session host yet. Run kitshn login again after one joins, to open Sessions.",
    );
  return EXIT.ok;
}

// ── logs --live ─────────────────────────────────────────────────────────────

/**
 * The live logs of a card: `<plugin>.logs_live` answers a Pass (a `session` op, such as `compose.logs_live`) or the
 * `wss:` address of a tail of its own (`cf-app.logs_live`).
 */
export async function logsLive(
  remote: Remote,
  kind: string,
  cardId: string,
  follow: (url: string) => Promise<void>,
) {
  const name = `${kind}.logs_live`;
  const key = await sessionKey();
  const data = await callData(remote.client, name, { cardId, key: key.thumbprint }, remote.call);
  if (isRecord(data) && data["kind"] === "session") {
    const session = await openSession(remote, grantOf(name, data), key, await sessionRoute(remote));
    return runJobSession(remote.io, session, false);
  }
  if (isRecord(data) && typeof data["url"] === "string" && data["url"].startsWith("wss://")) {
    await follow(data["url"]);
    return EXIT.ok;
  }
  return fail(`${name} answered neither a Pass nor a wss address.`);
}
