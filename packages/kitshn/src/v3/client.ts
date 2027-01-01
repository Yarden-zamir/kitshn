// The `/op` client of the CLI (docs/v3/architecture.md section 6.1): the same endpoint as the UI and `/mcp`, so the
// CLI has exact agent parity and no route of its own. Type-only import of the core.
import {
  CLIENT_HEADER,
  CLIENT_VERSION,
  INTENT_HEADER,
  LOCAL_ROUTE_HEADER,
  NO_ASK_HEADER,
  REPEAT_HEADER,
  REQUEST_HEADER,
  REQUEST_ID,
  hasCommandReceipt,
  isRead,
  isRecord,
  requestIdOf,
  recoverCommand,
  type OpError,
  type OpName,
  type OpOutput,
} from "@kitshn/core/client";
import { planMessage, planReset } from "@kitshn/core/usage";
import { attestOf } from "../attest-source.ts";
import { CliError, SignedOutError, errorText, fail } from "../cli-error.ts";
import { ACCESS_TOKEN_HEADER, loginTokens, liveToken, type LoginStore, type LoginTokens } from "./login.ts";

/** The answer of one op: its output, an Ask to wait on, or an error. Bytes flow in Sessions (session.ts). */
export type OpAnswer<T = unknown> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly askId: string;
      readonly identityRequest?: true;
      /** The last approval starts the call, so nobody has to wait or send it again. */
      readonly startsItself?: true;
      /** The command will get no input, although this client offered some, as it always does. */
      readonly withoutInput?: true;
      /** An earlier call of the same command did something already (`withApprovals`). */
      readonly later?: true;
      readonly requestRecovery?: "unavailable";
    }
  | { readonly ok: false; readonly error: OpError };

export interface CallOptions {
  /** Route through the passkey Access app (K-1723). */
  readonly passkey?: boolean;
  readonly requestId?: string;
  /**
   * The raw body of an op with `body: "bytes"`, such as `release.upload`. A Blob carries its length, which R2 needs, and
   * a file Blob streams from disk. The JSON input then goes in the `x-kitshn-input` header.
   */
  readonly body?: Blob;
  readonly signal?: AbortSignal;
  /** The time for each answer of kitshn, from the last bytes of it. A wait for approvals between two has its own. */
  readonly limitMs?: number;
  /** Runs before the command waits for the approval of this call (`withApprovals`). */
  readonly asked?: () => Promise<void>;
  /** Ends such a wait, and never the call itself, which may have committed already. */
  readonly stopWaiting?: AbortSignal;
  /** Refuse where the call would ask for an approval, and spend none (`NO_ASK_HEADER`). */
  readonly noAsk?: true;
  /** A read that the change of this command needs, so it asks without `--intent` too (`NO_ASK_HEADER` 0). */
  readonly asks?: true;
  /** This call goes out again on its approvals: never ask anew (`REPEAT_HEADER`). */
  readonly repeats?: boolean;
  /** Why the caller asks. If the call makes an Ask, the approver sees it (`INTENT_HEADER`). */
  readonly intent?: string;
}

export type Fetch = (input: URL, init: RequestInit) => Promise<Response>;

/** kitshn, or something in front of it such as Access, answered HTTP with no op result. */
export class HttpAnswerError extends CliError {
  readonly status: number | undefined;
  constructor(message: string, options?: ErrorOptions & { readonly status?: number }) {
    super(message, options);
    this.status = options?.status;
  }
}
export class TransientHttpError extends HttpAnswerError {}

export class DailyLimitError extends HttpAnswerError {}

