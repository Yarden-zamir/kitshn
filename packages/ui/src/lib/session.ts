// The browser side of a Session (docs/v3/architecture.md section 3): an op answers a Pass, and the page opens the
// Worker proxy on its own origin (`/session?pass=…`), proves that it holds the key that the Pass names, and reads the
// frames of the Job. `session.ts` of `@kitshn/core` holds the wire; this file holds what a browser does with it.
import { startSessionObservation } from "./route-activity.ts";
import type { SessionGrant } from "@kitshn/core/client";
import {
  INITIAL_CREDIT_BYTES,
  KEEPALIVE_MS,
  PASS_PARAM,
  SESSION_CLOSE,
  SESSION_PATH,
  SessionFrameError,
  decodeFrame,
  encodeFrame,
  exportSessionJwk,
  jwkThumbprint,
  newSessionKey,
  parseHandshake,
  proveSession,
} from "@kitshn/core/client";

/** The Session key of this page and the thumbprint that op inputs name (`key`). */
export interface PageKey {
  readonly key: CryptoKeyPair;
  readonly thumbprint: string;
}

let pageKey: Promise<PageKey> | null = null;

/**
 * One Session key for the life of the page. Its private half cannot leave WebCrypto. One key keeps the input of a
 * call the same when the caller sends it again after an approval, so the approval still binds it.
 */
export function sessionKey(): Promise<PageKey> {
  if (pageKey !== null) return pageKey;
  const made = (async () => {
    const key = await newSessionKey();
    return { key, thumbprint: await jwkThumbprint(await exportSessionJwk(key.publicKey)) };
  })();
  // A failure is not kept: the next Session tries again, so one bad moment does not break the page for good.
  made.catch(() => {
    if (pageKey === made) pageKey = null;
  });
  pageKey = made;
  return made;
}

