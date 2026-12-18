// The `/op` client of the CLI (docs/v3/architecture.md section 6.1): the same endpoint as the UI and `/mcp`, so the
// CLI has exact agent parity and no route of its own. Type-only import of the core.
import {
  INTENT_HEADER,
  REQUEST_HEADER,
  hasCommandReceipt,
  requestIdOf,
  recoverCommand,
  type OpError,
  type OpName,
  type OpOutput,
} from "@kitshn/core/client";
import { CliError, fail } from "../cli-error.ts";
import { ACCESS_TOKEN_HEADER, loginTokens, liveToken, type LoginStore } from "./login.ts";

/** The answer of one op: its output, an Ask to wait on, or an error. Bytes flow in Sessions (session.ts). */
export type OpAnswer<T = unknown> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly askId: string;
      readonly continuation?: string;
      readonly requestRecovery?: "unavailable";
    }
  | { readonly ok: false; readonly error: OpError };

export interface CallOptions {
  /** Route through the passkey Access app (K-1723). */
  readonly passkey?: boolean;
  readonly requestId?: string;
  /**
   * The raw body of an op with `body: "bytes"`, such as `files.publish`. A Blob carries its length, which R2 needs, and
   * a file Blob streams from disk. The JSON input then goes in the `x-kitshn-input` header.
   */
  readonly body?: Blob;
  readonly signal?: AbortSignal;
  /** Why the caller asks. If the call makes an Ask, the approver sees it (`INTENT_HEADER`). */
  readonly intent?: string;
}

export type Fetch = (input: URL, init: RequestInit) => Promise<Response>;

/** kitshn, or something in front of it such as Access, answered HTTP with no op result. */
export class HttpAnswerError extends CliError {}
export class TransientHttpError extends HttpAnswerError {}

/** A write reached the transport and receipt recovery could not confirm its outcome. */
export class UnconfirmedCommandError extends HttpAnswerError {}

/** The credentials of one call. `passkey`: the call goes to the passkey route, which takes another Access token. */
export type Credentials = (call?: {
  readonly passkey?: boolean;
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
      ...(typeof value["continuation"] === "string" ? { continuation: value["continuation"] } : {}),
    };
  const error = value["error"];
  if (isRecord(error) && typeof error["code"] === "string" && typeof error["message"] === "string")
    return { ok: false, error: error as unknown as OpError };
  return null;
}

// A login store can be waiting on the system keychain when an approval wait ends.
async function callHeaders(headers: Credentials, passkey: boolean, signal?: AbortSignal) {
  if (!signal) return headers({ passkey });
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([headers({ passkey }), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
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
): OpClient {
  async function call(name: string, input: unknown, own: CallOptions = {}): Promise<OpAnswer> {
    const options = { ...defaults, ...own };
    const authHeaders = await callHeaders(headers, options.passkey ?? false, options.signal);
    const oidc = isOidc(authHeaders);
    const url = new URL(opPath(name, options.passkey, oidc), server);
    const requestId = requestIdOf(name, input, options.requestId);
    const json = JSON.stringify(input);
    const init: RequestInit = {
      method: "POST",
      headers: {
        ...authHeaders,
        [REQUEST_HEADER]: requestId,
        ...(options.intent === undefined ? {} : { [INTENT_HEADER]: encodeURIComponent(options.intent) }),
        ...(options.body === undefined
          ? { "content-type": "application/json" }
          : { "content-type": "application/octet-stream", [INPUT_HEADER]: asciiJson(json) }),
      },
      body: options.body ?? json,
      signal: options.signal ?? null,
    };
    options.signal?.throwIfAborted();
    try {
      const transportFailure = (error: unknown): never => {
        if (name === "ask.read" && options.signal && !options.signal.aborted)
          throw new TransientHttpError("Could not read the Ask.", { cause: error });
        if (name === "release.upload" && !options.signal?.aborted && error instanceof TypeError)
          throw new TransientHttpError("The upload connection failed.", { cause: error });
        throw error;
      };
      const response = await fetcher(url, init).catch(transportFailure);
      const AnswerError =
        response.status >= 500 || response.status === 429 ? TransientHttpError : HttpAnswerError;
      const type = response.headers.get("content-type") ?? "";
      if (!type.startsWith("application/json")) {
        const text = await response.text().catch(() => "");
        throw new AnswerError(
          `${name}: kitshn answered HTTP ${response.status} with no op result. ${text.slice(0, 200)}`,
        );
      }
      const answer = toAnswer(
        await response.json().catch((error: unknown) => {
          if (
            (name === "ask.read" || name === "release.upload") &&
            response.ok &&
            !(error instanceof SyntaxError)
          )
            transportFailure(error);
          return null;
        }),
      );
      if (answer === null)
        throw new AnswerError(`${name}: the answer is not an op result (HTTP ${response.status}).`);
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
      if (typeof recovered !== "string") return recovered;
      throw new UnconfirmedCommandError(recovered, { cause: error });
    }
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
 * new one every 4. `KITSHN_ATTEST` goes with the service token of its machine: Access lets the machine in, and kitshn
 * acts as the attested subject alone.
 */
export function credentials(
  server: string,
  env: Readonly<Record<string, string | undefined>>,
  fetcher: Fetch = fetch,
  login: LoginStore | null = null,
): Credentials {
  const token = serviceToken(env);
  const attest = env["KITSHN_ATTEST"] ?? "";
  if (token !== null) {
    const headers = attest === "" ? token : { ...token, [ATTEST_HEADER]: attest };
    return async () => headers;
  }
  if (attest !== "") return fail("KITSHN_ATTEST needs the service token of its machine in KITSHN_TOKEN.");
  const url = env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  const requestToken = env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  if (!url || !requestToken) {
    if (login !== null)
      return async (call) => {
        const tokens = await loginTokens(login, new URL(server).origin);
        // The passkey route has its own Access app: without its token, Access sends the call to a login page.
        const token = call?.passkey
          ? (liveToken(tokens.passkey) ??
            fail(
              "this call needs a fresh passkey sign-in. Sign in with your passkey, then run the command again:\n  kitshn login --passkey",
            ))
          : tokens.kitshn;
        return { [ACCESS_TOKEN_HEADER]: token };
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