/** The errors of a connection that was never there, as Node (undici) and Bun name them. So nothing was sent. */
const NOT_SENT = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused",
  "FailedToOpenSocket",
];
/** And of one that can also end after kitshn got the call. */
const UNREACHABLE = [...NOT_SENT, "ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "ConnectionClosed"];

const hasCode = (error: Error, codes: readonly string[]) =>
  [error, error.cause, ...(error.cause instanceof AggregateError ? error.cause.errors : [])]
    .map((each) => (isRecord(each) || each instanceof Error ? (each as { code?: unknown }).code : undefined))
    .some((code) => typeof code === "string" && codes.includes(code));

/** Whether `error` says that kitshn cannot be reached: no DNS, no route, no connection or a timeout. Never an answer. */
export function isUnreachable(error: unknown): boolean {
  if (error instanceof CliError || !(error instanceof Error)) return false;
  return error.name === "TimeoutError" || hasCode(error, UNREACHABLE);
}

/** Access sends a call without a live login to its own page, which no call follows. */
export const isRedirect = (error: unknown) =>
  error instanceof TypeError &&
  (Reflect.get(error, "code") === "UnexpectedRedirect" ||
    (error.cause instanceof Error && error.cause.message === "unexpected redirect"));

/** kitshn may have done a change that keeps no receipt, so nobody may just send it again. */
export class LostReplyError extends CliError {}

/** What the broken connection of a call means. A read, and a call that was never sent, can go out again. */
export function brokenCall(name: string, error: unknown): unknown {
  if (error instanceof CliError || !(error instanceof Error)) return error;
  if (isRead(name) || isRedirect(error) || hasCode(error, NOT_SENT)) return error;
  return new LostReplyError(
    `The reply to ${name} got lost, so it may have happened. Look at its target before you run it again. (${reasonOf(error)})`,
    { cause: error },
  );
}

const reasonOf = (error: Error) => errorText(error).replace(/^\w*Error: /, "");

/**
 * What a person reads instead of a stack: no connection to `server`, or a file or program that this computer does not
 * have. Every other error is a mistake in kitshn and stays as it is.
 */
export function plainError(error: unknown, server?: string): unknown {
  if (error instanceof CliError || !(error instanceof Error)) return error;
  const there = server !== undefined && URL.canParse(server) ? new URL(server).origin : "kitshn";
  if (isRedirect(error))
    return new CliError(
      `${there} sends this call to a sign-in page. Check the address, or sign in again with kitshn login.`,
    );
  const reason = reasonOf(error);
  if (isUnreachable(error) || (error instanceof TypeError && error.message === "fetch failed"))
    return new CliError(
      `${there} does not answer. Check your connection and the address, then run the same command again. (${reason})`,
    );
  return "syscall" in error ? new CliError(reason) : error;
}

/** A daemon-forwarded answer retains status and body but only the content-type header. */
export function checkPlan(response: Response, body?: unknown) {
  const reset = planReset(response, isRecord(body) ? body["error"] : null);
  if (reset !== null) throw new DailyLimitError(planMessage(reset));
}

/** A write reached the transport and receipt recovery could not confirm its outcome. */
export class UnconfirmedCommandError extends HttpAnswerError {
  /** The call whose receipt says later what became of it. */
  readonly requestId: string;
  constructor(message: string, requestId: string, options?: ErrorOptions) {
    super(message, options);
    this.requestId = requestId;
  }
}

/**
 * The credentials of one call. `passkey`: the call goes to the passkey route, which takes another Access token.
 * `askRead`: the call only reads an Ask, so it may go with a login that the same person renewed meanwhile.
 */
export type Credentials = (call?: {
  readonly passkey?: boolean;
  readonly askRead?: boolean;
}) => Promise<Readonly<Record<string, string>>>;

export interface OpClient {
  readonly server: string;
  call<K extends OpName>(name: K, input: unknown, options?: CallOptions): Promise<OpAnswer<OpOutput<K>>>;
  call(name: string, input: unknown, options?: CallOptions): Promise<OpAnswer>;
}

/** The header of the JSON input of an op with a raw body. The same name as `INPUT_HEADER` of the Worker. */
export const INPUT_HEADER = "x-kitshn-input";
/** A plugin attestation (`KITSHN_ATTEST`). The same name as `ATTEST_HEADER` of `@kitshn/edge/attest`. */
export const ATTEST_HEADER = "x-kitshn-attest";

/** A header value takes ASCII only, so every other character of the JSON becomes its `\\u` escape. */
function asciiJson(json: string): string {
  let ascii = "";
  for (let index = 0; index < json.length; index++) {
    const code = json.charCodeAt(index);
    ascii += code < 0x7f ? json[index] : `\\u${code.toString(16).padStart(4, "0")}`;
  }
  return ascii;
}

export const isOidc = (hdrs: Readonly<Record<string, string>>) =>
  Object.entries(hdrs).some(([k, v]) => k.toLowerCase() === "authorization" && v.startsWith("Bearer "));

export const opPath = (name: string, passkey = false, oidc = false) =>
  oidc ? `/deploy/op/${name}` : passkey ? `/op/passkey/${name}` : `/op/${name}`;

/** The mobile Approval page of an Ask (`/ask/<askId>`). */
export const askLink = (server: string, askId: string) =>
  new URL(`/ask/${encodeURIComponent(askId)}`, server).href;

/** The same call without the input that kitshn said it would not get, so no later share gives it back. */
export const withoutStdin = (input: unknown) =>
  isRecord(input) ? { ...input, stdin: false, stdinByDefault: undefined } : input;

/** Checks the outer shape only. The Worker owns the output schema, so `data` passes as is. */
function toAnswer(value: unknown): OpAnswer | null {
  if (!isRecord(value)) return null;
  if (value["ok"] === true) return "data" in value ? { ok: true, data: value["data"] } : null;
  if (value["ok"] !== false) return null;
  if (typeof value["askId"] === "string")
    return {
      ok: false,
      askId: value["askId"],
      ...(value["requestRecovery"] === "unavailable" ? { requestRecovery: "unavailable" as const } : {}),
    };
  const error = value["error"];
  if (isRecord(error) && typeof error["code"] === "string" && typeof error["message"] === "string")
    return { ok: false, error: error as unknown as OpError };
  return null;
}

// A login store can be waiting on the system keychain when an approval wait ends.
async function callHeaders(
  headers: Credentials,
  call: NonNullable<Parameters<Credentials>[0]>,
  signal?: AbortSignal,
) {
  if (!signal) return headers(call);
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([headers(call), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** A read gives up after this long without an answer. kitshn itself waits 30 seconds for a machine. */
export const READ_LIMIT_MS = 60_000;

/** Ends a call when nothing of its answer came for `limitMs`. A large answer over a slow connection goes on. */
async function withLimit(
  limitMs: number | undefined,
  stopped: AbortSignal | undefined,
  send: (signal: AbortSignal | null) => Promise<Response>,
): Promise<Response> {
  if (limitMs === undefined) return send(stopped ?? null);
  const quiet = new AbortController();
  const timer = setTimeout(
    () => quiet.abort(new DOMException("kitshn did not answer in time.", "TimeoutError")),
    limitMs,
  );
  timer.unref();
  try {
    const response = await send(AbortSignal.any([quiet.signal, ...(stopped ? [stopped] : [])]));
    if (response.body === null) {
      clearTimeout(timer);
      return response;
    }
    timer.refresh();
    const heard = new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        timer.refresh();
        controller.enqueue(bytes);
      },
      flush: () => clearTimeout(timer),
    });
    return new Response(response.body.pipeThrough(heard), response);
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

/**
 * A client of the kitshn at `server`. `headers` gives the credentials of each call. `defaults` go with every call, so
 * the `--intent` and `--passkey` of a command reach each op that it calls; a call's own options win.
 */
export function opClient(
  server: string,
  headers: Credentials,
  fetcher: Fetch = fetch,
  defaults: Pick<CallOptions, "passkey" | "intent"> = {},
  /** Makes a login of kitshn from one that is from before combined approvals. False: there is nothing to make. */
  renew?: () => Promise<boolean>,
): OpClient {
  const call = (name: string, input: unknown, own?: CallOptions) => attempt(name, input, own);
  /** `renewed`: the second try of a call, with a new login. There is no third one. */
  async function attempt(
    name: string,
    input: unknown,
    own: CallOptions = {},
    renewed = false,
  ): Promise<OpAnswer> {
    const options = { ...defaults, ...own };
    const authHeaders = await callHeaders(
      headers,
      { passkey: options.passkey ?? false, askRead: name === "ask.read" },
      options.signal,
    );
    const oidc = isOidc(authHeaders);
    const url = new URL(opPath(name, options.passkey, oidc), server);
    const auth = new Headers(authHeaders);
    const service = auth.has("cf-access-client-id") && auth.has("cf-access-client-secret");
    const personal = auth.has("Kitshn-Login");
    if (personal && (oidc || service || auth.has(ATTEST_HEADER)))
      return fail("Cannot combine a personal login with service or workflow credentials.");
    if (personal && !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name))
      return fail("Invalid identity operation name.");
    const requestId = requestIdOf(name, input, options.requestId);
    const json = JSON.stringify(input);
    // kitshn takes these twice without harm, so they keep no receipt.
    const sendsAgain = name === "release.upload" || name === "cf-app.assets_upload";
    /** A change that leaves nothing to look up after a lost reply. */
    const keepsNothing = !sendsAgain && !isRead(name) && !hasCommandReceipt(name);
    const init = {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        ...authHeaders,
        ...(personal ? { "Kitshn-Identity": "1" } : {}),
        [CLIENT_HEADER]: `cli/${CLIENT_VERSION}`,
        [REQUEST_HEADER]: requestId,
        ...(options.noAsk ? { [NO_ASK_HEADER]: "1" } : options.asks ? { [NO_ASK_HEADER]: "0" } : {}),
        ...(options.repeats ? { [REPEAT_HEADER]: "1" } : {}),
        // The WebSocket of Node takes no certificate (session.ts).
        ...(process.versions.bun ? { [LOCAL_ROUTE_HEADER]: "1" } : {}),
        ...(options.intent === undefined ? {} : { [INTENT_HEADER]: encodeURIComponent(options.intent) }),
        ...(options.body === undefined
          ? { "content-type": "application/json" }
          : { "content-type": "application/octet-stream", [INPUT_HEADER]: asciiJson(json) }),
      },
      body: options.body ?? json,
    } satisfies RequestInit;
    const { limitMs = isRead(name) ? READ_LIMIT_MS : undefined, signal: stopped } = options;
    async function send(): Promise<OpAnswer> {
      options.signal?.throwIfAborted();
      try {
        const transportFailure = (error: unknown): never => {
          if (sendsAgain && !options.signal?.aborted && error instanceof TypeError)
            throw new TransientHttpError("The upload connection failed.", { cause: error });
          throw keepsNothing && !options.signal?.aborted ? brokenCall(name, error) : error;
        };
        const response = await withLimit(limitMs, stopped, (signal) =>
          fetcher(url, { ...init, signal }),
        ).catch(transportFailure);
        const again = async () =>
          !renewed && !personal && !service && !oidc && !options.passkey && (await renew?.())
            ? attempt(name, input, { ...own, requestId }, true)
            : null;
        // Only the refusal of a login from before says so. Nothing happened, so the same call goes once more.
        if (response.status === 403 && response.headers.get("Kitshn-Identity") === "on") {
          const answer = await again();
          if (answer) return answer;
        }
        const AnswerError =
          response.status >= 500 || response.status === 429 ? TransientHttpError : HttpAnswerError;
        const type = response.headers.get("content-type") ?? "";
        if (!type.startsWith("application/json")) {
          // A page of Cloudflare says nothing that its status does not say.
          const text = personal || type.startsWith("text/html") ? "" : await response.text().catch(() => "");
          throw new AnswerError(
            `${name}: kitshn answered HTTP ${response.status} with no op result. ${text.slice(0, 200)}`,
            { status: response.status },
          );
        }
        const raw: unknown = await response.json().catch((error: unknown) => {
          if (
            (name === "ask.read" || sendsAgain || keepsNothing) &&
            response.ok &&
            !(error instanceof SyntaxError)
          )
            transportFailure(error);
          return null;
        });
        checkPlan(response, raw);
        if (isRecord(raw) && "identityRequest" in raw) {
          if (
            raw["identityRequest"] !== true ||
            response.status !== 202 ||
            raw["ok"] !== false ||
            typeof raw["askId"] !== "string" ||
            !REQUEST_ID.test(raw["askId"]) ||
            "error" in raw ||
            "data" in raw
          )
            return fail("Cannot continue this identity request. Check the request before acting again.");
          if (raw["startsItself"] === true)
            return { ok: false, askId: raw["askId"], identityRequest: true, startsItself: true };
          const asked = {
            ok: false,
            askId: raw["askId"],
            identityRequest: true,
            ...(raw["withoutInput"] === true ? { withoutInput: true as const } : {}),
          } as const;
          if (((service || oidc) && !("handle" in raw)) || personal || !renew) return asked;
          // The new login finds the same request.
          return (
            (await again()) ??
            fail(
              `Somebody has to answer this, and your login is from before combined approvals were turned on. Run kitshn login, then the same command again. The request stays open: ${askLink(server, raw["askId"])}?request=1`,
            )
          );
        }
        const answer = toAnswer(raw);
        // Only a login of kitshn gets a link for the passkey. Nothing happened, so the same call goes once more.
        if (answer && !answer.ok && "error" in answer && answer.error.code === "passkey") {
          const renewed = await again();
          if (renewed) return renewed;
        }
        if (personal && !response.ok && (answer?.ok || (answer && "askId" in answer)))
          return fail("Inconsistent operation response. Check the target before acting again.");
        if (answer === null)
          throw new AnswerError(`${name}: the answer is not an op result (HTTP ${response.status}).`, {
            status: response.status,
          });
        return answer;
      } catch (error) {
        if (
          !hasCommandReceipt(name) ||
          options.signal?.aborted ||
          (error instanceof CliError && !(error instanceof HttpAnswerError))
        )
          throw error;
        const recovered = await recoverCommand(name, requestId, () =>
          call("command.status", { requestId }, options.signal ? { signal: options.signal } : {}),
        );
        if (typeof recovered !== "string") {
          if ("confirmedWithoutResult" in recovered) return fail(recovered.confirmedWithoutResult);
          if (personal && "askId" in recovered)
            return fail("Lost reply. Check kitshn requests before acting again.");
          return recovered;
        }
        const reason = error instanceof DailyLimitError ? error.message + " " : "";
        throw new UnconfirmedCommandError(reason + recovered, requestId, { cause: error });
      }
    }
    return send();
  }

  return { server, call } as OpClient;
}

/** Every ambient environment variable that carries or fetches a credential for a server. */
const AMBIENT_CREDENTIAL_VARS: ReadonlySet<string> = new Set([
  "KITSHN_TOKEN",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "KITSHN_ATTEST",
  "KITSHN_ATTEST_FILE",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
]);

/** Returns `env` without ambient credential variables, so a Tab with a foreign `--server` never leaks them. */
export const stripAmbientCredentials = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !AMBIENT_CREDENTIAL_VARS.has(key)));

