// `kitshn mcp`: the one local stdio MCP server for agents on a machine. Its catalog is the tools of kitshn (`/mcp`, with
// the credentials of the CLI) and the tools of this machine (`LOCAL_TOOLS`: the cards that the loopback mesh reaches,
// and a request to one of them), so an agent needs one server. Each JSON-RPC line of stdin goes to kitshn unless it
// calls or lists a local tool, and each answer goes to stdout as one line. stdout carries JSON-RPC only, so every
// diagnostic goes to stderr.
import { errorText } from "../cli-error.ts";
import { EXIT, isRecord, usage, type CliIo } from "./common.ts";
import type { Fetch } from "./client.ts";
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

/** The port of the loopback mesh of this machine (`KITSHN_MESH_PORT` of the daemon), or null when it is off. */
export function meshPortOf(env: Readonly<Record<string, string | undefined>>): number | null {
  const value = env["KITSHN_MESH_PORT"]?.trim().toLowerCase() ?? "";
  if (value === "off" || value === "0") return null;
  if (value === "" || value === "on") return 4783;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

/** The tools of this machine, which the catalog of kitshn has not. */
export const LOCAL_TOOLS = [
  {
    name: "local_mesh_list",
    description:
      "List the cards that this machine reaches on its loopback mesh: each one's http://<card>.kitshn.localhost URL, card id and capabilities. A card of this machine is reached directly, a card of another machine through Cloudflare with the machine's credentials.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "local_mesh_fetch",
    description:
      "Send one HTTP request to a card through the loopback mesh of this machine, and answer its status and text. card is the mesh name of local_mesh_list.",
    inputSchema: {
      type: "object",
      properties: {
        card: { type: "string", description: "The mesh name or card id." },
        path: { type: "string", description: "The path and query, starting with /." },
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        body: { type: "string" },
      },
      required: ["card", "path"],
      additionalProperties: false,
    },
  },
] as const;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** The most bytes of an answer of `local_mesh_fetch` that it reads, so one page never floods the context of an agent. */
const FETCH_TEXT_MAX = 64 * 1024;
/** The methods that the input schema of `local_mesh_fetch` names. */
const FETCH_METHODS: readonly string[] = (() => {
  const tool = LOCAL_TOOLS.find((each) => each.name === "local_mesh_fetch");
  return tool && "method" in tool.inputSchema.properties ? tool.inputSchema.properties.method.enum : [];
})();

/** The text of the first `FETCH_TEXT_MAX` bytes of a body: it reads no more, and cancels the rest. */
async function headText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (body === null) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let left = FETCH_TEXT_MAX;
  try {
    while (left > 0) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      const part = value.subarray(0, left);
      left -= part.byteLength;
      // A character cut at the limit stays in the decoder and is dropped.
      text += decoder.decode(part, { stream: true });
    }
    return text;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Runs one local tool, as the `result` of `tools/call`. */
async function callLocal(
  name: string,
  args: unknown,
  port: number,
  fetcher: Fetch,
  signal: AbortSignal,
): Promise<{ readonly content: readonly { type: "text"; text: string }[]; readonly isError?: true }> {
  const text = (value: string, isError = false) => ({
    content: [{ type: "text" as const, text: value }],
    ...(isError ? { isError: true as const } : {}),
  });
  if (name === "local_mesh_list") {
    const answer = await fetcher(new URL(`http://kitshn.localhost:${port}/`), { signal });
    return text(await answer.text(), !answer.ok);
  }
  const input = isRecord(args) ? args : {};
  const card = typeof input["card"] === "string" ? input["card"].toLowerCase() : "";
  const path = typeof input["path"] === "string" ? input["path"] : "";
  if (!LABEL.test(card)) return text(`${JSON.stringify(input["card"])} is no mesh name.`, true);
  if (!path.startsWith("/")) return text("path starts with /.", true);
  const method = input["method"] ?? "GET";
  if (typeof method !== "string" || !FETCH_METHODS.includes(method))
    return text(`method is one of ${FETCH_METHODS.join(", ")}.`, true);
  const answer = await fetcher(new URL(`http://${card}.kitshn.localhost:${port}${path}`), {
    method,
    signal,
    ...(typeof input["body"] === "string" && method !== "GET" ? { body: input["body"] } : {}),
  });
  return text(`HTTP ${answer.status}\n${await headText(answer.body)}`, answer.status >= 400);
}

/** The local tool that a `tools/call` names, or null. */
const localCall = (message: unknown): { readonly name: string; readonly args: unknown } | null => {
  if (!isRecord(message) || message["method"] !== "tools/call" || !isRecord(message["params"])) return null;
  const name = message["params"]["name"];
  return LOCAL_TOOLS.some((tool) => tool.name === name)
    ? { name: name as string, args: message["params"]["arguments"] }
    : null;
};

/** Sends one line to kitshn, or to a local tool, and prints its answer. Never throws: a failure becomes a JSON-RPC error. */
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
  const port = meshPortOf(io.env);
  try {
    const local = port === null ? null : localCall(message);
    if (local !== null && port !== null) {
      const result = await callLocal(local.name, local.args, port, io.fetch ?? fetch, signal);
      if (!notification) io.out(JSON.stringify({ jsonrpc: "2.0", id, result }));
      return;
    }
    let answer = await postMcp(target, message, signal);
    // One catalog: the tools of kitshn, then the tools of this machine.
    if (
      port !== null &&
      isRecord(message) &&
      message["method"] === "tools/list" &&
      isRecord(answer) &&
      isRecord(answer["result"]) &&
      Array.isArray(answer["result"]["tools"])
    )
      answer = {
        ...answer,
        result: { ...answer["result"], tools: [...answer["result"]["tools"], ...LOCAL_TOOLS] },
      };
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
