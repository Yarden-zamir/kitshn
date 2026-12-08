// `kitshn mcp`: a local stdio MCP server for MCP clients that start a command. Each JSON-RPC line of stdin goes to the
// `/mcp` of kitshn with the credentials of the CLI, and each answer goes to stdout as one line. stdout carries JSON-RPC
// only, so every diagnostic goes to stderr.
import { errorText } from "../cli-error.ts";
import { EXIT, isRecord, usage, type CliIo } from "./common.ts";
import { postMcp, type McpTarget } from "./tool.ts";

type Id = string | number | null;

/** JSON-RPC 2.0 error codes: a line that is no JSON, and a failure of the bridge or of kitshn behind it. */
export const PARSE_ERROR = -32700;
export const SERVER_ERROR = -32000;

const failure = (id: Id, code: number, message: string) =>
  JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

/** True only for a JSON-RPC notification (an object with a method and no id), which gets no answer. */
const isNotification = (message: unknown): boolean =>
  isRecord(message) && typeof message["method"] === "string" && !("id" in message);

/** The id of a request, or null for invalid/non-object messages that still need an error response. */
function idOf(message: unknown): Id {
  if (!isRecord(message) || !("id" in message)) return null;
  const id = message["id"];
  return typeof id === "string" || typeof id === "number" ? id : null;
}

const withoutCr = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** The lines of a byte stream, without their `\n` or `\r\n`. */
async function* linesOf(bytes: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of bytes) {
    pending += decoder.decode(chunk, { stream: true });
    let end = pending.indexOf("\n");
    while (end >= 0) {
      yield withoutCr(pending.slice(0, end));
      pending = pending.slice(end + 1);
      end = pending.indexOf("\n");
    }
  }
  pending += decoder.decode();
  if (pending !== "") yield withoutCr(pending);
}

/** Sends one line to kitshn and prints its answer. Never throws: a failure becomes a JSON-RPC error. */
async function forward(target: McpTarget, io: CliIo, line: string, signal: AbortSignal): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    io.out(failure(null, PARSE_ERROR, "Parse error: the line is not JSON."));
    return;
  }
  const notification = isNotification(message);
  const id = idOf(message);
  try {
    const answer = await postMcp(target, message, signal);
    if (answer !== null && !notification) io.out(JSON.stringify(answer));
  } catch (error) {
    if (signal.aborted) return;
    const text = errorText(error);
    if (notification) io.err(`kitshn mcp: a notification failed: ${text}`);
    else io.out(failure(id, SERVER_ERROR, `kitshn: ${text}`));
  }
}

/**
 * Runs the bridge until stdin ends (after the answers in flight) or a local signal (which drops them). Requests run
 * at the same time, so a long tool call does not hold a ping; JSON-RPC matches answers by id.
 */
export async function mcpStdio(target: McpTarget, io: CliIo): Promise<number> {
  const input = io.input?.() ?? usage("kitshn mcp needs stdin.");
  const abort = new AbortController();
  let stopSignal = () => {};
  const signalled = new Promise<void>((done) => {
    stopSignal =
      io.onSignal?.(() => {
        abort.abort();
        done();
      }) ?? (() => {});
  });
  const inFlight = new Set<Promise<void>>();
  const read = (async () => {
    for await (const line of linesOf(input)) {
      if (abort.signal.aborted) return;
      if (line.trim() === "") continue;
      const sent = forward(target, io, line, abort.signal);
      inFlight.add(sent);
      void sent.finally(() => inFlight.delete(sent));
    }
    await Promise.all(inFlight);
  })();
  try {
    await Promise.race([read, signalled]);
  } finally {
    stopSignal();
  }
  return EXIT.ok;
}
