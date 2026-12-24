// What kitshn answers for a Site on this machine (`SITE_CALLS_PATH`, machine-site.ts of the edge): its hooks, op buttons,
// notifications and their queue, the secret of an inbound webhook, and the events of new rows and files. This machine
// proves itself with its own service token and hands on the login of the visitor, which kitshn checks itself.
import { stepCookie } from "@kitshn/edge/content-login";
import type { SiteSubmission, SubmissionReply } from "@kitshn/edge/site-submissions";
import {
  HOP_HEADER,
  SITE_ANSWER_HEADER,
  SITE_CALL_HEADER,
  SITE_CALLS_PATH,
  TURNSTILE_HEADER,
  type SiteCall,
} from "@kitshn/core/active-site";
import { REQUEST_HEADER, type CardId } from "@kitshn/core/client";
import type { MachineIdentity } from "./connect.ts";

export interface SiteCalls {
  /** The answer of kitshn to a visitor, or a 503 that says that nothing happened. Never throws. */
  answer(cardId: CardId, request: Request): Promise<Response>;
  /** Throws when kitshn cannot say it, so a webhook is never refused for a wrong secret then. */
  secretMatches(cardId: CardId, name: string, token: string): Promise<boolean>;
  publish(event: SiteSubmission): Promise<SubmissionReply>;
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

export const siteAway = () =>
  Response.json(
    {
      error: {
        code: "kitshn-away",
        message:
          "The machine of this site cannot reach kitshn now. Nothing was saved. Try again in a moment.",
      },
    },
    { status: 503, headers: { "cache-control": "no-store", "retry-after": "10" } },
  );

function callOf(cardId: CardId, request: Request): string {
  const headers: Record<string, string> = {};
  for (const name of HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const cookies = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => COOKIES.includes(part.split("=")[0]!));
  if (cookies.length > 0) headers["cookie"] = cookies.join("; ");
  const call: SiteCall = { cardId, url: request.url, method: request.method, headers };
  return Buffer.from(JSON.stringify(call)).toString("base64");
}

export function siteCalls(
  identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">,
  log: (text: string) => void,
  fetcher: typeof fetch = fetch,
): SiteCalls {
  const send = (path: string, body: string | ReadableStream | null, headers: Record<string, string>) =>
    fetcher(new URL(SITE_CALLS_PATH + path, identity.server), {
      method: "POST",
      headers: {
        "CF-Access-Client-Id": identity.clientId,
        "CF-Access-Client-Secret": identity.clientSecret,
        ...headers,
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
  const ask = async (path: string, input: unknown): Promise<unknown> => {
    const response = await send(path, JSON.stringify(input), { "content-type": "application/json" });
    if (!response.ok) throw new Error(`kitshn answered HTTP ${response.status} for a Site`);
    return response.json();
  };
  return {
    async answer(cardId, request) {
      try {
        const response = await send("", request.body, { [SITE_CALL_HEADER]: callOf(cardId, request) });
        if (!response.headers.has(SITE_ANSWER_HEADER)) {
          await response.body?.cancel();
          throw new Error(`kitshn answered HTTP ${response.status}`);
        }
        const headers = new Headers();
        for (const name of [
          "content-type",
          "cache-control",
          "retry-after",
          "etag",
          "x-content-type-options",
        ]) {
          const value = response.headers.get(name);
          if (value !== null) headers.set(name, value);
        }
        // Access can add a cookie of this machine's own login. Only those of the routes go to the visitor.
        for (const cookie of response.headers.getSetCookie())
          if (cookie.startsWith("__Host-kitshn-")) headers.append("set-cookie", cookie);
        return new Response(response.body, { status: response.status, headers });
      } catch (error) {
        log(
          `a call of the site ${cardId} did not reach kitshn: ${error instanceof Error ? error.message : "?"}`,
        );
        return siteAway();
      }
    },
    async secretMatches(cardId, name, token) {
      return ((await ask("/secret", { cardId, name, token })) as { matches?: unknown }).matches === true;
    },
    async publish(event) {
      return ((await ask("/event", event)) as { reply: SubmissionReply }).reply;
    },
  };
}
