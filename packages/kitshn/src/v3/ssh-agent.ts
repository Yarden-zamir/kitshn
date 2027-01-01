// `kitshn ssh-agent`: a local SSH agent whose keys live on another machine. ssh and git talk to a Unix socket here;
// each key list is `ssh-agent.identities` and each signature is `ssh-agent.sign` on the target machine (the built-in
// `ssh-agent` plugin of its daemon), behind the grant and Ask of that machine. No private key comes here.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CliError, errorText, fail } from "../cli-error.ts";
import {
  SSH_AGENT_SOCKET_PREFIX,
  SSH_IDENTITIES_OP,
  SSH_SIGN_OP,
  type SshSignInput,
  base64Of,
  bytesOfBase64,
  concatBytes,
  describeSignPayload,
  failureMessage,
  fingerprintOf,
  frame,
  identitiesAnswer,
  keyTypeOf,
  parsePublicKeyLine,
  parseRequest,
  publicKeyLine,
  sanitizeTerminalText,
  signResponse,
  takeFrames,
} from "../ssh-agent.ts";
import { managedKeyPath, writeManagedKey } from "../ssh-key.ts";
import { nextOf, withApprovals } from "./approval.ts";
import type { CallOptions } from "./client.ts";
import { WAIT_FLAG } from "./commands.ts";
import { AskedError, EXIT, askUrlOf, callData, dataOf, isRecord, usage, type CliIo } from "./common.ts";
import { clockTime, exitOf, listen, machineOf, pollAsk, type Place, type Remote } from "./remote.ts";
import { EACH_ASKS } from "@kitshn/core/client";

export const SSH_AGENT_OPTIONS = {
  server: { type: "string" },
  passkey: { type: "boolean" },
  intent: { type: "string" },
  target: { type: "string" },
  socket: { type: "string" },
  "ask-timeout": { type: "string" },
  [WAIT_FLAG]: { type: "string" },
  for: { type: "string" },
  key: { type: "string" },
  env: { type: "boolean" },
  data: { type: "string" },
  comment: { type: "string" },
  force: { type: "boolean" },
  json: { type: "boolean" },
} as const;

/** How long a signature waits for its Ask by default. */
export const ASK_TIMEOUT_MS = 120_000;
/** A client that sends part of a message and then nothing for this long is dropped. */
export const FRAME_STALL_MS = 30_000;
/** A client may queue at most this many requests; one that queues more is dropped. */
const MAX_QUEUED = 16;

/** Whether `argv` is `ssh-agent init` or `ssh-agent list` with no `--target`: both read only local files. */
export function isLocalSshAgent(argv: readonly string[]): boolean {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: SSH_AGENT_OPTIONS,
    allowPositionals: true,
    strict: false,
  });
  return (
    positionals[0] === "ssh-agent" &&
    (positionals[1] === "init" || (positionals[1] === "list" && values.target === undefined))
  );
}

/** Single quotes for a POSIX shell. */
const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * `kitshn ssh-agent ...` with its own flags (`--env` is a switch here, not `KEY=VALUE`). `own`: the words before
 * `--`, `tail`: the command after it. `connect` makes the client of a server from `--server`, `--passkey` and
 * `--intent`.
 */
export async function sshAgentCommand(
  own: readonly string[],
  tail: readonly string[],
  io: CliIo,
  connect: (server: string | undefined, call: CallOptions, wait: string | undefined) => Remote,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...own], options: SSH_AGENT_OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    return usage(errorText(error));
  }
  const { values, positionals } = parsed;
  const sub = positionals[1];
  const data = () =>
    resolve(
      io.cwd,
      values.data ??
        io.daemonData ??
        usage(
          "Name the data folder of the daemon with --data, or run the kitshn of the joined machine, which knows it.",
        ),
    );
  if (positionals.length > 2) return usage(`ssh-agent takes no ${positionals.slice(2).join(" ")}.`);
  if (sub === "init" || (sub === "list" && values.target === undefined)) {
    if (tail.length > 0) return usage(`ssh-agent ${sub} runs no command.`);
    return sub === "init"
      ? init(io, data(), values.comment ?? `kitshn@${hostname()}`, values.force ?? false)
      : listLocal(io, data(), values.json ?? false);
  }
  if (sub !== undefined && sub !== "list")
    return usage(`ssh-agent takes init, list or --target <machine>, not ${sub}.`);
  const target =
    values.target ?? usage("ssh-agent needs --target <machine>: the machine that holds the keys.");
  const remote = connect(
    values.server,
    {
      passkey: values.passkey ?? false,
      ...(values.intent === undefined ? {} : { intent: values.intent }),
    },
    values[WAIT_FLAG],
  );
  if (sub === "list") return listRemote(remote, target, values.json ?? false);
  const seconds = Number(values["ask-timeout"] ?? ASK_TIMEOUT_MS / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return usage("--ask-timeout takes seconds.");
  if (values.env === true && tail.length > 0)
    return usage("--env prints the socket for a shell; with -- <command>, the command gets it itself.");
  return serve(remote, target, {
    socket: values.socket === undefined ? null : resolve(io.cwd, values.socket),
    askTimeoutMs: Math.round(seconds * 1000),
    env: values.env ?? false,
    command: tail,
    purpose: purposeOf(values.for, tail),
    key: values.key ?? null,
  });
}

