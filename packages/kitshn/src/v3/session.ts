// The client side of a Session (docs/v3/architecture.md section 3). A `call` op answers a Pass
// (`SessionGrant`); the CLI opens one WebSocket with it, proves that it holds the key that the Pass names, then sends and
// receives the frames of `session.ts` of `@kitshn/core`, with credit and keepalive. The CLI dials the session host of the
// machine direct, through the link proxy of its daemon for an attested user without machine.json, or through the
// `/deploy/session` relay of the Worker for a GitHub Actions run. When a dial fails, `directProblem` or `relayProblem`
// says why.
import type { LocalRoute, SessionGrant } from "@kitshn/core/client";
import {
  DEPLOY_SESSION_PATH,
  routeResponse,
  INITIAL_CREDIT_BYTES,
  PASS_PARAM,
  KEEPALIVE_MS,
  SESSION_PATH,
  SESSION_CLOSE,
  SILENT_KEEPALIVES,
  STREAM_WINDOW_BYTES,
  STREAM_WINDOW_EXTRA,
  STREAM_WINDOW_MAX_BYTES,
  SessionFrameError,
  decodeFrame,
  encodeFrame,
  exportSessionJwk,
  jwkThumbprint,
  newSessionKey,
  parseHandshake,
  proveSession,
  type SessionFrame,
} from "@kitshn/core/client";
import { CliError, errorText } from "../cli-error.ts";
import type { Credentials, Fetch } from "./client.ts";
import { isRecord } from "./common.ts";

/** A Session key: the Pass names its thumbprint, and the private half never leaves this process. */
export interface SessionKey {
  readonly pair: CryptoKeyPair;
  readonly thumbprint: string;
}

export async function sessionKey(): Promise<SessionKey> {
  const pair = await newSessionKey();
  return { pair, thumbprint: await jwkThumbprint(await exportSessionJwk(pair.publicKey)) };
}

/**
 * How this CLI reaches a session host. `direct`: the `wss:` URL of the Pass, with the Access credentials of the
 * caller. `link`: the link proxy of the daemon (`link.sock`), which adds the machine's service token. `relay`:
 * `/deploy/session` on `server`, with the GitHub Actions OIDC token of `credentials`, which the Worker proves before it
 * dials the session host with its own service token. `credentials` mints a token for each dial when the last one is
 * old, so one route serves every Session of a long run.
 */
export type SessionRoute =
  | { readonly kind: "direct"; readonly headers: Readonly<Record<string, string>> }
  | { readonly kind: "link"; readonly socket: string }
  | { readonly kind: "relay"; readonly server: string; readonly credentials: Credentials };

/** The `/deploy/session` URL of a Pass on `server`, `ws:` for a `http:` server (local development). */
export function relayUrl(server: string, passId: string): string {
  const url = new URL(DEPLOY_SESSION_PATH, server);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.searchParams.set(PASS_PARAM, passId);
  return url.href;
}

/** The URL and headers of one dial. The link proxy takes `/<cardId>/<path>` to the address of that card. */
export async function dialOf(
  grant: { readonly pass: string; readonly direct: string; readonly placeId: string },
  route: SessionRoute,
): Promise<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }> {
  if (route.kind === "direct") return { url: grant.direct, headers: route.headers };
  if (route.kind === "relay")
    return { url: relayUrl(route.server, grant.pass), headers: await route.credentials() };
  const direct = new URL(grant.direct);
  // Known limit: `ws+unix:` is a Bun feature, so the link route works in the daemon binary only, and on Windows only
  // if Bun dials a named pipe this way. Revisit if the npm CLI needs the link route.
  return {
    url: `ws+unix://${route.socket}:/${grant.placeId}${direct.pathname}${direct.search}`,
    headers: {},
  };
}

/** The events of a socket, as the Session reads them. */
export interface SocketEvents {
  readonly text: (message: string) => void;
  readonly binary: (bytes: Uint8Array) => void;
  /** The machine answered a `ping`. */
  readonly heard?: () => void;
  /** Why the socket failed, when the runtime says it (Bun names the HTTP status; Node does not). */
  readonly failed: (message: string) => void;
  readonly closed: (code: number, reason: string) => void;
}

