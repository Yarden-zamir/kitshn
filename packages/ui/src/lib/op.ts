import { planMessage, planReset } from "@kitshn/core/usage";
import { dialogSends, mapRequestWatcher } from "./map-requests.ts";
// The typed op client (docs/v3/architecture.md section 6.1). The core client entry has no `effect`, so the client
// bundle has none either (op.test.ts and bundle-guard.ts check it).
import { identityEnabled } from "./identity-enabled.ts";
import {
  INTENT_HEADER,
  NO_ASK_HEADER,
  REPEAT_HEADER,
  VIEW_HEADER,
  PAGE_HEADER,
  YES_HEADER,
  REQUEST_HEADER,
  answersOnce,
  hasCommandReceipt,
  isRecord,
  requestIdOf,
  recoverCommand,
  type MemberId,
  type OpInput,
  type OpName,
  type OpResult,
} from "@kitshn/core/client";
import { SaidNo, untilYes, PAGE_ID } from "./page-questions.ts";
import { viewerHeader } from "./page-viewer.ts";
import { holdPage, holdWhile } from "./reload.ts";
import { noteSignIn } from "./sign-in-over.ts";

export interface CallOpOptions {
  /** Route through the passkey Access app (K-1723). */
  readonly passkey?: boolean;
  /** A user action may open Access directly. Background reads leave this off. */
  readonly interactive?: boolean;
  /** The page itself reads: where that needs an approval, kitshn asks nobody and uses up none (`approval`). */
  readonly noAsk?: boolean;
  /** The page sends a call again after its approvals: use them, and ask nobody anew. */
  readonly repeats?: boolean;
  /** Passive refresh of a previously unlocked view. Never prompt when proof has expired. */
  readonly silent?: boolean;
  /** Verify a plain login before interrupting a log reader on an opaque redirect. */
  readonly checkSession?: boolean;
  readonly requestId?: string;
  /**
   * Why the caller asks, in their own words (`INTENT_HEADER`, URI-encoded). Only an Ask reads it; a call that runs
   * ignores it.
   */
  readonly intent?: string | undefined;
  /** The view through which somebody does this (`access/view`). Without it, it is their own act, as in a panel. */
  readonly view?: MemberId | undefined;
  /** The question that the person at this page said yes to (`lib/page-questions.ts`). */
  readonly yes?: string | undefined;
  /** Let the request finish after the page closes, for a commit on `pagehide`. */
  readonly keepalive?: boolean;
  readonly signal?: AbortSignal;
}

/** The answer of the Worker did not have the `OpResult` shape. This is a bug or a broken network path. */
export class OpTransportError extends Error {
  readonly status: number;
  readonly popupBlocked?: boolean;
  constructor(status: number, message: string, popupBlocked?: boolean) {
    super(message);
    this.status = status;
    if (popupBlocked) this.popupBlocked = true;
  }
}

export class PlanLimitError extends OpTransportError {}

// Pause subscriptions without discarding editor state.
let showLimit: ((reset: number) => void) | undefined;
export function onPlanLimit(show: (reset: number) => void) {
  showLimit = show;
  return () => {
    if (showLimit === show) showLimit = undefined;
  };
}
export function checkPlan(response: Response) {
  const reset = planReset(response);
  if (reset === null) return;
  showLimit?.(reset);
  throw new PlanLimitError(response.status, planMessage(reset));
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
 * a cross-origin fetch redirect. It resolves on the ready message of the start page, or when a plain login popup closes.
 * Open synchronously when possible. After a redirect the browser may require a new click. `onOpen` gets the
 * function that closes the popup.
 */
function openLoginPopup(kind: LoginPromptKind, onOpen?: (close: () => void) => void): Promise<void> {
  const spec = LOGINS[kind];
  const login = new Promise<void>((resolve, reject) => {
    const fail = (message: string, popupBlocked?: boolean) =>
      reject(new OpTransportError(401, message, popupBlocked));
    if (typeof window === "undefined" || typeof window.open !== "function") return fail(spec.unavailable);
    if (kind === "passkey") probeVersion++;
    let popup: Window | null;
    try {
      popup = window.open(`${spec.startPath}?popup=1`, spec.channel, "popup,width=520,height=680");
    } catch {
      popup = null;
    }
    if (popup === null) {
      // Only a standalone failure directs the user to another tab. A queued prompt can retry on click.
      if (kind === "passkey" && !onOpen) resetPasskeySession();
      return fail(spec.blocked, true);
    }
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
        // Give a final postMessage one short tick to arrive before treating a closed passkey popup as cancellation.
        closeGrace = setTimeout(() => finish(kind === "passkey" ? spec.cancelled : undefined), 150);
      }
    }, 250);
    const timeout = setTimeout(() => shut(spec.timedOut), LOGIN_TIMEOUT_MS);
    onOpen?.(() => shut(spec.cancelled));
  }).then(() => {
    if (kind === "passkey") recordPasskey("fresh");
  });
  return holdWhile(login);
}

