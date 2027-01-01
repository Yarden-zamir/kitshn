// Signs in to a kitshn of the test account as a person does, in a browser: open the map, choose the provider of
// test-login.js, register a passkey, arrive at the map. The passkey is a virtual one of Chromium. The checks of the token
// that comes of it are plain requests.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Locator, Page } from "playwright";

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
/**
 * Runs in the page. `html`: its main part with a few harmless attributes, so no value of a field, no script and no query.
 * `press`: each visible thing that somebody can press, also one that only its cursor gives away.
 */
const LOOKS = `(() => {
  const main = document.querySelector("main, #root, #app") ?? document.body;
  const copy = main.cloneNode(true);
  copy.querySelectorAll("script, style, svg, img, noscript, iframe").forEach((each) => each.remove());
  for (const each of [copy, ...copy.querySelectorAll("*")])
    for (const { name, value } of [...each.attributes])
      if (name === "href" || name === "action") each.setAttribute(name, value.startsWith("data:") ? "" : value.split(/[?#]/)[0]);
      else if (!/^(class|id|role|type|name|for|tabindex|disabled|aria-.*|data-testid)$/.test(name)) each.removeAttribute(name);
  copy.querySelectorAll("textarea").forEach((each) => (each.textContent = ""));
  const hand = (each) => getComputedStyle(each).cursor === "pointer";
  const press = [...document.querySelectorAll("body *")]
    .filter((each) => each.checkVisibility() && each.getClientRects().length > 0)
    .filter((each) => each.matches("a, button, input, select, textarea, label, summary, [role], [tabindex]") || (hand(each) && !hand(each.parentElement)))
    .map((each) => each.tagName.toLowerCase() + " role=" + (each.getAttribute("role") ?? "-") + " \\"" + (each.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, 80) + "\\"" + (each.disabled ? " disabled" : ""));
  return { html: copy.outerHTML, press: [...new Set(press)].slice(0, 40) };
})()`;
/** What the page shows, for a person who was not there. Addresses lose their query, which holds states and codes. */
async function shows(page: Page): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), "kitshn-login-page-"));
  const title = await page.title().catch(() => "");
  const text = await textOf(page);
  const { html, press } = await page
    .evaluate<{ html: string; press: string[] }>(LOOKS)
    .catch((error: unknown) => ({ html: "", press: [`nobody could look: ${String(error).split("\n")[0]}`] }));
  writeFileSync(join(folder, "page.txt"), [title, text].join("\n"));
  writeFileSync(join(folder, "page.html"), html);
  await page.screenshot({ path: join(folder, "page.png"), fullPage: true }).catch(() => {});
  const robots =
    page.frames().some((each) => each.url().startsWith("https://challenges.cloudflare.com/")) ||
    ROBOTS.test(title + text);
  return [
    ...(robots ? ["It looks like a check for robots. Nobody should work around that."] : []),
    `The page "${title}" says: ${short(text)}`,
    ...(page.context().pages().length > 1 ? ["Another tab is open too."] : []),
    "Somebody can press:",
    ...press.map((each) => `  ${each}`),
    `Its text, its HTML and a picture are in ${folder}`,
  ].join("\n");
}

/** Cloudflare did not show the new kitshn for long enough. That says nothing about kitshn. */
export class Unstable extends Error {
  constructor(what: string) {
    super(`THE ADDRESS WAS NEVER STABLE, which is no fault of kitshn: ${what}`);
  }
}
/** What Cloudflare itself answers, with 404, at a place that does not know a new address yet. */
const NOT_YET = /error code: 1042|there is nothing here yet/i;
/** A new Worker does not reach every place of Cloudflare at once, and the others answer 404. It says how often. */
async function past404<T>(ask: () => Promise<T>, statusOf: (answer: T) => number | undefined, forMs: number) {
  for (let [times, end] = [0, Date.now() + forMs]; ; times++) {
    const answer = await ask();
    if (statusOf(answer) !== 404 || Date.now() > end) return { answer, times };
    await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, forMs / 4)));
  }
}

