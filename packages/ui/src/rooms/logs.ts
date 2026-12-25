import { resourceLogs, isRecord } from "@kitshn/core/client";
// The live logs of app cards over the Worker (K-1801 to K-1807). A Compose app opens a Session of
// `compose.logs_live` on its machine, which starts with the last 100 lines. A Worker shows the last hour of
// `cf-app.logs`, then reads the Cloudflare tail of `cf-app.logs_live` itself, so its events cost kitshn nothing.
import type { Card, CardId, Graph, MemberId } from "@kitshn/core/client";
import { ALLOW, cardOpGate, worstGate, type Gate, type GateOptions } from "./impact.ts";
import type { CallOpOptions, PluginOpName, PluginOpResult } from "../lib/op.ts";
import { callPluginOp } from "../lib/plugin-op.ts";
import {
  httpSessions,
  lineSplitter,
  message,
  refusalEnd,
  sessionStream,
  type SessionTransport,
  type StreamChannel,
  type StreamLine,
  type StreamSource,
} from "../lib/stream.ts";

/** One log line (`LogLine` of packages/edge/src/v3/shared/logs.ts). */
interface LogLine {
  readonly at: number;
  /** The Compose service or the Worker event, such as `GET /`. */
  readonly source: string;
  readonly text: string;
}

/** `LogAnswer` of packages/edge/src/v3/shared/logs.ts: the answer of `cf-app.logs`. */
type LogAnswer =
  | { readonly state: "lines"; readonly lines: readonly LogLine[] }
  | { readonly state: "error"; readonly error: string }
  | { readonly state: "needs-permission" };

const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * K-1807: the lines of one `trace-v1` tail event: its request with its outcome and status, then its `console` calls and
 * exceptions. The map reads the tail itself, so this is the one copy.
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
      text: `${asText(field(event, "outcome") ?? "")}${status === undefined ? "" : ` ${asText(status)}`}`,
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
      source: `${trigger} ${asText(field(log, "level") ?? "log")}`,
      text: (Array.isArray(message) ? message : [message]).map(asText).join(" "),
    });
  }
  for (const exception of list("exceptions"))
    lines.push({
      at: stamp(exception),
      source: `${trigger} exception`,
      text: `${asText(field(exception, "name") ?? "Error")}: ${asText(field(exception, "message") ?? "")}`,
    });
  return lines;
}

/** The Worker events before the tail starts. */
export const RECENT_WORKER_MS = 60 * 60_000;
/** The lines of `compose.logs` when a Wire allows it but not `compose.logs_live`. */
export const COMPOSE_TAIL = 200;

/** The ops that the logs of each card kind call, and where their Sessions open, for tests and for the demo. */
export interface LogsTransport {
  readonly call: (
    name: PluginOpName,
    input: unknown,
    opts?: PasskeyOption & Pick<CallOpOptions, "signal" | "silent">,
  ) => Promise<PluginOpResult>;
  readonly sessions: SessionTransport;
  readonly socket: (url: string) => WebSocket;
}

/**
 * `passkey: true` routes the ops of a log stream through the passkey Access app (K-1723); `intent` is the Why of the
 * Ask that its op may make.
 */
export type PasskeyOption = Pick<CallOpOptions, "passkey" | "intent">;

export const httpTransport: LogsTransport = {
  // A panel opens its logs by itself. Only the passkey button and the Why of an Ask come from a person.
  call: (name, input, opts) =>
    callPluginOp(name, input, null, {
      ...opts,
      interactive: opts?.passkey === true || opts?.intent !== undefined,
      checkSession: true,
    }),
  sessions: httpSessions,
  socket: (url) => new WebSocket(url, "trace-v1"),
};

/** The Worker answers `not-found` both for an offline machine and for an unknown card: the likely case of an app. */
const APP_NOT_FOUND = "the machine of this app is offline, or the app has nothing deployed.";

/** A Worker log line: errors, exceptions and warnings on stderr, as `console.warn` and `console.error` write them. */
const channelOf = (source: string): StreamChannel => {
  const lower = source.toLowerCase();
  return ["exception", "error", "warn"].some((word) => lower.includes(word)) ? "stderr" : "stdout";
};

const streamLine = (line: LogLine): StreamLine => ({
  at: line.at,
  text: line.source === "" ? line.text : `${line.source} | ${line.text}`,
  channel: channelOf(line.source),
});

/**
 * A Session of `compose.logs_live`. When kitshn refuses it, but not for an Ask, a passkey or an offline machine, the
 * last lines of `compose.logs`: a Wire can allow that op alone (WireEditor offers it).
 */