/** Open from a direct gesture. Closing the review cancels its outstanding handshake. */
export async function identityLogin(kind: LoginPromptKind, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let cancel: (() => void) | undefined;
  try {
    await openLoginPopup(kind, (close) => {
      cancel = close;
      signal?.addEventListener("abort", close, { once: true });
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}

/** A direct click joins the same cancellable login as requests that reached Access first. */
export const promptPasskeyLogin = () =>
  listeners.size ? waitForLogin("passkey", null, "click") : openLoginPopup("passkey");

/**
 * What the page last saw of the passkey Access cookie: `fresh` (a passkey route answered), `missing` (it redirected
 * to the passkey login), or `unknown`.
 */
let passkeyLogin: "fresh" | "missing" | "unknown" = "unknown";

// An older background response cannot supersede a newer check, popup or route response.
let probeVersion = 0;
function recordPasskey(state: typeof passkeyLogin) {
  probeVersion++;
  passkeyLogin = state;
}

/** Clears the cached passkey check state (tests). */
export const resetPasskeySession = () => {
  recordPasskey("unknown");
};

/**
 * Checks the passkey Access cookie in the background, so the next click on a passkey action knows whether it needs
 * the login popup. It never opens a popup or prompt, and a failed check leaves the state as it was.
 */
export async function probePasskeySession(): Promise<void> {
  const version = ++probeVersion;
  try {
    const response = await fetch(`${PASSKEY_START_PATH}?popup=1`, {
      credentials: "same-origin",
      redirect: "manual",
    });
    if (version !== probeVersion) return;
    if (isRedirectResponse(response)) passkeyLogin = "missing";
    else if (response.ok) passkeyLogin = "fresh";
  } catch {
    // A best-effort check: the call itself still meets the login through the page's prompt.
  }
}

/**
 * Call it on the stack of the click of a passkey action, before any `await`. When the last check saw no passkey
 * cookie, it opens the login popup at once and returns its promise, so one click both logs in and acts; else null,
 * and the action runs with no popup. A cookie that expired since the check still meets the page's prompt.
 */
export const preparePasskeyOnClick = (): Promise<void> | null =>
  passkeyLogin !== "missing"
    ? null
    : listeners.size
      ? waitForLogin("passkey", null, "auto")
      : openLoginPopup("passkey");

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
  readonly open: (automatic: boolean) => void;
  readonly done: Promise<void>;
  readonly settle: (error: Error | null) => void;
  readonly readyTimer: ReturnType<typeof setTimeout>;
  waiters: number;
  close?: () => void;
}

/** The logins that requests wait on, in order of arrival: concurrent requests of one kind share one. */
const waiting = new Map<LoginPromptKind, Waiting>();
const listeners = new Set<(prompt: PendingLogin | null) => void>();
/** The person is at a login, so nothing hangs. */
export const loginWaits = () => waiting.size > 0;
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
function waitForLogin(
  kind: LoginPromptKind,
  signal?: AbortSignal | null,
  mode: "manual" | "click" | "auto" = "manual",
): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  const spec = LOGINS[kind];
  if (listeners.size === 0) return Promise.reject(new OpTransportError(401, spec.unavailable));
  let entry = waiting.get(kind);
  const isNew = entry === undefined;
  if (entry === undefined) {
    let settle: Waiting["settle"] = () => {};
    const done = new Promise<void>((resolve, reject) => {
      settle = (error) => (error === null ? resolve() : reject(error));
    });
    const open = (automatic: boolean) => {
      if (waiting.get(kind) !== created || created.close) return;
      openLoginPopup(kind, (close) => {
        clearTimeout(created.readyTimer);
        created.close = close;
        created.prompt = prompt("waiting");
        emit();
      }).then(
        () => {
          if (waiting.get(kind) === created) settleWaiting(kind, null);
        },
        (error: Error) => {
          if (waiting.get(kind) !== created) return;
          // Keep the original request and timeout while the user supplies a fresh gesture.
          if (automatic && error instanceof OpTransportError && error.popupBlocked) return;
          settleWaiting(kind, error);
        },
      );
    };
    const prompt = (status: PendingLogin["status"]): PendingLogin => ({
      kind,
      startPath: spec.startPath,
      status,
      open: () => open(false),
      cancel: () => {
        if (waiting.get(kind) !== created) return;
        created.close?.();
        settleWaiting(kind, new OpTransportError(401, spec.cancelled));
      },
    });
    const created: Waiting = {
      prompt: prompt("ready"),
      open,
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
  }
  entry.waiters += 1;
  if (mode === "auto" && shown() === entry.prompt && !globalThis.document?.hidden) entry.open(true);
  if (mode === "click") entry.prompt.open();
  if (isNew && !entry.close) emit();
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
 * login of the route, then retries once. Only an explicit passkey action tries the popup without a second click.
 */
export async function fetchWithAuthRedirect(
  url: string,
  init: RequestInit,
  passkey = false,
  interactive = false,
  silent = false,
  checkSession = false,
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(viewerHeader())) headers.set(name, value);
  const requestInit: RequestInit = { ...init, headers, credentials: "same-origin", redirect: "manual" };
  const automatic = passkey && interactive && !silent && !init.keepalive;
  const prepared = automatic && passkeyLogin === "missing" && listeners.size > 0;
  if (prepared) await waitForLogin("passkey", init.signal, "auto");
  const first = await fetch(url, requestInit);
  checkPlan(first);
  if (passkey) recordPasskey(isRedirectResponse(first) ? "missing" : "fresh");
  if (!isRedirectResponse(first)) {
    if (!passkey) noteSignIn(first);
    return first;
  }
  if (prepared) throw new OpTransportError(401, "Passkey confirmation did not finish. Try again.");
  let signedIn = false;
  if (checkSession && !passkey) {
    // A manual redirect hides its destination. Only the verified admin handshake can confirm this login.
    const probe = await fetch(`${AUTH_START_PATH}?popup=1`, {
      credentials: "same-origin",
      redirect: "manual",
      cache: "no-store",
      signal: requestInit.signal ?? null,
    });
    signedIn = probe.ok;
    if (!signedIn && !isRedirectResponse(probe) && probe.status !== 401)
      throw new OpTransportError(probe.status, "Could not check your login. Try again.");
  }
  if (!signedIn && silent) throw new OpTransportError(401, "Sign in again to continue.");
  if (!signedIn)
    await waitForLogin(passkey ? "passkey" : "session", requestInit.signal, automatic ? "auto" : "manual");
  const second = await fetch(url, requestInit);
  checkPlan(second);
  if (passkey) recordPasskey(isRedirectResponse(second) ? "missing" : "fresh");
  if (isRedirectResponse(second)) {
    if (signedIn) throw new OpTransportError(502, "The request was redirected again. Try again.");
    throw new OpTransportError(
      401,
      passkey
        ? "Passkey confirmation did not finish. Try again to confirm with your passkey."
        : SESSION_EXPIRED,
    );
  }
  return second;
}

/** Checks the outer shape only. The Worker owns the output schema, so `data` passes as is. */
export function isOpResult(value: unknown): value is OpResult<OpName> {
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

export const isPasskeyRefusal = (result: PluginOpResult) =>
  !result.ok && "error" in result && result.error.code === "passkey";

/** The headers of a call: those of `init`, plus the intent when there is one. */
function headersOf(
  name: string,
  init: RequestInit,
  { intent, noAsk, interactive, repeats, view, yes }: CallOpOptions,
  requestId: string,
): Headers {
  const headers = new Headers(init.headers);
  headers.set(REQUEST_HEADER, requestId);
  if (noAsk) headers.set(NO_ASK_HEADER, "1");
  // A person pressed for it. Without this, a read asks nobody.
  else if (interactive) headers.set(NO_ASK_HEADER, "0");
  if (repeats) headers.set(REPEAT_HEADER, "1");
  if (view !== undefined) headers.set(VIEW_HEADER, view);
  headers.set(PAGE_HEADER, PAGE_ID);
  if (yes !== undefined) headers.set(YES_HEADER, yes);
  if ((name === "state.read" || name === "state.access" || name === "command.status") && identityEnabled())
    headers.set("Kitshn-Identity", "1");
  const text = intent?.trim() ?? "";
  if (text !== "") headers.set(INTENT_HEADER, encodeURIComponent(text));
  return headers;
}

const send = (name: string, init: RequestInit, opts: CallOpOptions) =>
  fetchWithAuthRedirect(
    opPath(name, opts.passkey),
    {
      ...init,
      headers: headersOf(name, init, opts, opts.requestId ?? crypto.randomUUID()),
      method: "POST",
      keepalive: opts.keepalive ?? false,
      signal: opts.signal ?? null,
    },
    opts.passkey === true,
    opts.interactive,
    opts.silent,
    opts.checkSession,
  );

/** Neither the answer nor its receipt came, so nobody can say what happened. */
export const NO_REPLY =
  "kitshn did not answer, so this may have happened or not. Look at it before you do it again.";

/**
 * A place keeps this text for as long as it stands there, also after the answer. So it says what happened, which stays
 * true, and never that something waits. What happens now, the notice of the map and the Inbox say (`map-requests.ts`).
 */
export const ASKED = "kitshn asked for an approval.";

/**
 * Posts an op and checks the outer shape of its answer. The page stays until it answers, and the dialog that sent a
 * change stays open, so nobody misses a refusal or an answer that shows only once.
 */
export const postOp = (name: string, init: RequestInit, opts: CallOpOptions): Promise<PluginOpResult> =>
  hasCommandReceipt(name)
    ? dialogSends(post(name, init, opts), (result) =>
        result.ok ? null : "error" in result ? result.error.message : ASKED,
      )
    : post(name, init, opts);

async function post(name: string, init: RequestInit, opts: CallOpOptions): Promise<PluginOpResult> {
  const requestId = opts.requestId ?? crypto.randomUUID();
  const release = holdPage();
  try {
    // A read shows its answer where somebody asked for it, so they send it again themselves.
    const watch = hasCommandReceipt(name) && identityEnabled() ? mapRequestWatcher() : undefined;
    const result = await withYes(name, init, { ...opts, requestId });
    if (watch && !result.ok && "askId" in result && typeof init.body === "string") {
      watch(result.askId, {
        op: name,
        retry: answersOnce(name)
          ? null
          : async () =>
              resultOf(
                name,
                await send(name, init, {
                  ...opts,
                  requestId,
                  interactive: false,
                  silent: true,
                  repeats: true,
                }),
              ),
      });
    }
    return result;
  } catch (error) {
    if (
      !hasCommandReceipt(name) ||
      opts.signal?.aborted ||
      (error instanceof OpTransportError && error.status < 500)
    )
      throw error;
    const recovered = await recoverCommand(name, requestId, () =>
      callOp("command.status", { requestId }, opts.signal ? { signal: opts.signal } : {}),
    );
    if (typeof recovered !== "string") {
      if ("confirmedWithoutResult" in recovered) throw new Error(recovered.confirmedWithoutResult);
      return recovered;
    }
    throw new OpTransportError(error instanceof OpTransportError ? error.status : 0, NO_REPLY);
  } finally {
    release();
  }
}

/**
 * Sends the call, and once more after a yes. A read that nobody pressed anything for shows no
 * question, unless a view asks: its question is how its person hears of it.
 */
async function withYes(name: string, init: RequestInit, opts: CallOpOptions): Promise<PluginOpResult> {
  try {
    return await untilYes(
      async (yes) => resultOf(name, await send(name, init, yes === undefined ? opts : { ...opts, yes })),
      (result) =>
        !result.ok && "error" in result && !(opts.noAsk && opts.view === undefined)
          ? result.error.question
          : undefined,
      // Nobody pressed for it, so it waits for a press as a line, and takes no focus.
      { first: opts.yes, quiet: opts.noAsk === true },
    );
  } catch (cause) {
    if (cause instanceof SaidNo) return { ok: false, error: { code: "refused", message: cause.message } };
    throw cause;
  }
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
  const result = body as PluginOpResult;
  // The message also names the operation that helps, for an agent. A person reads what is wrong, and gets a button.
  if (!result.ok && "error" in result && result.error.needs)
    return { ...result, error: { ...result.error, message: result.error.needs.what } };
  return result;
}

export const jsonBody = (input: unknown) => ({
  headers: { "content-type": "application/json" },
  body: JSON.stringify(input),
});

export async function callOp<K extends OpName>(
  name: K,
  input: OpInput<K>,
  opts: CallOpOptions = {},
): Promise<OpResult<K>> {
  return (await postOp(name, jsonBody(input), {
    ...opts,
    requestId: requestIdOf(name, input, opts.requestId),
  })) as OpResult<K>;
}
