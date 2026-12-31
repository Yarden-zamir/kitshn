// The plugin ops of the map: raw bodies, remote execution and the text of a refusal. Kept out of `op.ts` so the
// `/ask` bundle does not take code it never calls.
import { ASK_RECOVERY_LIMIT, REQUEST_HEADER } from "@kitshn/core/client";
import type { ExecOpName, ExecOpOutput, ExecOpRequest, NextStep } from "@kitshn/core/client";
import {
  ASKED,
  fetchWithAuthRedirect,
  isOpResult,
  isPasskeyRefusal,
  jsonBody,
  opPath,
  OpTransportError,
  postOp,
  type CallOpOptions,
  type PluginOpName,
  type PluginOpResult,
} from "./op.ts";
import { mapRequestWatcher } from "./map-requests.ts";
import { holdWhile } from "./reload.ts";

/** The JSON input of an op with a raw body, such as `release.upload` (`INPUT_HEADER` of the Worker). */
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

/** Who starts a read: the page itself, or a person on Unlock, which already knows that the read needs the passkey. */
export type ReadCall = Pick<CallOpOptions, "interactive" | "passkey" | "silent" | "signal" | "repeats">;
export const BACKGROUND: ReadCall = { interactive: false };
export const UNLOCK: ReadCall = { interactive: true, passkey: true };
/** A person pressed Ask. */
export const ASK: ReadCall = { interactive: true };

/** Hears each passkey that a person confirmed for an op, so the other locked reads of the page load too. */
const unlocks = new Set<() => void>();
export function onUnlock(listener: () => void): () => void {
  unlocks.add(listener);
  return () => void unlocks.delete(listener);
}

/**
 * The one way that the map calls a plugin op. A person starts it, unless `interactive` is false. When the Worker asks for
 * a passkey, the refused op did not run, so the call goes once more through `/op/passkey/<op>` (K-1723): a person gets the
 * passkey prompt, and a background read only uses a passkey login that still holds. `passkey` skips the first call, when
 * the map already knows. A call that ends without the passkey answers a `passkey` refusal.
 *
 * `bytes` sends a raw body, with the input in `INPUT_HEADER` (a `body: "bytes"` op). The body goes
 * as `application/octet-stream`, never the type of the Blob: the kernel takes no other type from a browser (C1), and
 * the input names the file's own type.
 */
export async function callPluginOp(
  name: PluginOpName,
  input: unknown,
  bytes: Blob | null = null,
  {
    passkey = false,
    interactive = true,
    silent = false,
    ...rest
  }: Pick<
    CallOpOptions,
    "passkey" | "intent" | "interactive" | "silent" | "signal" | "checkSession" | "view"
  > = {},
): Promise<PluginOpResult> {
  const init: RequestInit =
    bytes === null
      ? jsonBody(input)
      : {
          headers: { "content-type": "application/octet-stream", [INPUT_HEADER]: headerJson(input) },
          body: bytes,
        };
  // Whoever looks at a page asks nobody. Only a person who presses a button does.
  const noAsk = !interactive;
  if (!passkey) {
    const first = await postOp(name, init, { ...rest, interactive, silent, noAsk });
    if (!isPasskeyRefusal(first)) return first;
  }
  const prompts = interactive && !silent;
  try {
    const result = await postOp(name, init, { ...rest, interactive, noAsk, passkey: true, silent: !prompts });
    if (prompts && result.ok) for (const listener of unlocks) listener();
    return result;
  } catch (error) {
    if (!(error instanceof OpTransportError) || error.status !== 401) throw error;
    const message = prompts ? error.message : "Confirm it to continue.";
    return { ok: false, error: { code: "passkey", message } };
  }
}

/**
 * An op that answers with a file, such as `copies.read`. A person starts it, always with the passkey. `bytes`: the size
 * that it must have, so a download that stops in the middle never counts as the file.
 */
