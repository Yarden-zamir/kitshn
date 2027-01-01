// Signs in to a kitshn of the test account as a person does, in a browser: open the map, choose the provider of
// test-login.js, register a passkey, arrive at the map. The passkey is a virtual one of Chromium. The checks of the token
// that comes of it are plain requests.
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

const ROBOTS = /just a moment|(you are|not a) (human|robot)/i;
const textOf = (page: Page) =>
  page
    .locator("body")
    .innerText({ timeout: 2_000 })
    .catch(() => "");
const short = (text: string) => text.replaceAll(/\s+/g, " ").trim().slice(0, 500);
/** What the page shows, for a person who was not there. Addresses lose their query, which holds states and codes. */
async function shows(page: Page): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), "kitshn-login-page-"));
  const title = await page.title().catch(() => "");
  const text = await textOf(page);
  const links = await page
    .locator("a, form")
    .evaluateAll((all) => all.map((each) => each.getAttribute("href") ?? each.getAttribute("action") ?? ""))
    .catch((): string[] => []);
  const to = links.filter((each) => each && !each.startsWith("data:")).map((each) => each.split(/[?#]/)[0]);
  writeFileSync(join(folder, "page.txt"), [title, text, ...to].join("\n"));
  await page.screenshot({ path: join(folder, "page.png"), fullPage: true }).catch(() => {});
  const robots =
    page.frames().some((each) => each.url().startsWith("https://challenges.cloudflare.com/")) ||
    ROBOTS.test(title + text);
  return [
    ...(robots ? ["It looks like a check for robots. Nobody should work around that."] : []),
    `The page "${title}" says: ${short(text)}`,
    ...(page.context().pages().length > 1 ? ["Another tab is open too."] : []),
    `Its text and a picture are in ${folder}`,
  ].join("\n");
}

/** What a person presses on the way to a passkey. Cloudflare's guide names some of these, and nobody has seen all pages. */
const REGISTERS = [
  /^set up mfa/i,
  /^register biometrics/i,
  /^add .*(touch id|hello|biometrics|passkey|mfa)/i,
  /biometrics|passkey/i,
];
const GOES_ON = [/^(continue|next|verify|authenticate|use |save|done|finish|submit|confirm)/i];

/** One person in a browser of their own. */
async function visitor(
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
  const open = () => page.goto(`https://${host}/`);
  /** The form of our provider, which alone gets the key. */
  const signsIn = async () => {
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Key").fill(login.runKey);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((url) => url.host !== login.host);
  };
  const atMap = (url = new URL(page.url())) => url.host === host && !url.pathname.startsWith("/cdn-cgi/");

  return {
    fails,
    token: async () => (await context.cookies(`https://${host}/`)).find(({ name }) => name === TOKEN)?.value,
    /** Over Cloudflare to our provider and back, and what Cloudflare says to that. */
    async comesBack(): Promise<"map" | "passkey" | "refused"> {
      try {
        await open();
        await page.getByText(LOGIN_NAME).first().click();
        await page.waitForURL((url) => url.host === login.host);
        await signsIn();
      } catch (error) {
        // Only the first line: the rest repeats what Playwright tried.
        throw await fails(`${email} did not get to the provider and back: ${String(error).split("\n")[0]}`);
      }
      for (const end = Date.now() + waitMs; Date.now() < end; await page.waitForTimeout(250)) {
        if (atMap()) return "map";
        if (page.url().includes(`${TEAM}/cdn-cgi/access/2fa`)) return "passkey";
        const said =
          /^40[13] /.test(way.at(-1) ?? "") ||
          /forbidden|(not|n't) have (access|permission)/i.test(await textOf(page));
        if (said && way.some((each) => each.endsWith(`${TEAM}/cdn-cgi/access/callback`))) return "refused";
      }
      throw await fails(`Nobody knows what Cloudflare says to ${email}.`);
    },
    /** Whether another tab of the same browser gets the map now. */
    async getsMap(): Promise<boolean> {
      const tab = await context.newPage();
      await tab.goto(`https://${host}/api/state`);
      const got = atMap(new URL(tab.url()));
      await tab.close();
      return got;
    },
    /** Presses what a person would press, until the map is there. It tells each page, because nobody has seen them all. */
    async registersPasskey(say: (line: string) => void): Promise<void> {
      const tools = await context.newCDPSession(page);
      await tools.send("WebAuthn.enable");
      await tools.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      });
      let [registered, again] = [false, false];
      tools.on("WebAuthn.credentialAdded", () => {
        registered = true;
        say("  Cloudflare registered the virtual passkey, or at least asked for it.");
      });
      const pressed = new Set<string>();
      await open();
      let since = Date.now();
      for (; Date.now() - since < waitMs; await page.waitForTimeout(250)) {
        if (atMap()) return;
        try {
          if (new URL(page.url()).host === login.host) {
            await signsIn();
            since = Date.now();
            continue;
          }
          const text = short(await textOf(page));
          // Its button can read "Verify" too. Nobody presses that here.
          if (ROBOTS.test(text)) break;
          // Never a second passkey.
          for (const name of [LOGIN_NAME, ...(registered ? [] : REGISTERS), ...GOES_ON]) {
            const button = page
              .getByRole("button", { name })
              .or(page.getByRole("link", { name }))
              .filter({ visible: true })
              .first();
            if ((await button.count()) === 0 || !(await button.isEnabled())) continue;
            const label = short(await button.innerText());
            const key = `${way.length} ${text} ${label}`;
            if (pressed.has(key)) continue;
            pressed.add(key);
            say(`  page: ${text.slice(0, 300)}\n  pressed: ${label}`);
            await button.click({ timeout: 5_000 });
            since = Date.now();
            break;
          }
        } catch {
          // The page changed under the hand. The next look finds the new one.
        }
        // The guide of Cloudflare ends at a list of devices. Then a person opens the map again.
        if (registered && !again && Date.now() - since > Math.min(waitMs / 2, 8_000)) {
          again = true;
          await open();
          since = Date.now();
        }
      }
      throw await fails(
        `${email} did not get to the map, ${registered ? "in spite of" : "because there is no"} passkey.`,
      );
    },
  };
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

  const owner = await visitor(browser, host, login, people.owner, waitMs);
  const first = await owner.comesBack();
  if (first !== "passkey")
    throw await owner.fails(`Cloudflare should ask the owner for a passkey, and says: ${first}.`);
  if (await owner.getsMap()) throw await owner.fails("The owner gets the map without a passkey.");
  await refused("The owner without a passkey", await owner.token());
  say("ok: Cloudflare takes the login of the owner, and gives no map without a passkey.");

  await owner.registersPasskey(say);
  const token = await owner.token();
  if (token === undefined) throw await owner.fails("The owner is at the map, without a token.");
  const seen = await map(token);
  let rooms: unknown;
  try {
    ({ rooms } = JSON.parse(seen.text) as { rooms?: unknown });
  } catch {
    // No map. The status says what came.
  }
  if (seen.status !== 200 || !Array.isArray(rooms) || rooms.length === 0)
    throw await owner.fails(`The owner got in, but not the map: ${seen.status}.`);
  say(`ok: the owner registers a virtual passkey and gets the map, with ${rooms.length} Rooms.`);

  const stranger = await visitor(browser, host, login, people.stranger, waitMs);
  const answer = await stranger.comesBack();
  if (answer === "passkey")
    throw await stranger.fails("A FINDING: the stranger is not refused, and gets the page for a passkey.");
  if (answer === "map" || (await stranger.token()) !== undefined)
    throw await stranger.fails("The stranger got in.");
  await refused("The stranger");
  say("ok: Cloudflare refuses a stranger of the same provider, before any page for a passkey.");

  await refused("A changed token", longer(token));
  // The same request with the token as it was, so the change alone was the reason.
  if ((await map(token)).status !== 200) throw new Error("The owner lost the map in between.");
  say("ok: a token with a later end is refused, and the one of Cloudflare still works.");
}
