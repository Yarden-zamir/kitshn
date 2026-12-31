// `kitshn mcp`: the one local stdio MCP server for agents on a machine. Its catalog is the tools of kitshn (`/mcp`, with
// the credentials of the CLI) and the tools of this machine (`LOCAL_TOOLS`: the cards that this machine reaches, and a
// request to one of them), so an agent needs one server. Each JSON-RPC line of stdin goes to kitshn unless it calls or
// lists a local tool, and each answer goes to stdout as one line. stdout carries JSON-RPC only, so every diagnostic
// goes to stderr.
//
// K-701 tool guard: an attested caller (`KITSHN_ATTEST` or `KITSHN_ATTEST_FILE`) gets no local tools. Both local
// routes add the machine's token for a peer on another machine, so an attested agent session does not accidentally
// spend the machine's grants (this is a cooperative tool guard, not an OS user boundary: a same-uid process could
// clear its own environment). Any other caller prefers the link socket of the daemon (`link.sock`, 0600), which works
// when the map turns the loopback mesh off, and falls back to the loopback mesh port.
import { statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { errorText } from "../cli-error.ts";
import { machineDataDir } from "./cloudflared.ts";
import { EXIT, isRecord, usage, type CliIo } from "./common.ts";
import type { Fetch } from "./client.ts";
import { AnotherPerson } from "./identity.ts";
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

/** Whether the caller acts under an attestation of the daemon, which narrows it below the machine (K-701). */
export const isAttested = (env: Readonly<Record<string, string | undefined>>): boolean =>
  Boolean(env["KITSHN_ATTEST"]?.trim() || env["KITSHN_ATTEST_FILE"]?.trim());

/** How the local tools reach the cards of this machine. */
export type LocalRoute =
  | { readonly kind: "link"; readonly socket: string; readonly pluginSocket: string }
  | { readonly kind: "mesh"; readonly port: number };

const isSocket = (path: string) => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isSocket() === true;
  } catch {
    return false;
  }
};

/**
 * The route of the local tools, or null when they are off: always for an attested caller, else when neither the link
 * socket (`io.linkSocket`, else `link.sock` in the data folder of the daemon) nor the loopback mesh port is there. The
 * link socket on Windows is a named pipe that this check cannot see, so Windows uses the mesh.
 */
export function localRouteOf(io: Pick<CliIo, "env" | "linkSocket">): LocalRoute | null {
  if (isAttested(io.env)) return null;
  const socket =
    io.linkSocket ?? (process.platform === "win32" ? null : join(machineDataDir(io.env), "link.sock"));
  if (socket !== null && isSocket(socket))
    return {
      kind: "link",
      socket,
      pluginSocket: io.env["KITSHN_PLUGINS_SOCKET"]?.trim() || join(dirname(socket), "plugins.sock"),
    };
  const port = meshPortOf(io.env);
  return port === null ? null : { kind: "mesh", port };
}

/** The tools of this machine, which the catalog of kitshn has not. */
export const LOCAL_TOOLS = [
  {
    name: "local_mesh_list",
    description:
      "List the cards that this machine reaches through its daemon: each one's mesh name, card id, address and capabilities. A card of another machine is reached through Cloudflare with the machine's credentials.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "local_mesh_fetch",
    description:
      "Send one HTTP request to a card that this machine reaches, and answer its status and text. card is a mesh name or card id of local_mesh_list.",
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
/** A card id or mesh name that the link socket takes as its first path segment. */
const LINK_CARD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The most bytes of an answer of `local_mesh_fetch` that it reads, so one page never floods the context of an agent. */
const FETCH_TEXT_MAX = 64 * 1024;
/** How long `local_mesh_list` waits for the status of the daemon. */
const STATUS_TIMEOUT_MS = 3000;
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

/** One request on the link socket of the daemon, which takes `/<cardId>/<path>` to that card. */
function linkRequest(
  socket: string,
  path: string,
  init: { readonly method: string; readonly body?: string; readonly signal: AbortSignal },
): Promise<{ readonly status: number; readonly body: ReadableStream<Uint8Array> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { socketPath: socket, path, method: init.method, headers: { host: "link" }, signal: init.signal },
      (response) =>
        resolve({
          status: response.statusCode ?? 502,
          body: Readable.toWeb(response) as ReadableStream<Uint8Array>,
        }),
    );
    request.on("error", reject);
    request.end(init.body);
  });
}

/** A card that the daemon reaches, as its status names it (`MeshRoute` of the daemon protocol). */
interface DaemonRoute {
  readonly slug: string;
  readonly cardId: string;
  readonly address: string;
  readonly capabilities: readonly string[];
  readonly ambiguous?: true;
}

const isDaemonRoute = (value: unknown): value is DaemonRoute =>
  isRecord(value) &&
  typeof value["slug"] === "string" &&
  typeof value["cardId"] === "string" &&
  typeof value["address"] === "string" &&
  Array.isArray(value["capabilities"]);

/** The routes in the status of the daemon on its plugin socket, or null when no daemon answers. */
function daemonRoutes(pluginSocket: string, signal: AbortSignal): Promise<readonly DaemonRoute[] | null> {
  return new Promise((resolve) => {
    const client = connect(pluginSocket);
    let buffer = "";
    const done = (value: readonly DaemonRoute[] | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      client.destroy();
      resolve(value);
    };
    const abort = () => done(null);
    const timer = setTimeout(abort, STATUS_TIMEOUT_MS);
    signal.addEventListener("abort", abort);
    client.setEncoding("utf8");
    client.on("connect", () => client.write(`${JSON.stringify({ type: "status", id: "status" })}\n`));
    client.on("error", abort);
    client.on("close", abort);
    client.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const reply: unknown = JSON.parse(buffer.slice(0, newline));
        const mesh = isRecord(reply) && isRecord(reply["data"]) ? reply["data"]["mesh"] : null;
        const routes = isRecord(mesh) && Array.isArray(mesh["routes"]) ? mesh["routes"] : [];
        done(routes.filter(isDaemonRoute));
      } catch {
        done(null);
      }
    });
  });
}