export interface SessionSocket {
  /** Asks the machine for a sign of life below the frames. Only the WebSocket of Bun can. */
  readonly ping?: () => void;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export type OpenSocket = (
  url: string,
  headers: Readonly<Record<string, string>>,
  events: SocketEvents,
  /** The direct route: the machine must show exactly this certificate, for this name. */
  local?: Pick<LocalRoute, "name" | "certificate">,
) => SessionSocket;

/**
 * What a direct dial trusts: this one certificate as a whole, whatever the system or a variable says. Bun checks the
 * chain with `ca` alone, which leaves out every other authority, and then calls the comparison.
 */
const trustOnly = ({ name, certificate }: Pick<LocalRoute, "name" | "certificate">) => {
  const expected = Buffer.from(certificate.replace(/-----[^-]+-----|\s/g, ""), "base64");
  return {
    ca: certificate,
    servername: name,
    rejectUnauthorized: true,
    checkServerIdentity: (_host: string, shown: { readonly raw?: Uint8Array }) =>
      shown.raw !== undefined && expected.equals(shown.raw)
        ? undefined
        : new Error("The machine shows another certificate."),
  };
};

/** The global WebSocket of Node and Bun: both take `headers` in the second argument. */
export const webSocket: OpenSocket = (url, headers, events, local) => {
  const options = { headers: { ...headers }, ...(local === undefined ? {} : { tls: trustOnly(local) }) };
  const socket = new WebSocket(url, options);
  socket.binaryType = "arraybuffer";
  socket.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") events.text(data);
    else if (data instanceof ArrayBuffer) events.binary(new Uint8Array(data));
  });
  const { ping } = socket as WebSocket & { ping?: () => void };
  if (ping !== undefined) socket.addEventListener("pong", () => events.heard?.());
  socket.addEventListener("error", (event) => {
    const message = (event as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") events.failed(message);
  });
  socket.addEventListener("close", (event) => events.closed(event.code, event.reason));
  return {
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    ...(ping === undefined ? {} : { ping: () => ping.call(socket) }),
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
  };
};

/** The code of a connection that broke with no close frame. */
const LOST = 1006;
/**
 * Whether the same work can go on over a new Session: the connection broke, or the machine updates, restarts or lost
 * kitshn for a moment. No other Session gets past these three.
 */
export const isPassing = (code: number) =>
  code !== SESSION_CLOSE.pass && code !== SESSION_CLOSE.revoked && code !== SESSION_CLOSE.protocol;

/** What one close code of a Session means to the caller. */
export function closeText(code: number, reason: string): string {
  const what =
    code === SESSION_CLOSE.pass
      ? "the machine refused the Pass or its key proof. A Pass lives 60 s and opens one Session: run the command again"
      : code === SESSION_CLOSE.revoked
        ? "a Wire that this Session needs went away, or kitshn locked down"
        : code === SESSION_CLOSE.lease
          ? "the machine lost its link to kitshn, so it closed the Session"
          : code === SESSION_CLOSE.protocol
            ? "the Session broke its protocol"
            : code === SESSION_CLOSE.update
              ? "the machine closed the Session to update. It is back in a moment"
              : "the Session closed";
  return `${what} (${code}${reason === "" ? "" : `: ${reason}`}).`;
}

/** A Session that ended before its work did, or never opened. */
export class SessionError extends CliError {
  /** Whether the work can go on over a new Session. */
  readonly passing: boolean;
  /** No machine answered the dial, so the Pass is unused, nothing started, and the same dial can work in a moment. */
  readonly unanswered: boolean;
  constructor(message: string, passing = false, unanswered = false) {
    super(message);
    this.passing = passing;
    this.unanswered = unanswered;
  }
}

/** Why a dial failed. `later`: nothing refused it, so the way to the machine may only not be there yet. */
export interface DialProblem {
  readonly text: string;
  readonly later: boolean;
}
/** Cloudflare or the tunnel answered for a machine that it does not reach. 404: the tunnel does not know the host yet. */
const reachesNobody = (status: number) => status === 404 || status >= 500;

/** The longest stdin frame. A smaller frame leaves room for other streams between the frames of a large write. */
const FRAME_BYTES = 64 * 1024;

type Handler = (frame: SessionFrame) => void;

declare const KITSHN_VERSION: string;

