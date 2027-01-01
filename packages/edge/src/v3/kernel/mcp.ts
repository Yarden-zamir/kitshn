// The native MCP server (`/mcp`, docs/v3/architecture.md section 6.1). Its tools are the kernel OpRegistry and the
// plugin ops, and a tool call is `runOp` with the same caller and the same rule as `/op`: there is no agent branch
// (pillar 2).
import {
  ASK_RECOVERY_LIMIT,
  REQUEST_ID,
  COMPOSE_MACHINE_OPS,
  composeOps,
  execOps,
  kernelOps,
  opNames,
  statsOpNames,
  eventOpNames,
  eventOps,
  statsOps,
  type Graph,
  type MemberId,
  execOpNames,
  isRecord,
} from "@kitshn/core";
import { retiredOp } from "@kitshn/core/retired-ops";
import { Option, Schema } from "effect";
import type { Registry } from "../plugins/registry.ts";
import { INTENT_ARG, INTENT_MAX_CHARS, passOn, RAW_BODY_META } from "@kitshn/core";
import type { AnyOpResult, OpOutcome } from "./op.ts";

export const MCP_PROTOCOL_VERSION = "2025-11-25";

const JsonRpcRequest = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});
const CallParams = Schema.Struct({ name: Schema.String, arguments: Schema.optionalKey(Schema.Unknown) });

/** An older agent can still ask for a window with it. It changes nothing, and the answer says so. */
const DURATION_ARG = "_duration";
const NO_WINDOW = `${DURATION_ARG} changes nothing any more: an approval is for this one call or for good, as the approver decides.`;

const INSTRUCTIONS = `kitshn tools are the same ops as /op, under the same rule. A call that needs approval answers \
with ok: false, askId and askUrl: do what message says with askUrl, read ask.read { askId } and follow its next instruction. Never retry an unconfirmed Job. On a call that can need approval, add ${INTENT_ARG} (why you ask, shown to the \
approver). A read asks nobody without it. An approval is for one call or for good. For access for a time, propose a share with an end: wire.set with endsAt.`;

/** A passkey session comes only from a person in the browser, so an MCP agent cannot retry on `/op/passkey/*`. */
export const MCP_PASSKEY_MESSAGE =
  "This action requires a passkey session from a person in the browser. Ask a person to do it on the kitshn map.";

export interface McpTool {
  readonly name: string;
  readonly _meta?: { readonly "kitshn.com/passive"?: 1; readonly [RAW_BODY_META]?: true };
  readonly description: string;
  readonly inputSchema: object;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly openWorldHint?: boolean;
  };
}

/** A read can still need approval. Only an advertised passive call rules out an Ask. */
interface ToolMeta {
  readonly description: string;
  readonly read: boolean;
  readonly passive?: true | undefined;
  /** An approval can stand before this read, and it asks only with a reason. */
  readonly canAsk?: boolean;
}

const whyItReads = {
  [INTENT_ARG]: {
    type: "string",
    maxLength: INTENT_MAX_CHARS,
    description: "Ask for an approval if this read needs one, and say why. Without it, nobody is asked.",
  },
};
const hintProperties = {
  _requestId: {
    type: "string",
    pattern: REQUEST_ID.source,
    description:
      "Unique id for command recovery. Use command.status with this requestId after a lost reply. Use requestId on organize and release commands.",
  },
  [INTENT_ARG]: {
    type: "string",
    maxLength: INTENT_MAX_CHARS,
    description: "Why you make this call. If it needs approval, the approver sees it.",
  },
};

/**
 * A tool with the JSON Schema of the op's input. MCP wants an object at the root, also for unions. A write also takes
 * the Ask arguments; the op schemas allow extra keys, and `handleMcp` strips them before the op decodes its input.
 * Known limit: MCP has no "additive" hint, so every write is marked destructive. Revisit when ops declare it.
 */
