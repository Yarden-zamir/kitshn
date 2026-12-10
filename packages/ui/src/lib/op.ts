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
/** The plain login handshake behind the `kitshn admin` Access app (router.ts of the Worker). */
export const AUTH_START_PATH = "/api/auth/start";
export const AUTH_READY_MESSAGE = "kitshn:auth-ready";
export const AUTH_CHANNEL = "kitshn-auth";
export const SESSION_EXPIRED = "Your login session expired. Reload the page to sign in again.";
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export const isRedirectResponse = (response: Response): boolean =>
  response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

/** The two Access logins: the passkey one (K-1723) mints the `/op/passkey` cookie, the plain one the `/` cookie. */
export type LoginPromptKind = "passkey" | "session";

const PASSKEY_RETRY = `open ${PASSKEY_START_PATH} in a new tab, then retry.`;
/** `unavailable`: no popup support or no page to ask the user; `blocked`: the browser refused the popup. */
const LOGINS = {
  passkey: {
    startPath: PASSKEY_START_PATH,
    readyMessage: PASSKEY_READY_MESSAGE,
    channel: PASSKEY_CHANNEL,
    unavailable: `Confirm your passkey first: ${PASSKEY_RETRY}`,
    blocked: `Confirm your passkey first: allow popups or ${PASSKEY_RETRY}`,
    timedOut: "Passkey confirmation timed out. Try again.",
    cancelled: "Passkey confirmation cancelled.",
  },
  session: {
    startPath: AUTH_START_PATH,
    readyMessage: AUTH_READY_MESSAGE,
    channel: AUTH_CHANNEL,
    unavailable: SESSION_EXPIRED,
    blocked: SESSION_EXPIRED,
    timedOut: SESSION_EXPIRED,
    cancelled: SESSION_EXPIRED,
  },
} as const satisfies Record<LoginPromptKind, Record<string, string>>;

/**
 * Opens an Access login handshake in a popup so Cloudflare Access can mint its cookie in a top-level navigation, not
 * a cross-origin fetch redirect. It resolves on the ready message of the start page, or when the popup closes, and
 * frees the requests that wait on the same login. `window.open` runs before this returns, so call it only on the
 * stack of a click: a browser blocks a popup that opens after an `await` or with no user gesture. `onOpen` gets the
 * function that closes the popup.
 */
function openLoginPopup(kind: LoginPromptKind, onOpen?: (close: () => void) => void): Promise<void> {
  const spec = LOGINS[kind];
  return new Promise<void>((resolve, reject) => {
    const fail = (message: string) => reject(new OpTransportError(401, message));
    if (typeof window === "undefined" || typeof window.open !== "function") return fail(spec.unavailable);
    const popup = window.open(`${spec.startPath}?popup=1`, spec.channel, "popup,width=520,height=680");
    if (popup === null) return fail(spec.blocked);
    let settled = false;
    let closeGrace: ReturnType<typeof setTimeout> | null = null;
    // Also listen over same-origin BroadcastChannel so the handshake still completes if an IdP sets COOP and severs window.opener.
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(spec.channel);
    } catch {
      channel = null;
    }
    const finish = (message?: string) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      channel?.close();
      clearInterval(poll);
      clearTimeout(timeout);
      if (closeGrace !== null) clearTimeout(closeGrace);
      if (message === undefined) resolve();
      else fail(message);
    };
    const shut = (message: string) => {
      try {
        popup.close();
      } catch {
        // Ignore cross-origin window close errors while Cloudflare Access owns the popup.
      }
      finish(message);
    };
    const isReady = (data: unknown) => isRecord(data) && data["type"] === spec.readyMessage;
    const onMessage = (event: MessageEvent) => {
      if (event.origin === window.location.origin && isReady(event.data)) finish();
    };
    if (channel !== null) channel.onmessage = (event: MessageEvent) => isReady(event.data) && finish();
    window.addEventListener("message", onMessage);
    const poll = setInterval(() => {
      if (popup.closed && closeGrace === null) {
        // Give a final postMessage one short tick to arrive before retrying the op.
        closeGrace = setTimeout(() => finish(), 150);
      }
    }, 250);
    const timeout = setTimeout(() => shut(spec.timedOut), LOGIN_TIMEOUT_MS);
    onOpen?.(() => shut(spec.cancelled));
  }).then(
    () => settleWaiting(kind, null),
    (error: Error) => {
      settleWaiting(kind, error);
      throw error;
    },
  );
}

/** The passkey Access login for a direct click handler: it opens the popup at once (`openLoginPopup`). */
export const promptPasskeyLogin = () => openLoginPopup("passkey");

/**
 * A login that requests wait on until the user acts. `open` opens the popup, so call it only in a click handler;
 * `status` turns to `waiting` while the popup is open. `cancel` closes the popup and fails the waiting requests.
 */
export interface PendingLogin {
  readonly kind: LoginPromptKind;
  readonly startPath: string;
  readonly status: "ready" | "waiting";
  readonly open: () => void;
  readonly cancel: () => void;
}

