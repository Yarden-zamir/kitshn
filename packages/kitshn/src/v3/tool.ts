// `kitshn tool list` and `kitshn tool call`: the MCP tools of kitshn (`POST /mcp`, docs/v3/architecture.md section
// 6.1) from a shell, with the same credentials as every other command. `kitshn mcp` (mcp-stdio.ts) sends its messages
// through `postMcp` too.
import { INTENT_ARG, RAW_BODY_META } from "@kitshn/core/client";
import { INTENT_CONFLICT } from "./syntax.ts";
import { fail } from "../cli-error.ts";
import { afterApproval, startsItself } from "./approval.ts";
import {
  READ_LIMIT_MS,
  brokenCall,
  checkPlan,
  type Credentials,
  type Fetch,
  type OpAnswer,
} from "./client.ts";
import type { Remote } from "./remote.ts";
import type { OpError } from "@kitshn/core/client";
import { EXIT, askedError, dataOf, isRecord, usage, type CliIo } from "./common.ts";

/** Where `postMcp` sends: the kitshn server and the credentials of each call. */
export interface McpTarget {
  readonly server: string;
  readonly credentials: Credentials;
  readonly fetch: Fetch;
}

const isJsonRpc = (value: unknown): boolean =>
  (isRecord(value) && value["jsonrpc"] === "2.0") ||
  (Array.isArray(value) && value.every((item) => isRecord(item) && item["jsonrpc"] === "2.0"));

/** The tool that a message calls, also in a batch. null: it calls none, so it only reads. */
function calledTool(message: unknown): string | null {
  const call = (Array.isArray(message) ? message : [message]).find(
    (each) => isRecord(each) && each["method"] === "tools/call",
  ) as Record<string, unknown> | undefined;
  if (call === undefined) return null;
  const params = call["params"];
  return isRecord(params) && typeof params["name"] === "string" ? params["name"] : "this tool";
}