type ToolResult = { readonly content: readonly { type: "text"; text: string }[]; readonly isError?: true };

const text = (value: string, isError = false): ToolResult => ({
  content: [{ type: "text" as const, text: value }],
  ...(isError ? { isError: true as const } : {}),
});

/** The input of `local_mesh_fetch`, checked, or the error result. */
function fetchInput(
  args: unknown,
):
  | { readonly card: string; readonly path: string; readonly method: string; readonly body?: string }
  | ToolResult {
  const input = isRecord(args) ? args : {};
  const card = typeof input["card"] === "string" ? input["card"] : "";
  const path = typeof input["path"] === "string" ? input["path"] : "";
  if (!LINK_CARD.test(card)) return text(`${JSON.stringify(input["card"])} is no mesh name.`, true);
  if (!path.startsWith("/")) return text("path starts with /.", true);
  const method = input["method"] ?? "GET";
  if (typeof method !== "string" || !FETCH_METHODS.includes(method))
    return text(`method is one of ${FETCH_METHODS.join(", ")}.`, true);
  return {
    card,
    path,
    method,
    ...(typeof input["body"] === "string" && method !== "GET" ? { body: input["body"] } : {}),
  };
}

/** Runs one local tool on the loopback mesh port, as the `result` of `tools/call`. */
async function callMesh(
  name: string,
  args: unknown,
  port: number,
  fetcher: Fetch,
  signal: AbortSignal,
): Promise<ToolResult> {
  if (name === "local_mesh_list") {
    const answer = await fetcher(new URL(`http://kitshn.localhost:${port}/`), { signal });
    return text(await answer.text(), !answer.ok);
  }
  const input = fetchInput(args);
  if ("content" in input) return input;
  const card = input.card.toLowerCase();
  if (!LABEL.test(card)) return text(`${JSON.stringify(input.card)} is no mesh name.`, true);
  const answer = await fetcher(new URL(`http://${card}.kitshn.localhost:${port}${input.path}`), {
    method: input.method,
    signal,
    ...(input.body === undefined ? {} : { body: input.body }),
  });
  return text(`HTTP ${answer.status}\n${await headText(answer.body)}`, answer.status >= 400);
}

/**
 * Runs one local tool on the link socket. The daemon status names the cards; a mesh name resolves to its card id, and
 * anything else goes to the link socket as a card id, which refuses a card that this machine does not reach.
 */
async function callLink(
  name: string,
  args: unknown,
  route: Extract<LocalRoute, { kind: "link" }>,
  signal: AbortSignal,
): Promise<ToolResult> {
  if (name === "local_mesh_list") {
    const routes = await daemonRoutes(route.pluginSocket, signal);
    if (routes === null) return text(`no daemon answers on ${route.pluginSocket}.`, true);
    return text(
      JSON.stringify({
        routes: routes.map((each) => ({
          card: each.ambiguous === true ? each.cardId : each.slug,
          cardId: each.cardId,
          address: each.address,
          capabilities: each.capabilities,
        })),
      }),
    );
  }
  const input = fetchInput(args);
  if ("content" in input) return input;
  const lower = input.card.toLowerCase();
  const routes = (await daemonRoutes(route.pluginSocket, signal)) ?? [];
  const cardId =
    routes.find((each) => each.ambiguous !== true && each.slug === lower)?.cardId ??
    routes.find((each) => each.cardId === input.card)?.cardId ??
    input.card;
  const answer = await linkRequest(route.socket, `/${cardId}${input.path}`, {
    method: input.method,
    signal,
    ...(input.body === undefined ? {} : { body: input.body }),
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
async function forward(
  target: McpTarget,
  io: CliIo,
  line: string,
  signal: AbortSignal,
  stop: () => void,
): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    io.out(failure(null, PARSE_ERROR, "Parse error: the line is not JSON."));
    return;
  }
  const notification = isNotification(message);
  const id = idOf(message);
  const route = localRouteOf(io);
  try {
    const local = route === null ? null : localCall(message);
    if (local !== null && route !== null) {
      const result =
        route.kind === "link"
          ? await callLink(local.name, local.args, route, signal)
          : await callMesh(local.name, local.args, route.port, io.fetch ?? fetch, signal);
      if (!notification) io.out(JSON.stringify({ jsonrpc: "2.0", id, result }));
      return;
    }
    let answer = await postMcp(target, message, signal);
    // One catalog: the tools of kitshn, then the tools of this machine.
    if (
      route !== null &&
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
    if (error instanceof AnotherPerson) stop();
  }
}

/**
 * Runs the bridge until stdin ends or somebody else signs in here (after the answers in flight), or until a local signal
 * (which drops them). Requests run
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
  let stop = () => {};
  const another = new Promise<void>((done) => (stop = done)).then(async () => {
    await Promise.all(inFlight);
    return EXIT.failed;
  });
  const read = (async () => {
    for await (const line of linesOf(input)) {
      if (abort.signal.aborted) return;
      if (line.trim() === "") continue;
      const sent = forward(target, io, line, abort.signal, stop);
      inFlight.add(sent);
      void sent.finally(() => inFlight.delete(sent));
    }
    await Promise.all(inFlight);
  })();
  try {
    return (await Promise.race([read, signalled, another])) ?? EXIT.ok;
  } finally {
    stopSignal();
  }
}