/** The Worker proxy of a Session on the origin of the page. The Pass names the machine, never the browser. */
export const relayUrl = (location: Pick<Location, "protocol" | "host">, pass: string) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${SESSION_PATH}?${PASS_PARAM}=${encodeURIComponent(pass)}`;

/** Why a Session closed before its Job ended: a `SESSION_CLOSE` name, or `network` for any other close code. */
export type CloseWhy = keyof typeof SESSION_CLOSE | "network";

const CLOSE_TEXT: Record<CloseWhy, string> = {
  ended: "The Session ended.",
  protocol: "The Session broke the protocol, so it closed.",
  pass: "kitshn refused the Pass: it expired, it was used already, or the key proof failed.",
  revoked: "Access went away: a Wire that this Session needs was revoked, or kitshn locked down.",
  lease: "The machine lost its link to kitshn, so it closed the Session.",
  update: "The machine closed it to update.",
  network: "The connection dropped.",
};

/** The reason of a close code, for people. The server's own reason follows when it sent one. */
export function closeReason(code: number, reason = ""): { readonly why: CloseWhy; readonly text: string } {
  const why =
    (Object.keys(SESSION_CLOSE) as (keyof typeof SESSION_CLOSE)[]).find(
      (name) => SESSION_CLOSE[name] === code,
    ) ?? "network";
  const base = why === "network" ? `${CLOSE_TEXT.network} (code ${code})` : CLOSE_TEXT[why];
  return { why, text: reason === "" ? base : `${base} ${reason}` };
}

/** How a Session ends: the Job exits (`error`: it never started), or the socket closes first. */
export type SessionEnd =
  | {
      readonly kind: "exit";
      readonly code: number | null;
      readonly signal: string | null;
      readonly error: string | null;
    }
  | { readonly kind: "closed"; readonly why: CloseWhy; readonly text: string };

export interface SessionHandlers {
  /** The handshake passed: frames flow. */
  readonly onReady: () => void;
  /** Text of the Job's stdout or stderr, as it arrives. A chunk may end inside a line. */
  readonly onOutput: (channel: "stdout" | "stderr", text: string) => void;
  /** Called once. */
  readonly onEnd: (end: SessionEnd) => void;
}

export interface SessionOptions {
  readonly operation?: "session" | "transfer";
  /**
   * What the page sends on the stdin of the Job, once the Session is ready, within the credit that the machine grants;
   * a `close` follows its end. Missing: the page sends no stdin.
   */
  readonly stdin?: AsyncIterable<Uint8Array>;
  /** Tests pass a fake socket and a key. */
  readonly socket?: (url: string) => WebSocket;
  readonly key?: () => Promise<PageKey>;
  readonly location?: Pick<Location, "protocol" | "host">;
}

/** The stream of the Job in a Session; `dial` streams (TCP) are for the CLI. */
const JOB_STREAM = 0;

/** The most stdin bytes of one frame. */
const STDIN_FRAME_BYTES = 32 * 1024;

/**
 * Opens the Session of `grant` and reads its Job: stdout and stderr apart, then its exit. It grants credit for each
 * output frame, so the machine never stalls on a reader that keeps up, and sends a keepalive every `KEEPALIVE_MS`.
 * Returns the close, which ends the Session without an `onEnd`.
 */
export function openSession(
  grant: Pick<SessionGrant, "pass" | "jobId" | "placeId">,
  handlers: SessionHandlers,
  options: SessionOptions = {},
): () => void {
  const observe = startSessionObservation(grant.placeId, options.operation);
  const open = options.socket ?? ((url: string) => new WebSocket(url));
  const socket = open(relayUrl(options.location ?? window.location, grant.pass));
  socket.binaryType = "arraybuffer";
  let phase: "hello" | "proving" | "ready" | "ended" = "hello";
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  /** The stdin credit that the machine granted; `wake` runs when it grants more or the Session ends. */
  let credit = INITIAL_CREDIT_BYTES;
  let wake = () => {};
  const pumpStdin = async (stdin: AsyncIterable<Uint8Array>) => {
    for await (const chunk of stdin) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (phase !== "ready") return;
        if (credit === 0) {
          await new Promise<void>((resolve) => (wake = resolve));
          continue;
        }
        const size = Math.min(credit, STDIN_FRAME_BYTES, chunk.byteLength - offset);
        credit -= size;
        send(
          encodeFrame({ channel: "stdin", stream: JOB_STREAM, bytes: chunk.slice(offset, offset + size) }),
        );
        offset += size;
      }
    }
    if (phase === "ready") send(encodeFrame({ channel: "close", stream: JOB_STREAM }));
  };

  /** Ends once. `close`: the code that this side closes with; null when the socket closed already. */
  const finish = (end: SessionEnd | null, close: number | null) => {
    if (phase === "ended") return;
    if (end?.kind === "closed" && (phase !== "ready" || end.why === "network" || end.why === "revoked"))
      observe?.({ outcome: end.why === "revoked" ? "refused" : "unknown" });
    phase = "ended";
    wake();
    if (keepalive !== null) clearInterval(keepalive);
    // No close reason: a browser throws on one over 123 bytes, and `onEnd` carries the text.
    if (close !== null && socket.readyState <= WebSocket.OPEN) socket.close(close);
    if (end === null) return;
    for (const channel of ["stdout", "stderr"] as const) {
      const rest = decoders[channel].decode();
      if (rest !== "") handlers.onOutput(channel, rest);
    }
    handlers.onEnd(end);
  };
  const broken = (why: string) =>
    finish({ kind: "closed", ...closeReason(SESSION_CLOSE.protocol, why) }, SESSION_CLOSE.protocol);
  const send = (data: string | Uint8Array<ArrayBuffer>) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  };

  const onText = async (text: string) => {
    if (phase === "hello") {
      const hello = parseHandshake(text, "nonce");
      if (hello === null) return broken("The session endpoint sent no nonce.");
      phase = "proving";
      try {
        const { key } = await (options.key ?? sessionKey)();
        const proof = await proveSession(key, {
          passId: grant.pass,
          jobId: grant.jobId,
          placeId: grant.placeId,
          nonce: hello.nonce,
        });
        if (phase === "proving") send(JSON.stringify(proof));
      } catch (error) {
        broken(
          `The page could not sign with its Session key: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    if (phase === "proving" && parseHandshake(text, "ready") !== null) {
      phase = "ready";
      observe?.({ outcome: "reached" });
      keepalive = setInterval(
        () => send(encodeFrame({ channel: "keepalive", stream: JOB_STREAM })),
        KEEPALIVE_MS,
      );
      handlers.onReady();
      if (options.stdin !== undefined)
        pumpStdin(options.stdin).catch((error: unknown) =>
          broken(
            `The page could not send its input: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      return;
    }
    broken("The session endpoint sent text out of turn.");
  };

  const onFrame = (data: ArrayBuffer) => {
    if (phase !== "ready") return broken("The session endpoint sent a frame before ready.");
    let frame;
    try {
      frame = decodeFrame(new Uint8Array(data));
    } catch (error) {
      if (error instanceof SessionFrameError) return broken(error.message);
      throw error;
    }
    if (frame.stream !== JOB_STREAM) return;
    switch (frame.channel) {
      case "stdout":
      case "stderr": {
        const text = decoders[frame.channel].decode(frame.bytes, { stream: true });
        if (text !== "") handlers.onOutput(frame.channel, text);
        if (frame.bytes.byteLength > 0)
          send(encodeFrame({ channel: "credit", stream: JOB_STREAM, bytes: frame.bytes.byteLength }));
        return;
      }
      case "credit":
        credit += frame.bytes;
        wake();
        return;
      case "exit":
        return finish(
          { kind: "exit", code: frame.code, signal: frame.signal, error: frame.error ?? null },
          SESSION_CLOSE.ended,
        );
      default:
        // keepalive, and frames that only the machine reads (stdin, resize, signal, dial, close).
        return;
    }
  };

  socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
    if (typeof event.data === "string") void onText(event.data);
    else onFrame(event.data);
  };
  socket.onclose = (event: CloseEvent) =>
    finish({ kind: "closed", ...closeReason(event.code, event.reason) }, null);
  return () => finish(null, SESSION_CLOSE.ended);
}
