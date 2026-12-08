// The typed op client (docs/v3/architecture.md section 6.1). The core client entry has no `effect`, so the client
// bundle has none either (op.test.ts and bundle-guard.ts check it).
import {
  INTENT_HEADER,
  type ExecOpName,
  type ExecOpOutput,
  type ExecOpRequest,
  type OpInput,
  type OpName,
  type OpResult,
} from "@kitshn/core/client";

export interface CallOpOptions {
  /** Route through the passkey Access app (K-1723). */
  readonly passkey?: boolean;
  /**
   * Why the caller asks, in their own words (`INTENT_HEADER`, URI-encoded). Only an Ask reads it; a call that runs
   * ignores it.
   */
  readonly intent?: string | undefined;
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

export const PASSKEY_START_PATH = "/op/passkey/start";
export const PASSKEY_READY_MESSAGE = "kitshn:passkey-ready";
export const PASSKEY_CHANNEL = "kitshn-passkey";
const PASSKEY_TIMEOUT_MS = 5 * 60_000;

export const isRedirectResponse = (response: Response): boolean =>
  response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

let passkeyLoginPending: Promise<void> | null = null;

/**
 * Opens the passkey Access login handshake in a popup so Cloudflare Access can mint the `/op/passkey` cookie without a
 * cross-origin fetch redirect. Concurrent callers share one popup.
 */
export function promptPasskeyLogin(): Promise<void> {
  if (passkeyLoginPending !== null) return passkeyLoginPending;
  const run = new Promise<void>((resolve, reject) => {
    if (typeof window === "undefined" || typeof window.open !== "function") {
      reject(
        new OpTransportError(
          401,
          `Confirm your passkey first: open ${PASSKEY_START_PATH} in a new tab, then retry.`,
        ),
      );
      return;
    }
    const popup = window.open(
      `${PASSKEY_START_PATH}?popup=1`,
      "kitshn-passkey",
      "popup,width=520,height=680",
    );
    if (popup === null) {
      reject(
        new OpTransportError(
          401,
          `Confirm your passkey first: allow popups or open ${PASSKEY_START_PATH} in a new tab, then retry.`,
        ),
      );
      return;
    }
    let settled = false;
    let closeGrace: ReturnType<typeof setTimeout> | null = null;
    // Also listen over same-origin BroadcastChannel so the handshake still completes if an IdP sets COOP and severs window.opener.
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel(PASSKEY_CHANNEL);
      } catch {
        channel = null;
      }
    }
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      channel?.close();
      clearInterval(poll);
      clearTimeout(timeout);
      if (closeGrace !== null) clearTimeout(closeGrace);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (isRecord(event.data) && event.data["type"] === PASSKEY_READY_MESSAGE) finish();
    };
    if (channel !== null) {
      channel.onmessage = (event: MessageEvent) => {
        if (isRecord(event.data) && event.data["type"] === PASSKEY_READY_MESSAGE) finish();
      };
    }
    window.addEventListener("message", onMessage);
    const poll = setInterval(() => {
      if (popup.closed && closeGrace === null) {
        // Give a final postMessage one short tick to arrive before retrying the op.
        closeGrace = setTimeout(() => finish(), 150);
      }
    }, 250);
    const timeout = setTimeout(() => {
      try {
        popup.close();
      } catch {
        // Ignore cross-origin window close errors while Cloudflare Access owns the popup.
      }
      finish(new OpTransportError(401, "Passkey confirmation timed out. Try again."));
    }, PASSKEY_TIMEOUT_MS);
  });
  const pending = run.finally(() => {
    if (passkeyLoginPending === pending) passkeyLoginPending = null;
  });
  passkeyLoginPending = pending;
  return pending;
}

/**
 * Runs a same-origin `fetch` with `redirect: "manual"` so an expired Cloudflare Access cookie never follows a
 * cross-origin 302 into a CORS `TypeError: Failed to fetch`. For passkey routes, opens the passkey handshake popup and
 * retries once.
 */
export async function fetchWithAuthRedirect(
  url: string,
  init: RequestInit,
  passkey = false,
): Promise<Response> {
  const requestInit: RequestInit = { ...init, credentials: "same-origin", redirect: "manual" };
  const first = await fetch(url, requestInit);
  if (!isRedirectResponse(first)) return first;
  if (!passkey) {
    throw new OpTransportError(401, "Your login session expired. Reload the page to sign in again.");
  }
  await promptPasskeyLogin();
  const second = await fetch(url, requestInit);
  if (isRedirectResponse(second)) {
    throw new OpTransportError(
      401,
      "Passkey confirmation did not finish. Try again to confirm with your passkey.",
    );
  }
  return second;
}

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

/**
 * JSON for `INPUT_HEADER`. A header value is a ByteString, so every code unit from U+007F up goes as `\uXXXX`, as
 * `asciiJson` of the CLI sends it; `日本語.html` would throw a TypeError in `fetch` otherwise.
 */
export const headerJson = (input: unknown) =>
  JSON.stringify(input).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** The headers of a call: those of `init`, plus the intent when there is one. */
function headersOf(init: RequestInit, intent: string | undefined): Headers {
  const headers = new Headers(init.headers);
  const text = intent?.trim() ?? "";
  if (text !== "") headers.set(INTENT_HEADER, encodeURIComponent(text));
  return headers;
}

const send = (name: string, init: RequestInit, opts: CallOpOptions) =>
  fetchWithAuthRedirect(
    opPath(name, opts.passkey),
    {
      ...init,
      headers: headersOf(init, opts.intent),
      method: "POST",
      keepalive: opts.keepalive ?? false,
      signal: opts.signal ?? null,
    },
    opts.passkey === true,
  );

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
  opts: Pick<CallOpOptions, "passkey" | "intent"> = {},
): Promise<PluginOpResult> {
  const init: RequestInit =
    bytes === null ? json(input) : { headers: { [INPUT_HEADER]: headerJson(input) }, body: bytes };
  return post(name, init, opts);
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
  opts: Pick<CallOpOptions, "passkey" | "intent"> = {},
): Promise<ExecOpResult<K>> {
  return (await callPluginOp(name, input, null, opts)) as ExecOpResult<K>;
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
