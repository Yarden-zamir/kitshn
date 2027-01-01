// Signs in to a kitshn of the test account as a person does, in a browser: open the map, choose the provider of
// test-login.js, arrive at the map. The checks of the token that comes of it are plain requests.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright";

/** What `addLogin` of test-account.ts made. It lives in memory, for one run. */
export interface Login {
  readonly runKey: string;
  /** The address of the provider. Nothing else ever gets the key. */
  readonly host: string;
}
/** People choose it by this name on the page of Cloudflare. */
export const LOGIN_NAME = "kitshn test login";
type Get = (url: string, init: RequestInit) => Promise<Response>;
const TEAM = ".cloudflareaccess.com";
const TOKEN = "CF_Authorization";

/** The Playwright of pnpm-lock.yaml, which a test compares. It needs no other package. */
export const PLAYWRIGHT = {
  version: "1.66.1",
  integrity:
    "sha512-lP5efAl+gYWinAxY57w9Nmrx84KG5xTxwNkMp+wygEFVXHLLjSIoVqRqW0DgJlLcTdr4qOKjyiyMb3tLHxJBAg==",
};
/**
 * A browser without the repository: Playwright from npm by its checksum, without any script of a package, and its own
 * Chromium, which Playwright downloads only if this computer does not have it yet. Its profile is a new temporary folder.
 */
export async function getBrowser(home: string): Promise<Browser> {
  const url = `https://registry.npmjs.org/playwright-core/-/playwright-core-${PLAYWRIGHT.version}.tgz`;
  const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== PLAYWRIGHT.integrity)
    throw new Error("This is not the Playwright of the repository.");
  const folder = join(home, "playwright");
  mkdirSync(folder);
  writeFileSync(join(home, "playwright.tgz"), bytes);
  execFileSync("tar", ["-xzf", join(home, "playwright.tgz"), "-C", folder]);
  // None of these programs gets the token of the account. The browsers of other projects stay.
  const env = { PATH: process.env["PATH"] ?? "" };
  execFileSync(process.execPath, [join(folder, "package/cli.js"), "install", "--only-shell", "chromium"], {
    env: { ...env, HOME: homedir(), PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
    stdio: "inherit",
  });
  const { chromium } = (await import(
    pathToFileURL(join(folder, "package/index.mjs")).href
  )) as typeof import("playwright");
  return chromium.launch({ env: { ...env, HOME: home } });
}

/** What the page shows, for a person who was not there. Addresses lose their query, which holds states and codes. */
async function shows(page: Page): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), "kitshn-login-page-"));
  const title = await page.title().catch(() => "");
  const text = await page
    .locator("body")
    .innerText({ timeout: 2_000 })
    .catch(() => "");
  const links = await page
    .locator("a, form")
    .evaluateAll((all) => all.map((each) => each.getAttribute("href") ?? each.getAttribute("action") ?? ""))
    .catch((): string[] => []);
  const to = links.filter((each) => each && !each.startsWith("data:")).map((each) => each.split(/[?#]/)[0]);
  writeFileSync(join(folder, "page.txt"), [title, text, ...to].join("\n"));
  await page.screenshot({ path: join(folder, "page.png"), fullPage: true }).catch(() => {});
  const robots =
    page.frames().some((each) => each.url().startsWith("https://challenges.cloudflare.com/")) ||
    /just a moment|you are human/i.test(title + text);
  return [
    ...(robots ? ["It looks like a check for robots. Nobody should work around that."] : []),
    `The page "${title}" says: ${text.replaceAll(/\s+/g, " ").slice(0, 500)}`,
    `Its text and a picture are in ${folder}`,
  ].join("\n");
}

/** The whole way from the map over Cloudflare and the provider and back, as this person. */
async function signIn(
  browser: Pick<Browser, "newContext">,
  host: string,
  login: Login,
  email: string,
  waitMs: number,
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(waitMs);
  const way: string[] = [];
  page.on("response", (answer) => {
    if (!answer.request().isNavigationRequest() || answer.frame() !== page.mainFrame()) return;
    const url = new URL(answer.url());
    way.push(`${answer.status()} ${url.host}${url.pathname}`);
  });
  const fails = async (why: string) =>
    new Error([why, ...way.map((each) => `  ${each}`), await shows(page)].join("\n"));
  try {
    await page.goto(`https://${host}/`);
    await page.getByText(LOGIN_NAME).first().click();
    await page.waitForURL((url) => url.host === login.host);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Key").fill(login.runKey);
    await page.getByRole("button", { name: "Sign in" }).click();
  } catch (error) {
    // Only the first line: the rest repeats what Playwright tried.
    throw await fails(`${email} did not get to the provider: ${String(error).split("\n")[0]}`);
  }
  // Whoever is refused stays at Cloudflare.
  await page.waitForURL((url) => url.host === host && !url.pathname.startsWith("/cdn-cgi/")).catch(() => {});
  const token = (await context.cookies(`https://${host}/`)).find(({ name }) => name === TOKEN)?.value;
  return { token, way, fails };
}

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
  browser: Pick<Browser, "newContext">,
  say: (line: string) => void = console.log,
  get: Get = fetch,
  waitMs = 30_000,
): Promise<void> {
  const map = async (token?: string) => {
    const cookie = token === undefined ? {} : { cookie: `${TOKEN}=${token}` };
    const headers = { "kitshn-identity": "1", ...cookie };
    const answer = await get(`https://${host}/api/state`, { redirect: "manual", headers });
    return { status: answer.status, to: answer.headers.get("location"), text: await answer.text() };
  };
  const refused = async (who: string, token?: string) => {
    const { status, to } = await map(token);
    // An error is no refusal.
    if (
      status !== 401 &&
      status !== 403 &&
      !(status === 302 && to !== null && new URL(to).host.endsWith(TEAM))
    )
      throw new Error(`${who} should be refused, and got ${status}.`);
  };

  const owner = await signIn(browser, host, login, people.owner, waitMs);
  const { token } = owner;
  if (token === undefined) throw await owner.fails("The owner did not get in.");
  const seen = await map(token);
  let rooms: unknown;
  try {
    ({ rooms } = JSON.parse(seen.text) as { rooms?: unknown });
  } catch {
    // No map. The status says what came.
  }
  if (seen.status !== 200 || !Array.isArray(rooms) || rooms.length === 0)
    throw await owner.fails(`The owner got in, but not the map: ${seen.status}.`);
  say(`ok: the owner signs in through Cloudflare and gets the map, with ${rooms.length} Rooms.`);

  const stranger = await signIn(browser, host, login, people.stranger, waitMs);
  // Without that step nobody knows whether Cloudflare refused the person or the provider.
  if (!stranger.way.some((each) => each.endsWith(`${TEAM}/cdn-cgi/access/callback`)))
    throw await stranger.fails("The stranger never came back from the provider.");
  if (stranger.token !== undefined) throw await stranger.fails("The stranger got in.");
  await refused("The stranger");
  say("ok: a stranger of the same provider is refused.");

  await refused("A changed token", longer(token));
  // The same request with the token as it was, so the change alone was the reason.
  if ((await map(token)).status !== 200) throw new Error("The owner lost the map in between.");
  say("ok: a token with a later end is refused, and the one of Cloudflare still works.");
}