type Purpose = "ssh-auth" | "sshsig";
const LOGINS = new Set(["ssh", "scp", "sftp", "rsync", "mosh"]);
const GIT_TAKES_A_WORD = new Set(
  "-C -c --git-dir --work-tree --namespace --super-prefix --config-env --attr-source".split(" "),
);

/** What the key is for: as `--for` says, or as the command shows. Null: nobody can tell. */
export function purposeOf(named: string | undefined, command: readonly string[]): Purpose | null {
  if (named !== undefined)
    return named === "login" ? "ssh-auth" : named === "sign" ? "sshsig" : usage("--for takes login or sign.");
  const [program = "", ...args] = command;
  const name = basename(program);
  if (LOGINS.has(name)) return "ssh-auth";
  if (name !== "git") return null;
  // The options of git itself come first, and some of them take the next word.
  let at = 0;
  while (args[at]?.startsWith("-")) at += GIT_TAKES_A_WORD.has(args[at]!) ? 2 : 1;
  const verb = args[at] ?? "";
  if (/^(commit|tag|merge|rebase)$/.test(verb)) return "sshsig";
  // A signed push or a pull that signs its merge needs both, so only the caller can say it.
  return /^(push|pull|fetch|clone|ls-remote)$/.test(verb) ? "ssh-auth" : null;
}

/**
 * With combined approvals, kitshn asks before SSH starts, because the other side waits only a moment. Answers the one key
 * that they opened, or null for anybody who signs without them: then each signature goes its own way, as ever.
 */
async function approvedKey(remote: Remote, machine: Place, { purpose, key }: ServeOptions) {
  const { client, io } = remote;
  const input = {
    cardId: machine.placeId,
    purpose: purpose ?? "ssh-auth",
    ...(key === null ? {} : { fingerprint: key }),
  };
  const first = await client.call("exec.ssh_key", input, { noAsk: true });
  const several = !first.ok && "error" in first && first.error.message === EACH_ASKS;
  const open = first.ok && isRecord(first.data) && first.data["endsAt"] !== undefined;
  if (!first.ok && "error" in first) {
    // Whoever has to ask reads why nobody was asked. Without one key, the command could only fail.
    if (first.error.code === "invalid") return fail(first.error.message);
    if (first.error.code === "paused") io.err(`kitshn: ${first.error.message}`);
  }
  if (!several && !open) return null;
  if (purpose === null)
    return usage(
      "This key needs approvals, and they are for one thing. Say which with --for login (ssh, git push) or --for sign (git commit -S).",
    );
  const data = open ? first.data : await callData(withApprovals(remote).client, "exec.ssh_key", input);
  if (!isRecord(data) || typeof data["keyBlob"] !== "string") return fail("exec.ssh_key answered no key.");
  const keyBlob = bytesOfBase64(data["keyBlob"]);
  const comment = typeof data["comment"] === "string" ? data["comment"] : "";
  if (typeof data["endsAt"] === "number")
    io.err(`kitshn: ${machine.name} signs until ${clockTime(data["endsAt"])}, as approved.`);
  return { keyBlob, comment, fingerprint: await fingerprintOf(keyBlob) } satisfies Listed;
}

// ── init and list ───────────────────────────────────────────────────────────

