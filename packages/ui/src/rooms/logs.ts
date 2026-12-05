// The live logs of app cards over the Worker (K-1801 to K-1807). A Compose app streams `compose.logs_live` from its
// machine, which starts with the last 100 lines. A Worker shows the last hour of `cf-app.logs`, then reads the
// Cloudflare tail of `cf-app.logs_live` itself, so its events cost kitshn nothing.
import type { Card, CardId, Graph, MemberId } from "@kitshn/core/client";
import { ALLOW, cardOpGate, worstGate, type Gate, type GateOptions } from "./impact.ts";
import { isRecord } from "../lib/kernel.ts";
import { appKindOf } from "./app-ops.ts";
import {
  callPluginOp,
  callStreamOp,
  type CallOpOptions,
  type PluginOpName,
  type PluginOpRefusal,
  type PluginOpResult,
} from "../lib/op.ts";
import type { StreamEnd, StreamLine, StreamNote, StreamSource } from "../viewers/LiveStreamViewer.tsx";

/** One log line (`LogLine` of packages/edge/src/core/logs.ts). */
interface LogLine {
  readonly at: number;
  /** The Compose service or the Worker event, such as `GET /`. */
  readonly source: string;
  readonly text: string;
}

/** `LogAnswer` of packages/edge/src/core/logs.ts: the answer of `cf-app.logs`. */
type LogAnswer =
  | { readonly state: "lines"; readonly lines: readonly LogLine[] }
  | { readonly state: "error"; readonly error: string }
  | { readonly state: "needs-permission" };

const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * K-1807: the lines of one `trace-v1` tail event: its request with its outcome and status, then its `console` calls and
 * exceptions. It mirrors `tailLines` of packages/edge/src/core/logs.ts. Limit: the UI cannot import that file, as its
 * `Newest` class uses a parameter property that the UI `erasableSyntaxOnly` refuses. Revisit when the file moves to
 * `@kitshn/core`.
 */
export function tailLines(event: unknown): LogLine[] {
  const at =
    typeof field(event, "eventTimestamp") === "number" ? (field(event, "eventTimestamp") as number) : 0;
  const inner = field(event, "event");
  const request = field(inner, "request");
  const method = field(request, "method");
  const url = field(request, "url");
  const cron = field(inner, "cron");
  const status = field(field(inner, "response"), "status");
  const trigger =
    typeof method === "string" && typeof url === "string"
      ? `${method} ${URL.canParse(url) ? new URL(url).pathname : url}`
      : typeof cron === "string"
        ? `cron ${cron}`
        : "event";
  const lines: LogLine[] = [
    {
      at,
      source: trigger,
      text: `${String(field(event, "outcome") ?? "")}${status === undefined ? "" : ` ${String(status)}`}`,
    },
  ];
  const list = (key: string): unknown[] => {
    const value = field(event, key);
    return Array.isArray(value) ? value : [];
  };
  const stamp = (entry: unknown) => {
    const value = field(entry, "timestamp");
    return typeof value === "number" ? value : at;
  };
  for (const log of list("logs")) {
    const message = field(log, "message");
    lines.push({
      at: stamp(log),
      source: `${trigger} ${String(field(log, "level") ?? "log")}`,
      text: (Array.isArray(message) ? message : [message]).map(asText).join(" "),
    });
  }
  for (const exception of list("exceptions"))
    lines.push({
      at: stamp(exception),
      source: `${trigger} exception`,
      text: `${String(field(exception, "name") ?? "Error")}: ${String(field(exception, "message") ?? "")}`,
    });
  return lines;
}

/** The Worker events before the tail starts. */
export const RECENT_WORKER_MS = 60 * 60_000;
/** The lines of `compose.logs` when a Wire allows it but not `compose.logs_live`. */
export const COMPOSE_TAIL = 200;

