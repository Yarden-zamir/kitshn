// What kitshn answers for a Site on this machine (`SITE_CALLS_PATH`): its hooks, op buttons, notifications and their
// queue, and whether the secret of an inbound webhook is right. This machine proves itself with its own service token and
// hands on the login of the visitor, which kitshn checks itself.
import { stepCookie } from "@kitshn/edge/content-login";
import type { SiteSubmission, SubmissionReply } from "@kitshn/edge/site-submissions";
import {
  ACTIVE_PREFIX,
  HOP_HEADER,
  INBOUND_ROUTE,
  SITE_ANSWER_HEADER,
  SITE_CALL_HEADER,
  SITE_CALLS_PATH,
  SITE_FILE_KEY,
  SITE_MOVE_PATH,
  TURNSTILE_HEADER,
  type SiteCall,
  type SiteUpload,
} from "@kitshn/core/active-site";
import { REQUEST_HEADER, type CardId } from "@kitshn/core/client";
import type { MachineIdentity } from "./connect.ts";
import { OpRefused, isTransient, type MachineOps } from "./machine-ops.ts";
import { errorText } from "./run.ts";

export interface SiteCalls {
  /** The answer of kitshn to a visitor, or one that says whether the call can have arrived. Never throws. */
  answer(cardId: CardId, request: Request): Promise<Response>;
  /** Throws when kitshn cannot say it, so a webhook is never refused for a wrong secret then. */
  secretMatches(cardId: CardId, webhook: NonNullable<SiteCall["webhook"]>): Promise<boolean>;
  /** The data of a Site that moves here with this release, or one of its files. */
  moving(cardId: CardId, revision: string, file?: Pick<SiteUpload, "id" | "r2Key">): Promise<Response>;
}

/** A hook that answers at once can take 10 seconds, and an op button waits for a machine. */
const ANSWER_TIMEOUT_MS = 60_000;

/** Of the visitor's request, kitshn gets only what its routes read. The cookies of the Site itself stay here. */
const HEADERS = [
  "origin",
  "sec-fetch-site",
  "content-type",
  "content-length",
  "cf-access-jwt-assertion",
  "cf-connecting-ip",
  "x-kitshn-requested",
  REQUEST_HEADER,
  TURNSTILE_HEADER,
  HOP_HEADER,
];
const COOKIES = ["CF_Authorization", stepCookie("passkey"), stepCookie("login"), "__Host-kitshn-recovery"];

const away = (status: number, code: string, message: string) =>
  Response.json(
    { error: { code, message } },
    { status, headers: { "cache-control": "no-store", "retry-after": "10" } },
  );
export const siteAway = () =>
  away(503, "kitshn-away", "This site cannot reach kitshn now, so nothing happened. Try again in a moment.");
/** The data came with a move, and the disk did not take it to its place yet. */
export const siteWaits = () =>
  away(
    503,
    "not-ready",
    "The data of this site is not in its place yet, so nothing happened. Try again in a moment.",
  );
/** The call went out and no answer came back. The hook or the button can have done its work. */
const unconfirmed = () =>
  away(502, "unconfirmed", "kitshn did not answer. Check whether it worked before you send it again.");
/** No connection, so kitshn never saw the call. */
const NOT_SENT = new Set(["ConnectionRefused", "FailedToOpenSocket", "ENOTFOUND", "ECONNREFUSED"]);

/** What kitshn reads of the visitor's request. */
function headersOf(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  headers["cookie"] = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => COOKIES.includes(part.split("=")[0]!))
    .join("; ");
  return headers;
}

export function siteCalls(
  identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">,
  log: (text: string) => void,
  fetcher: typeof fetch = fetch,
): SiteCalls {
  const login = {
    "CF-Access-Client-Id": identity.clientId,
    "CF-Access-Client-Secret": identity.clientSecret,
  };
  const send = (call: SiteCall, body: ReadableStream | null = null) =>
    fetcher(new URL(SITE_CALLS_PATH, identity.server), {
      method: "POST",
      headers: {
        ...login,
        [SITE_CALL_HEADER]: Buffer.from(JSON.stringify(call)).toString("base64"),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
  return {
    async answer(cardId, request) {
      try {
        const { url, method, body } = request;
        const response = await send({ cardId, url, method, headers: headersOf(request) }, body);
        // Without it Access, a daily limit or a crash answered, and none of them speaks to a visitor.
        if (!response.headers.has(SITE_ANSWER_HEADER)) {
          await response.body?.cancel();
          log(`kitshn answered HTTP ${response.status} for the site ${cardId}`);
          return response.status < 500 ? siteAway() : unconfirmed();
        }
        // Access can add a cookie of this machine's own login. Only those of the routes go to the visitor.
        const cookies = response.headers
          .getSetCookie()
          .filter((cookie) => cookie.startsWith("__Host-kitshn-"));
        const headers = new Headers(response.headers);
        for (const name of ["set-cookie", "content-encoding", "content-length", SITE_ANSWER_HEADER])
          headers.delete(name);
        for (const cookie of cookies) headers.append("set-cookie", cookie);
        return new Response(response.body, { status: response.status, headers });
      } catch (error) {
        log(`kitshn did not answer for the site ${cardId}: ${errorText(error)}`);
        return NOT_SENT.has(String((error as { code?: unknown }).code)) ? siteAway() : unconfirmed();
      }
    },
    async secretMatches(cardId, webhook) {
      const url = `https://site${ACTIVE_PREFIX}${INBOUND_ROUTE}`;
      const response = await send({ cardId, url, method: "POST", headers: {}, webhook });
      if (!response.ok) throw new Error(`kitshn answered HTTP ${response.status} for a webhook`);
      return ((await response.json()) as { matches?: unknown }).matches === true;
    },
    async moving(cardId, revision, file) {
      const url = new URL(
        `${SITE_MOVE_PATH}${cardId}/${revision}${file ? `/${file.id}` : ""}`,
        identity.server,
      );
      // Another file can have the same ID by now.
      const headers = { ...login, ...(file && { [SITE_FILE_KEY]: encodeURIComponent(file.r2Key) }) };
      const response = await fetcher(url, { headers, redirect: "manual" });
      if (response.status !== 200) throw new Error(`kitshn answered HTTP ${response.status} for a move`);
      return response;
    },
  };
}

/**
 * Sends a new row or file of a Site as an event. Only a refusal of kitshn itself ends it: an answer without a code comes
 * from Access or from the daily limit of Cloudflare, so the event waits.
 */
export async function publishSubmission(
  ops: MachineOps,
  { id, siteId, cause, upload, collection, rowId }: SiteSubmission,
): Promise<SubmissionReply> {
  const event = upload
    ? { type: "site.uploaded" as const, data: upload }
    : { type: "site.submitted" as const, data: { collection, rowId } };
  try {
    await ops("events.publish", {
      ...event,
      id,
      subject: siteId as CardId,
      ...(cause && { causationId: cause.deliveryId }),
    });
  } catch (error) {
    if (isTransient(error) || !(error instanceof OpRefused) || error.code === null) throw error;
    if (error.code === "budget") return "budget";
  }
  return "ack";
}