async function init(io: CliIo, data: string, comment: string, force: boolean): Promise<number> {
  let key;
  try {
    key = writeManagedKey(data, comment, force);
  } catch (error) {
    throw new CliError(errorText(error));
  }
  io.out(publicKeyLine(key.keyBlob, comment));
  io.err(
    `kitshn: wrote ${managedKeyPath(data)} (${await fingerprintOf(key.keyBlob)}). Add the line above to`,
  );
  io.err(
    "authorized_keys, or to GitHub as a signing key. The daemon of this machine offers it from its next call.",
  );
  return EXIT.ok;
}

interface Listed {
  readonly keyBlob: Uint8Array;
  readonly comment: string;
  readonly fingerprint: string;
}

async function printKeys(io: CliIo, keys: readonly Listed[], json: boolean) {
  if (json)
    return io.out(
      JSON.stringify(
        keys.map((key) => ({
          fingerprint: key.fingerprint,
          type: keyTypeOf(key.keyBlob),
          comment: key.comment,
        })),
      ),
    );
  if (keys.length === 0) io.err("kitshn: no SSH keys.");
  for (const key of keys)
    io.out(
      `${key.fingerprint} ${sanitizeTerminalText(key.comment)} (${sanitizeTerminalText(keyTypeOf(key.keyBlob))})`,
    );
}

async function listLocal(io: CliIo, data: string, json: boolean): Promise<number> {
  const path = `${managedKeyPath(data)}.pub`;
  if (!existsSync(path)) {
    await printKeys(io, [], json);
    if (!json) io.err(`kitshn: ${path} does not exist. Run kitshn ssh-agent init to make a key.`);
    return EXIT.ok;
  }
  const { keyBlob, comment } = parsePublicKeyLine(readFileSync(path, "utf8"));
  await printKeys(io, [{ keyBlob, comment, fingerprint: await fingerprintOf(keyBlob) }], json);
  return EXIT.ok;
}

/** Calls `op` and waits for an Ask if needed, cancelling the Ask on timeout or abort so none lingers pending. */
async function callWithAsk(
  remote: Remote,
  op: string,
  input: object,
  label: string,
  askTimeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const { client, io } = remote;
  if (signal?.aborted) return fail(`cancelled ${label} before sending`);
  // SSH or Git needs it now, so it asks without a reason too.
  const asks = { asks: true } as const;
  let answer = await client.call(op, input, asks);
  if (!answer.ok && "askId" in answer) {
    const { askId } = answer;
    io.err(`kitshn: ${op} (${label}) waits for approval: ${askUrlOf(client.server, answer)}`);
    const { state, data, problem } = await pollAsk(remote, askId, askTimeoutMs, signal);
    if (state !== "approved") {
      if (state === "pending" || state === "aborted") {
        await client.call("ask.cancel", { askId }).catch(() => {});
      }
      return fail(
        state === "aborted"
          ? `cancelled ${label} after the client disconnected`
          : problem !== undefined
            ? `could not read the Ask of ${label}: ${problem}`
            : state === "pending"
              ? `the Ask of ${label} got no answer in ${askTimeoutMs / 1000} s`
              : `${label}: ${(isRecord(data) && nextOf(data)) || `the Ask is ${state}`}`,
      );
    }
    if (signal?.aborted) return fail(`cancelled ${label} after approval`);
    // The approval binds this exact input, so the same call now runs once.
    answer = await client.call(op, input, asks);
  }
  return dataOf(client, op, answer);
}

/** The keys that `machine` offers to the agent, which waits for an approval by itself. */
async function remoteKeys(
  remote: Remote,
  machine: Place,
  askTimeoutMs: number,
  signal?: AbortSignal,
): Promise<Listed[]> {
  const data = await callWithAsk(
    remote,
    SSH_IDENTITIES_OP,
    { cardId: machine.placeId },
    `list keys on ${machine.name}`,
    askTimeoutMs,
    signal,
  );
  return listedKeys(data);
}

/** The keys that a machine answered, checked: each blob must be base64 and its fingerprint is computed here. */
async function listedKeys(data: unknown): Promise<Listed[]> {
  const identities = isRecord(data) ? data["identities"] : undefined;
  if (!Array.isArray(identities)) return fail(`${SSH_IDENTITIES_OP} answered no identities.`);
  return Promise.all(
    identities.map(async (identity) => {
      if (!isRecord(identity) || typeof identity["keyBlob"] !== "string")
        return fail(`${SSH_IDENTITIES_OP} answered a key with no keyBlob.`);
      const keyBlob = bytesOfBase64(identity["keyBlob"]);
      const comment = typeof identity["comment"] === "string" ? identity["comment"] : "";
      return { keyBlob, comment, fingerprint: await fingerprintOf(keyBlob) };
    }),
  );
}