interface Answer {
  readonly status: number;
  readonly to: string | null;
  readonly text: string;
  readonly server: string | null;
  /** How many answers before this one were 404. */
  readonly times: number;
}
/** The names of the claims of a token and its times, never a value that says who or opens something. */
export function claimsOf(token: string | undefined): string {
  if (token === undefined) return "without a token";
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<
      string,
      unknown
    >;
    const times = ["iat", "nbf", "exp"].flatMap((name) => {
      const at = claims[name];
      return typeof at === "number" ? [`${name} ${new Date(at * 1000).toISOString()}`] : [];
    });
    return `with a token that has ${Object.keys(claims).join(", ")} (${times.join(", ")})`;
  } catch {
    return "with a token that nobody can read";
  }
}
const describes = ({ status, to, text, server, times }: Answer, token: string | undefined) =>
  [
    `${status}, asked ${claimsOf(token)}`,
    `  404 before that: ${times} times`,
    `  points to: ${to === null ? "nothing" : to.split(/[?#]/)[0]}`,
    `  server: ${server ?? "none"}`,
    `  body: ${short(text).slice(0, 200)}`,
  ].join("\n");
const atLogin = ({ status, to }: Answer) => status === 302 && to !== null && new URL(to).host.endsWith(TEAM);
/** kitshn answers /api/state in JSON, also a refusal. Access never does. */
const fromKitshn = ({ text }: Answer) => text.trimStart().startsWith("{");

/** What a person presses on the way to a first passkey, as Cloudflare's pages were on 1 January 2027. */
const REGISTERS = [/^set up mfa$/i, /^biometrics$/i, /^register biometrics$/i];
/** What they press once it is there. */
const GOES_ON = [/^save$/i, /^verify with biometrics$/i];
/** The front page of the App Launcher, for somebody without a login. */
const LOGS_IN = /^log ?in$/i;
/** The pages for somebody who has a passkey already. */
const ASKS_FOR_PASSKEY = /verify with biometrics|select an mfa method/i;
/** What the install guide promises on a new map. */
const ON_A_NEW_MAP = ["Private", "Cloudflare edge"];

