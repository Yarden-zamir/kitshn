// The typed op client (docs/v3/architecture.md section 6.1). Type-only import of the core: the client bundle
// has no `effect` (op.test.ts and bundle-guard.ts check it).
import type { OpInput, OpName, OpResult } from "@kitshn/core/client";

export interface CallOpOptions {
  /** Route through the passkey Access app (K-1723). */
  readonly passkey?: boolean;
  /** Let the request finish after the page closes, for a commit on `pagehide`. */
  readonly keepalive?: boolean;
  readonly signal?: AbortSignal;
}

/** The answer of the Worker did not have the `OpResult` shape. This is a bug or a broken network path. */
export class OpTransportError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const opPath = (name: string, passkey = false) => (passkey ? `/op/passkey/${name}` : `/op/${name}`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks the outer shape only. The Worker owns the output schema, so `data` passes as is. */
function isOpResult(value: unknown): value is OpResult<OpName> {
  if (!isRecord(value)) return false;
  if (value.ok === true) return "data" in value;
  if (value.ok !== false) return false;
  if (typeof value.askId === "string") return true;
  return (
    isRecord(value.error) && typeof value.error.code === "string" && typeof value.error.message === "string"
  );
}

/** A plugin op, `<plugin>.<op>` (docs/v3/architecture.md section 1.2). The core types only the kernel ops. */
export type PluginOpName = `${string}.${string}`;
/** The answer of a plugin op: `OpResult` with an output that the client decodes itself. */
export type PluginOpResult =
  Exclude<OpResult<OpName>, { readonly ok: true }> | { readonly ok: true; readonly data: unknown };

/** The JSON input of an op with a raw body, such as `files.publish` (`INPUT_HEADER` of the Worker). */
export const INPUT_HEADER = "x-kitshn-input";

const send = (name: string, init: RequestInit, opts: CallOpOptions) =>
  fetch(opPath(name, opts.passkey), {
    ...init,
    method: "POST",
    credentials: "same-origin",
    keepalive: opts.keepalive ?? false,
    signal: opts.signal ?? null,
  });

async function post(name: string, init: RequestInit, opts: CallOpOptions): Promise<PluginOpResult> {
  return resultOf(name, await send(name, init, opts));
}

async function resultOf(name: string, response: Response): Promise<PluginOpResult> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OpTransportError(response.status, `${name}: the answer is not JSON (HTTP ${response.status})`);
  }
  if (!isOpResult(body))
    throw new OpTransportError(
      response.status,
      `${name}: the answer is not an op result (HTTP ${response.status})`,
    );
  return body as PluginOpResult;
}

const json = (input: unknown): RequestInit => ({
  headers: { "content-type": "application/json" },
  body: JSON.stringify(input),
});

export async function callOp<K extends OpName>(
  name: K,
  input: OpInput<K>,
  opts: CallOpOptions = {},
): Promise<OpResult<K>> {
  return (await post(name, json(input), opts)) as OpResult<K>;
}

/** Calls a plugin op. `bytes` sends a raw body, with the input in `INPUT_HEADER` (a `body: "bytes"` op). */
export function callPluginOp(
  name: PluginOpName,
  input: unknown,
  bytes: Blob | null = null,
): Promise<PluginOpResult> {
  const init: RequestInit =
    bytes === null ? json(input) : { headers: { [INPUT_HEADER]: JSON.stringify(input) }, body: bytes };
  return post(name, init, {});
}

/** The answer of a plugin op that did not run: its refusal, or the Ask that it waits on. */
export type PluginOpRefusal = Exclude<PluginOpResult, { readonly ok: true }>;

/**
 * Calls a `stream` plugin op, such as `compose.logs_live`. The Worker answers its bytes, or the JSON result of a call
 * that did not run (packages/edge/src/v3/kernel/do.ts `answer`).
 */
export async function callStreamOp(
  name: PluginOpName,
  input: unknown,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array> | PluginOpRefusal> {
  const response = await send(name, json(input), { signal });
  const type = response.headers.get("content-type") ?? "";
  if (response.ok && response.body !== null && !type.includes("json")) return response.body;
  const result = await resultOf(name, response);
  if (result.ok) throw new OpTransportError(response.status, `${name}: the stream op sent no stream`);
  return result;
}

/** A plugin op that did not run: its refusal, or the Ask that it waits on. */
export class PluginOpRefused extends Error {}

const refusalText = (result: Exclude<PluginOpResult, { readonly ok: true }>) =>
  "askId" in result
    ? "This change waits for an approval. It runs once someone approves the Ask."
    : result.error.message;

/** The text for people of a call that did not run, or null when it ran. */
export const resultNotice = (result: PluginOpResult): string | null =>
  result.ok ? null : refusalText(result);

/** The output of a plugin op that ran. A refusal or an Ask throws `PluginOpRefused` with its text. */
export function pluginData(result: PluginOpResult): unknown {
  if (result.ok) return result.data;
  throw new PluginOpRefused(refusalText(result));
}