/** The service token of `KITSHN_TOKEN=<client id>:<secret>` or of the two Access variables (K-1778). */
export function serviceToken(env: Readonly<Record<string, string | undefined>>) {
  const token = env["KITSHN_TOKEN"] ?? "";
  const colon = token.indexOf(":");
  const id = colon > 0 ? token.slice(0, colon) : env["CF_ACCESS_CLIENT_ID"];
  const secret = colon > 0 ? token.slice(colon + 1) : env["CF_ACCESS_CLIENT_SECRET"];
  return id && secret ? { "cf-access-client-id": id, "cf-access-client-secret": secret } : null;
}

/** Whether this environment can ask GitHub Actions for an OIDC token. */
export const hasOidc = (env: Readonly<Record<string, string | undefined>>) =>
  Boolean(env["ACTIONS_ID_TOKEN_REQUEST_URL"] && env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]);

/**
 * The credentials of the CLI: a service token, else the GitHub Actions OIDC token of the repo (the `github` verifier),
 * else the `kitshn login` of a person in `login`. The OIDC token lasts about 5 minutes, so a long deploy asks for a
 * new one every 4. An attestation (`attest`, read again for each call) goes with the service token of its machine: Access
 * lets the machine in, and kitshn acts as the attested subject alone.
 */
export function credentials(
  server: string,
  env: Readonly<Record<string, string | undefined>>,
  fetcher: Fetch = fetch,
  login: LoginStore | null = null,
  attest = attestOf(env),
): Credentials {
  const token = serviceToken(env);
  if (token !== null) return async () => (attest === null ? token : { ...token, [ATTEST_HEADER]: attest() });
  if (attest !== null) return fail("KITSHN_ATTEST needs the service token of its machine in KITSHN_TOKEN.");
  const url = env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  const requestToken = env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  if (!url || !requestToken) {
    if (login !== null)
      return async (call) => {
        const tokens = await loginTokens(login, new URL(server).origin);
        return personalHeaders(tokens, call?.passkey);
      };
    return fail(
      "set KITSHN_TOKEN=<client id>:<secret> to a token, or run in GitHub Actions with `permissions: id-token: write`.",
    );
  }
  let cached: { readonly value: string; readonly until: number } | null = null;
  return async () => {
    if (cached === null || cached.until <= Date.now()) {
      const request = new URL(url);
      request.searchParams.set("audience", new URL(server).origin);
      const response = await fetcher(request, { headers: { authorization: `bearer ${requestToken}` } });
      const body: unknown = await response.json().catch(() => null);
      const value = isRecord(body) ? body["value"] : undefined;
      if (typeof value !== "string") return fail(`GitHub gave no OIDC token (HTTP ${response.status}).`);
      cached = { value, until: Date.now() + 4 * 60_000 };
    }
    return { authorization: `Bearer ${cached.value}` };
  };
}

export function personalHeaders(tokens: LoginTokens, passkey?: boolean) {
  // The passkey route has its own Access app: without its token, Access sends the call to a login page.
  const token = passkey ? liveToken(tokens.passkey) : tokens.kitshn;
  if (token === null)
    throw new SignedOutError(
      "this call needs a fresh passkey sign-in. Sign in with your passkey, then run the command again:\n  kitshn login --passkey",
    );
  return { [ACCESS_TOKEN_HEADER]: token };
}