async function listRemote(remote: Remote, target: string, json: boolean): Promise<number> {
  const machine = await machineOf(remote.client, target);
  const { client } = withApprovals(remote);
  const data = await callData(client, SSH_IDENTITIES_OP, { cardId: machine.placeId }).catch(
    (error: unknown) => {
      // `runCli` does not read the flags of this command, so it does not know about --json.
      if (json && error instanceof AskedError) remote.io.out(JSON.stringify(error.json));
      throw error;
    },
  );
  await printKeys(remote.io, await listedKeys(data), json);
  return EXIT.ok;
}

// ── The agent ───────────────────────────────────────────────────────────────

/** Signs `data` with `keyBlob` on `machine`, waiting for an Ask up to `askTimeoutMs`. */
async function remoteSign(
  remote: Remote,
  machine: Place,
  request: { readonly keyBlob: Uint8Array; readonly data: Uint8Array; readonly flags: number },
  askTimeoutMs: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const { io } = remote;
  const input: SshSignInput & { readonly cardId: string } = {
    cardId: machine.placeId,
    fingerprint: await fingerprintOf(request.keyBlob),
    keyBlob: base64Of(request.keyBlob),
    data: base64Of(request.data),
    flags: request.flags,
    ...(await describeSignPayload(request.data, request.keyBlob)),
  };
  const data = await callWithAsk(remote, SSH_SIGN_OP, input, input.summary, askTimeoutMs, signal);
  const signature = isRecord(data) ? data["signature"] : undefined;
  if (typeof signature !== "string") return fail(`${SSH_SIGN_OP} answered no signature.`);
  io.err(`kitshn: signed ${input.summary} with ${input.fingerprint} on ${machine.name}`);
  return bytesOfBase64(signature);
}

/** The reply to one client message. Every failure is `SSH_AGENT_FAILURE`, with its reason on stderr. */
async function reply(
  remote: Remote,
  machine: Place,
  message: Uint8Array,
  askTimeoutMs: number,
  signal: AbortSignal,
  /** The one key that several people approved. */
  approved: Listed | null,
) {
  try {
    const request = parseRequest(message);
    if (request.type === "identities")
      return identitiesAnswer(
        approved ? [approved] : await remoteKeys(remote, machine, askTimeoutMs, signal),
      );
    if (request.type === "sign")
      return signResponse(await remoteSign(remote, machine, request, askTimeoutMs, signal));
    // Adding, removing, locking and every extension stay refused: the keys live on the target machine.
    return failureMessage();
  } catch (error) {
    remote.io.err(`kitshn: ssh-agent: ${errorText(error)}`);
    return failureMessage();
  }
}

