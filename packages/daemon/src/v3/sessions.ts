// The session endpoint of this machine (docs/v3/architecture.md section 3). Clients open Sessions here:
// directly through the tunnel on the session host (`kitshn-s-<placeId>.<zone>`), or through the Worker proxy.
// 1. The request names a Pass. Without one, the endpoint answers 401 and opens nothing.
// 2. The endpoint sends `nonce`, the client answers `proof`, and the daemon redeems the Pass over `/connect`. The
//    Worker checks the Pass, the key proof, this machine and the rule, and answers the job spec. A refusal closes the
//    Session with `SESSION_CLOSE.pass`. No work starts before that answer.
// 3. The endpoint sends `ready` and runs the spec: a process in a job-shim (`run`, `action`), the output of a running
//    Job (`attach`), TCP streams to loopback ports (`ssh`, `forward`, `connect`), or a plugin op (`op`).
// Each sender keeps to the credit of the receiver (64 KiB per stream to start, which a `credit` frame widens to
// `STREAM_WINDOW_BYTES`), and both sides send a keepalive every 30 s. The client never names an argv or a port: both
// come from the spec that the Worker stored with the Pass.
import { createHash } from "node:crypto";
import type { CardId, JobId } from "@kitshn/core/client";
import {
  CHANNELS,
  CHECK_HEADER,
  GENERATION_HEADER,
  REPLY_HEADER,
  INITIAL_CREDIT_BYTES,
  KEEPALIVE_MS,
  SILENT_KEEPALIVES,
  PASS_PARAM,
  SESSION_CLOSE,
  SESSION_PATH,
  type SessionFrame,
  type SessionProof,
  decodeFrame,
  encodeFrame,
  newNonce,
  parseHandshake,
  sessionHostname,
} from "@kitshn/core/client";
import { secretValuesOf } from "@kitshn/core";
import { SessionDiagnostics, StreamWaiters, StreamWindows } from "../../../kitshn/src/v3/session.ts";
import { COPY_COMMAND, copyEndpoint } from "../../../kitshn/src/v3/send.ts";
import type { ServerWebSocket } from "bun";
import { chmodSync, rmSync } from "node:fs";
import { type Socket, connect as connectTcp } from "node:net";
import { loopback } from "./apphost.ts";
import type { ExecPort, MachineInfo } from "./connect.ts";
import type { ShimExit } from "./job-shim.ts";
import type { OpenRun } from "./deliveries.ts";
import { type JobHandle, type JobProcess, type JobSink, type Jobs, utf8Prefix } from "./jobs.ts";
import type { ExitStatus, MachinePlugin, OpContext, PluginHost } from "./plugin.ts";
import { projectOf } from "./plugins/compose.ts";
import {
  type JobSpec,
  OPEN_MAX,
  type Redeemed,
  SESSION_EXPOSURE_PLUGIN,
  type Service,
  UPDATE_REASON,
  type WaitResult,
  type WaitingUpdate,
  actionEnvProblem,
  noSuchJob,
} from "./protocol.ts";
import { errorText } from "./run.ts";
import { LARGE_BYTES } from "./session-health.ts";

/** A client that sends no proof in this time gets closed. */
const HANDSHAKE_MS = 10_000;
/** The largest stdout, stderr or stream payload in one frame. */
const CHUNK_BYTES = 64 * 1024;
/** A Session opens at most this many TCP streams at once. */
const MAX_STREAMS = 64;
/** The ping after the last frame of a Session. */
const LAST = "last";
const LARGE = new Uint8Array(LARGE_BYTES);
/** A Pass id: 32 random bytes in base64url (`newPassId`). */
const PASS_ID = /^[A-Za-z0-9_-]{43}$/;

/** What the daemon sends in `session-redeem`. The Pass id is a bearer secret until its key proof, so it never logs. */
export interface RedeemRequest {
  readonly passId: string;
  readonly nonce: string;
  readonly proof: { readonly signature: string; readonly jwk: unknown };
}

export interface SessionDeps {
  /** The connection of a Session broke, instead of a close by either end. */
  readonly broke?: () => void;
  readonly serviceContext?: (cardId: CardId) => { cwd: string; env: Record<string, string> } | null;
  readonly generation?: () => string | null;
  readonly authorized?: (id: JobId | null) => boolean;
  readonly jobs: Jobs;
  readonly host: PluginHost;
  /** Redeems a Pass over `/connect`, and waits for a connection during a Worker deploy (`redeemOverLink`). */
  readonly redeem: (request: RedeemRequest) => Promise<Redeemed>;
  readonly log: (text: string) => void;
  /** The folder where a command that names no `cwd` runs: the daemon user's home. */
  readonly home: string;
  /** What a command starts with. Read at each start, so it can be a getter. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The Compose project that serves a card now (`activeProjectOf`), for an Action of a Compose service. */
  readonly projectOf?: (cardId: CardId) => string;
}

type ProcessSpec = Extract<JobSpec, { kind: "run" | "action" }>;

/**
 * The process of a `run` or `action` spec: the environment of the daemon plus the variables of the spec. An Action
 * gets its variables only from its `--secrets` stores, and each name passes `actionEnvProblem` first, so no store
 * value changes how `docker` or the host program runs. An Action of a Compose service runs inside that service with
 * `docker compose exec -T`; its variables go by name (`-e NAME`), so their values stay off the argv, and `--` keeps
 * the service name from reading as a flag. The values of the store secrets that `secretKeys` names are masked in the
 * output (`maskValues`, K-1834); plain values and the caller's own variables are not. Throws when the spec breaks a
 * rule.
 */