/** The ops that the logs of each card kind call, for tests and for the demo. */
export interface LogsTransport {
  readonly call: (name: PluginOpName, input: unknown, opts?: PasskeyOption) => Promise<PluginOpResult>;
  readonly stream: (
    name: PluginOpName,
    input: unknown,
    signal: AbortSignal,
    opts?: PasskeyOption,
  ) => Promise<ReadableStream<Uint8Array> | PluginOpRefusal>;
  readonly socket: (url: string) => WebSocket;
}

/** `passkey: true` routes the ops of a log stream through the passkey Access app (K-1723). */
export type PasskeyOption = Pick<CallOpOptions, "passkey">;

export const httpTransport: LogsTransport = {
  call: (name, input, opts) => callPluginOp(name, input, null, opts),
  stream: callStreamOp,
  socket: (url) => new WebSocket(url, "trace-v1"),
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The end of a stream that a refusal stopped. The Worker answers `not-found` both for a machine that is offline and
 * for a card that it does not know, so the text names the likely case for an app card.
 */
export function refusalEnd(result: PluginOpRefusal, what: string): [StreamEnd, StreamNote] {
  if ("askId" in result)
    return [
      "asked",
      { text: `${what} wait for an approval. Restart once someone approves the Ask.`, askId: result.askId },
    ];
  if (result.error.code === "passkey")
    return ["passkey", { text: `${what} need a passkey. Confirm it to start them.`, askId: null }];
  const reason =
    result.error.code === "not-found"
      ? "the machine of this app is offline, or the app has nothing deployed."
      : result.error.message;
  return ["failed", { text: `kitshn refused ${what.toLowerCase()}: ${reason}`, askId: null }];
}

const tone = (source: string): StreamLine["tone"] => {
  const lower = source.toLowerCase();
  if (lower.includes("exception") || lower.includes("error")) return "error";
  return lower.includes("warn") ? "warn" : "plain";
};

const streamLine = (line: LogLine): StreamLine => ({
  at: line.at,
  text: line.source === "" ? line.text : `${line.source} | ${line.text}`,
  tone: tone(line.source),
});

/** Splits text chunks into whole lines; the last part waits for the rest of its line. */
function lineSplitter(onLine: (text: string) => void) {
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

/** `compose.logs_live`; when it is refused but not gated by an Ask, the last lines of `compose.logs`. */
export function composeLogs(
  cardId: CardId,
  transport: LogsTransport = httpTransport,
  opts: PasskeyOption = {},
): StreamSource {
  return (onLine, onEnd) => {
    const abort = new AbortController();
    const live = () => !abort.signal.aborted;
    const emit = (text: string) => onLine({ at: Date.now(), text, tone: "plain" });
    void (async () => {
      try {
        const answer = await transport.stream("compose.logs_live", { cardId }, abort.signal, opts);
        if (!live()) return;
        if (answer instanceof ReadableStream) {
          const lines = lineSplitter(emit);
          const decoder = new TextDecoder();
          const reader = answer.getReader();
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            if (!live()) return;
            lines.push(decoder.decode(chunk.value, { stream: true }));
          }
          lines.push(decoder.decode());
          lines.flush();
          if (live()) onEnd("done", { text: "The app or its machine ended the log stream.", askId: null });
          return;
        }
        const [end, note] = refusalEnd(answer, "Live logs");
        if (end !== "failed" || ("error" in answer && answer.error.code === "not-found"))
          return onEnd(end, note);
        // A Wire can allow `compose.logs` alone (WireEditor offers it).
        const recent = await transport.call("compose.logs", { cardId, tail: COMPOSE_TAIL }, opts);
        if (!live()) return;
        if (!recent.ok) return onEnd(end, note);
        const lines = lineSplitter(emit);
        lines.push(isRecord(recent.data) && typeof recent.data.text === "string" ? recent.data.text : "");
        lines.flush();
        onEnd("done", { text: `${note.text} These are the last ${COMPOSE_TAIL} lines.`, askId: null });
      } catch (error) {
        if (live()) onEnd("failed", { text: `The log stream broke: ${message(error)}`, askId: null });
      }
    })();
    return () => abort.abort();
  };
}

const isLogAnswer = (value: unknown): value is LogAnswer =>
  typeof value === "object" && value !== null && "state" in value;

/** The last hour of `cf-app.logs`, then the Cloudflare tail of `cf-app.logs_live`. */
export function workerLogs(
  cardId: CardId,
  transport: LogsTransport = httpTransport,
  now: () => number = Date.now,
  opts: PasskeyOption = {},
): StreamSource {
  return (onLine, onEnd) => {
    let stopped = false;
    let socket: WebSocket | null = null;
    const warn = (text: string) => onLine({ at: now(), text, tone: "warn" });
    void (async () => {
      try {
        const to = now();
        const recent = await transport.call(
          "cf-app.logs",
          { cardId, text: "", from: to - RECENT_WORKER_MS, to },
          opts,
        );
        if (stopped) return;
        if (!recent.ok) {
          const [end, note] = refusalEnd(recent, "Logs");
          return onEnd(end, note);
        }
        const answer = recent.data;
        if (!isLogAnswer(answer)) warn("kitshn sent recent logs that the map cannot read.");
        else if (answer.state === "needs-permission")
          warn("The Cloudflare token lacks Workers Observability, so recent logs are missing.");
        else if (answer.state === "error") warn(`Recent logs failed: ${answer.error}`);
        else for (const line of [...answer.lines].sort((a, b) => a.at - b.at)) onLine(streamLine(line));

        const tail = await transport.call("cf-app.logs_live", { cardId }, opts);
        if (stopped) return;
        if (!tail.ok) {
          const [end, note] = refusalEnd(tail, "Live logs");
          return onEnd(end, note);
        }
        const url = isRecord(tail.data) ? tail.data.url : undefined;
        if (typeof url !== "string")
          return onEnd("failed", { text: "kitshn sent no tail address.", askId: null });
        socket = transport.socket(url);
        socket.onmessage = async (event: MessageEvent<string | Blob>) => {
          const data = typeof event.data === "string" ? event.data : await event.data.text();
          try {
            for (const line of tailLines(JSON.parse(data))) onLine(streamLine(line));
          } catch {
            warn("The Cloudflare tail sent an event that the map cannot read.");
          }
        };
        socket.onclose = () => {
          // Cloudflare ends a tail after a few hours (K-1807).
          if (!stopped)
            onEnd("done", { text: "The Cloudflare tail closed. Restart for a new one.", askId: null });
        };
      } catch (error) {
        if (!stopped) onEnd("failed", { text: `The logs broke: ${message(error)}`, askId: null });
      }
    })();
    return () => {
      stopped = true;
      socket?.close();
    };
  };
}

/** The log stream of a card, or null for a kind with no logs (K-1802). */
export function cardLogs(
  card: Card,
  transport: LogsTransport = httpTransport,
  opts: PasskeyOption = {},
): StreamSource | null {
  const app = appKindOf(card.kind);
  if (app === "compose") return composeLogs(card.id, transport, opts);
  return app === "worker" ? workerLogs(card.id, transport, Date.now, opts) : null;
}

/** The plugin ops that start the logs of a card, all at `use`; the first one streams. */
export function logOps(card: Card): readonly PluginOpName[] {
  const app = appKindOf(card.kind);
  if (app === "compose") return ["compose.logs_live", "compose.logs"];
  return app === "worker" ? ["cf-app.logs", "cf-app.logs_live"] : [];
}

/**
 * The gate of the logs of a card for the viewer. Compose falls back to `compose.logs` when the live op is refused, so
 * a block of the live op alone does not gate the stream.
 */
export function logsGate(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  now: number,
  options?: GateOptions,
): Gate {
  const gates = logOps(card).map((op) => cardOpGate(graph, viewer, card, "use", op, now, options));
  const [live, fallback] = gates;
  if (appKindOf(card.kind) === "compose" && live?.kind === "deny" && fallback?.kind === "allow") return ALLOW;
  return worstGate(gates);
}
