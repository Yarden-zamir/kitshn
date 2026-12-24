// What kitshn does for a Site on a machine (`/connect/site`). Its hooks, op buttons, notifications and their queue run
// here, on the same routes and the same `SiteDO` as those of a Site at Cloudflare, so no key of a hook goes to a machine.
// The daemon passes on the request of a visitor with its own service token. That token proves the machine and never the
// visitor: kitshn checks the login of the request itself, for the host of a Site that this machine runs.
import { SITE_ANSWER_HEADER, SITE_CALL_HEADER } from "@kitshn/core/active-site";
import { Option, Schema } from "effect";
import type { ActiveSiteAnswer } from "./kernel/content.ts";
import type { Verify } from "./kernel/router.ts";
import { contentTokens, type ContentAudiences, type ContentLogin } from "./plugins/cf-access.ts";
import { readLimited } from "./shared/read-limited.ts";
import type { ActiveSiteVisit } from "./shared/site-router.ts";
import type { SiteSubmission, SubmissionReply } from "./site/submissions.ts";

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const decodeCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      cardId: Id,
      url: Schema.String.check(Schema.isPattern(/^https?:\/\/[^/?#@]+\/_kitshn\//)),
      method: Schema.Literals(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
      headers: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);
const decodeSecret = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ cardId: Id, name: Id, token: Schema.String })),
);
/** The kernel decodes what the event says of its row or file. */
const decodeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Id,
      time: Schema.Int,
      siteId: Id,
      cause: Schema.NullOr(Schema.Struct({ deliveryId: Id, depth: Schema.Int })),
      collection: Schema.optionalKey(Id),
      rowId: Schema.optionalKey(Id),
      upload: Schema.optionalKey(Schema.JsonObject),
    }),
  ),
);

type Auth = { readonly audiences: ContentAudiences; readonly signedOutAt: number };

export interface MachineSiteDeps {
  readonly verify: Verify;
  readonly kernel: {
    machineSiteAuth(clientId: string, cardId: string, hostname: string): Promise<Auth | null>;
    machineSite(clientId: string, cardId: string, login: ContentLogin | null): Promise<unknown>;
    machineSiteSecret(clientId: string, cardId: string, name: string, token: string): Promise<boolean | null>;
    machineSubmission(clientId: string, event: SiteSubmission): Promise<SubmissionReply | null>;
  };
  readonly login: (tokens: readonly string[], auth: Auth) => Promise<ContentLogin | null>;
  /** The routes of an Active Site with what kitshn has for them. */
  readonly answer: (request: Request, site: ActiveSiteVisit, login: ContentLogin | null) => Promise<Response>;
}

const text = (message: string, status: number) =>
  new Response(message, { status, headers: { "cache-control": "no-store" } });
const NOT_YOURS = "No Site of this machine.";
const MAX_JSON = 16 * 1024;

/** `rest`: nothing for the call of a visitor, `secret` for a webhook, `event` for a new row or file. */
export async function serveMachineSite(
  request: Request,
  rest: string,
  { verify, kernel, login, answer }: MachineSiteDeps,
): Promise<Response> {
  if (request.method !== "POST") return text("Use POST.", 405);
  const identity = await verify(request);
  if (identity === null) return text("Sign in with the machine's service token.", 401);
  if (identity.verifier !== "token") return text("Only a machine's service token calls for a Site.", 403);
  const clientId = identity.externalId;
  if (rest === "") {
    const call = Option.getOrNull(decodeCall(headerText(request.headers.get(SITE_CALL_HEADER))));
    if (call === null) return text("No call of a visitor.", 400);
    const { cardId, url, method, headers } = call;
    const visitor = new Request(url, {
      method,
      headers,
      ...(["GET", "HEAD"].includes(method) ? {} : { body: request.body }),
    });
    const auth = await kernel.machineSiteAuth(clientId, cardId, new URL(url).hostname);
    if (auth === null) return text(NOT_YOURS, 403);
    const viewer = await login(contentTokens(visitor), auth);
    const site = (await kernel.machineSite(clientId, cardId, viewer)) as ActiveSiteAnswer;
    if (site.kind !== "site") return text(NOT_YOURS, 403);
    const answered = await answer(visitor, site, viewer);
    const marked = new Response(answered.body, answered);
    marked.headers.set(SITE_ANSWER_HEADER, "1");
    return marked;
  }
  const bytes = await readLimited(request.body, MAX_JSON);
  const json = new TextDecoder().decode(bytes ?? undefined);
  if (rest === "secret") {
    const asked = Option.getOrNull(decodeSecret(json));
    if (asked === null) return text("No webhook.", 400);
    const matches = await kernel.machineSiteSecret(clientId, asked.cardId, asked.name, asked.token);
    return matches === null ? text(NOT_YOURS, 403) : Response.json({ matches });
  }
  if (rest === "event") {
    const event = Option.getOrNull(decodeEvent(json));
    if (event === null) return text("No event of a Site.", 400);
    const reply = await kernel.machineSubmission(clientId, event as unknown as SiteSubmission);
    return reply === null ? text(NOT_YOURS, 403) : Response.json({ reply });
  }
  return text("Not found.", 404);
}

/** Base64 of UTF-8, because a header takes no other letters. */
const headerText = (value: string | null): string => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value ?? ""), (char) => char.charCodeAt(0)));
  } catch {
    return "";
  }
};