export function processOf(
  spec: ProcessSpec,
  home: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  project: (cardId: CardId) => string = projectOf,
  serviceContext?: SessionDeps["serviceContext"],
): JobProcess {
  if (spec.kind === "action")
    for (const name of Object.keys(spec.env)) {
      const problem = actionEnvProblem(name);
      if (problem !== null) throw new Error(problem);
    }
  const base: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) base[name] = value;
  const all = { ...base, ...spec.env };
  const maskValues = secretValuesOf(spec.env, spec.secretKeys ?? []);
  const [program = "", ...args] = spec.argv;
  if (spec.kind === "action" && spec.service !== null)
    return {
      argv: [
        "docker",
        "compose",
        "-p",
        project(spec.cardId),
        "exec",
        "-T",
        ...(spec.cwd === null ? [] : ["-w", spec.cwd]),
        ...Object.keys(spec.env).flatMap((name) => ["-e", name]),
        "--",
        spec.service,
        program,
        ...args,
      ],
      cwd: home,
      env: all,
      stdin: spec.stdin,
      maskValues,
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    };
  const supervised = spec.kind === "action" && spec.supervised;
  const service = supervised ? serviceContext?.(spec.cardId) : null;
  if (supervised && !service) throw new Error("Deploy the service before running its Actions.");
  return {
    argv: [program, ...args],
    cwd: spec.cwd ?? service?.cwd ?? home,
    env: service ? { ...all, ...service.env } : all,
    stdin: spec.stdin,
    maskValues,
    ...(spec.kind === "action" && spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    ...(spec.kind === "run" && spec.script ? { script: spec.script } : {}),
  };
}

/** The close reason of a WebSocket holds at most 123 bytes of UTF-8. */
function closeReason(text: string): string {
  const bytes = new TextEncoder().encode(text).subarray(0, 123);
  return new TextDecoder().decode(bytes.subarray(0, utf8Prefix(bytes)));
}

/** What one kind of Session does with the frames of its client. */
interface SessionKind {
  frame(frame: SessionFrame, raw: Uint8Array): void;
  /** The Session closed, by either side. */
  closed(): void;
}

interface SessionData {
  readonly passId: string;
}

export class Session {
  readonly diagnostics: SessionDiagnostics | undefined;
  #backpressured = false;
  #phase: "proof" | "redeeming" | "open" | "closed" = "proof";
  readonly nonce = newNonce();
  /** The Job of the Pass, once the redeem answered. */
  jobId: JobId | null = null;
  /** The Job that an `attach` Session follows. */
  target: JobId | null = null;
  /** A plugin op of an external plugin speaks the frames itself: the daemon passes them through. */
  passthrough = false;
  /** The end of a Session with no process, for its Job (`Jobs.closeSession`); null for a process Session. */
  ownStatus: ExitStatus | null = null;
  /** A built-in op that goes on after its client left: until it ends, its Job runs and an update waits for it. */
  working = false;
  readonly #abort = new AbortController();
  #kind: SessionKind | null = null;
  readonly #sendCredit = new Map<number, number>();
  readonly #recvLeft = new Map<number, number>();
  /** Streams that ended: their output goes nowhere, and a write that waits for their credit ends. */
  readonly #dropped = new Set<number>();
  readonly #waiters = new StreamWaiters();
  readonly #windows = new StreamWindows();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  /** The keepalives that went out since the client was last heard. */
  #silent = 0;
  /** The reason of a close that waits until the client has everything (`end`). */
  #ending: string | null = null;

  constructor(
    private readonly ws: ServerWebSocket<SessionData>,
    private readonly deps: SessionDeps,
    private readonly onClose: (session: Session) => void,
  ) {
    if ((deps.env ?? process.env)["KITSHN_SESSION_DIAGNOSTICS"] === "1")
      this.diagnostics = new SessionDiagnostics("daemon", deps.log);
    ws.sendText(JSON.stringify({ type: "nonce", nonce: this.nonce }));
    this.#timer = setTimeout(() => this.close(SESSION_CLOSE.pass, "no proof came in time"), HANDSHAKE_MS);
  }

  get signal() {
    return this.#abort.signal;
  }

  get isClosed() {
    return this.#phase === "closed";
  }

