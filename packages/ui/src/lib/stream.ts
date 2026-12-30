// The streams that the Session viewer shows: live logs and the output of Jobs. A source reads lines from one place
// (a Session, the spool of a Job, a Cloudflare tail) and ends once, with the reason. `sessionStream` gets a Pass from
// an op, opens its Session, and gets a new Pass when the connection drops.
import { isRecord } from "@kitshn/core/client";
import type { SessionGrant } from "@kitshn/core/client";
import type { PluginOpResult } from "./op.ts";
import type { PluginOpRefusal } from "./plugin-op.ts";
import { openSession, sessionKey, type CloseWhy, type SessionEnd, type SessionHandlers } from "./session.ts";
import { onVisibility, tabHidden } from "./visible.ts";

/** `note`: a line from kitshn itself, such as a reconnect. */
export type StreamChannel = "stdout" | "stderr" | "note";

export interface StreamLine {
  /** Epoch ms when the program wrote it, or null when nobody noted that. Never when the page read it. */
  readonly at: number | null;
  readonly channel: StreamChannel;
  readonly text: string;
}

/**
 * How a stream ends: the exit of its Job, the close of its Session (`SessionEnd`), or, before any Session, a refusal:
 * `asked` (an Ask waits on a person, `/ask/<askId>` answers it), `passkey` (K-1723), `failed`. `done`: a source with
 * no Job came to its end, such as a Cloudflare tail.
 */
export type StreamEnd =
  | SessionEnd
  | { readonly kind: "done" | "failed" | "passkey" | "asks"; readonly text: string }
  | { readonly kind: "asked"; readonly text: string; readonly askId: string };

export interface StreamHandlers {
  /** The source reads: a Session passed its handshake, or the first lines came. */
  readonly onLive: () => void;
  readonly onLine: (line: StreamLine) => void;
  /** Called once. */
  readonly onEnd: (end: StreamEnd) => void;
}

/** Starts a stream. Returns the stop. A source starts again on each call. */
export type StreamSource = (handlers: StreamHandlers) => () => void;

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Splits text chunks into whole lines; the last part waits for the rest of its line. Blank lines drop. */
export function lineSplitter(onLine: (text: string) => void) {
  let rest = "";
  return {
    push(chunk: string) {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      for (const part of parts) if (part.trim() !== "") onLine(part.trimEnd());
    },
    flush() {
      if (rest.trim() !== "") onLine(rest.trimEnd());
      rest = "";
    },
  };
}

/**
 * The end of a stream that a refusal stopped before it started. `what` names the stream (`Live logs`); `notFound`
 * reads for a `not-found` refusal, which the Worker answers both for an offline machine and for an unknown card.
 */
export function refusalEnd(
  result: PluginOpRefusal,
  what: string,
  notFound = "its machine is offline, or the card is gone.",
): StreamEnd {
  if ("askId" in result)
    return {
      kind: "asked",
      text: `${what} wait for an approval. Start again once someone approves the request.`,
      askId: result.askId,
    };
  if (result.error.code === "passkey")
    return { kind: "passkey", text: `${what} need a passkey. ${result.error.message}` };
  if (result.error.code === "approval") return { kind: "asks", text: `${what} need an approval.` };
  const reason = result.error.code === "not-found" ? notFound : result.error.message;
  return { kind: "failed", text: `kitshn refused ${what.toLowerCase()}: ${reason}` };
}

/** How long a stream keeps running in a hidden tab. */
export const HIDDEN_STREAM_MS = 5 * 60_000;

/** Ends a stream once its tab was hidden for `HIDDEN_STREAM_MS`. Its lines stay, and the viewer offers a restart. */
export const endWhenHidden =
  (source: StreamSource): StreamSource =>
  (handlers) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(timer);
      if (tabHidden()) timer = setTimeout(end, HIDDEN_STREAM_MS);
    };
    const unlisten = onVisibility(watch);
    const unwatch = () => {
      clearTimeout(timer);
      unlisten();
    };
    const stop = source({
      ...handlers,
      onEnd: (why) => {
        unwatch();
        handlers.onEnd(why);
      },
    });
    const end = () => {
      unwatch();
      stop();
      handlers.onEnd({ kind: "done", text: "The output stopped because nobody looked at this tab." });
    };
    watch();
    return () => {
      unwatch();
      stop();
    };
  };

