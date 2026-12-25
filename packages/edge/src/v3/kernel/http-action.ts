// The `http` Actions of a card (`kind: "http"`): the Worker calls an outside HTTPS URL itself, so the Action needs no
// machine and fits any card. Headers and body may hold `{secret:KEY}` and `{value:KEY}` of the card, which kitshn reads
// at each run as the Member who runs it (the caller, or `grantedBy` for a scheduled or webhook run) and never logs:
// every error text loses the values of those keys and of the query first. kitshn follows no redirect and reads at most 64 KB of the answer.
import type { Holds } from "./passes.ts";
import {
  addressText,
  cardTarget,
  expandSecretVariants,
  fillKeyRefs,
  httpActionKeyRefs,
  keyRefsOf,
  outsideUrlProblem,
  scrubSecrets,
  secretReadOp,
  valueReadOp,
  type CardId,
  type KeyRef,
  type MemberId,
  type Requirement,
} from "@kitshn/core";
import {
  HTTP_ACTION_BODY_MAX_BYTES,
  HTTP_ACTION_TIMEOUT_MS,
  jsonPathSegments,
  readJsonPath,
  statusPasses,
  type HttpAction,
} from "../../../../kitshn/src/v3/recipe.ts";

/** The hosts and the DNS zones of kitshn itself, which no `http` Action calls. */
export interface ReservedTargets {
  readonly hosts: readonly string[];
  readonly zones: readonly string[];
}

/** What a run of an `http` Action needs from the Durable Object. */
export interface HttpActionRuntime {
  /** One key of a card as `memberId` reads it (`secrets.read` or `values.read`). Throws when it cannot. */
  readonly readKey: (memberId: MemberId, cardId: CardId, ref: KeyRef, preview: boolean) => Promise<string>;
  readonly reserved: () => ReservedTargets;
  /** Whether a used request of combined approvals still holds. */
  readonly holds?: () => Promise<Holds>;
  /** The `fetch` of the Worker; tests pass their own. */
  readonly fetch?: typeof fetch;
}

/** The answer of one call: whether it passed, its status, and a text with no secret in it. */
export interface HttpCheck {
  readonly ok: boolean;
  readonly status: number | null;
  /** 401 or 403 that did not pass: the key is wrong or ended. */
  readonly authError: boolean;
  readonly message: string;
}

/** The op that reads one key of the card, at `control`. */
export const keyReadOp = (ref: KeyRef) =>
  ref.kind === "secret" ? secretReadOp(ref.key) : valueReadOp(ref.key);

/** What a Member needs on the card to send its keys: the read of each `{secret:KEY}` and `{value:KEY}`. */
export const httpActionGrants = (cardId: CardId, action: HttpAction): Requirement[] =>
  httpActionKeyRefs(action).map((ref) => ({ ...cardTarget(cardId), level: "control", op: keyReadOp(ref) }));

/** Why kitshn does not call the URL of the Action now, or null: the public URL rules and kitshn's own hosts. */
export function httpActionUrlProblem(url: string, reserved: ReservedTargets): string | null {
  if (keyRefsOf(url).length > 0) return "The url holds a {secret:KEY} or {value:KEY}.";
  if (!URL.canParse(url) || url.includes("#")) return "The url is no URL without a fragment.";
  const parsed = new URL(url);
  const problem = outsideUrlProblem(parsed, reserved.hosts, reserved.zones);
  return problem === null ? null : `kitshn does not call ${parsed.origin}: ${problem}`;
}

/** What can be a key in the address of a call, as written and as decoded. A request hides it too (`addressText`). */
const valuesInQuery = (url: URL): readonly string[] => [
  ...url.search
    .slice(1)
    .split("&")
    .map((part) => part.slice(part.indexOf("=") + 1)),
  ...url.searchParams.values(),
];

/** The first `max` bytes of a body, and whether there was more. It stops reading at the cap. */
async function readCapped(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) return null;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
    await body.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

const expectedText = (expect: HttpAction["expectStatus"]) =>
  expect === undefined ? "200 to 299" : typeof expect === "number" ? String(expect) : expect.join(", ");