function composeLogs(
  [liveOp, fallbackOp]: readonly [PluginOpName, PluginOpName],
  cardId: CardId,
  transport: LogsTransport = httpTransport,
  opts: PasskeyOption = {},
): StreamSource {
  return (handlers) => {
    const controller = new AbortController();
    const { signal } = controller;
    /** The refusal of `compose.logs_live` on this run; the fallback reads it. */
    let refused: Exclude<PluginOpResult, { readonly ok: true }> | null = null;
    let silent = false;
    const live = sessionStream({
      what: "Live logs",
      notFound: APP_NOT_FOUND,
      transport: transport.sessions,
      start: async (key, reconnect) => {
        signal.throwIfAborted();
        silent = reconnect;
        const result = await transport.call(liveOp, { cardId, key }, { ...opts, signal, silent });
        refused = result.ok ? null : result;
        return result;
      },
    });
    const fallback = async (text: string) => {
      try {
        const recent = await transport.call(
          fallbackOp,
          { cardId, tail: COMPOSE_TAIL },
          { ...opts, signal, silent },
        );
        if (signal.aborted) return;
        if (!recent.ok) return handlers.onEnd({ kind: "failed", text });
        const lines = lineSplitter((line) =>
          handlers.onLine({ at: Date.now(), channel: "stdout", text: line }),
        );
        lines.push(isRecord(recent.data) && typeof recent.data.text === "string" ? recent.data.text : "");
        lines.flush();
        handlers.onEnd({ kind: "done", text: `${text} These are the last ${COMPOSE_TAIL} lines.` });
      } catch (error) {
        if (!signal.aborted) handlers.onEnd({ kind: "failed", text: `The logs broke: ${message(error)}` });
      }
    };
    const stop = live({
      ...handlers,
      onEnd: (end) => {
        const error = refused !== null && "error" in refused ? refused.error : null;
        if (end.kind === "failed" && error !== null && error.code !== "not-found" && error.code !== "passkey")
          return void fallback(end.text);
        handlers.onEnd(end);
      },
    });
    return () => {
      controller.abort();
      stop();
    };
  };
}

const isLogAnswer = (value: unknown): value is LogAnswer =>
  typeof value === "object" && value !== null && "state" in value;

/** The last hour of `cf-app.logs`, then the Cloudflare tail of `cf-app.logs_live`. */
function workerLogs(
  [recentOp, tailOp]: readonly [PluginOpName, PluginOpName],
  cardId: CardId,
  transport: LogsTransport = httpTransport,
  now: () => number = Date.now,
  opts: PasskeyOption = {},
): StreamSource {
  return ({ onLive, onLine, onEnd }) => {
    const controller = new AbortController();
    const { signal } = controller;
    let socket: WebSocket | null = null;
    const warn = (text: string) => onLine({ at: now(), text, channel: "note" });
    void (async () => {
      try {
        const to = now();
        const recent = await transport.call(
          recentOp,
          { cardId, text: "", from: to - RECENT_WORKER_MS, to },
          { ...opts, signal },
        );
        if (signal.aborted) return;
        if (!recent.ok) return onEnd(refusalEnd(recent, "Logs", APP_NOT_FOUND));
        onLive();
        const answer = recent.data;
        if (!isLogAnswer(answer)) warn("kitshn sent recent logs that the map cannot read.");
        else if (answer.state === "needs-permission")
          warn("The Cloudflare token lacks Workers Observability, so recent logs are missing.");
        else if (answer.state === "error") warn(`Recent logs failed: ${answer.error}`);
        else for (const line of [...answer.lines].sort((a, b) => a.at - b.at)) onLine(streamLine(line));

        const tail = await transport.call(tailOp, { cardId }, { ...opts, signal });
        if (signal.aborted) return;
        // The recent lines stay, and one sentence says why no new ones come.
        if (!tail.ok && "error" in tail && tail.error.code === "refused")
          return onEnd({ kind: "done", text: `These are the recent logs. ${tail.error.message}` });
        if (!tail.ok) return onEnd(refusalEnd(tail, "Live logs", APP_NOT_FOUND));
        const url = isRecord(tail.data) ? tail.data.url : undefined;
        if (typeof url !== "string") return onEnd({ kind: "failed", text: "kitshn sent no tail address." });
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
          if (!signal.aborted)
            onEnd({ kind: "done", text: "The Cloudflare tail closed. Restart for a new one." });
        };
      } catch (error) {
        if (!signal.aborted) onEnd({ kind: "failed", text: `The logs broke: ${message(error)}` });
      }
    })();
    return () => {
      controller.abort();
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
  const logs = resourceLogs(card);
  if (logs === null) return null;
  if (logs.transport === "session") return composeLogs(logs.ops, card.id, transport, opts);
  if (logs.transport === "tail") return workerLogs(logs.ops, card.id, transport, Date.now, opts);
  return ({ onLine, onEnd }) => {
    const controller = new AbortController();
    const { signal } = controller;
    void transport
      .call(logs.ops[0], { cardId: card.id }, { ...opts, signal })
      .then((result) => {
        if (signal.aborted) return;
        if (!result.ok) return onEnd(refusalEnd(result, "Logs", APP_NOT_FOUND));
        const lines = isRecord(result.data) ? result.data.lines : null;
        if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string"))
          return onEnd({ kind: "failed", text: "The service sent invalid log lines." });
        for (const text of lines) onLine({ at: Date.now(), channel: "stdout", text });
        onEnd({ kind: "done", text: "Recent service logs." });
      })
      .catch((error) => {
        if (!signal.aborted) onEnd({ kind: "failed", text: message(error) });
      });
    return () => {
      controller.abort();
    };
  };
}

/** The plugin ops that start the logs of a card, all at `use`; the order follows the transport. */
export function logOps(card: Card): readonly PluginOpName[] {
  return resourceLogs(card)?.ops ?? [];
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
  const { transport } = resourceLogs(card) ?? {};
  const [first, second] = gates;
  if (transport === "session" && first?.kind === "deny" && second?.kind === "allow") return ALLOW;
  // A look opens the recent logs of a Worker, and nothing opens its live ones for a share with several approvals.
  if (transport === "tail" && first?.kind === "allow" && second?.kind === "ask" && second.several)
    return ALLOW;
  return worstGate(gates);
}
