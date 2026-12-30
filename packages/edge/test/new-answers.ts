// Reads and answers a new request in one call, for the many tests that were written when `ask.answer` did it. A page of
// kitshn opens a login first, and then sends its yes with the nonce of the row.
import { CLIENT_HEADER, CLIENT_VERSION, type RequestView } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { accessToken } from "./access.ts";

const PAGE = /^\/api\/asks\/([^/]+)$/;
const ANSWER = /^\/op\/(passkey\/)?ask\.answer$/;
interface Answered {
  readonly askId?: string;
  readonly answer?: string;
  readonly duration?: string;
  readonly wires?: unknown;
  readonly _passive?: unknown;
  /** "Approve once". */
  readonly without?: "shares";
}

/** null: this call is not about a new request, or not from somebody who can open one. */
export async function answersNew(
  request: Request,
  who: { readonly email: string } | { readonly common_name: string } | null,
  stub: DurableObjectStub,
  forward: (request: Request) => Promise<Response>,
): Promise<Response | null> {
  const { pathname, origin } = new URL(request.url);
  const page = request.method === "GET" ? PAGE.exec(pathname)?.[1] : undefined;
  if (who === null || (page === undefined && !ANSWER.test(pathname))) return null;
  const answered: Answered = page ? { askId: page } : await request.clone().json<Answered>();
  if (answered._passive) return null;
  const { askId = "", answer = "" } = answered;
  const isNew = await runInDurableObject(
    stub,
    (_, { storage: { sql } }) =>
      sql.exec("SELECT 1 FROM sqlite_master WHERE name='request_parents'").toArray().length > 0 &&
      sql.exec("SELECT 1 FROM request_parents WHERE id=?", askId).toArray().length > 0,
  );
  if (!isNew || (page === undefined && answer !== "approve" && answer !== "deny")) return null;
  // A new request is a yes or a no. Without this, a test could believe that it chose more.
  if (answer === "approve" && ((answered.duration ?? "once") !== "once" || answered.wires !== undefined))
    throw new Error("A new request takes no duration and no Wires with its answer.");
  const token = await accessToken("admin-aud", who);
  const post = async <T>(path: string, body: object, login: Record<string, string> = {}) => {
    const headers = {
      ...Object.fromEntries(request.headers),
      "content-type": "application/json",
      "cf-access-jwt-assertion": token,
      ...login,
    };
    const sent = { method: "POST", body: JSON.stringify(body), headers };
    return (await forward(new Request(`${origin}/api/identity/${path}`, sent))).json<T>();
  };
  const { handle } = await post<{ handle: string }>("capabilities", { version: 1 });
  const login = { "Kitshn-Login": handle, [CLIENT_HEADER]: `cli/${CLIENT_VERSION}` };
  const { requests = [] } = await post<{ requests?: RequestView[] }>("inbox", { opened: askId }, login);
  const seen = requests.find(({ id }) => id === askId);
  if (page !== undefined) return seen ? Response.json(seen) : null;
  const refused = (message: string) =>
    Response.json({ ok: false, error: { code: "refused", message } }, { status: 403 });
  const row = seen?.rows.find(({ actions }) => actions.some((action) => action === answer));
  if (!row) return refused("This request asks somebody else.");
  const response = {
    requestId: askId,
    rowId: row.id,
    nonce: row.nonce,
    action: answer,
    without: answered.without,
  };
  const said = await post<{ accepted?: true; error?: { reason: string } }>("respond", { response }, login);
  return said.accepted ? Response.json({ ok: true, data: {} }) : refused(said.error?.reason ?? "");
}
