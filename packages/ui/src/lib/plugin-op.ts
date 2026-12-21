// The plugin ops of the map: raw bodies, remote execution and the text of a refusal. Kept out of `op.ts` so the
// `/ask` bundle does not take code it never calls.
import { ASK_RECOVERY_LIMIT } from "@kitshn/core/client";
import type { ExecOpName, ExecOpOutput, ExecOpRequest } from "@kitshn/core/client";
import { jsonBody, postOp, type CallOpOptions, type PluginOpName, type PluginOpResult } from "./op.ts";

/** The JSON input of an op with a raw body, such as `files.publish` (`INPUT_HEADER` of the Worker). */
const INPUT_HEADER = "x-kitshn-input";

/**
 * JSON for `INPUT_HEADER`. A header value is a ByteString, so every code unit from U+007F up goes as `\uXXXX`, as
 * `asciiJson` of the CLI sends it; `日本語.html` would throw a TypeError in `fetch` otherwise.
 */
const headerJson = (input: unknown) =>
  JSON.stringify(input).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * Calls a plugin op. `bytes` sends a raw body, with the input in `INPUT_HEADER` (a `body: "bytes"` op). The body goes
 * as `application/octet-stream`, never the type of the Blob: the kernel takes no other type from a browser (C1), and
 * the input names the file's own type.
 */
export function callPluginOp(
  name: PluginOpName,
  input: unknown,
  bytes: Blob | null = null,
  opts: Pick<CallOpOptions, "passkey" | "intent" | "interactive" | "silent" | "signal" | "checkSession"> = {},
): Promise<PluginOpResult> {
  const init: RequestInit =
    bytes === null
      ? jsonBody(input)
      : {
          headers: { "content-type": "application/octet-stream", [INPUT_HEADER]: headerJson(input) },
          body: bytes,
        };
  return postOp(name, init, opts);
}

/** The answer of a plugin op that did not run: its refusal, or the Ask that it waits on. */
export type PluginOpRefusal = Exclude<PluginOpResult, { readonly ok: true }>;

/** The answer of an op of remote execution (`execOps` of the core): its typed output, or the refusal or Ask. */
export type ExecOpResult<K extends ExecOpName> =
  PluginOpRefusal | { readonly ok: true; readonly data: ExecOpOutput<K> };

/**
 * Calls an op of remote execution: `exec.*`, `jobs.*` or `ports.connect`. The core types its input and output; the
 * Worker decodes the input and owns the output, so `data` passes as is.
 */
export async function callExecOp<K extends ExecOpName>(
  name: K,
  input: ExecOpRequest<K>,
  opts: Pick<CallOpOptions, "passkey" | "intent" | "interactive"> = {},
): Promise<ExecOpResult<K>> {
  return (await callPluginOp(name, input, null, opts)) as ExecOpResult<K>;
}

/** A plugin op that did not run: its refusal, or the Ask that it waits on. */
export class PluginOpRefused extends Error {}

/** Older Workers can return an Ask for files.publish. Approval cannot replay the file body. */
class UploadAsk extends PluginOpRefused {
  readonly askId: string;

  constructor(askId: string) {
    super(
      "Approval cannot upload this file. Check the destination and file contents, then upload again with direct access.",
    );
    this.askId = askId;
  }
}

export function publishData(result: PluginOpResult) {
  if (!result.ok && "askId" in result) throw new UploadAsk(result.askId);
  return pluginData(result);
}

export interface UploadNotice {
  readonly message: string;
  readonly askId: string;
}

/** The Ask that a failed upload or page waits on, with its text. */
export function uploadNotice(error: unknown): UploadNotice | null {
  if (!(error instanceof Error)) return null;
  for (const each of [error, error.cause])
    if (each instanceof Error && "askId" in each && typeof each.askId === "string")
      return { message: error.message, askId: each.askId };
  return null;
}

const refusalText = (result: PluginOpRefusal) =>
  "askId" in result && "identityRequest" in result && result.identityRequest === true
    ? "Keep this tab open. Check the Inbox to continue." +
      ("code" in result && typeof result.code === "string" && /^[a-f0-9]{8}$/.test(result.code)
        ? " Matching code " + result.code
        : "")
    : "askId" in result
      ? "This change waits for an approval. It runs once someone approves the Ask." +
        (result.requestRecovery === "unavailable" ? " " + ASK_RECOVERY_LIMIT : "")
      : result.error.message;

/** The text for people of a call that did not run, or null when it ran. */
export const resultNotice = (result: PluginOpResult): string | null =>
  result.ok ? null : refusalText(result);

/** The output of a plugin op that ran. A refusal or an Ask throws `PluginOpRefused` with its text. */
export function pluginData(result: PluginOpResult): unknown {
  if (result.ok) return result.data;
  throw new PluginOpRefused(refusalText(result));
}
