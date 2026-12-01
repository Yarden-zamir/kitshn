// The native MCP server (`/mcp`, docs/v3/architecture.md section 6.1). Its tools are the OpRegistry, and a tool
// call is `runOp` with the same caller and the same rule as `/op`: there is no agent branch (pillar 3).
import { isOpName, kernelOps, opNames, type OpName } from "@kitshn/core";
import { Option, Schema } from "effect";
import type { OpOutcome } from "./op.ts";

export const MCP_PROTOCOL_VERSION = "2025-11-25";

const JsonRpcRequest = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});
const CallParams = Schema.Struct({ name: Schema.String, arguments: Schema.optionalKey(Schema.Unknown) });

/** One tool per op, with the JSON Schema of the op's input. MCP wants an object at the root, also for unions. */
export const mcpTools = opNames.map((name) => {
  const document = Schema.toJsonSchemaDocument(kernelOps[name].input);
  const definitions = Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {};
  return { name, inputSchema: { type: "object", ...document.schema, ...definitions } };
});

type Id = string | number | null;
const failure = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const success = (id: Id, result: object) => ({ jsonrpc: "2.0", id, result });

/**
 * Answers one JSON-RPC message. Returns null for a notification, which gets no answer. `call` runs an op for the
 * verified caller of the request.
 */
export async function handleMcp(
  body: unknown,
  call: (name: OpName, input: unknown) => Promise<OpOutcome>,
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
      return success(id, { tools: mcpTools });
    case "tools/call": {
      const decoded = Schema.decodeUnknownOption(CallParams)(params);
      if (Option.isNone(decoded)) return failure(id, -32602, "tools/call needs a tool name.");
      const name = decoded.value.name;
      if (!isOpName(name)) return failure(id, -32602, `Unknown tool ${name}.`);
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