interface Waiting {
  prompt: PendingLogin;
  readonly done: Promise<void>;
  readonly settle: (error: Error | null) => void;
  readonly readyTimer: ReturnType<typeof setTimeout>;
  waiters: number;
  close?: () => void;
}

/** The logins that requests wait on, in order of arrival: concurrent requests of one kind share one. */
const waiting = new Map<LoginPromptKind, Waiting>();
const listeners = new Set<(prompt: PendingLogin | null) => void>();
/** The page shows the first login that requests wait on. */
const shown = () => waiting.values().next().value?.prompt ?? null;
const emit = () => listeners.forEach((listener) => listener(shown()));

function settleWaiting(kind: LoginPromptKind, error: Error | null) {
  const entry = waiting.get(kind);
  if (entry === undefined) return;
  clearTimeout(entry.readyTimer);
  waiting.delete(kind);
  entry.settle(error);
  emit();
}

/**
 * Lets a page show the login that requests wait on, with a button that calls `open`. The listener gets the current
 * prompt at once, then every change. With no listener, a request that needs a login fails instead of waiting.
 */
export function subscribeLoginPrompt(listener: (prompt: PendingLogin | null) => void): () => void {
  listeners.add(listener);
  listener(shown());
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && waiting.size > 0) {
      for (const [kind, entry] of waiting) {
        entry.close?.();
        settleWaiting(kind, new OpTransportError(401, LOGINS[kind].unavailable));
      }
    }
  };
}

/** Waits until the user finishes the login of `kind` through the page's prompt, respecting `signal`. */
function waitForLogin(kind: LoginPromptKind, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  const spec = LOGINS[kind];
  if (listeners.size === 0) return Promise.reject(new OpTransportError(401, spec.unavailable));
  let entry = waiting.get(kind);
  if (entry === undefined) {
    let settle: Waiting["settle"] = () => {};
    const done = new Promise<void>((resolve, reject) => {
      settle = (error) => (error === null ? resolve() : reject(error));
    });
    const prompt = (status: PendingLogin["status"]): PendingLogin => ({
      kind,
      startPath: spec.startPath,
      status,
      open: () => {
        if (waiting.get(kind) !== created || created.close) return;
        clearTimeout(created.readyTimer);
        // A blocked popup fails the waiting requests through `settleWaiting`; a later click asks again.
        openLoginPopup(kind, (close) => {
          created.close = close;
          created.prompt = prompt("waiting");
          emit();
        }).catch(() => {});
      },
      cancel: () => {
        if (waiting.get(kind) !== created) return;
        created.close?.();
        settleWaiting(kind, new OpTransportError(401, spec.cancelled));
      },
    });
    const created: Waiting = {
      prompt: prompt("ready"),
      done,
      settle: (error) => settle(error),
      readyTimer: setTimeout(
        () => settleWaiting(kind, new OpTransportError(401, spec.timedOut)),
        LOGIN_TIMEOUT_MS,
      ),
      waiters: 0,
    };
    waiting.set(kind, created);
    entry = created;
    emit();
  }
  entry.waiters += 1;
  if (!signal) return entry.done;
  const active = entry;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      active.waiters -= 1;
      if (active.waiters <= 0 && waiting.get(kind) === active) {
        active.close?.();
        settleWaiting(kind, new OpTransportError(401, spec.cancelled));
      }
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    active.done.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Runs a same-origin `fetch` with `redirect: "manual"` so an expired Cloudflare Access cookie never follows a
 * cross-origin 302 into a CORS `TypeError: Failed to fetch`. On that redirect it waits for the user to finish the
 * login of the route (passkey or plain) through the page's prompt, then retries once. It never opens a popup itself:
 * by then the click that started the request is gone, so the browser would block it.
 */
export async function fetchWithAuthRedirect(
  url: string,
  init: RequestInit,
  passkey = false,
): Promise<Response> {
  const requestInit: RequestInit = { ...init, credentials: "same-origin", redirect: "manual" };
  const first = await fetch(url, requestInit);
  if (!isRedirectResponse(first)) return first;
  await waitForLogin(passkey ? "passkey" : "session", requestInit.signal);
  const second = await fetch(url, requestInit);
  if (isRedirectResponse(second)) {
    throw new OpTransportError(
      401,
      passkey
        ? "Passkey confirmation did not finish. Try again to confirm with your passkey."
        : SESSION_EXPIRED,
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

/**
 * Calls a plugin op. `bytes` sends a raw body, with the input in `INPUT_HEADER` (a `body: "bytes"` op). The body goes
 * as `application/octet-stream`, never the type of the Blob: the kernel takes no other type from a browser (C1), and
 * the input names the file's own type.
 */
export function callPluginOp(
  name: PluginOpName,
  input: unknown,
  bytes: Blob | null = null,
  opts: Pick<CallOpOptions, "passkey" | "intent"> = {},
): Promise<PluginOpResult> {
  const init: RequestInit =
    bytes === null
      ? json(input)
      : {
          headers: { "content-type": "application/octet-stream", [INPUT_HEADER]: headerJson(input) },
          body: bytes,
        };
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