/** The Pass of an op answer (`SessionGrant` of the core), or null when the answer holds none. */
export function grantOf(data: unknown): SessionGrant | null {
  if (!isRecord(data) || data.kind !== "session") return null;
  const { pass, jobId, placeId } = data;
  return typeof pass === "string" && typeof jobId === "string" && typeof placeId === "string"
    ? (data as unknown as SessionGrant)
    : null;
}

/** Where a session stream gets its key and opens its Session. Tests and the demo fake it. */
export interface SessionTransport {
  /** The thumbprint of the page's Session key, which op inputs name as `key`. */
  readonly thumbprint: () => Promise<string>;
  readonly open: (grant: SessionGrant, handlers: SessionHandlers) => () => void;
}

export const httpSessions: SessionTransport = {
  thumbprint: async () => (await sessionKey()).thumbprint,
  open: (grant, handlers) => openSession(grant, handlers),
};

/** The waits before each new Pass after a drop. Then the stream ends and shows why. */
export const RECONNECT_DELAYS_MS = [1000, 3000, 9000] as const;
/** The closes that a new Pass may fix: a dropped connection, or a machine that lost kitshn for a moment. */
const RETRY: ReadonlySet<CloseWhy> = new Set(["network", "lease"]);

export interface SessionStreamOptions {
  /** Calls the op that answers the Pass, with the thumbprint as its `key`. `reconnect`: a drop started it, no person. */
  readonly start: (key: string, reconnect: boolean) => Promise<PluginOpResult>;
  /** The name of the stream for people, plural: `Live logs`. */
  readonly what: string;
  readonly notFound?: string;
  readonly transport?: SessionTransport;
  /** It starts with lines from before, so this page does not know when they were written. */
  readonly startsEarlier?: boolean;
  readonly now?: () => number;
}

/** A stream of the Job of a Session: stdout and stderr apart, then its exit, or why the Session closed. */
export function sessionStream({
  start,
  what,
  notFound,
  transport = httpSessions,
  startsEarlier = false,
  now = Date.now,
}: SessionStreamOptions): StreamSource {
  return ({ onLive, onLine, onEnd }) => {
    let stopped = false;
    let close: (() => void) | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const emit = (channel: StreamChannel) => (text: string) =>
      onLine({ at: startsEarlier && channel !== "note" ? null : now(), channel, text });
    const connect = async (reconnect: boolean) => {
      const lines = { stdout: lineSplitter(emit("stdout")), stderr: lineSplitter(emit("stderr")) };
      try {
        const result = await start(await transport.thumbprint(), reconnect);
        if (stopped) return;
        if (!result.ok) return onEnd(refusalEnd(result, what, notFound));
        const grant = grantOf(result.data);
        if (grant === null)
          return onEnd({ kind: "failed", text: `kitshn sent no Pass for ${what.toLowerCase()}.` });
        close = transport.open(grant, {
          onReady: () => {
            attempt = 0;
            onLive();
          },
          onOutput: (channel, text) => lines[channel].push(text),
          onEnd: (end) => {
            close = null;
            lines.stdout.flush();
            lines.stderr.flush();
            if (stopped) return;
            const delay = RECONNECT_DELAYS_MS[attempt];
            if (end.kind === "closed" && RETRY.has(end.why) && delay !== undefined) {
              attempt += 1;
              emit("note")(`${end.text} Reconnecting (try ${attempt} of ${RECONNECT_DELAYS_MS.length}).`);
              retry = setTimeout(() => void connect(true), delay);
              return;
            }
            onEnd(end);
          },
        });
      } catch (error) {
        if (!stopped) onEnd({ kind: "failed", text: `${what} broke: ${message(error)}` });
      }
    };
    void connect(false);
    return () => {
      stopped = true;
      if (retry !== null) clearTimeout(retry);
      close?.();
    };
  };
}