/** The JSON-RPC answer of one MCP message, or null for a notification (HTTP 202 with no body). */
export async function postMcp(target: McpTarget, message: unknown, signal?: AbortSignal): Promise<unknown> {
  const auth = await target.credentials();
  const tool = calledTool(message);
  const broken = (error: unknown): never => {
    throw tool === null || signal?.aborted ? error : brokenCall(tool, error);
  };
  const response = await target
    .fetch(new URL("/mcp", target.server), {
      method: "POST",
      headers: {
        ...auth,
        ...(new Headers(auth).has("Kitshn-Login") ? { "Kitshn-Identity": "1" } : {}),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(message),
      redirect: "error",
      // Nobody knows how long a tool takes.
      signal: signal ?? (tool === null ? AbortSignal.timeout(READ_LIMIT_MS) : null),
    })
    .catch(broken);
  if (response.status === 202) return null;
  const type = response.headers.get("content-type") ?? "";
  const text = await response.text().catch((error: unknown) => (response.ok ? broken(error) : ""));
  if (!type.startsWith("application/json"))
    return fail(`/mcp answered HTTP ${response.status} with no JSON-RPC answer. ${text.slice(0, 200)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return fail(`/mcp answered HTTP ${response.status} with JSON that does not parse.`);
  }
  checkPlan(response, parsed);
  if (!isJsonRpc(parsed)) {
    const error = isRecord(parsed) && isRecord(parsed["error"]) ? parsed["error"] : null;
    const reason = typeof error?.["message"] === "string" ? error["message"] : text.slice(0, 200);
    // Said before anything ran, by a kitshn whose tools take no personal login yet.
    if (reason === "Verified dispatch unavailable." && new Headers(auth).has("Kitshn-Login"))
      return fail(
        "This kitshn is older than your command line, and its tools do not take your login. Nothing ran. Use kitshn op with the same name and input, or update kitshn.",
      );
    return fail(`/mcp answered HTTP ${response.status}: ${reason}`);
  }
  return parsed;
}

/** The `result` of a JSON-RPC answer, or a failure with its `error`. */
async function request(target: McpTarget, method: string, params?: object): Promise<Record<string, unknown>> {
  const answer = await postMcp(target, {
    jsonrpc: "2.0",
    id: 1,
    method,
    ...(params === undefined ? {} : { params }),
  });
  if (!isRecord(answer)) return fail(`/mcp answered ${method} with no JSON-RPC answer.`);
  const error = answer["error"];
  if (isRecord(error))
    return fail(`${method}: ${typeof error["message"] === "string" ? error["message"] : "failed"}.`);
  const result = answer["result"];
  return isRecord(result) ? result : fail(`/mcp answered ${method} with no result.`);
}

interface ToolInfo {
  readonly name: string;
  readonly description: string;
}

const isTool = (value: unknown): value is ToolInfo & Record<string, unknown> =>
  isRecord(value) && typeof value["name"] === "string";

export async function toolDescriptors(target: McpTarget) {
  const result = await request(target, "tools/list");
  const tools = result["tools"];
  if (!Array.isArray(tools) || !tools.every(isTool))
    return fail("/mcp answered tools/list with no tool list.");
  const meta = result["_meta"];
  const scope = isRecord(meta) ? meta["kitshn.com/discovery-scope"] : null;
  return { tools, scope: typeof scope === "string" && scope ? scope : null };
}

export async function toolList(target: McpTarget, io: CliIo, json: boolean): Promise<number> {
  const { tools } = await toolDescriptors(target);
  if (json) io.out(JSON.stringify(tools, null, 2));
  else
    for (const tool of tools)
      io.out(`${tool.name}\t${typeof tool.description === "string" ? tool.description.split("\n")[0] : ""}`);
  return EXIT.ok;
}

/** The request of `kitshn ops`: the tools of `/mcp`, and the ops that take a file. An older server leaves those out. */
export const OPS_REQUEST = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: { _meta: { [RAW_BODY_META]: true } },
};

/** Whether an operation takes the bytes of a file besides its input. */
export const takesFile = (op: { readonly _meta?: unknown }) =>
  isRecord(op._meta) && op._meta[RAW_BODY_META] === true;

/** One line of `kitshn ops`: the name, and for an op that takes a file how to send it. */
export function opLine(op: { readonly name: string; readonly _meta?: unknown }): string {
  return takesFile(op) ? `${op.name}\tkitshn op ${op.name} --body <file>` : op.name;
}

/** The value of `--arg key=value`: a JSON literal (`true`, `3`, `["a"]`, `"x"`), else the text as it is. */
function argValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The arguments of a tool call: the JSON input with each `--arg` over it. */
export function toolArguments(json: string | undefined, args: readonly string[]): Record<string, unknown> {
  let input: unknown = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json);
    } catch {
      return usage("The tool input is not JSON.");
    }
  }
  if (!isRecord(input)) return usage('The tool input is a JSON object, such as {"cardId": "web"}.');
  const merged = Object.assign(Object.create(null) as Record<string, unknown>, input);
  for (const pair of args) {
    const equals = pair.indexOf("=");
    if (equals < 1) return usage("--arg takes key=value.");
    const key = pair.slice(0, equals);
    if (key === INTENT_ARG && Object.hasOwn(merged, INTENT_ARG)) return usage(INTENT_CONFLICT);
    Object.defineProperty(merged, key, {
      value: argValue(pair.slice(equals + 1)),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return merged;
}

/**
 * `kitshn tool call <name>`: prints the op data of the result (or the whole MCP result with `json`). A tool error
 * exits 1; an Ask prints its link and exits 3, as `kitshn op` does.
 */
export async function toolCall(
  remote: Remote,
  target: McpTarget,
  name: string,
  args: Record<string, unknown>,
  options: { readonly json: boolean; readonly intent: string | undefined },
): Promise<number> {
  const { io } = remote;
  if (options.intent !== undefined && Object.hasOwn(args, INTENT_ARG)) return usage(INTENT_CONFLICT);
  const withIntent = options.intent === undefined ? args : { ...args, [INTENT_ARG]: options.intent };
  let askUrl: string | undefined;
  const send = async (): Promise<OpAnswer<Record<string, unknown>>> => {
    const data = await request(target, "tools/call", { name, arguments: withIntent });
    const asked = structuredOf(data);
    if (!isRecord(asked) || typeof asked["askId"] !== "string") return { ok: true, data };
    askUrl = typeof asked["askUrl"] === "string" ? asked["askUrl"] : undefined;
    // An older kitshn says only in the link that several people answer.
    const several = asked["identityRequest"] === true || askUrl?.endsWith("?request=1") === true;
    const itself = { identityRequest: several, startsItself: asked["startsItself"] };
    return {
      ok: false,
      askId: asked["askId"],
      ...(several ? { identityRequest: true } : {}),
      ...(startsItself(name, args, itself) ? { startsItself: true } : {}),
      ...(asked["requestRecovery"] === "unavailable" ? { requestRecovery: "unavailable" } : {}),
    };
  };
  const answer = await afterApproval(remote, name, await send(), send);
  if (!answer.ok && "askId" in answer) throw askedError(target.server, name, answer, askUrl);
  const data = dataOf(remote.client, name, answer) as Record<string, unknown>;
  // The approval started the Job, so no call of this command got a result. This is what the tool answers without one.
  const started = { ok: true, data };
  const result =
    data["kind"] === "started"
      ? {
          content: [{ type: "text", text: JSON.stringify(started) }],
          structuredContent: started,
          isError: false,
        }
      : data;
  const structured = structuredOf(result);
  if (result["isError"] === true) {
    if (options.json) io.out(JSON.stringify(result, null, 2));
    const error = isRecord(structured) && isRecord(structured["error"]) ? structured["error"] : null;
    // The sentence of `/mcp` names its own argument, and this command has a flag.
    if (error?.["canAsk"] === true)
      dataOf(remote.client, name, { ok: false, error: error as unknown as OpError });
    const message = typeof error?.["message"] === "string" ? error["message"] : textOf(result) || "failed";
    const code = typeof error?.["code"] === "string" ? ` (${error["code"]})` : "";
    return fail(`${name}: ${message}${code}.`);
  }
  if (options.json) io.out(JSON.stringify(result, null, 2));
  else
    io.out(
      isRecord(structured) && structured["ok"] === true && "data" in structured
        ? JSON.stringify(structured["data"], null, 2)
        : textOf(result),
    );
  return EXIT.ok;
}

/** The text blocks of a tool result, joined. */
function textOf(result: Record<string, unknown>): string {
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  return content
    .flatMap((block) => (isRecord(block) && typeof block["text"] === "string" ? [block["text"]] : []))
    .join("\n");
}

/** The structured result: `structuredContent`, else the JSON of the first text block. */
function structuredOf(result: Record<string, unknown>): unknown {
  if (isRecord(result["structuredContent"])) return result["structuredContent"];
  try {
    return JSON.parse(textOf(result)) as unknown;
  } catch {
    return null;
  }
}