function tool(name: string, input: Schema.Top, meta: ToolMeta): McpTool {
  const document = Schema.toJsonSchemaDocument(input);
  const definitions = Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {};
  const root = document.schema as { readonly properties?: object };
  const hints = !meta.read ? hintProperties : meta.canAsk ? whyItReads : null;
  const properties = hints && { properties: { ...root.properties, ...hints } };
  return {
    name,
    ...(meta.passive ? { _meta: { "kitshn.com/passive": 1 as const } } : {}),
    description: meta.passive
      ? `${meta.description} For discovery, send _passive: true. This requires an existing Member and never requests or spends approval.`
      : meta.description,
    inputSchema: { type: "object", ...document.schema, ...properties, ...definitions },
    annotations: { readOnlyHint: meta.read, destructiveHint: !meta.read },
  };
}

export const kernelTools: readonly McpTool[] = opNames.map((name) => {
  const def = kernelOps[name];
  return tool(name, def.input, {
    description: def.description,
    read: def.read !== undefined,
  });
});

/**
 * The exec ops that an agent runs with no Session (section 3): `exec.run` (with `wait` or `detach`), `action.run` (the
 * rule checks `action.<name>`) and `jobs.*`. `exec.ssh`, `exec.forward`, `ports.connect` and `jobs.attach` answer a
 * Pass for a Session, which a tool call cannot open, so the CLI runs them.
 */
// A required Session key binds the Pass to a direct connection. MCP cannot open one.
// An optional key still permits a JSON answer (wait or detach).
export const execTools: readonly McpTool[] = execOpNames.flatMap((name) => {
  const def = execOps[name];
  const descriptor = tool(name, def.input, {
    description: def.description,
    read: def.read === true,
    canAsk: true,
  });
  const { required } = descriptor.inputSchema as { readonly required?: readonly string[] };
  return required?.includes("key") ? [] : [descriptor];
});

/** The stats ops: reads that an agent calls like any tool (`readOnlyHint`). */
export const statsTools: readonly McpTool[] = statsOpNames.map((name) =>
  tool(name, statsOps[name].input, {
    description: statsOps[name].description,
    read: statsOps[name].read,
    canAsk: true,
  }),
);

/** The event ops that an agent manages like any tool; the lease ops and `events.publish` are for machines only. */
export const eventTools: readonly McpTool[] = eventOpNames
  .filter((name) => !("machineOnly" in eventOps[name]))
  .map((name) =>
    tool(name, eventOps[name].input, {
      description: eventOps[name].description,
      read: eventOps[name].read === true,
      canAsk: true,
    }),
  );

/**
 * The ops of the `compose` machine plugin that an agent runs to keep an app up (#384). A machine op reaches the Worker
 * only from a connected daemon, so these are static tools with the core schemas, as the exec ops are.
 */
export const composeTools: readonly McpTool[] = COMPOSE_MACHINE_OPS.map((name) => {
  const def = composeOps[name];
  return tool(name, def.input, { description: def.description, read: false });
});

/**
 * The kernel tools, the exec tools, the stats tools, the event tools, the compose tools and every plugin `call` op. An op with a raw
 * body needs HTTP (`/op/<name>`), so JSON-RPC does not offer it, and neither one that only a person in person calls.
 */
export const mcpTools = (registry: Registry | null): readonly McpTool[] => [
  ...kernelTools,
  ...execTools,
  ...statsTools,
  ...eventTools,
  ...composeTools,
  ...[...(registry?.ops.values() ?? [])]
    .filter(({ op }) => op.body !== "bytes" && op.inPerson !== true)
    .map(({ name, op }) =>
      tool(name, op.input, {
        description: op.description,
        read: op.read !== undefined,
        passive: op.passive,
        // One that checks its caller itself asks only for what it names there, such as `secrets.list`.
        canAsk: op.read === "rule" || op.asksFor !== undefined,
      }),
    ),
];