/**
 * One run of an `http` Action as `memberId`, who the caller checked already (the rule, or `grantedBy` again). The URL
 * passes its checks again first, since kitshn's own hosts may have moved since the Actions were defined.
 */
export async function runHttpCheck(
  runtime: HttpActionRuntime,
  memberId: MemberId,
  cardId: CardId,
  action: HttpAction,
  preview = false,
  canDispatch: () => boolean = () => true,
): Promise<HttpCheck> {
  const fail = (message: string, status: number | null = null, authError = false): HttpCheck => ({
    ok: false,
    status,
    authError,
    message,
  });
  const urlProblem = httpActionUrlProblem(action.url, runtime.reserved());
  if (urlProblem !== null) return fail(urlProblem);
  const parsed = new URL(action.url);
  const values = new Map<string, string>();
  for (const ref of httpActionKeyRefs(action)) {
    try {
      values.set(`${ref.kind}:${ref.key}`, await runtime.readKey(memberId, cardId, ref, preview));
    } catch {
      return fail("kitshn could not read a key of the card.");
    }
  }
  // A plain value needs `values.read` too, and `actions.schedules` shows the error at `view`, so it goes as well.
  const secrets = [...values.values(), ...valuesInQuery(parsed)];
  const fill = (template: string) =>
    fillKeyRefs(template, (ref) => values.get(`${ref.kind}:${ref.key}`) ?? "");
  const headers = new Headers();
  for (const [name, template] of Object.entries(action.headers ?? {})) {
    const value = fill(template);
    // A key with a line break would split the header, so it never goes out.
    if (/\p{Cc}/u.test(value)) return fail(`The header ${name} holds a control character after its keys.`);
    headers.set(name, value);
  }
  if (!canDispatch()) return fail("The Action or its authority changed before dispatch.");
  const method = action.method ?? "GET";
  const timeoutMs = action.timeoutMs ?? HTTP_ACTION_TIMEOUT_MS;
  let response: Response;
  try {
    response = await (runtime.fetch ?? fetch)(parsed.href, {
      method,
      headers,
      ...(method === "POST" && action.body !== undefined ? { body: fill(action.body) } : {}),
      // Never follow a redirect: the next host would get the keys.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
      return fail(`No answer within ${timeoutMs / 1000} s.`);
    // Every key value of the run and of the address, in each form that an error may print it (K-1834).
    return fail(
      scrubSecrets(
        `The call failed: ${error instanceof Error ? error.message : String(error)}`.replaceAll(
          parsed.href,
          addressText(parsed.href).text,
        ),
        expandSecretVariants(secrets),
      ),
    );
  }
  const { status } = response;
  if (!statusPasses(action.expectStatus, status)) {
    await response.body?.cancel().catch(() => {});
    const redirect = status >= 300 && status <= 399 ? " (kitshn follows no redirect)" : "";
    return fail(
      `HTTP ${status}${redirect}, expected ${expectedText(action.expectStatus)}.`,
      status,
      status === 401 || status === 403,
    );
  }
  const expectJson = action.expectJsonPath;
  if (expectJson === undefined) {
    await response.body?.cancel().catch(() => {});
    return { ok: true, status, authError: false, message: `HTTP ${status}.` };
  }
  const segments = jsonPathSegments(expectJson.path);
  if ("problem" in segments) return fail(segments.problem, status);
  const bytes =
    response.body === null ? new Uint8Array() : await readCapped(response.body, HTTP_ACTION_BODY_MAX_BYTES);
  if (bytes === null) return fail(`HTTP ${status}, but the answer is larger than 64 KB.`, status);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail(`HTTP ${status}, but the answer is no JSON.`, status);
  }
  // Never the value that the answer holds: it may be a secret of its own.
  return readJsonPath(json, segments) === expectJson.equals
    ? { ok: true, status, authError: false, message: `HTTP ${status}, ${expectJson.path} matches.` }
    : fail(`HTTP ${status}, but ${expectJson.path} is not ${JSON.stringify(expectJson.equals)}.`, status);
}