  heard(pong?: string) {
    this.#silent = 0;
    if (this.#ending !== null && pong === LAST) this.close(SESSION_CLOSE.ended, this.#ending);
  }

  /**
   * Ends the Session of a client that went silent. The ping goes with each keepalive, as a browser answers it even for a
   * tab whose timers sleep, which sends no frame. The idle timer of Bun never ends one: each keepalive starts it again.
   */
  #keep() {
    if (this.#silent === SILENT_KEEPALIVES) return this.close(SESSION_CLOSE.ended, "the client went silent");
    this.#silent += 1;
    this.ws.ping(this.#ending === null ? undefined : LAST);
    this.send({ channel: "keepalive", stream: 0 });
  }

  message(data: string | Uint8Array) {
    const silent = this.#silent;
    this.heard();
    if (this.deps.authorized?.(this.jobId) === false)
      return this.close(SESSION_CLOSE.lease, "Machine policy expired.");
    if (this.#phase === "proof") {
      if (typeof data !== "string") return this.close(SESSION_CLOSE.protocol, "the proof comes first");
      const proof = parseHandshake(data, "proof");
      if (proof === null) return this.close(SESSION_CLOSE.pass, "no valid proof");
      clearTimeout(this.#timer);
      this.#phase = "redeeming";
      return void this.#redeem(proof);
    }
    if (this.#phase === "redeeming") return this.close(SESSION_CLOSE.protocol, "a message before ready");
    if (this.#phase !== "open") return;
    if (typeof data === "string") return this.close(SESSION_CLOSE.protocol, "a text message after ready");
    let frame: SessionFrame;
    try {
      frame = decodeFrame(data);
    } catch (error) {
      return this.close(SESSION_CLOSE.protocol, errorText(error));
    }
    this.diagnostics?.frame(frame, false);
    if (frame.channel === "keepalive") {
      // At the end only the last ping counts. A client whose pongs get lost on the way would keep the Session for ever.
      if (this.#ending !== null) this.#silent = silent;
      return;
    }
    if (this.passthrough) return this.#kind?.frame(frame, data);
    if (frame.channel === "credit") {
      this.#sendCredit.set(frame.stream, this.#credit(frame.stream) + frame.bytes);
      return this.#waiters.wake(frame.stream);
    }
    if (frame.channel === "stdin" && !this.#take(frame.stream, frame.bytes.byteLength))
      return this.close(
        SESSION_CLOSE.protocol,
        `the client sent more than its credit on stream ${frame.stream}`,
      );
    this.#kind?.frame(frame, data);
  }

  async #redeem(proof: SessionProof) {
    let redeemed: Redeemed;
    try {
      redeemed = await this.deps.redeem({
        passId: this.ws.data.passId,
        nonce: this.nonce,
        proof: { signature: proof.signature, jwk: proof.jwk },
      });
    } catch (error) {
      return this.close(SESSION_CLOSE.pass, errorText(error));
    }
    const failBeforeStart = () => {
      // An attach only follows a Job that another Session started.
      if (redeemed.spec.kind !== "attach") this.deps.jobs.failBeforeStart(redeemed.jobId);
    };
    if (this.#phase === "closed") return failBeforeStart();
    if (this.deps.authorized?.(redeemed.jobId) === false) {
      failBeforeStart();
      return this.close(SESSION_CLOSE.lease, "Machine policy expired.");
    }
    this.jobId = redeemed.jobId;
    this.#phase = "open";
    this.ws.sendText(JSON.stringify({ type: "ready" }));
    this.#keepalive = setInterval(() => this.#keep(), KEEPALIVE_MS);
    try {
      this.#kind = this.#start(redeemed.jobId, redeemed.spec);
    } catch (error) {
      failBeforeStart();
      if (this.ownStatus !== null) this.ownStatus = { code: null, signal: null };
      this.send({ channel: "exit", stream: 0, code: null, signal: null, error: errorText(error) });
      this.close(SESSION_CLOSE.ended, "the Session could not start");
    }
  }

  #start(jobId: JobId, spec: JobSpec): SessionKind {
    const { deps } = this;
    switch (spec.kind) {
      case "run":
      case "action": {
        if (
          spec.kind === "run" &&
          // The first line of a script can name any program, and never this one.
          !spec.script &&
          spec.argv[0] === COPY_COMMAND &&
          spec.stdin &&
          !spec.input &&
          spec.cwd === null &&
          !Object.keys(spec.env).length
        ) {
          deps.jobs.openSession(jobId);
          this.ownStatus = { code: null, signal: null };
          return builtinSession(this, async (input) => {
            await copyEndpoint(
              spec.argv,
              deps.home,
              input,
              (bytes) => this.write(0, "stdout", bytes),
              () => {
                this.signal.throwIfAborted();
                if (deps.authorized?.(jobId) === false) {
                  this.close(SESSION_CLOSE.lease, "Machine policy expired.");
                  throw new Error("Machine policy expired.");
                }
              },
            );
            return { code: 0, signal: null };
          });
        }
        const process = processOf(spec, deps.home, deps.env, deps.projectOf, deps.serviceContext);
        const input = spec.input ? exactInput(this, spec.input) : null;
        const kind = processSession(
          this,
          async (sink) => {
            try {
              const bytes = await input?.whole;
              const job = await deps.jobs.start(jobId, process, sink);
              // A command may end without reading all of it.
              if (bytes)
                void job
                  .stdin(bytes)
                  .then(() => job.endStdin())
                  .catch(() => {});
              return job;
            } catch (error) {
              deps.jobs.failBeforeStart(jobId);
              throw error;
            }
          },
          true,
        );
        return input ? input.before(kind) : kind;
      }
      case "attach": {
        this.target = spec.jobId;
        const handle = deps.jobs.get(spec.jobId);
        if (handle === null) throw new Error(`no process of the Job ${spec.jobId} runs on this machine`);
        return processSession(
          this,
          (sink) => {
            handle.attach(sink);
            return Promise.resolve(handle);
          },
          false,
        );
      }
      case "ssh":
      case "forward":
      case "connect":
        deps.jobs.openSession(jobId);
        this.ownStatus = { code: 0, signal: null };
        return dialSession(this, spec.ports);
      case "op":
        deps.jobs.openSession(jobId);
        this.ownStatus = { code: 0, signal: null };
        return opSession(this, deps, jobId, spec);
    }
  }

  send(frame: SessionFrame) {
    if (this.sendRaw(encodeFrame(frame))) this.diagnostics?.frame(frame, true, this.ws.getBufferedAmount());
  }

  /** Recheck on output too. After suspend, queued output can reach the socket before the lease timer runs. */
  sendRaw(frame: Uint8Array) {
    if (this.#phase !== "open") return;
    if (this.deps.authorized?.(this.jobId) === false)
      return this.close(SESSION_CLOSE.lease, "Machine policy expired.");
    // Bun queues -1 exactly once. Zero means dropped (every encoded frame has a header).
    const status = this.ws.sendBinary(frame);
    if (status === 0) {
      if (this.diagnostics) this.diagnostics.dropped++;
      this.close(1011, "Session transport dropped a frame");
      return false;
    }
    if (status === -1) {
      if (this.diagnostics) this.diagnostics.backpressure++;
      this.#backpressured = true;
    }
    return true;
  }

  drain() {
    this.#backpressured = false;
    this.#waiters.wakeAll();
  }

  #credit(stream: number) {
    return this.#sendCredit.get(stream) ?? INITIAL_CREDIT_BYTES;
  }

  /** Sends output on a stream within the credit of the client. Resolves when all of it went out, or on close. */
  async write(stream: number, channel: "stdout" | "stderr", bytes: Uint8Array): Promise<void> {
    let offset = 0;
    while (
      (offset < bytes.byteLength || this.#backpressured) &&
      this.#phase !== "closed" &&
      !this.#dropped.has(stream)
    ) {
      const credit = this.#credit(stream);
      if (credit <= 0 || this.#backpressured) {
        await this.#waiters.wait(stream, credit <= 0 ? this.diagnostics : undefined);
        continue;
      }
      const size = Math.min(credit, CHUNK_BYTES, bytes.byteLength - offset);
      this.send({ channel, stream, bytes: bytes.subarray(offset, offset + size) });
      this.#sendCredit.set(stream, credit - size);
      offset += size;
    }
  }

  /** Counts input of the client against its credit. False when it sent more than it had. */
  #take(stream: number, size: number): boolean {
    const left = this.#recvLeft.get(stream) ?? INITIAL_CREDIT_BYTES;
    if (size > left) return false;
    this.#recvLeft.set(stream, left - size);
    return true;
  }

  /** A new stream starts with fresh credit both ways. */
  openStream(stream: number) {
    this.#dropped.delete(stream);
    this.#sendCredit.delete(stream);
    this.#recvLeft.delete(stream);
  }

  /** A stream ended: its credit goes, and a write that waits for it returns. */
  dropStream(stream: number) {
    this.#dropped.add(stream);
    this.#sendCredit.delete(stream);
    this.#recvLeft.delete(stream);
    this.#windows.close(stream);
    this.#waiters.wake(stream);
  }

  /** Gives the client new credit on a stream, once `taken` bytes of its input went on. */
  grant(stream: number, taken: number) {
    this.#give(stream, this.#windows.taken(stream, taken));
  }

  /** Opens the window of a stream, so the client may send more than `INITIAL_CREDIT_BYTES` ahead. */
  widen(stream: number) {
    if (this.#phase === "open") this.#give(stream, this.#windows.open(stream));
  }

  #give(stream: number, bytes: number) {
    if (bytes <= 0 || this.#phase !== "open") return;
    this.#recvLeft.set(stream, (this.#recvLeft.get(stream) ?? INITIAL_CREDIT_BYTES) + bytes);
    this.send({ channel: "credit", stream, bytes });
  }

  /**
   * Closes the Session once the client has every frame before this. A socket that closes drops what is still on its way:
   * Bun after about 20 s, and each proxy in between by its own rule. So the close waits for the answer to a ping that goes
   * last, which every WebSocket client sends by itself. Without one it ends when the client closes, as each does at the
   * `exit`, or after some keepalives (`#keep`).
   */
  end(reason: string) {
    if (this.#phase !== "open") return this.close(SESSION_CLOSE.ended, reason);
    this.#ending ??= reason;
    if (this.ws.ping(LAST) === 0) this.close(SESSION_CLOSE.ended, reason);
  }

  /** Closes the Session from the daemon's side. */
  close(code: number, reason: string) {
    if (this.#phase === "closed") return;
    this.closed(code, true);
    this.ws.close(code, closeReason(reason));
  }

  /** The WebSocket closed: everything of the Session stops. */
  closed(code: number, local = false) {
    if (this.#phase === "closed") return;
    this.#phase = "closed";
    clearTimeout(this.#timer);
    clearInterval(this.#keepalive);
    this.#abort.abort();
    this.#windows.closeAll();
    this.#waiters.wakeAll();
    this.diagnostics?.close(code, local);
    this.#kind?.closed();
    if (!this.working) this.#settle();
  }

  /** The built-in op of the Session ended. */
  opEnded() {
    const wentOn = this.working && this.isClosed;
    this.working = false;
    if (wentOn) this.#settle();
    else this.end("the op ended");
  }

  #settle() {
    if (this.jobId !== null && this.ownStatus !== null)
      this.deps.jobs.closeSession(this.jobId, this.ownStatus);
    this.onClose(this);
  }
}

const exitFrame = (exit: ShimExit, stream = 0): SessionFrame => ({
  channel: "exit",
  stream,
  code: exit.code,
  signal: exit.signal,
  ...(exit.error !== undefined
    ? { error: exit.error }
    : exit.lost === true
      ? { error: "the job-shim is gone, so the end of the Job is unknown" }
      : {}),
});

/** A connected client can stay silent for ever, and its bytes stay in memory meanwhile. */
const INPUT_ARRIVES_MS = 5 * 60_000;

/**
 * The input of a command that somebody approved by its size and digest. It keeps the bytes until all arrived, and
 * `whole` fails for any other ones, so the command never starts.
 */
function exactInput(session: Session, expected: { readonly bytes: number; readonly sha256: string }) {
  const { promise: whole, resolve, reject } = Promise.withResolvers<Uint8Array>();
  const parts: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  const end = () => {
    ended = true;
    parts.length = 0;
    clearTimeout(timer);
  };
  const refuse = (why: string) => {
    end();
    reject(new Error(`${why}, so the command did not start. Run it again.`));
  };
  const timer = setTimeout(() => refuse("The input did not arrive within five minutes"), INPUT_ARRIVES_MS);
  const take = (frame: SessionFrame) => {
    if (frame.channel === "close") {
      const bytes = Buffer.concat(parts);
      if (size !== expected.bytes || createHash("sha256").update(bytes).digest("hex") !== expected.sha256)
        return refuse("The input is not the one that this command was asked with");
      end();
      return resolve(bytes);
    }
    if (frame.channel !== "stdin" || frame.bytes.byteLength === 0) return;
    if (size === 0) session.widen(0);
    size += frame.bytes.byteLength;
    if (size > expected.bytes)
      return refuse("The input is longer than the one that this command was asked with");
    parts.push(frame.bytes.slice());
    session.grant(0, frame.bytes.byteLength);
  };
  return {
    whole,
    before: (kind: SessionKind): SessionKind => ({
      frame(frame, raw) {
        if (frame.stream !== 0 || (frame.channel !== "stdin" && frame.channel !== "close"))
          return kind.frame(frame, raw);
        if (!ended) take(frame);
      },
      closed() {
        if (!ended) refuse("The Session closed before all of the input arrived");
        kind.closed();
      },
    }),
  };
}

/**
 * A process on stream 0: the Session that started it (`owner`), or one that attached. Closing the Session of its
 * owner stops the process (TERM, then KILL after the grace); an attached Session only stops following it.
 */
function processSession(
  session: Session,
  start: (sink: JobSink) => Promise<JobHandle>,
  owner: boolean,
): SessionKind {
  const sink: JobSink = {
    output: (bytes, channel) => session.write(0, channel, bytes),
    exit(exit) {
      session.send(exitFrame(exit));
      session.end("the Job ended");
    },
    replaced: () => session.close(SESSION_CLOSE.ended, "another Session attached to the Job"),
  };
  const handle = start(sink).then(
    (job) => {
      if (session.isClosed && owner) void job.signal("TERM");
      return job;
    },
    (error: unknown) => {
      session.send({ channel: "exit", stream: 0, code: null, signal: null, error: errorText(error) });
      session.end("the command did not start");
      return null;
    },
  );
  let widened = false;
  return {
    frame(frame) {
      if (frame.stream !== 0)
        return session.close(SESSION_CLOSE.protocol, "the Session of a process has stream 0 only");
      switch (frame.channel) {
        case "stdin": {
          // At the first stdin, as a client that sends it surely reads stream 0 by now: an older CLI drops the
          // credit of a stream that it does not read yet.
          if (!widened) {
            widened = true;
            session.widen(0);
          }
          const size = frame.bytes.byteLength;
          void handle.then((job) => job?.stdin(frame.bytes)).then(() => session.grant(0, size));
          return;
        }
        case "close":
          void handle.then((job) => job?.endStdin());
          return;
        case "signal":
          void handle.then((job) => job?.signal(frame.name));
          return;
        case "resize":
          // A Job has no terminal: an interactive shell goes through `exec.ssh`.
          return;
        default:
          return session.close(
            SESSION_CLOSE.protocol,
            `the Session of a process takes no ${frame.channel} frame`,
          );
      }
    },
    closed() {
      void handle.then((job) => {
        job?.detach(sink);
        if (owner && job?.running) void job.signal("TERM");
      });
    },
  };
}

/** One TCP stream of a dial Session. */
interface DialStream {
  readonly socket: Socket;
  /** The output of the port, in order; the `close` of the daemon goes after its last write. */
  chain: Promise<void>;
  /** The daemon sent `close`: the port finished writing, or the stream failed. */
  sentClose: boolean;
  /** The client sent `close`: it finished writing. */
  clientClosed: boolean;
}

/**
 * TCP streams to loopback ports: each `dial` opens one to a port of the spec, and nothing else. A stream half-closes
 * (section 3): a `close` says that its sender finished writing, so the receiver ends that direction and
 * keeps the other one, as TCP does. The stream ends when both sides sent `close`, or on an error of either side: the
 * side that failed sends `exit` with the error and `close`, and the daemon drops the TCP connection. A refused `dial`
 * gets the same `exit` and `close`.
 */
function dialSession(session: Session, ports: readonly number[]): SessionKind {
  const streams = new Map<number, DialStream>();
  const fail = (stream: number, error: string) => {
    session.send({ channel: "exit", stream, code: null, signal: null, error });
    session.send({ channel: "close", stream });
  };
  /**
   * The stream is over: its number is free for the next `dial`, and a late event of its old socket (its `close`, a
   * write callback) never touches a new stream of the same number.
   */
  const finish = (stream: number, entry: DialStream) => {
    if (streams.get(stream) !== entry) return;
    streams.delete(stream);
    session.dropStream(stream);
  };
  const current = (stream: number, entry: DialStream) => streams.get(stream) === entry;
  return {
    frame(frame) {
      switch (frame.channel) {
        case "dial": {
          const { stream, port } = frame;
          if (streams.has(stream))
            return session.close(SESSION_CLOSE.protocol, `the stream ${stream} is open`);
          if (!ports.includes(port)) return fail(stream, `the port ${port} is not part of this Session`);
          if (streams.size >= MAX_STREAMS)
            return fail(stream, `a Session opens at most ${MAX_STREAMS} streams`);
          // Half-open: the end of one direction leaves the other one open.
          const socket = connectTcp({ ...loopback(port), allowHalfOpen: true });
          const entry: DialStream = {
            socket,
            chain: Promise.resolve(),
            sentClose: false,
            clientClosed: false,
          };
          streams.set(stream, entry);
          session.openStream(stream);
          // The client reads the stream since before its `dial`.
          session.widen(stream);
          const sendClose = () => {
            if (entry.sentClose || !current(stream, entry)) return;
            entry.sentClose = true;
            session.send({ channel: "close", stream });
            if (entry.clientClosed) finish(stream, entry);
          };
          socket.on("data", (chunk: Buffer) => {
            socket.pause();
            entry.chain = entry.chain
              .then(() => (current(stream, entry) ? session.write(stream, "stdout", chunk) : undefined))
              .finally(() => socket.resume());
          });
          // The port finished writing; the client may still write to it.
          socket.on("end", () => (entry.chain = entry.chain.then(sendClose)));
          // The client hears the error even when the port had finished writing: its upload failed. A second `close`
          // never goes, since the client may take the number again once it has both.
          socket.on("error", (error) => {
            if (current(stream, entry)) {
              session.send({
                channel: "exit",
                stream,
                code: null,
                signal: null,
                error: `localhost:${port}: ${errorText(error)}`,
              });
              if (!entry.sentClose) session.send({ channel: "close", stream });
              entry.sentClose = true;
            }
            finish(stream, entry);
            socket.destroy();
          });
          socket.on("close", () => {
            entry.chain = entry.chain.then(() => {
              sendClose();
              finish(stream, entry);
            });
          });
          return;
        }
        case "stdin": {
          const entry = streams.get(frame.stream);
          if (entry === undefined || entry.clientClosed || entry.socket.destroyed) return;
          const size = frame.bytes.byteLength;
          entry.socket.write(frame.bytes, () => {
            if (current(frame.stream, entry)) session.grant(frame.stream, size);
          });
          return;
        }
        case "close": {
          const entry = streams.get(frame.stream);
          if (entry === undefined || entry.clientClosed) return;
          // The client finished writing: the port gets its end after the writes in flight, and its output still
          // flows back.
          entry.clientClosed = true;
          entry.socket.end();
          if (entry.sentClose) finish(frame.stream, entry);
          return;
        }
        case "exit": {
          // The local socket of the client failed: it sends `exit` with the error, then `close`. Only that
          // stream ends: its TCP connection goes, and nothing more goes back on it.
          if (frame.stream === 0)
            return session.close(SESSION_CLOSE.protocol, "a stream Session takes no exit on stream 0");
          const entry = streams.get(frame.stream);
          if (entry === undefined) return;
          finish(frame.stream, entry);
          entry.socket.destroy();
          return;
        }
        case "signal":
        case "resize":
          return;
        default:
          return session.close(SESSION_CLOSE.protocol, `a stream Session takes no ${frame.channel} frame`);
      }
    },
    closed() {
      for (const { socket } of streams.values()) socket.destroy();
      streams.clear();
    },
  };
}

/**
 * The stdin of a built-in op Session (`SessionIo.stdin`). `Session.message` already refused input past the credit of
 * the client, so the queue holds one credit window at most; a chunk's credit goes back once the reader takes the next.
 */
function sessionInput(session: Session) {
  const chunks: { bytes: Uint8Array; done: (() => void) | undefined }[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  const wakeReader = () => {
    const next = wake;
    wake = null;
    next?.();
  };
  return {
    push(bytes: Uint8Array) {
      if (ended) return session.close(SESSION_CLOSE.protocol, "stdin after the close of stream 0");
      // 0-byte frames consume no credit, so dropping them prevents unbounded queue growth on unread stdin.
      if (bytes.byteLength === 0) return;
      chunks.push({ bytes, done: session.diagnostics?.queued(bytes.length) });
      wakeReader();
    },
    end() {
      ended = true;
      wakeReader();
    },
    wake: wakeReader,
    async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
      for (;;) {
        const chunk = chunks.shift();
        if (chunk !== undefined) {
          try {
            yield chunk.bytes;
          } finally {
            chunk.done?.();
          }
          session.grant(0, chunk.bytes.byteLength);
          continue;
        }
        if (ended) return;
        if (session.isClosed) throw new Error("the Session closed before the end of the input");
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}

function builtinSession(
  session: Session,
  run: (input: AsyncIterable<Uint8Array>) => Promise<ExitStatus>,
  goesOn = false,
): SessionKind {
  const input = sessionInput(session);
  // An older client takes this credit as any other grant.
  session.widen(0);
  session.working = goesOn && !session.isClosed;
  run(input)
    .then(
      (status) => {
        session.ownStatus = status;
        session.send({ channel: "exit", stream: 0, ...status });
      },
      (error: unknown) => {
        session.ownStatus = { code: null, signal: null };
        session.send({ channel: "exit", stream: 0, code: null, signal: null, error: errorText(error) });
      },
    )
    .finally(() => session.opEnded());
  return {
    frame(frame) {
      if (frame.stream !== 0)
        return session.close(SESSION_CLOSE.protocol, "the Session of a built-in op has stream 0 only");
      if (frame.channel === "stdin") input.push(frame.bytes);
      else if (frame.channel === "close") input.end();
      // A signal or a resize means nothing to a built-in op.
    },
    closed: () => input.wake(),
  };
}

/** A plugin op of `mode: "session"`. A built-in plugin writes stream 0; an external one speaks the frames itself. */
function opSession(
  session: Session,
  { host, jobs }: SessionDeps,
  jobId: JobId,
  spec: Extract<JobSpec, { kind: "op" }>,
): SessionKind {
  const route = host.session(spec.op);
  const context: OpContext = {
    cardId: spec.cardId,
    caller: spec.caller,
    input: spec.input,
    signal: session.signal,
  };
  if (route.kind === "builtIn") {
    const keep = (output: "stdout" | "stderr", bytes: Uint8Array) => {
      if (!route.live) jobs.spool(jobId, output, bytes);
    };
    keep("stdout", new Uint8Array(0));
    // A connection that breaks before the op starts is no success.
    if (!route.live) session.ownStatus = { code: null, signal: null };
    return builtinSession(
      session,
      async (input) => {
        try {
          return await route.open(context, {
            write(bytes, output) {
              keep(output, bytes);
              return session.write(0, output, bytes);
            },
            stdin: input,
            signal: session.signal,
          });
        } catch (error) {
          keep("stderr", new TextEncoder().encode(`${errorText(error)}\n`));
          throw error;
        }
      },
      !route.live,
    );
  }
  session.passthrough = true;
  const plugin = route.open(context, {
    send(frame) {
      // The `exit` of stream 0 is the end of the op, so its Job ends with that status. socket.ts checked the frame.
      if (frame[0] === CHANNELS.exit) {
        const decoded = decodeFrame(frame);
        if (decoded.channel === "exit" && decoded.stream === 0)
          session.ownStatus = { code: decoded.code, signal: decoded.signal };
      }
      session.sendRaw(frame);
    },
    end(error) {
      if (error !== null) {
        session.ownStatus = { code: null, signal: null };
        session.send({ channel: "exit", stream: 0, code: null, signal: null, error });
      }
      session.end(error ?? "the plugin ended the Session");
    },
  });
  return { frame: (_frame, raw) => plugin.frame(raw), closed: () => plugin.close() };
}

/** Where the session endpoint listens: a Unix socket in the data folder, or a loopback port on Windows. */
export type SessionListen = { readonly unix: string } | { readonly port: number };

export class SessionServer {
  readonly #sessions = new Set<Session>();
  /** The runs of events, which an update waits for as for a Session. A run without a Job yet only counts. */
  readonly #runs = new Map<OpenRun, { jobId: JobId | null; stop: () => void }>();
  #updating = false;
  #stopped = false;
  readonly #idle = new Set<() => void>();

  /** Test and close admission in one turn. Already upgraded sockets also check this in open. */
  reserveUpdate() {
    if (this.#stopped || this.#updating || this.size !== 0) return false;
    this.#updating = true;
    return true;
  }

  releaseUpdate() {
    this.#updating = false;
  }

  /** Wait without denying new work. Shutdown cancels the wait before it closes any Sessions. */
  waitForIdle(signal?: AbortSignal): Promise<boolean> {
    if (this.#stopped || signal?.aborted) return Promise.resolve(false);
    if (this.size === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = () => {
        this.#idle.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve(!this.#stopped && !signal?.aborted && this.size === 0);
      };
      this.#idle.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  /** Holds a place for one run of an event. Null while an update replaces this daemon. */
  openRun(): OpenRun | null {
    if (this.#stopped || this.#updating) return null;
    const run: OpenRun = {
      started: (jobId, stop) => void this.#runs.set(run, { jobId, stop }),
      ended: () => {
        this.#runs.delete(run);
        if (this.size === 0) this.#wakeIdle();
      },
    };
    run.started(null, () => {});
    return run;
  }

  /** Whether this Job is a run of an event that this machine still holds. */
  runs(jobId: JobId): boolean {
    return [...this.#runs.values()].some((run) => run.jobId === jobId);
  }

  #wakeIdle() {
    for (const finish of this.#idle) finish();
  }

  #server: ReturnType<typeof Bun.serve<SessionData>> | null = null;
  #service: Service | null = null;

  constructor(private readonly deps: SessionDeps) {}

  /** The tunnel target of the session host. */
  get service(): Service {
    if (this.#service === null) throw new Error("the session endpoint does not listen");
    return this.#service;
  }

  listen(where: SessionListen) {
    const websocket = {
      open: (ws: ServerWebSocket<SessionData>) => {
        if (this.#updating || this.#stopped) return ws.close(1012, "daemon restarting, retry the Session");
        const session = new Session(ws, this.deps, (gone) => {
          this.#sessions.delete(gone);
          if (this.size === 0) this.#wakeIdle();
        });
        this.#sessions.add(session);
        sessionOf.set(ws, session);
      },
      message: (ws: ServerWebSocket<SessionData>, data: string | Buffer) =>
        sessionOf.get(ws)?.message(typeof data === "string" ? data : new Uint8Array(data)),
      drain: (ws: ServerWebSocket<SessionData>) => sessionOf.get(ws)?.drain(),
      pong: (ws: ServerWebSocket<SessionData>, data: Buffer) => sessionOf.get(ws)?.heard(data.toString()),
      close: (ws: ServerWebSocket<SessionData>, code: number) => {
        sessionOf.get(ws)?.closed(code);
        if (code === 1006) this.deps.broke?.();
      },
    };
    const sessionOf = new WeakMap<ServerWebSocket<SessionData>, Session>();
    const fetch = (request: Request, server: Bun.Server<SessionData>) => {
      const url = new URL(request.url);
      if (url.pathname !== SESSION_PATH) return new Response("not found", { status: 404 });
      // Access protects this listener. Confirm only the caller's known connection, never return machine data.
      if (request.method === "HEAD" && !url.search && !request.headers.has("upgrade")) {
        const nonce = request.headers.get(CHECK_HEADER);
        const generation = this.deps.generation?.();
        if (
          !generation ||
          request.headers.get(GENERATION_HEADER) !== generation ||
          !nonce ||
          !/^[a-f0-9-]{36}$/.test(nonce)
        )
          return new Response(null, { status: 404 });
        if (this.deps.authorized?.(null) === false) return new Response(null, { status: 403 });
        return new Response(null, {
          status: 204,
          headers: { [REPLY_HEADER]: nonce, "cache-control": "no-store" },
        });
      }
      // The same bytes for everybody who got past Access: whether an answer of this size gets through (`largePasses`).
      if (request.method === "GET" && !url.search && request.headers.has(CHECK_HEADER))
        return new Response(LARGE, {
          headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
        });
      const passId = url.searchParams.get(PASS_PARAM) ?? "";
      // No Pass, no work: the Pass decides, and Access only proved a known member. The endpoint reads no Access JWT:
      // only the tunnel and local processes reach it (of this user only, except on the loopback port of Windows), and
      // each Session still needs its Pass and key proof.
      if (!PASS_ID.test(passId)) return new Response("a Session needs a Pass", { status: 401 });
      if (this.#updating || this.#stopped)
        return new Response("daemon restarting, retry the Session", {
          status: 503,
          headers: { "retry-after": "5" },
        });
      if (server.upgrade(request, { data: { passId } })) return undefined;
      return new Response("a Session is a WebSocket", { status: 426 });
    };
    if ("unix" in where) {
      rmSync(where.unix, { force: true });
      // The socket is for the tunnel of this user only, as the plugin socket is (K-701).
      const umask = process.umask(0o077);
      try {
        this.#server = Bun.serve<SessionData>({ unix: where.unix, fetch, websocket });
      } finally {
        process.umask(umask);
      }
      chmodSync(where.unix, 0o600);
      this.#service = { kind: "unix", path: where.unix };
    } else {
      this.#server = Bun.serve<SessionData>({ hostname: "127.0.0.1", port: where.port, fetch, websocket });
      this.#service = { kind: "port", port: this.#server.port ?? where.port };
    }
  }

  /** Whether a Session of this Job is open. */
  has(jobId: string): boolean {
    return [...this.#sessions].some((session) => session.jobId === jobId);
  }

  /**
   * Closes the Sessions of these Jobs (or of an `attach` to one), or every Session for null. A process that a closed
   * Session started stops; a detached Job keeps running.
   */
  close(jobIds: readonly string[] | null, code: number, reason: string): number {
    let closed = 0;
    for (const session of this.#sessions) {
      const matches =
        jobIds === null ||
        (session.jobId !== null && jobIds.includes(session.jobId)) ||
        (session.target !== null && jobIds.includes(session.target));
      if (!matches) continue;
      session.close(code, reason);
      closed += 1;
    }
    // kitshn canceled the run already, and its own check ends it.
    for (const { jobId, stop } of this.#runs.values()) {
      if (jobId === null || jobIds?.includes(jobId) !== true) continue;
      stop();
      closed += 1;
    }
    return closed;
  }

  get size() {
    return this.#sessions.size + this.#runs.size;
  }

  /** What is open, one entry for each Job. A Session that has no Job yet only counts. */
  open(): Pick<WaitingUpdate, "count" | "open"> {
    const jobs = new Map<string, WaitingUpdate["open"][number]>();
    let unnamed = 0;
    for (const { jobId, target } of this.#sessions) {
      if (jobId === null) unnamed += 1;
      else if (target === null) jobs.set(jobId, { jobId });
      else if (!jobs.has(jobId)) jobs.set(jobId, { jobId, follows: true });
    }
    for (const { jobId } of this.#runs.values()) {
      if (jobId === null) unnamed += 1;
      else jobs.set(jobId, { jobId });
    }
    return { count: jobs.size + unnamed, open: [...jobs.values()].slice(0, OPEN_MAX) };
  }

  stop() {
    this.#stopped = true;
    this.#wakeIdle();
    this.close(null, SESSION_CLOSE.ended, "the daemon stops");
    void this.#server?.stop(true);
  }
}

/**
 * The built-in `exec` plugin: no ops of its own (the Worker answers `exec.*` with Passes), only the session host of
 * this machine as a tunnel exposure of its place card, in the `SESSION_EXPOSURE_PLUGIN` bucket.
 */
export function execPlugin(placeId: CardId, machine: MachineInfo, service: () => Service): MachinePlugin {
  return {
    name: SESSION_EXPOSURE_PLUGIN,
    capability: { targets: ["place"] },
    version: "4.0.0",
    ops: {},
    exposures() {
      const { zone } = machine.get();
      const hostname = zone === null ? null : sessionHostname(placeId, zone);
      return hostname === null ? [] : [{ kind: "tunnel", cardId: placeId, hostname, service: service() }];
    },
  };
}

/**
 * `wait` of `job-start`: the output in the order it came, at most `maxBytes` of it, and the end of the process. A
 * process that runs longer than `timeoutMs` gets TERM, and the answer is an error, as `exec.call` was.
 */
export async function waitFor(
  start: (sink: JobSink) => Promise<JobHandle>,
  wait: { readonly timeoutMs: number; readonly maxBytes: number },
): Promise<WaitResult> {
  const kept: Record<"stdout" | "stderr", Uint8Array[]> = { stdout: [], stderr: [] };
  let size = 0;
  let truncated = false;
  const handle = await start({
    async output(bytes, channel) {
      const room = wait.maxBytes - size;
      if (bytes.byteLength > room) truncated = true;
      if (room <= 0) return;
      const part = bytes.slice(0, room);
      kept[channel].push(part);
      size += part.byteLength;
    },
    exit() {},
    replaced() {},
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = await Promise.race([
    handle.ended,
    new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), wait.timeoutMs))),
  ]);
  clearTimeout(timer);
  if (end === null) {
    await handle.signal("TERM");
    throw new Error(`the command ran longer than ${wait.timeoutMs} ms, so it was stopped`);
  }
  if (end.lost === true) throw new Error("the job-shim is gone, so the end of the command is unknown");
  // A cut can split a character; the decoder puts U+FFFD in its place.
  const text = (channel: "stdout" | "stderr") => new TextDecoder().decode(Buffer.concat(kept[channel]));
  return { code: end.code, signal: end.signal, stdout: text("stdout"), stderr: text("stderr"), truncated };
}

/** The Jobs and Sessions of this machine, as `/connect` drives them (`job-start`, `job-stop`, ...). */
export function execPort(
  jobs: Jobs,
  sessions: SessionServer,
  deps: Pick<SessionDeps, "home" | "env" | "projectOf" | "serviceContext">,
): ExecPort {
  return {
    async start(jobId, spec, wait) {
      if (spec.kind !== "run" && spec.kind !== "action")
        throw new Error(`job-start runs a process, not a ${spec.kind} Session`);
      const process = processOf(spec, deps.home, deps.env, deps.projectOf, deps.serviceContext);
      if (wait === null) {
        await jobs.start(jobId, process);
        return {};
      }
      return waitFor((sink) => jobs.start(jobId, process, sink), wait);
    },
    known: (jobIds) => jobIds.filter((jobId) => jobs.knows(jobId)),
    async stop(jobId, signal) {
      if (jobs.get(jobId) !== null) return jobs.stop(jobId, signal);
      // A Session with no process ends when its Job stops.
      if (sessions.close([jobId], SESSION_CLOSE.ended, "the Job was stopped") > 0) return;
      throw new Error(noSuchJob(jobId));
    },
    output: (jobId, from, maxBytes) => jobs.output(jobId, from, maxBytes, sessions.runs(jobId)),
    closeSessions: (jobIds, reason) =>
      void sessions.close(
        jobIds,
        reason === UPDATE_REASON ? SESSION_CLOSE.update : SESSION_CLOSE.revoked,
        reason,
      ),
    accepted: () => jobs.flushReports(),
  };
}