/** The ops with a raw body, for `kitshn ops`: the command line sends the file that JSON-RPC cannot. */
export const rawBodyTools = (registry: Registry | null): readonly McpTool[] =>
  [...(registry?.ops.values() ?? [])]
    .filter(({ op }) => op.body === "bytes")
    .map(({ name, op }) => ({
      ...tool(name, op.input, {
        description: `${op.description} Send the file with kitshn op ${name} --body <file>.`,
        read: op.read !== undefined,
      }),
      _meta: { [RAW_BODY_META]: true },
    }));

/** Classify the same envelope as handleMcp before resolving a new identity. Notifications run no tool. */
export function mcpCall(body: unknown) {
  const request = Schema.decodeUnknownOption(JsonRpcRequest)(body);
  if (Option.isNone(request) || request.value.id === undefined || request.value.method !== "tools/call")
    return null;
  return Option.getOrNull(Schema.decodeUnknownOption(CallParams)(request.value.params));
}

/** What a tool call tells a new Ask: the `_intent` argument. */
export interface McpAskHint {
  readonly requestId?: string;
  readonly intent: string | null;
}

// A fresh tools/list authenticates each Tab. This opaque value only partitions short-lived local labels.
// Graph replacement, a Wire expiring or a restart invalidates all previous keys without persistent writes.
const scopes = new WeakMap<Graph, { until: number; members: Map<MemberId, string> }>();
export function discoveryScope(graph: Graph, memberId: MemberId, now: number): string {
  let entry = scopes.get(graph);
  if (!entry || entry.until <= now) {
    let until = Infinity;
    for (const { endsAt } of graph.wires.values())
      if (endsAt !== null && endsAt > now) until = Math.min(until, endsAt);
    entry = { until, members: new Map() };
    scopes.set(graph, entry);
  }
  let key = entry.members.get(memberId);
  if (!key) {
    key = crypto.randomUUID();
    entry.members.set(memberId, key);
  }
  return key;
}
export interface McpRun {
  /** What another audience than agents reads and speaks: the texts and versions for connected apps. */
  readonly instructions?: string;
  readonly negotiate?: (params: unknown) => string;
  readonly discoveryScope?: () => string | null;
  /** The ops that `tools/list` adds for a request with `RAW_BODY_META`. A tool call never reaches them. */
  readonly rawBodyTools?: () => readonly McpTool[];
  /** Runs an op for the verified caller of the request. */
  call(name: string, input: unknown, hint: McpAskHint): Promise<OpOutcome>;
  /** The Approval page of an Ask. */
  askUrl(askId: string): string;
}

/** The op input without the Ask arguments, and the hint they give; or what is wrong with them. */
function splitArguments(args: unknown): { readonly input: unknown; readonly hint: McpAskHint } | string {
  if (!isRecord(args)) return { input: args, hint: { intent: null } };
  const { _requestId: requestId, [INTENT_ARG]: rawIntent, [DURATION_ARG]: _window, ...input } = args;
  if (requestId !== undefined && (typeof requestId !== "string" || !REQUEST_ID.test(requestId)))
    return "Invalid command request id.";
  if (rawIntent !== undefined && typeof rawIntent !== "string") return `${INTENT_ARG} is text.`;
  const intent = rawIntent?.trim() || null;
  if (intent !== null && intent.length > INTENT_MAX_CHARS)
    return `${INTENT_ARG} holds at most ${INTENT_MAX_CHARS} characters.`;
  return { input, hint: { intent, ...(requestId === undefined ? {} : { requestId }) } };
}