/** One person in a browser of their own. */
async function visitor(
  browser: Pick<Browser, "newContext">,
  host: string,
  login: Login,
  email: string,
  waitMs: number,
  say: (line: string) => void,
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
  /** What went wrong on the page of kitshn itself. */
  const wrong = new Set<string>();
  const notes = (each: string) => {
    if (new URL(page.url()).host === host && wrong.size < 20)
      wrong.add(each.replaceAll(/\?\S*/g, "").slice(0, 300));
  };
  page.on("console", (each) => each.type() === "error" && notes(`console: ${short(each.text())}`));
  page.on("pageerror", (each) => notes(`error: ${each.message}`));
  page.on("requestfailed", (each) => notes(`${each.method()} ${new URL(each.url()).pathname} failed`));
  page.on("response", (each) => {
    if (each.status() >= 400)
      notes(`${each.request().method()} ${new URL(each.url()).pathname} ${each.status()}`);
  });
  const fails = async (why: string) =>
    new Error([why, ...way.map((each) => `  ${each}`), await shows(page)].join("\n"));
  const open = () =>
    past404(
      () => page.goto(`https://${host}/`),
      (answer) => answer?.status(),
      2 * waitMs,
    );
  let [lost, lostSince] = [0, 0];
  /** Whether the browser stood at our address where Cloudflare had no kitshn yet. Then it opened the map again. */
  const wasLost = async () => {
    if (new URL(page.url()).host !== host || !way.at(-1)?.startsWith(`404 ${host}/`)) return false;
    if (lost++ === 0) lostSince = Date.now();
    if (Date.now() - lostSince > 6 * waitMs)
      throw new Unstable(`the browser of ${email} met a 404 of Cloudflare there ${lost} times.`);
    say(
      `  Cloudflare has no kitshn at ${way.at(-1)!.slice(4)} yet. The browser opens the map again, time ${lost}.`,
    );
    await page.waitForTimeout(Math.min(2_000, waitMs / 4));
    await open();
    return true;
  };
  /** The form of our provider, which alone gets the key. */
  const signsIn = async () => {
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Key").fill(login.runKey);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL((url) => url.host !== login.host);
  };
  const atMap = (url = new URL(page.url())) => url.host === host && !url.pathname.startsWith("/cdn-cgi/");

  /** A new passkey came into this browser, and a page asked for one that exists. */
  let [registered, asked] = [false, false];
  /** From now on the browser can keep passkeys, as a computer with a fingerprint reader does. It has none yet. */
  const hasPasskeys = async (say: (line: string) => void) => {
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
    tools.on("WebAuthn.credentialAdded", () => {
      registered = true;
      say("  Cloudflare asked the browser for a new passkey, and got it.");
    });
    // It only listens. A question that waits in an input field is none.
    await context.exposeFunction("kitshnTestAsked", () => void (asked = true));
    await context.addInitScript(`{
      const get = navigator.credentials?.get.bind(navigator.credentials);
      if (get) navigator.credentials.get = (options) => {
        if (options?.publicKey && options.mediation !== "conditional") void kitshnTestAsked();
        return get(options);
      };
    }`);
  };
  /** Presses what a person would press, until `done`. It tells each page, because Cloudflare can change them. */
  const walks = async (say: (line: string) => void, start: () => Promise<unknown>, done: () => boolean) => {
    const pressed = new Set<string>();
    let again = false;
    await start();
    let since = Date.now();
    for (; Date.now() - since < waitMs; await page.waitForTimeout(250)) {
      if (await wasLost()) {
        since = Date.now();
        continue;
      }
      if (done()) return true;
      try {
        if (new URL(page.url()).host === login.host) {
          await signsIn();
          since = Date.now();
          continue;
        }
        const text = short(await textOf(page));
        // Its button can read "Verify" too. Nobody presses that here.
        if (ROBOTS.test(text)) return false;
        // Without that passkey, every button here leads in a circle.
        if (!registered && ASKS_FOR_PASSKEY.test(text)) {
          asked = true;
          return done();
        }
        // Never one passkey more than needed.
        for (const name of [LOGIN_NAME, LOGS_IN, ...(registered ? [] : REGISTERS), ...GOES_ON]) {
          const shown = (found: Locator) => found.filter({ visible: true }).first();
          const button = shown(page.getByRole("button", { name }).or(page.getByRole("link", { name })));
          // "Biometrics" is only text in a box that reacts.
          const thing = (await button.count()) > 0 ? button : shown(page.getByText(name));
          if ((await thing.count()) === 0 || !(await thing.isEnabled())) continue;
          const label = short(await thing.innerText());
          const key = `${way.length} ${text} ${label}`;
          if (pressed.has(key)) continue;
          pressed.add(key);
          say(`  page: ${text.slice(0, 300)}\n  pressed: ${label}`);
          await thing.click({ timeout: 5_000 });
          since = Date.now();
          break;
        }
      } catch {
        // The page changed under the hand. The next look finds the new one.
      }
      // Some ways end at a list of devices or forget where they led. Then a person opens the address again, once.
      if (!again && Date.now() - since > Math.min(waitMs / 2, 8_000)) {
        again = true;
        await start();
        since = Date.now();
      }
    }
    return done();
  };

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
      for (let end = Date.now() + waitMs; Date.now() < end; await page.waitForTimeout(250)) {
        if (await wasLost()) {
          end = Date.now() + waitMs;
          continue;
        }
        if (atMap()) return "map";
        // After it was lost, Cloudflare can ask for the whole login again.
        if (lost > 0) {
          if (new URL(page.url()).host === login.host) await signsIn();
          const again = page.getByText(LOGIN_NAME).first();
          if (await again.isVisible()) await again.click();
        }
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
      const { answer } = await past404(
        () => tab.goto(`https://${host}/api/state`),
        (each) => each?.status(),
        2 * waitMs,
      );
      if (answer?.status() === 404) throw new Unstable("another tab met a 404 there.");
      const got = atMap(new URL(tab.url())) && answer?.ok() === true;
      await tab.close();
      return got;
    },
    /** The team domain of Cloudflare, where the App Launcher is. */
    team: () => way.map((each) => each.split(/[ /]/)[1]!).find((each) => each.endsWith(TEAM)),
    /** Registers the first passkey and goes on to the map. */
    async registersPasskey(say: (line: string) => void): Promise<void> {
      await hasPasskeys(say);
      if (await walks(say, open, atMap)) return;
      throw await fails(
        asked && !registered
          ? `Cloudflare still knows a passkey of ${email} from an earlier run, and the clean-up did not remove it.`
          : `${email} did not get to the map, ${registered ? "in spite of" : "because there is no"} passkey.`,
      );
    },
    /** Waits for what the install guide promises, and keeps a picture of it. */
    async seesMap(say: (line: string) => void): Promise<void> {
      const all = ON_A_NEW_MAP.map((each) => page.getByText(each, { exact: true }).filter({ visible: true }));
      let there = false;
      for (let end = Date.now() + waitMs; !there && Date.now() < end; await page.waitForTimeout(250)) {
        if (await wasLost()) end = Date.now() + waitMs;
        there = (await Promise.all(all.map((each) => each.count()))).every((count) => count > 0);
      }
      for (const each of wrong) say(`  page of kitshn: ${each}`);
      if (!there) {
        const blank = short(await textOf(page)) === "";
        throw await fails(
          `A FAULT of kitshn: the owner is at the map, and ${blank ? "it stays blank" : `it does not show ${ON_A_NEW_MAP.join(" and ")}`}.`,
        );
      }
      const picture = join(mkdtempSync(join(tmpdir(), "kitshn-map-")), "map.png");
      await page.screenshot({ path: picture });
      say(`ok: the map shows ${ON_A_NEW_MAP.join(" and ")}. A picture: ${picture}`);
    },
    /** Whether the page runs with the approvals of 3.0. Only then its requests may say so, and a new kitshn starts without. */
    combined: async () => (await page.locator('meta[name="kitshn-identity"][content="1"]').count()) > 0,
    reload: open,
    /** In a browser without the first passkey: whether Cloudflare asks for it before it takes another one. */
    async addsAnother(team: string, say: (line: string) => void): Promise<void> {
      await hasPasskeys(say);
      const start = () => page.goto(`https://${team}/AddMfaDevice`);
      if (!(await walks(say, start, () => registered || asked)))
        throw await fails("Nobody knows whether Cloudflare asks for the first passkey before a second one.");
      // Its answer can come a moment later, and it must still be no.
      await page.waitForTimeout(Math.min(waitMs, 3_000));
      say(`  page: ${short(await textOf(page))}`);
      if (registered) {
        // The browser made one. Only Cloudflare decides whether it counts.
        const takes = await page
          .getByText(/mfa setup complete/i)
          .first()
          .waitFor()
          .then(() => true)
          .catch(() => false);
        const opens = await walks(say, open, atMap);
        throw await fails(
          takes || opens
            ? `A FINDING: a browser without the first passkey registers another one, and that ${opens ? "opens the map" : "does not open the map"}.`
            : "This browser made a second passkey, and Cloudflare did not say that it took it.",
        );
      }
      say("ok: Cloudflare asks for the first passkey before it lets the owner add another one.");
    },
    /** The list of the passkeys, in the same browser. It only looks, so nothing here fails the run. */
    async looksAtDevices(team: string, say: (line: string) => void): Promise<void> {
      try {
        await page.goto(`https://${team}/`);
        for (const name of [/^account$/i, /^account$/i, /^mfa devices$/i]) {
          await page.waitForTimeout(Math.min(waitMs / 10, 2_000));
          if (ASKS_FOR_PASSKEY.test(await textOf(page))) break;
          // The menu of "Account" has an entry with the same name, which comes last.
          const all = page.getByText(name).filter({ visible: true });
          if ((await all.count()) > 0) await all.last().click({ timeout: 5_000 });
        }
        await page.waitForTimeout(Math.min(waitMs / 10, 2_000));
        const text = await textOf(page);
        say(
          `  The list of devices ${ASKS_FOR_PASSKEY.test(text) ? "asks for the first passkey" : "does not ask for the first passkey, or this is another page"}: ${short(text)}`,
        );
      } catch (error) {
        say(`  not checked: the list of devices, because ${String(error).split("\n")[0]}`);
      }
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
  let combined = false;
  const map = async (token?: string): Promise<Answer> => {
    const cookie = token === undefined ? {} : { cookie: `${TOKEN}=${token}` };
    const headers = { ...(combined && { "kitshn-identity": "1" }), ...cookie };
    const { answer, times } = await past404(
      () => get(`https://${host}/api/state`, { redirect: "manual", headers }),
      (each) => each.status,
      6 * waitMs,
    );
    if (times > 0) say(`  /api/state answered 404 ${times} times before ${answer.status}.`);
    const text = await answer.text();
    if (answer.status === 404 && NOT_YET.test(text))
      throw new Unstable(
        `/api/state answered 404 ${times + 1} times, at last with "${short(text).slice(0, 100)}".`,
      );
    return {
      status: answer.status,
      to: answer.headers.get("location"),
      server: answer.headers.get("server"),
      text,
      times,
    };
  };
  const refused = async (who: string, token?: string) => {
    const answer = await map(token);
    // An error is no refusal, and a 404 is nothing at all.
    if (!atLogin(answer) && answer.status !== 401 && answer.status !== 403)
      throw new Error(`${who} should be refused, and got ${describes(answer, token)}`);
    say(`  ${who}: refused by ${fromKitshn(answer) ? "kitshn" : "Cloudflare"} with ${answer.status}.`);
  };

  const owner = await visitor(browser, host, login, people.owner, waitMs, say);
  const first = await owner.comesBack();
  if (first !== "passkey")
    throw await owner.fails(`Cloudflare should ask the owner for a passkey, and says: ${first}.`);
  if (await owner.getsMap()) throw await owner.fails("The owner gets the map without a passkey.");
  const early = await owner.token();
  if (early !== undefined) {
    say(`  Before the passkey, the browser came ${claimsOf(early)}.`);
    const answer = await map(early);
    if (answer.status === 200 || fromKitshn(answer))
      throw new Error(
        `A FINDING: Cloudflare lets a login through before the passkey: ${describes(answer, early)}`,
      );
  }
  await refused("The owner without a passkey", early);
  say("ok: Cloudflare takes the login of the owner, and gives no map without a passkey.");

  await owner.registersPasskey(say);
  await owner.seesMap(say);
  const token = await owner.token();
  if (token === undefined) throw await owner.fails("The owner is at the map, without a token.");
  /** As the page does it: when kitshn changed over meanwhile, it says so, and a reload brings the new form. */
  const ownMap = async () => {
    combined = await owner.combined();
    const answer = await map(token);
    if (answer.status !== 403 || !/reload the page/i.test(answer.text)) return answer;
    say("  kitshn asks for a reload, as its page does.");
    await owner.reload();
    combined = await owner.combined();
    return map(token);
  };
  const seen = await ownMap();
  let rooms: unknown;
  try {
    ({ rooms } = JSON.parse(seen.text) as { rooms?: unknown });
  } catch {
    // No map. The status says what came.
  }
  if (seen.status !== 200 || !Array.isArray(rooms) || rooms.length === 0)
    throw await owner.fails(`The owner got in, but not the map: ${describes(seen, token)}`);
  say(`ok: the owner registers a virtual passkey and gets the map, with ${rooms.length} Rooms.`);

  const team = owner.team();
  if (team === undefined) throw await owner.fails("Nobody knows the address of the App Launcher.");
  const second = await visitor(browser, host, login, people.owner, waitMs, say);
  // The rest still runs, and then the run fails for this.
  const failed = await second.addsAnother(team, say).then(
    () => null,
    (error: unknown) => error,
  );
  if (failed !== null) say("  The second browser of the owner FAILED. The reason comes at the end.");
  await second.looksAtDevices(team, say);

  const stranger = await visitor(browser, host, login, people.stranger, waitMs, say);
  const answer = await stranger.comesBack();
  if (answer === "passkey")
    throw await stranger.fails("A FINDING: the stranger is not refused, and gets the page for a passkey.");
  if (answer === "map" || (await stranger.token()) !== undefined)
    throw await stranger.fails("The stranger got in.");
  await refused("The stranger");
  say("ok: Cloudflare refuses a stranger of the same provider, before any page for a passkey.");

  await refused("A changed token", longer(token));
  // The same request with the token as it was, so the change alone was the reason.
  const still = await ownMap();
  if (still.status !== 200) throw new Error(`The owner lost the map in between: ${describes(still, token)}`);
  say("ok: a token with a later end is refused, and the one of Cloudflare still works.");
  if (failed !== null) throw failed;
}
