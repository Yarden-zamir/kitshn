// One attempt of an outgoing hook, and the Turnstile check of a call. The Worker runs `deliver` for a `sync` hook and the
// `SiteDO` runs it for each attempt of a `queue` hook. Both take `fetch` as an argument, so tests pass their own.
import {
  HOOK_ENVELOPE_HEADER,
  HOP_HEADER,
  TURNSTILE_VERIFY_URL,
  type DeliveryOutcome,
  type HookDispatch,
  type HookEnvelope,
} from "@kitshn/core/active-site";

export type Fetch = typeof fetch;

export const DELIVERY_TIMEOUT_MS = 10_000;
/** The id of a queued call, on each of its attempts, so a target can drop a second copy. */
export const DELIVERY_ID_HEADER = "x-kitshn-delivery-id";
/** The answer of a target that a caller or the delivery log sees: its first characters only. */
export const ANSWER_MAX_CHARS = 2048;

/** A retry can help with these answers: a timeout, a rate limit, or a server error. */
const retryableStatus = (status: number) =>
  status === 408 || status === 425 || status === 429 || status >= 500;

/** The start of a body as text, read no further than needed. */
async function answerText(response: Response): Promise<Pick<DeliveryOutcome, "body" | "truncated">> {
  const body = response.body;
  if (body === null) return { body: "" };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length <= ANSWER_MAX_CHARS) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        if (text.length <= ANSWER_MAX_CHARS) return { body: text };
        break;
      }
      // Even a single chunk can exceed the entire preview budget.
      text += decoder.decode(value.subarray(0, 4 * (ANSWER_MAX_CHARS + 1)), { stream: true });
    }
  } catch {
    // A 2xx already acknowledged the delivery. A broken reply must not replay the action.
  } finally {
    await reader.cancel().catch(() => {});
  }
  const end = /[\uD800-\uDBFF]/.test(text.charAt(ANSWER_MAX_CHARS - 1))
    ? ANSWER_MAX_CHARS - 1
    : ANSWER_MAX_CHARS;
  return { body: text.slice(0, end), truncated: true };
}

/**
 * One attempt. Redirects are not followed (`redirect: "manual"`), so a target cannot send kitshn to an address that
 * the SSRF check never saw; a 3xx counts as a failure that a retry cannot fix.
 */
export async function deliver(
  dispatch: HookDispatch,
  body: string,
  hop: number,
  fetcher: Fetch,
  /** The kind of `body`, as fixed when the call was made. Unknown (a call queued before K-414 named it) is `raw`. */
  envelope: HookEnvelope | null,
): Promise<DeliveryOutcome> {
  // K-414: only a call with a card's hook token names its body, from the body sent, never from the config now.
  const kind = Object.hasOwn(dispatch.headers, "cf-access-client-id")
    ? { [HOOK_ENVELOPE_HEADER]: envelope ?? "raw" }
    : {};
  let response: Response;
  try {
    response = await fetcher(dispatch.url, {
      method: dispatch.method,
      headers: {
        ...dispatch.headers,
        ...kind,
        "content-type": "application/json",
        [HOP_HEADER]: String(hop + 1),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      retryable: true,
      status: null,
      error: timedOut ? "The target request timed out." : "The target could not be reached.",
      body: "",
    };
  }
  const answer = await answerText(response);
  // A card target carrying a hook Access token may hit a 302/403 while Access is still applying the policy
  // (right after first configure or when Pause lifts); retry those instead of failing permanently.
  const hasAccessToken = Object.hasOwn(dispatch.headers, "cf-access-client-id");
  if (response.status >= 300 && response.status < 400)
    return {
      ok: false,
      retryable: hasAccessToken && response.status === 302,
      status: response.status,
      error: "The target answered with a redirect, which kitshn does not follow.",
      body: "",
    };
  if (response.ok) {
    const id = dispatch.headers[DELIVERY_ID_HEADER];
    const confirmed = id && response.status !== 202 && response.headers.get("x-kitshn-completed") === id;
    return {
      ok: true,
      retryable: false,
      status: response.status,
      error: null,
      ...answer,
      ...(confirmed ? { completed: true } : {}),
    };
  }
  return {
    ok: false,
    retryable: retryableStatus(response.status) || (hasAccessToken && response.status === 403),
    status: response.status,
    error: `The target answered ${response.status}.`,
    ...answer,
  };
}

/** Whether Cloudflare Turnstile accepts the token of a call. Any failure to ask counts as no. */
export async function verifyTurnstile(
  secret: string,
  token: string,
  remoteIp: string | null,
  fetcher: Fetch,
): Promise<boolean> {
  const form = new FormData();
  form.set("secret", secret);
  form.set("response", token);
  if (remoteIp !== null) form.set("remoteip", remoteIp);
  try {
    const response = await fetcher(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const answer = (await response.json()) as { success?: unknown };
    return answer.success === true;
  } catch {
    return false;
  }
}