/** Reads framed messages from one client and answers them in order; stops work when the client leaves. */
function serveClient(
  socket: Socket,
  signal: AbortSignal,
  answer: (message: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>,
  log: (line: string) => void,
) {
  const clientAbort = new AbortController();
  const abortClient = () => clientAbort.abort();
  signal.addEventListener("abort", abortClient, { once: true });
  let buffer: Uint8Array = new Uint8Array(0);
  let queued = 0;
  let chain = Promise.resolve();
  let stall: ReturnType<typeof setTimeout> | undefined;
  const drop = (why: string) => {
    log(`kitshn: ssh-agent dropped a client: ${why}`);
    socket.destroy();
  };
  socket.on("error", () => {});
  socket.on("close", () => {
    clearTimeout(stall);
    signal.removeEventListener("abort", abortClient);
    clientAbort.abort();
  });
  socket.on("data", (chunk: Uint8Array) => {
    let messages: Uint8Array[];
    try {
      ({ messages, rest: buffer } = takeFrames(concatBytes(buffer, chunk)));
    } catch (error) {
      return drop(errorText(error));
    }
    clearTimeout(stall);
    if (buffer.byteLength > 0)
      stall = setTimeout(() => drop(`half a message for ${FRAME_STALL_MS / 1000} s`), FRAME_STALL_MS);
    if (queued + messages.length > MAX_QUEUED) return drop(`more than ${MAX_QUEUED} requests at once`);
    for (const message of messages) {
      queued++;
      chain = chain.then(async () => {
        try {
          if (socket.destroyed || clientAbort.signal.aborted) return;
          const bytes = await answer(message, clientAbort.signal);
          if (!socket.destroyed && !clientAbort.signal.aborted) socket.write(frame(bytes));
        } finally {
          queued--;
        }
      });
    }
  });
}

/**
 * Makes the folder of a socket that `--socket` names: created 0700 when missing, else it must be a folder of this user
 * that no one else may enter. A stale socket goes; a live one fails, so two agents never share a path.
 */
async function prepareSocket(path: string) {
  const folder = dirname(path);
  if (!existsSync(folder)) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  if (!stat.isDirectory()) return fail(`${folder} is no folder.`);
  if ((stat.mode & 0o077) !== 0 || (process.getuid !== undefined && stat.uid !== process.getuid()))
    return fail(`${folder} is open to other users: put the socket in a folder of yours with mode 0700.`);
  if (!existsSync(path)) return;
  if (!lstatSync(path).isSocket()) return fail(`${path} exists and is no socket.`);
  const live = await new Promise<boolean>((done) => {
    const probe = createConnection(path);
    probe.on("connect", () => {
      probe.destroy();
      done(true);
    });
    probe.on("error", () => done(false));
  });
  if (live) return fail(`an agent already listens on ${path}.`);
  rmSync(path, { force: true });
}

interface ServeOptions {
  readonly socket: string | null;
  readonly askTimeoutMs: number;
  /** How long to wait before the start, if the caller says it. Several people need longer than one signature may wait. */
  readonly env: boolean;
  readonly command: readonly string[];
  readonly purpose: Purpose | null;
  /** The fingerprint of the key, for a machine that offers several. */
  readonly key: string | null;
}

async function serve(remote: Remote, target: string, options: ServeOptions): Promise<number> {
  const { io } = remote;
  if (process.platform === "win32")
    return fail(
      "kitshn ssh-agent serves a Unix socket, and the OpenSSH of Windows reads a named pipe. Run it on Linux or macOS, or in WSL.",
    );
  const machine = await machineOf(remote.client, target);
  if (!machine.connected)
    io.err(`kitshn: ${machine.name} is offline now: each signature fails until it is back.`);
  const approved = await approvedKey(remote, machine, options);
  const temp = options.socket === null ? mkdtempSync(join(tmpdir(), `${SSH_AGENT_SOCKET_PREFIX}-`)) : null;
  const path = temp === null ? options.socket! : join(temp, "agent.sock");
  const sockets = new Set<Socket>();
  const serverAbort = new AbortController();
  let server: Server | null = null;
  let child: ChildProcess | null = null;
  let bound = false;
  let stop = () => {};
  try {
    if (temp === null) await prepareSocket(path);
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      serveClient(
        socket,
        serverAbort.signal,
        (message, clientSignal) =>
          reply(remote, machine, message, options.askTimeoutMs, clientSignal, approved),
        io.err,
      );
    });
    await listen(server, path);
    server.on("error", (error) => io.err(`kitshn: ssh-agent server error: ${errorText(error)}`));
    bound = true;
    chmodSync(path, 0o600);
    if (options.command.length > 0) {
      const [program, ...args] = options.command as [string, ...string[]];
      stop = io.onSignal?.((signal) => void child?.kill(`SIG${signal}`)) ?? (() => {});
      child = spawn(program, args, { stdio: "inherit", env: { ...io.env, SSH_AUTH_SOCK: path } });
      return await exitOf(child, `${program} is not on the PATH.`);
    }
    if (options.env) io.out(`SSH_AUTH_SOCK=${shellQuote(path)}; export SSH_AUTH_SOCK;`);
    io.err(`kitshn: ssh-agent for ${machine.name} listens on ${path}. Stop it with Ctrl-C.`);
    await new Promise<void>((done) => {
      stop = io.onSignal?.(() => done()) ?? (() => {});
    });
    return EXIT.ok;
  } finally {
    stop();
    serverAbort.abort();
    for (const socket of sockets) socket.destroy();
    server?.close();
    if (bound) rmSync(path, { force: true });
    if (temp !== null) rmSync(temp, { recursive: true, force: true });
  }
}
