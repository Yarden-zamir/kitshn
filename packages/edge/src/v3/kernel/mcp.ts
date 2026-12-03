// The native MCP server (`/mcp`, docs/v3/architecture.md section 6.1). Its tools are the kernel OpRegistry and the
// plugin ops, and a tool call is `runOp` with the same caller and the same rule as `/op`: there is no agent branch
// (pillar 3).
import { kernelOps, opNames } from "@kitshn/core";
import { Option, Schema } from "effect";
import type { Registry } from "../plugins/registry.ts";
import type { OpOutcome } from "./op.ts";

export const MCP_PROTOCOL_VERSION = "2025-11-25";

const JsonRpcRequest = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});
const CallParams = Schema.Struct({ name: Schema.String, arguments: Schema.optionalKey(Schema.Unknown) });

export interface McpTool {
  readonly name: string;
  readonly inputSchema: object;
}

/** A tool with the JSON Schema of the op's input. MCP wants an object at the root, also for unions. */
function tool(name: string, input: Schema.Top): McpTool {
  const document = Schema.toJsonSchemaDocument(input);
  const definitions = Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {};
  return { name, inputSchema: { type: "object", ...document.schema, ...definitions } };
}

export const kernelTools: readonly McpTool[] = opNames.map((name) => tool(name, kernelOps[name].input));

/**
 * The kernel tools and every plugin `call` op. Ops with a raw body or a byte stream need HTTP (`/op/<name>`), so
 * JSON-RPC does not offer them.
 */
export const mcpTools = (registry: Registry | null): readonly McpTool[] => [
  ...kernelTools,
  ...[...(registry?.ops.values() ?? [])]
    .filter(({ op }) => op.mode === "call" && op.body !== "bytes")
    .map(({ name, op }) => tool(name, op.input)),
];

/** Whether a JSON-RPC message calls a tool, so it can run an op. Every other method only reads. */
export const isToolCall = (body: unknown) =>
  typeof body === "object" && body !== null && (body as { method?: unknown }).method === "tools/call";

type Id = string | number | null;
const failure = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const success = (id: Id, result: object) => ({ jsonrpc: "2.0", id, result });

/**
 * Answers one JSON-RPC message. Returns null for a notification, which gets no answer. `call` runs an op for the
 * verified caller of the request.
 */
export async function handleMcp(
  body: unknown,
  tools: readonly McpTool[],
  call: (name: string, input: unknown) => Promise<OpOutcome>,
): Promise<object | null> {
  const request = Schema.decodeUnknownOption(JsonRpcRequest)(body);
  if (Option.isNone(request)) return failure(null, -32600, "Invalid JSON-RPC request.");
  const { method, params } = request.value;
  if (request.value.id === undefined) return null;
  const id = request.value.id;
  switch (method) {
    case "initialize":
      return success(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "kitshn", version: "3.0.0" },
      });
    case "ping":
      return success(id, {});
    case "tools/list":
      return success(id, { tools });
    case "tools/call": {
      const decoded = Schema.decodeUnknownOption(CallParams)(params);
      if (Option.isNone(decoded)) return failure(id, -32602, "tools/call needs a tool name.");
      const name = decoded.value.name;
      if (!tools.some((each) => each.name === name)) return failure(id, -32602, `Unknown tool ${name}.`);
      const { result } = await call(name, decoded.value.arguments ?? {});
      return success(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: "error" in result,
      });
    }
    default:
      return failure(id, -32601, `Unknown method ${method}.`);
  }
}