// Opt-in, one record per socket. Never include a peer's free-form reason, errors, paths, IDs or frame contents.
export class SessionDiagnostics {
  readonly #start = new Date().toISOString();
  readonly #streams = new Set<number>();
  readonly #log: (line: string) => void;
  readonly #side: "client" | "daemon";
  #sent = 0;
  #received = 0;
  #waits = 0;
  #waitMs = 0;
  #maxBuffered = 0;
  #maxWriteMs = 0;
  #queued = 0;
  #maxQueued = 0;
  #exit: number | null = null;
  #keepalives = 0;
  #lastProgress = this.#start;
  #closed = false;
  backpressure = 0;
  dropped = 0;
  socketError = false;
  constructor(side: "client" | "daemon", log: (line: string) => void) {
    this.#side = side;
    this.#log = log;
  }
  frame(frame: SessionFrame, sent: boolean, buffered = 0) {
    this.#maxBuffered = Math.max(this.#maxBuffered, buffered);
    if (frame.channel === "keepalive") this.#keepalives++;
    if (frame.channel === "exit") this.#exit = frame.code;
    if (frame.channel === "stdout" || frame.channel === "stderr" || frame.channel === "stdin") {
      this.#streams.add(frame.stream);
      if (sent) this.#sent += frame.bytes.byteLength;
      else this.#received += frame.bytes.byteLength;
      this.#lastProgress = new Date().toISOString();
    }
  }
  waiting() {
    this.#waits++;
    const start = performance.now();
    return () => {
      this.#waitMs += performance.now() - start;
    };
  }
  queued(bytes: number) {
    this.#queued += bytes;
    this.#maxQueued = Math.max(this.#queued, this.#maxQueued);
    const start = performance.now();
    return () => {
      this.#queued -= bytes;
      this.#maxWriteMs = Math.max(this.#maxWriteMs, performance.now() - start);
    };
  }
  close(code: number, local: boolean) {
    if (this.#closed) return;
    this.#closed = true;
    const reason =
      code === 1006
        ? "missing-handshake"
        : (Object.entries(SESSION_CLOSE).find(([, value]) => value === code)?.[0] ?? "other");
    this.#log(
      JSON.stringify({
        event: "session.close",
        side: this.#side,
        version: typeof KITSHN_VERSION === "string" ? KITSHN_VERSION : "dev",
        runtime: process.versions.bun ?? process.version,
        uptimeSeconds: Math.floor(process.uptime()),
        startUtc: this.#start,
        endUtc: new Date().toISOString(),
        lastProgressUtc: this.#lastProgress,
        streams: this.#streams.size,
        sentBytes: this.#sent,
        receivedBytes: this.#received,
        creditWaits: this.#waits,
        creditWaitMs: Math.round(this.#waitMs),
        maxBufferedBytes: this.#maxBuffered,
        maxQueuedBytes: this.#maxQueued,
        maxWriteMs: Math.round(this.#maxWriteMs),
        backpressure: this.backpressure,
        dropped: this.dropped,
        keepalives: this.#keepalives,
        exitCode: this.#exit,
        closeCode: code,
        reason,
        local,
        socketError: this.socketError,
      }),
    );
  }
}

/** Only a socket drain or close can unblock every stream. Credit belongs to one stream. */
export class StreamWaiters {
  readonly #streams = new Map<number, Array<() => void>>();

  wait(stream: number, diagnostics?: SessionDiagnostics) {
    const end = diagnostics?.waiting();
    return new Promise<void>((resolve) => {
      const group = this.#streams.get(stream) ?? [];
      group.push(() => {
        end?.();
        resolve();
      });
      this.#streams.set(stream, group);
    });
  }

  wake(stream: number) {
    const group = this.#streams.get(stream);
    if (!group) return;
    this.#streams.delete(stream);
    for (const wake of group) wake();
  }

  wakeAll() {
    for (const stream of this.#streams.keys()) this.wake(stream);
  }
}

/** At most this many streams of a process are wider than 1 MiB, so all its wide windows hold at most 48 MiB more. */
const WIDE_STREAMS = 16;
let wideStreams = 0;
/** A window stays wider when the stream got faster by this factor. */
const WORTH = 1.25;
/** After this long, a stream measures again, because the line and its other traffic change. */
const REST_MS = 10_000;

/**
 * How far ahead of the receiver the sender of one stream may go. On a line that is already full, a wider window only
 * makes a queue, and every other Session of that line waits in it (#930). So the receiver doubles the window, measures
 * how fast the bytes come now, and takes the step back when that gained too little.
 */
class StreamWindow {
  #size = STREAM_WINDOW_BYTES;
  /** `settle`: the bytes on their way still came at the old size. `rest`: the size stays until `#restUntil`. */
  #phase: "settle" | "measure" | "rest" = "settle";
  /** The bytes until the next step. */
  #left = STREAM_WINDOW_BYTES;
  #since = 0;
  #restUntil = 0;
  /** The bytes for each ms at the last smaller size, or null before the first measure. */
  #before: number | null = null;
  /** The credit that a new size still adds, or takes back from the next bytes. */
  #change = 0;

  /** The credit to give back for `bytes` that the receiver took. */
  taken(bytes: number, now: number): number {
    this.#left -= bytes;
    if (this.#left <= 0 && now >= this.#restUntil) this.#step(now);
    const credit = bytes + this.#change;
    this.#change = Math.min(credit, 0);
    return Math.max(credit, 0);
  }

  #step(now: number) {
    if (this.#phase === "settle") {
      this.#phase = "measure";
      this.#since = now;
    } else if (this.#phase === "rest") {
      // Starts one size below, so a line that got shorter or fuller gets a smaller window again.
      this.#before = null;
      this.resize(this.#size / 2);
      this.#phase = "settle";
    } else {
      const speed = this.#size / Math.max(now - this.#since, 1);
      const worth = this.#before === null || speed >= this.#before * WORTH;
      this.#before = speed;
      if (worth && this.resize(this.#size * 2)) this.#phase = "settle";
      else {
        if (!worth) this.resize(this.#size / 2);
        this.#phase = "rest";
        this.#restUntil = now + REST_MS;
      }
    }
    this.#left = this.#size;
  }

  resize(size: number): boolean {
    if (size < STREAM_WINDOW_BYTES || size > STREAM_WINDOW_MAX_BYTES) return false;
    const wide = Number(size > STREAM_WINDOW_BYTES) - Number(this.#size > STREAM_WINDOW_BYTES);
    if (wideStreams + wide > WIDE_STREAMS) return false;
    wideStreams += wide;
    this.#change += size - this.#size;
    this.#size = size;
    return true;
  }
}

/** The windows that one side of a Session gives its streams. */
export class StreamWindows {
  readonly #streams = new Map<number, StreamWindow>();

  /** The `credit` that widens a new stream from `INITIAL_CREDIT_BYTES`. */
  open(stream: number): number {
    this.close(stream);
    this.#streams.set(stream, new StreamWindow());
    return STREAM_WINDOW_EXTRA;
  }

  taken(stream: number, bytes: number, now = performance.now()): number {
    return this.#streams.get(stream)?.taken(bytes, now) ?? bytes;
  }

  close(stream: number) {
    this.#streams.get(stream)?.resize(STREAM_WINDOW_BYTES);
    this.#streams.delete(stream);
  }

  closeAll() {
    for (const stream of this.#streams.keys()) this.close(stream);
  }
}

/** How long the direct route is alone before the tunnel starts too. */
const LOCAL_ALONE_MS = 100;
/**
 * The longest wait for an open Session, with every dial, the proof and the question why a dial failed. The machine waits
 * up to 30 s for kitshn (`REDEEM_WAIT_MS` of the daemon) and then says why it refuses. Its own answer comes first, so
 * this limit only ends the wait for a machine that says nothing at all.
 */
const OPEN_MS = 35_000;
/** How long a direct dial may still answer after the tunnel failed. */
const DIRECT_AFTER_TUNNEL_MS = 2000;
const LOCAL_PING_MS = 5000;

export class Session {
  /** The Session goes straight to the machine over the local network. */
  local = false;
  readonly diagnostics: SessionDiagnostics | undefined;
  #closing = false;
  readonly #socket: SessionSocket;
  readonly #streams = new Map<number, Handler>();
  /** The frames of a stream that has had no handler yet, such as stream 0 between `ready` and its pump. */
  readonly #early = new Map<number, SessionFrame[]>();
  /** The streams that had a handler; a frame of one that `off` ended is dropped. */
  readonly #known = new Set<number>();
  /** What this client may still send on each stream; a stream starts with `INITIAL_CREDIT_BYTES`. */
  readonly #credit = new Map<number, number>();
  readonly #waiters = new StreamWaiters();
  readonly #windows = new StreamWindows();
  #keepalive: ReturnType<typeof setInterval> | undefined;
  /** The keepalives that this client sent since it last heard the machine. */
  #silent = 0;
  #end: { readonly code: number; readonly reason: string } | null = null;
  #nextStream = 1;
  readonly #ended: Promise<{ readonly code: number; readonly reason: string }>;
  #resolveEnded!: (end: { readonly code: number; readonly reason: string }) => void;

  private constructor(socket: SessionSocket, log?: (line: string) => void) {
    if (log) this.diagnostics = new SessionDiagnostics("client", log);
    this.#socket = socket;
    this.#ended = new Promise((resolve) => (this.#resolveEnded = resolve));
  }

  /**
   * Opens the Session of `grant` and does the handshake: `nonce`, then `proof`, then `ready`. Rejects with a
   * `SessionError` when the socket closes before `ready`; `problem` names why a dial failed, if it can.
   *
   * A grant with a `local` route dials that first, and the tunnel as well when nothing came in 100 ms or it failed. The
   * first `nonce` wins. Only the winner gets the proof, so the Pass opens one Session, and the others close as dials
   * that came to nothing. A direct dial never fails the Session: then the tunnel says what is wrong.
   *
   * With `opening`, kitshn did not write the address yet, so this never asks for it: a computer keeps the answer that a
   * name does not exist for minutes. Then only a direct dial can open the Session.
   */
  static async open(
    grant: Pick<SessionGrant, "pass" | "jobId" | "placeId" | "direct" | "local" | "opening">,
    key: SessionKey,
    route: SessionRoute,
    open: OpenSocket = webSocket,
    problem: (failure: string | null) => Promise<DialProblem> = async (failure) => ({
      text: `the Session did not open${failure === null ? "" : `: ${failure}`}.`,
      later: false,
    }),
    diagnosticLog?: (line: string) => void,
  ): Promise<Session> {
    // The WebSocket of Node takes no certificate, so there a Session keeps to the tunnel.
    const local = open === webSocket && !process.versions.bun ? undefined : grant.local;
    return new Promise((resolve, reject) => {
      /** The dials that may still answer first, until one did or the last one failed. */
      const dials = new Set<SessionSocket>();
      let decided = false;
      /** The caller has its Session or its error. Nothing that still comes counts. */
      let settled = false;
      let tunnel: ReturnType<typeof setTimeout> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      /** No direct dial can answer any more. */
      const noDirect = Promise.withResolvers<void>();
      const decide = (winner?: SessionSocket) => {
        decided = true;
        clearTimeout(tunnel);
        clearTimeout(grace);
        for (const socket of dials) if (socket !== winner) socket.close();
      };
      const settle = (result: Session | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        if (result instanceof Session) return resolve(result);
        decide();
        reject(result);
      };
      const limit = setTimeout(
        () => settle(new SessionError(`the machine did not answer in ${OPEN_MS / 1000} s.`, true)),
        OPEN_MS,
      );
      const dial = (url: string, headers: Readonly<Record<string, string>>, local?: LocalRoute) => {
        let phase: "nonce" | "ready" | "open" = "nonce";
        let failure: string | null = null;
        // Set as soon as `open` returns; a socket fires no event before that.
        let session: Session | null = null;
        const refuse = (message: string) => {
          if (phase === "open") return;
          session?.close(SESSION_CLOSE.protocol, message);
          if (phase === "nonce" && (local !== undefined || decided)) return;
          settle(new SessionError(`the session endpoint ${message}.`));
        };
        const events: SocketEvents = {
          text: (message) => {
            if (session === null || (settled && phase !== "open")) return;
            if (phase === "nonce") {
              if (decided) return;
              const hello = parseHandshake(message, "nonce");
              if (hello === null) return refuse("sent no nonce");
              decide(session.#socket);
              session.local = local !== undefined;
              phase = "ready";
              const bound = {
                passId: grant.pass,
                jobId: grant.jobId,
                placeId: grant.placeId,
                nonce: hello.nonce,
              };
              void proveSession(key.pair, bound).then(
                (proof) => settled || session!.#socket.send(JSON.stringify(proof)),
                (error: unknown) => refuse(`cannot take the proof: ${errorText(error)}`),
              );
              return;
            }
            if (phase === "ready") {
              if (parseHandshake(message, "ready") === null)
                return refuse("answered the proof with no ready");
              phase = "open";
              session.#start();
              return settle(session);
            }
            // After `ready` every message is a frame.
            session.close(SESSION_CLOSE.protocol, "a text message after ready");
          },
          binary: (bytes) => {
            if (phase === "open") session!.#receive(bytes);
            else refuse("sent a frame before ready");
          },
          heard: () => {
            if (session !== null) session.#silent = 0;
          },
          failed: (message) => {
            failure = message;
            if (session?.diagnostics) session.diagnostics.socketError = true;
          },
          closed: (code, reason) => {
            if (phase === "open") return session!.#closed(code, reason);
            if (phase === "nonce" && decided) return;
            if (phase === "nonce" && local !== undefined) {
              if (--direct > 0) return;
              noDirect.resolve();
              startTunnel();
              return;
            }
            // 1006 before the nonce: the dial failed (no HTTP 101). After `nonce` (phase `ready`), the socket already
            // upgraded and the daemon may have redeemed the Pass, so probing the relay would only see a spent Pass.
            const fail = (text: string, passing: boolean, unanswered = false) => {
              if (phase === "nonce" && decided) return;
              settle(new SessionError(text, passing, unanswered));
            };
            if (code !== 1006 || phase !== "nonce") return fail(closeText(code, reason), isPassing(code));
            // A slow direct dial can still win where the tunnel is down.
            if (direct > 0) grace = setTimeout(noDirect.resolve, DIRECT_AFTER_TUNNEL_MS);
            else noDirect.resolve();
            void Promise.all([problem(failure), noDirect.promise]).then(
              ([{ text, later }]) => fail(text, isPassing(code), later),
              (error: unknown) => fail(errorText(error), false),
            );
          },
        };
        session = new Session(open(url, headers, events, local), diagnosticLog);
        dials.add(session.#socket);
      };
      let direct = local?.addresses.length ?? 0;
      let started = false;
      const startTunnel = () => {
        if (started || decided) return;
        started = true;
        if (grant.opening)
          return settle(new SessionError("kitshn still makes the address of this machine.", true, true));
        void dialOf(grant, route).then(({ url, headers }) => {
          if (decided) return;
          try {
            dial(url, headers);
          } catch {
            settle(new SessionError("cannot open the Session socket."));
          }
        }, settle);
      };
      if (local === undefined) return startTunnel();
      tunnel = setTimeout(startTunnel, grant.opening ? DIRECT_AFTER_TUNNEL_MS : LOCAL_ALONE_MS);
      const { search } = new URL(grant.direct);
      try {
        for (const address of local.addresses)
          dial(`wss://${address}:${local.port}${SESSION_PATH}${search}`, {}, local);
      } catch {
        startTunnel();
      }
    });
  }

  /** Resolves when the socket closes, with its close code. */
  get ended() {
    return this.#ended;
  }

  /** A new stream id for a `dial`. */
  nextStream(): number {
    return this.#nextStream++;
  }

  /** Routes the frames of `stream` to `handler`, but credit and keepalive, which the Session handles. */
  on(stream: number, handler: Handler) {
    this.#streams.set(stream, handler);
    this.#known.add(stream);
    const early = this.#early.get(stream) ?? [];
    this.#early.delete(stream);
    for (const frame of early) handler(frame);
  }

  /** Ends `stream` on this side: its later frames are dropped, and each `write` that waits on it rejects. */
  off(stream: number) {
    this.#streams.delete(stream);
    this.#credit.delete(stream);
    this.#windows.close(stream);
    this.#waiters.wake(stream);
  }

  send(frame: SessionFrame) {
    if (this.#end !== null || this.#closing) return;
    this.#socket.send(encodeFrame(frame));
    this.diagnostics?.frame(frame, true, this.#socket.bufferedAmount);
  }

  /** Gives the machine new credit on `stream`, after this client took `taken` bytes. */
  grant(stream: number, taken: number) {
    const bytes = this.#windows.taken(stream, taken);
    if (bytes > 0) this.send({ channel: "credit", stream, bytes });
  }

  /** Opens the window of a new stream, so the machine may send more than `INITIAL_CREDIT_BYTES` ahead. */
  widen(stream: number) {
    this.send({ channel: "credit", stream, bytes: this.#windows.open(stream) });
  }

  /** Sends `bytes` as `stdin` on `stream`, within the credit of the stream. Rejects when the Session or the stream ends. */
  async write(stream: number, bytes: Uint8Array) {
    let offset = 0;
    while (offset < bytes.byteLength) {
      if (this.#end !== null) throw new SessionError(closeText(this.#end.code, this.#end.reason));
      if (this.#closing) throw new SessionError("the Session is closing.");
      if (!this.#streams.has(stream)) throw new SessionError(`the stream ${stream} of the Session ended.`);
      const credit = this.#credit.get(stream) ?? INITIAL_CREDIT_BYTES;
      if (credit === 0) {
        await this.#waiters.wait(stream, this.diagnostics);
        continue;
      }
      const size = Math.min(credit, FRAME_BYTES, bytes.byteLength - offset);
      this.send({ channel: "stdin", stream, bytes: bytes.subarray(offset, offset + size) });
      this.#credit.set(stream, credit - size);
      offset += size;
    }
  }

  close(code: number = SESSION_CLOSE.ended, reason = "") {
    if (this.#end !== null || this.#closing) return;
    this.#closing = true;
    // Now, as the process can end before the socket says that it closed.
    this.diagnostics?.close(code, true);
    this.#socket.close(code, reason);
  }

  /**
   * Notices sooner that a direct route went silent, after 15 to 20 s. For a copy, which can go on through the tunnel. A
   * terminal keeps the long time, so it survives a computer that sleeps for a moment.
   */
  watchClosely() {
    if (!this.local || this.#socket.ping === undefined) return;
    clearInterval(this.#keepalive);
    this.#start(LOCAL_PING_MS);
  }

  #start(every = KEEPALIVE_MS) {
    this.#keepalive = setInterval(() => {
      if (this.#silent < SILENT_KEEPALIVES) {
        this.#silent += 1;
        if (every !== KEEPALIVE_MS) this.#socket.ping?.();
        return this.send({ channel: "keepalive", stream: 0 });
      }
      // Nobody answers a close either, so the Session ends here at once.
      this.#closed(LOST, "the machine went silent");
      this.#socket.close();
    }, every);
  }

  #receive(bytes: Uint8Array) {
    this.#silent = 0;
    let frame: SessionFrame;
    try {
      frame = decodeFrame(bytes);
    } catch (error) {
      if (!(error instanceof SessionFrameError)) throw error;
      return this.close(SESSION_CLOSE.protocol, error.message);
    }
    this.diagnostics?.frame(frame, false);
    if (frame.channel === "keepalive") return;
    if (frame.channel === "credit") {
      // A stream that ended here takes no more credit. One that has no handler yet keeps it for its first write.
      if (this.#known.has(frame.stream) && !this.#streams.has(frame.stream)) return;
      const credit = this.#credit.get(frame.stream) ?? INITIAL_CREDIT_BYTES;
      this.#credit.set(frame.stream, credit + frame.bytes);
      return this.#waiters.wake(frame.stream);
    }
    const handler = this.#streams.get(frame.stream);
    if (handler !== undefined) return handler(frame);
    if (this.#known.has(frame.stream)) return;
    const early = this.#early.get(frame.stream) ?? [];
    early.push(frame);
    this.#early.set(frame.stream, early);
  }

  #closed(code: number, reason: string) {
    if (this.#end !== null) return;
    this.#end = { code, reason };
    clearInterval(this.#keepalive);
    this.#windows.closeAll();
    this.#waiters.wakeAll();
    this.diagnostics?.close(code, this.#closing);
    this.#resolveEnded(this.#end);
  }
}

const refused = (text: string): DialProblem => ({ text, later: false });

/**
 * Why a direct dial to the session host of `url` failed, from one `HEAD` of the host with the same credentials. The
 * WebSocket of Node does not say which HTTP status refused the upgrade, so this asks again.
 */
export async function directProblem(
  url: string,
  headers: Readonly<Record<string, string>>,
  fetcher: Fetch,
  placeId: string,
): Promise<DialProblem> {
  const host = new URL(url).host;
  let status: number;
  try {
    const response = await fetcher(new URL(`https://${host}/`), {
      method: "HEAD",
      headers: { ...headers },
      redirect: "manual",
    });
    if (routeResponse(response, "").outcome === "login")
      return refused("Sign in with the same identity to reach the Session route.");
    status = response.status;
  } catch (error) {
    return {
      text: `${host} does not answer (${errorText(error)}). The machine has no session host yet, or this network cannot reach it.`,
      later: true,
    };
  }
  if (status >= 300 && status < 400)
    return refused(`The Session route redirected (HTTP ${status}). Its status is unknown.`);
  if (status === 401 || status === 403) return refused(`Access required on ${host} (HTTP ${status}).`);
  if (status === 502 || status === 503 || status === 530)
    return {
      text: `Session route unreachable (HTTP ${status}). Check again with kitshn connection ${placeId}.`,
      later: true,
    };
  return {
    text: `the session endpoint of ${host} did not open the Session (HTTP ${status}).`,
    later: reachesNobody(status),
  };
}

/**
 * Why a dial of the `/deploy/session` relay failed (Node names no HTTP status). The relay answers a GET without an
 * upgrade with its own refusal of the run or the Pass, and with 426 only when it would admit the dial: then the
 * session host of the machine did not take the Session.
 */
export async function relayProblem(
  url: string,
  headers: Readonly<Record<string, string>>,
  fetcher: Fetch,
  placeId: string,
): Promise<DialProblem> {
  const probe = new URL(url);
  probe.protocol = probe.protocol === "ws:" ? "http:" : "https:";
  let response: Response;
  try {
    response = await fetcher(probe, { method: "GET", headers: { ...headers }, redirect: "manual" });
  } catch (error) {
    return { text: `${probe.host} does not answer (${errorText(error)}).`, later: true };
  }
  if (response.status === 426)
    return {
      text: `kitshn admitted this run and its Pass, but the session host of ${placeId} did not take the Session. Check again with kitshn connection ${placeId}.`,
      later: true,
    };
  const body: unknown = await response.json().catch(() => null);
  const error = isRecord(body) ? body["error"] : undefined;
  const message = isRecord(error) && typeof error["message"] === "string" ? error["message"] : null;
  if (message === null)
    return refused(
      `the kitshn at ${probe.host} has no Session relay for GitHub Actions (HTTP ${response.status}). Update kitshn, so its Worker serves ${probe.pathname}.`,
    );
  if (response.status === 404)
    return refused(
      `kitshn refused the Session relay (HTTP 404): ${message} A Pass lives 60 s and opens one Session, so the dial may have timed out or already reached ${placeId}.`,
    );
  return refused(`kitshn refused the Session relay (HTTP ${response.status}): ${message}`);
}

/** Why the link proxy of the daemon opened no Session. Bun names the HTTP status, and a dial that broke has none. */
export function linkProblem(failure: string | null, placeId: string): DialProblem {
  const status = /status code: (\d{3})\b/.exec(failure ?? "")?.[1];
  return {
    text: `the link proxy of the daemon did not open the Session${failure === null ? "" : ` (${failure})`}. This machine may not reach ${placeId}.`,
    later: status === undefined || reachesNobody(Number(status)),
  };
}

/** How a Job Session ends: its exit code, or the signal that ended it, or why it did not start. */
export interface JobExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly error?: string;
}

/** Where the bytes of a Job go. A sink that returns a promise holds the credit of its bytes until it resolves. */
export type Sink = (bytes: Uint8Array) => void | Promise<void>;

export interface JobIo {
  readonly stdout: Sink;
  readonly stderr: Sink;
  /** The bytes to send as stdin; null sends none. At its end the client sends `close` on stream 0. */
  readonly stdin: AsyncIterable<Uint8Array> | null;
}

/**
 * Pumps stream 0 of a Session: stdout and stderr to their sinks in order, stdin from its source with credit. Resolves
 * with the `exit` frame once every byte before it is in its sink. Rejects with a `SessionError` when the Session ends
 * with no `exit`.
 */
export async function pumpJob(session: Session, io: JobIo): Promise<JobExit> {
  let flushed: Promise<void> = Promise.resolve();
  let sinkError: unknown = null;
  const exit = new Promise<JobExit>((resolve) => {
    session.on(0, (frame) => {
      if (frame.channel === "stdout" || frame.channel === "stderr") {
        const sink = frame.channel === "stdout" ? io.stdout : io.stderr;
        const size = frame.bytes.byteLength;
        const done = session.diagnostics?.queued(size);
        flushed = flushed.then(async () => {
          try {
            if (sinkError !== null) return;
            await sink(frame.bytes);
            session.grant(0, size);
          } catch (error) {
            sinkError = error;
            session.close(SESSION_CLOSE.ended, "the local output failed");
          } finally {
            done?.();
          }
        });
        return;
      }
      if (frame.channel === "exit")
        resolve({
          code: frame.code,
          signal: frame.signal,
          ...(frame.error === undefined ? {} : { error: frame.error }),
        });
    });
  });
  // The machine may send `STREAM_WINDOW_BYTES` ahead, not only `INITIAL_CREDIT_BYTES`.
  session.widen(0);
  const stop = new AbortController();
  // A failed source (a `tar` that exits non-zero) fails the Job: the Session closes without the `close` of stream 0,
  // so the machine never takes a cut input as whole, and the error of the source is the error of the Job.
  const stdinFailed =
    io.stdin === null
      ? new Promise<never>(() => {})
      : sendStdin(session, io.stdin, stop.signal).catch((error: unknown) => {
          session.close(SESSION_CLOSE.ended, "the local input failed");
          throw error;
        });
  const ended = session.ended.then(({ code, reason }) => {
    throw new SessionError(closeText(code, reason), isPassing(code));
  });
  const result = await Promise.race([exit, ended, stdinFailed]).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  stop.abort();
  session.off(0);
  session.close();
  // A missing exit must not return ownership of a file while accepted writes can still mutate it.
  await flushed;
  if (sinkError !== null) throw sinkError;
  if ("error" in result) throw result.error;
  return result.value;
}

/** Sends `source` on stream 0, then its `close`. Rejects only when the source fails; it never resolves. */
async function sendStdin(
  session: Session,
  source: AsyncIterable<Uint8Array>,
  stop: AbortSignal,
): Promise<never> {
  const iterator = source[Symbol.asyncIterator]();
  // Ends a read that waits for input that will never matter, such as a terminal after the Job ended.
  stop.addEventListener("abort", () => void iterator.return?.().catch(() => {}), { once: true });
  try {
    for (let next = await iterator.next(); !next.done && !stop.aborted; next = await iterator.next())
      await session.write(0, next.value);
    if (!stop.aborted) session.send({ channel: "close", stream: 0 });
  } catch (error) {
    // A write fails when the Session ended, and pumpJob reports why.
    if (!(error instanceof SessionError) && !stop.aborted) throw error;
  }
  return new Promise<never>(() => {});
}

/** A TCP connection as the dial bridge uses it: `net.Socket` with `allowHalfOpen: true` fits. */
export interface DialSocket {
  write(bytes: Uint8Array, done: () => void): void;
  end(): void;
  destroy(): void;
  pause(): void;
  resume(): void;
  on(event: "data", listener: (bytes: Uint8Array) => void): void;
  on(event: "close" | "end", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}

/**
 * Carries one local connection over a new stream of `session` to `port` on the machine (`dial`), with half-close: a
 * `close` frame means that its side wrote its last byte, so the socket of the other side ends while the other direction
 * still flows. The stream ends when both sides sent `close`, or at the first error, which sends `exit` with the error,
 * then `close`. The caller destroys the socket when the Session ends.
 */
export function bridgeDial(
  session: Session,
  socket: DialSocket,
  port: number,
  log: (line: string) => void,
): number {
  const stream = session.nextStream();
  /** The `stdin` frames in flight. This side sends `close` only after them, so an upload is never cut short. */
  let writes: Promise<void> = Promise.resolve();
  let sentClose = false;
  let gotClose = false;
  let over = false;
  const finish = () => {
    if (over) return false;
    over = true;
    session.off(stream);
    return true;
  };
  const fail = (error: string) => {
    if (!finish()) return;
    session.send({ channel: "exit", stream, code: null, signal: null, error });
    session.send({ channel: "close", stream });
    socket.destroy();
  };
  session.on(stream, (frame) => {
    switch (frame.channel) {
      case "stdout": {
        const size = frame.bytes.byteLength;
        socket.write(frame.bytes, () => {
          if (!over) session.grant(stream, size);
        });
        return;
      }
      case "exit":
        if (frame.error !== undefined) log(`kitshn: the machine cannot reach port ${port}: ${frame.error}`);
        finish();
        return socket.destroy();
      case "close":
        gotClose = true;
        socket.end();
        if (sentClose) finish();
        return;
      default:
        return;
    }
  });
  session.send({ channel: "dial", stream, port });
  // After the `dial`, which starts the credit of the stream afresh on the machine.
  session.widen(stream);
  socket.on("data", (bytes) => {
    socket.pause();
    writes = writes
      .then(() => session.write(stream, bytes))
      .then(
        () => socket.resume(),
        (error: unknown) => fail(errorText(error)),
      );
  });
  socket.on("end", () => {
    writes = writes.then(() => {
      if (over) return;
      sentClose = true;
      session.send({ channel: "close", stream });
      if (gotClose) finish();
    });
  });
  socket.on("error", (error) => fail(`the local connection failed: ${error.message}`));
  // A socket that closes before both sides sent `close`, such as one that this client destroyed.
  socket.on("close", () => {
    writes = writes.then(() => fail("the local connection closed"));
  });
  return stream;
}