/** The tool result of an op result. An Ask is no error: the call waits, and the agent gets what to do next. */
function toolResult(result: AnyOpResult, run: McpRun, window = false): object {
  let structured: object = result;
  if (!result.ok && "askId" in result) {
    const url = run.askUrl(result.askId) + ("identityRequest" in result ? "?request=1" : "");
    const message =
      `Waiting for ${"onlyCaller" in result ? "a passkey" : "approval"}. ` +
      passOn(url, "onlyCaller" in result ? "the person of this login" : null) +
      ` When ask.read { "askId": "${result.askId}" } returns, follow its next instruction. Never retry an unconfirmed Job.` +
      (result.requestRecovery === "unavailable" ? " " + ASK_RECOVERY_LIMIT : "") +
      (window ? " " + NO_WINDOW : "");
    structured = { ...result, state: "pending", askUrl: url, message };
  } else if (!result.ok && result.error.code === "passkey")
    structured = { ok: false, error: { code: "passkey", message: MCP_PASSKEY_MESSAGE } };
  else if (!result.ok && result.error.canAsk) {
    const how = `To ask, call the same tool again with ${INTENT_ARG}: "<why>".`;
    structured = { ok: false, error: { ...result.error, message: `${result.error.message} ${how}` } };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError: "error" in result,
  };
}

type Id = string | number | null;
const failure = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const success = (id: Id, result: object) => ({ jsonrpc: "2.0", id, result });

/** Answers one JSON-RPC message. Returns null for a notification, which gets no answer. */
export async function handleMcp(
  body: unknown,
  tools: readonly McpTool[],
  run: McpRun,
): Promise<object | null> {
  return handleMcpMessage(body, tools, {
    instructions: run.instructions ?? INSTRUCTIONS,
    ...(run.negotiate ? { negotiate: run.negotiate } : {}),
    discoveryScope: () => run.discoveryScope?.() ?? null,
    rawBodyTools: () => run.rawBodyTools?.() ?? [],
    async call(name, args) {
      if (!tools.some((each) => each.name === name)) return null;
      const split = splitArguments(args ?? {});
      // A wrong argument is a tool error, so the agent can correct it (MCP 2025-11-25).
      if (typeof split === "string")
        return toolResult({ ok: false, error: { code: "invalid", message: split } }, run);
      const { result } = await run.call(name, split.input, split.hint);
      return toolResult(result, run, isRecord(args) && args[DURATION_ARG] !== undefined);
    },
  });
}

/** The JSON-RPC framing. */
async function handleMcpMessage(
  body: unknown,
  tools: readonly McpTool[],
  run: {
    instructions: string;
    negotiate?: (params: unknown) => string;
    discoveryScope?: () => string | null;
    rawBodyTools?: () => readonly McpTool[];
    call(name: string, args: unknown): Promise<object | null>;
  },
): Promise<object | null> {
  const request = Schema.decodeUnknownOption(JsonRpcRequest)(body);
  if (Option.isNone(request)) return failure(null, -32600, "Invalid JSON-RPC request.");
  const { method, params } = request.value;
  if (request.value.id === undefined) return null;
  const id = request.value.id;
  switch (method) {
    case "initialize":
      return success(id, {
        protocolVersion: run.negotiate?.(params) ?? MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "kitshn", version: "3.0.0" },
        instructions: run.instructions,
      });
    case "ping":
      return success(id, {});
    case "tools/list": {
      const scope = run.discoveryScope?.();
      const meta = isRecord(params) ? params["_meta"] : null;
      const raw = isRecord(meta) && meta[RAW_BODY_META] === true ? (run.rawBodyTools?.() ?? []) : [];
      return success(id, {
        tools: [...tools, ...raw],
        ...(scope ? { _meta: { "kitshn.com/discovery-scope": scope } } : {}),
      });
    }
    case "tools/call": {
      const decoded = Schema.decodeUnknownOption(CallParams)(params);
      if (Option.isNone(decoded)) return failure(id, -32602, "tools/call needs a tool name.");
      const name = decoded.value.name;
      const result = await run.call(name, decoded.value.arguments);
      return result === null
        ? failure(id, -32602, retiredOp(name) ?? `Unknown tool ${name}.`)
        : success(id, result);
    }
    default:
      return failure(id, -32601, `Unknown method ${method}.`);
  }
}