export function callPluginFile(
  name: PluginOpName,
  input: unknown,
  bytes: number,
  onBytes: (received: number) => void,
): Promise<Blob> {
  const { headers, body } = jsonBody(input);
  const stopped = () => new Error("The download stopped before the end, so nothing is saved. Try again.");
  const load = async () => {
    const response = await fetchWithAuthRedirect(
      opPath(name, true),
      { method: "POST", headers: { ...headers, [REQUEST_HEADER]: crypto.randomUUID() }, body },
      true,
      true,
    ).catch((error: unknown) => {
      throw error instanceof OpTransportError ? error : stopped();
    });
    if (!response.headers.get("content-disposition")?.startsWith("attachment")) {
      const answer: unknown = await response.json().catch(() => null);
      if (isOpResult(answer)) pluginData(answer);
      throw new Error(`${name}: the answer is no file (HTTP ${response.status}).`);
    }
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    try {
      const reader = response.body!.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        parts.push(next.value);
        received += next.value.length;
        onBytes(received);
      }
    } catch {
      throw stopped();
    }
    if (received !== bytes) throw stopped();
    return new Blob(parts, { type: "application/json" });
  };
  return holdWhile(load());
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
  opts: Pick<CallOpOptions, "passkey" | "intent" | "interactive" | "silent"> = {},
): Promise<ExecOpResult<K>> {
  return (await callPluginOp(name, input, null, opts)) as ExecOpResult<K>;
}

/** A plugin op that did not run: its refusal, or the Ask that it waits on. */
export class PluginOpRefused extends Error {
  /** It needs a passkey: a view shows `Locked` with its button. */
  readonly locked: boolean;
  /** Why kitshn said no. null: it waits for an approval, or another part of this page refused. */
  readonly code: string | null;
  /** The request that it waits for. `combined`: the Inbox of this page follows it. */
  readonly request: { readonly askId: string; readonly combined: boolean } | null;
  /** What has to happen first, so that the same call works. */
  readonly needs: NextStep | null;
  constructor(
    message: string,
    locked = false,
    code: string | null = null,
    request: PluginOpRefused["request"] = null,
    needs: NextStep | null = null,
  ) {
    super(message);
    this.locked = locked;
    this.code = code;
    this.request = request;
    this.needs = needs;
  }
}
/** The refusal of a call that did not run, with `text` for people. */
export const refusedAs = (text: string, result: PluginOpRefusal) =>
  new PluginOpRefused(text, false, null, null, ("error" in result && result.error.needs) || null);
/** What has to happen before the refused call can work, or null when the refusal names nothing. */
export const needsOf = (error: unknown): NextStep | null =>
  error instanceof PluginOpRefused ? error.needs : null;
export const isLocked = (error: unknown) => error instanceof PluginOpRefused && error.locked;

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
  "askId" in result &&
  "identityRequest" in result &&
  result.identityRequest === true &&
  // A tab without its login for approvals does not hear of the answer.
  mapRequestWatcher() !== undefined
    ? `${ASKED} After it, this happens by itself while this tab stays open.`
    : "askId" in result
      ? `${ASKED} Once somebody approved it, do the same again here.` +
        (result.requestRecovery === "unavailable" ? " " + ASK_RECOVERY_LIMIT : "")
      : result.error.message;

/** The text for people of a call that did not run, or null when it ran. */
export const resultNotice = (result: PluginOpResult): string | null =>
  result.ok ? null : refusalText(result);

/**
 * Why a change of the map did not run. null also for one that kitshn asked about: that is no error, and the notice of the
 * map says whom it waits for and how it ended.
 */
export const refusalNotice = (result: PluginOpResult): string | null =>
  !result.ok && "askId" in result ? null : resultNotice(result);

/** The output of a plugin op that ran. A refusal or an Ask throws `PluginOpRefused` with its text. */
export function pluginData(result: PluginOpResult): unknown {
  if (result.ok) return result.data;
  const code = "error" in result ? result.error.code : null;
  const request =
    "askId" in result
      ? { askId: result.askId, combined: "identityRequest" in result && result.identityRequest === true }
      : null;
  const needs = ("error" in result && result.error.needs) || null;
  throw new PluginOpRefused(refusalText(result), isPasskeyRefusal(result), code, request, needs);
}
