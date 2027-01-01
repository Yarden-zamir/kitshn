// Signs in to a kitshn of the test account through the provider of test-login.js, with plain requests in place of a
// browser. It sees and keeps only what any browser would: redirects, the page of Cloudflare and cookies.

/** What `addLogin` of test-account.ts made. It lives in memory, for one run. */
export interface Login {
  readonly runKey: string;
  /** The address of the provider. Nothing else ever gets the key. */
  readonly host: string;
  /** Its ID at Cloudflare. */
  readonly id: string;
}
type Cookies = Map<string, Map<string, string>>;
type Get = (url: string, init: RequestInit) => Promise<Response>;
const TEAM = ".cloudflareaccess.com";
const TOKEN = "CF_Authorization";

async function step(url: string, cookies: Cookies, get: Get, more: Record<string, string> = {}) {
  const { host, pathname } = new URL(url);
  const mine = cookies.get(host) ?? new Map<string, string>();
  const cookie = [...mine].map((pair) => pair.join("=")).join("; ");
  const answer = await get(url, { redirect: "manual", headers: { ...(cookie && { cookie }), ...more } });
  for (const line of answer.headers.getSetCookie()) {
    const [name = "", ...value] = line.split(";")[0]!.split("=");
    if (/max-age=0(;|$)/i.test(line) || value.join("=") === "") mine.delete(name.trim());
    else mine.set(name.trim(), value.join("="));
  }
  cookies.set(host, mine);
  const to = answer.headers.get("location");
  // Without the query, which holds states and codes.
  return {
    host,
    status: answer.status,
    text: await answer.text(),
    to: to === null ? null : new URL(to, url).href,
    said: `${answer.status} ${host}${pathname}`,
  };
}

/** Goes the whole way from the map over Cloudflare and the provider and back, as this person. */
async function signIn(host: string, login: Login, email: string, get: Get) {
  const cookies: Cookies = new Map();
  const way: string[] = [];
  let url = `https://${host}/`;
  for (let steps = 0; steps < 20; steps++) {
    const asks = new URL(url).host === login.host;
    const now = await step(
      url,
      cookies,
      get,
      asks ? { "x-test-key": login.runKey, "x-test-email": email } : {},
    );
    way.push(now.said);
    // Cloudflare lists the login methods of the account as links. Ours is the one with its ID.
    const links = [...now.text.matchAll(/(?:href|action)="([^"]+)"/g)].map(([, to]) =>
      to!.replaceAll("&amp;", "&"),
    );
    const ours =
      now.host.endsWith(TEAM) && now.to === null ? links.find((to) => to.includes(login.id)) : undefined;
    const next = now.to ?? (ours === undefined ? null : new URL(ours, url).href);
    if (next === null) {
      const title = /<title>([^<]*)/.exec(now.text)?.[1]?.trim() ?? "";
      const seen = links.map((to) => to.split("?")[0]).join(" ");
      return { cookies, way, end: `"${title}"${seen && `, with links to ${seen.slice(0, 600)}`}` };
    }
    url = next;
  }
  return { cookies, way, end: "no end after 20 steps" };
}

const withToken = (host: string, token: string): Cookies => new Map([[host, new Map([[TOKEN, token]])]]);
/** The same token with one more day, and the seal of before. */
export function longer(token: string): string {
  const [head, claims, seal] = token.split(".");
  const read = JSON.parse(Buffer.from(claims ?? "", "base64url").toString()) as { exp: number };
  return [
    head,
    Buffer.from(JSON.stringify({ ...read, exp: read.exp + 86_400 })).toString("base64url"),
    seal,
  ].join(".");
}

/** Throws unless the owner gets the map, a stranger of the same provider does not, and nobody can change a token. */
export async function provesLogin(
  host: string,
  login: Login,
  people: { readonly owner: string; readonly stranger: string },
  say: (line: string) => void = console.log,
  get: Get = fetch,
): Promise<void> {
  const map = (cookies: Cookies) =>
    step(`https://${host}/api/state`, cookies, get, { "kitshn-identity": "1" });
  const refused = async (cookies: Cookies, who: string) => {
    const { status, to } = await map(cookies);
    // An error is no refusal.
    if (
      status !== 401 &&
      status !== 403 &&
      !(status === 302 && to !== null && new URL(to).host.endsWith(TEAM))
    )
      throw new Error(`${who} should be refused, and got ${status}.`);
  };

  const owner = await signIn(host, login, people.owner, get);
  const token = owner.cookies.get(host)?.get(TOKEN);
  const told = (each: typeof owner) => `\n  ${each.way.join("\n  ")}\n  The last page: ${each.end}`;
  if (token === undefined) throw new Error(`The owner did not get in.${told(owner)}`);
  const seen = await map(withToken(host, token));
  let rooms: unknown;
  try {
    ({ rooms } = JSON.parse(seen.text) as { rooms?: unknown });
  } catch {
    // No map. The status says what came.
  }
  if (seen.status !== 200 || !Array.isArray(rooms) || rooms.length === 0)
    throw new Error(`The owner got in, but not the map: ${seen.status}.${told(owner)}`);
  say(`ok: the owner signs in through Cloudflare and gets the map, with ${rooms.length} Rooms.`);

  const stranger = await signIn(host, login, people.stranger, get);
  // Without that step nobody knows whether Cloudflare refused the person or the provider.
  if (!stranger.way.some((each) => each.endsWith(`${TEAM}/cdn-cgi/access/callback`)))
    throw new Error(`The stranger never came back from the provider.${told(stranger)}`);
  if (stranger.cookies.get(host)?.has(TOKEN)) throw new Error(`The stranger got in.${told(stranger)}`);
  await refused(stranger.cookies, "The stranger");
  say("ok: a stranger of the same provider is refused.");

  await refused(withToken(host, longer(token)), "A changed token");
  // The same request with the token as it was, so the change alone was the reason.
  if ((await map(withToken(host, token))).status !== 200)
    throw new Error("The owner lost the map in between.");
  say("ok: a token with a later end is refused, and the one of Cloudflare still works.");
}
