// Signs in to a kitshn of the test account as a person does: a browser opens the map, chooses the provider of
// test-login.js, registers a passkey (a virtual one of Chromium) and arrives at the map.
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
const TEAM = ".cloudflareaccess.com";

/** The Playwright of pnpm-lock.yaml, which a test compares. It needs no other package. */
export const PLAYWRIGHT = {
  version: "1.66.1",
  integrity:
    "sha512-lP5efAl+gYWinAxY57w9Nmrx84KG5xTxwNkMp+wygEFVXHLLjSIoVqRqW0DgJlLcTdr4qOKjyiyMb3tLHxJBAg==",
};
/** Playwright from npm by its checksum, without a script of a package, and its Chromium if this computer lacks it. */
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
  const entry = pathToFileURL(join(folder, "package/index.mjs")).href;
  const { chromium } = (await import(entry)) as typeof import("playwright");
  return chromium.launch({ env: { ...env, HOME: home } });
}

/** Cloudflare did not show for long enough what is new in the account. That says nothing about kitshn. */
export class Unstable extends Error {
  constructor(what: string) {
    super(`CLOUDFLARE WAS NOT READY, which is no fault of kitshn: ${what}`);
  }
}
/** What Cloudflare itself answers, with 404, at a place that does not know a new address yet. */
const NOT_YET = /error code: 1042|there is nothing here yet/i;
/** The App Launcher is on, and for a while Cloudflare still says this. The run looks first whether it is on. */
const NO_LAUNCHER = /enable the access app launcher/i;
const short = (text: string, most = 300) => text.replaceAll(/\s+/g, " ").trim().slice(0, most);

/** Where somebody stands, by the address and by Cloudflare's pages of 1 January 2027. */
type Place = "the map" | "no passkey yet" | "a new passkey" | "asks for the passkey" | "refused";
const PAGES: readonly (readonly [Place, RegExp])[] = [
  // With status 200, and with every login method on it again.
  ["refused", /account does not have access/i],
  ["no passkey yet", /no authentication methods set up/i],
  ["a new passkey", /mfa setup complete/i],
  ["asks for the passkey", /verify with biometrics|select an mfa method/i],
];
/** What a person presses on the way, in this order. "Biometrics" is only text in a box that reacts. */
const PRESSES = [/kitshn test login/, /^login$/i, /^set up mfa$/i, /^biometrics$/i, /^register biometrics$/i];
/** For one person in one run. Whoever needs more goes in circles, and each one is a login at Cloudflare. */
const MOST_LOGINS = 12;
const WITH_PASSKEY = [/kitshn test login/, /^save$/i, /^verify with biometrics$/i];
/** Nobody presses anything there. */
const ROBOTS = /just a moment|(you are|not a) (human|robot)/i;
/** Runs in the page: each visible thing that somebody can press, also one that only its cursor gives away. */
const PRESSABLE = `[...new Set([...document.querySelectorAll("body *")]
  .filter((each) => each.checkVisibility() && (each.matches("a, button, input, label, [role], [tabindex]") ||
    (getComputedStyle(each).cursor === "pointer" && getComputedStyle(each.parentElement).cursor !== "pointer")))
  .map((each) => each.tagName.toLowerCase() + " " + JSON.stringify((each.innerText ?? "").slice(0, 80))))].slice(0, 40)`;

/** One person in a browser of their own, which has no passkey yet. */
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
  /** Chromium keeps a virtual passkey for one window only. A person has theirs in each. */
  let passkey:
    | {
        readonly credentialId: string;
        readonly isResidentCredential: boolean;
        readonly privateKey: string;
        readonly signCount: number;
      }
    | undefined;
  const keepsPasskeys = async (window: Page) => {
    const tools = await context.newCDPSession(window);
    await tools.send("WebAuthn.enable");
    const options = { hasResidentKey: true, hasUserVerification: true, isUserVerified: true };
    const { authenticatorId } = await tools.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", ...options },
    });
    if (passkey) await tools.send("WebAuthn.addCredential", { authenticatorId, credential: passkey });
    for (const event of ["WebAuthn.credentialAdded", "WebAuthn.credentialAsserted"] as const)
      tools.on(event, ({ credential }) => void (passkey = credential));
  };
  await keepsPasskeys(page);
  // The small window in which Cloudflare asks for the passkey before a change. It closes itself.
  context.on("page", async (window) => {
    try {
      await keepsPasskeys(window);
      await window.getByRole("button", { name: /^verify with biometrics$/i }).click();
      await window.waitForEvent("close");
    } catch (error) {
      if (!window.isClosed())
        say(
          `  The window for the passkey stays open: ${short(await window.innerText("body").catch(() => String(error)))}`,
        );
    }
  });
  /** Each page on the way and everything that failed there, without queries, which hold states and codes. */
  const way: string[] = [];
  let status = 0;
  page.on("response", (answer) => {
    const own = answer.request().isNavigationRequest() && answer.frame() === page.mainFrame();
    if (own) status = answer.status();
    if (own || answer.status() >= 400) way.push(`${answer.status()} ${answer.url().split(/[?#]/)[0]}`);
  });
  page.on(
    "console",
    (each) => each.type() === "error" && way.push(short(each.text()).replaceAll(/\?\S*/g, "")),
  );
  page.on("pageerror", (each) => way.push(each.message));
  const textOf = () => page.innerText("body", { timeout: 2_000 }).catch(() => "");
  const has = new Set<Place>();
  let logins = 0;
  /**
   * Chromium breaks off what it loads when the network of the computer changes, and a person loads the page again. Only
   * for this error. A page that breaks off after a press has none here: `goes` opens its address again by itself.
   */
  const opens = async (load: () => Promise<unknown>) => {
    for (let tries = 1; ; tries++)
      try {
        await load();
        return;
      } catch (error) {
        if (tries > 3 || !/net::ERR_NETWORK_CHANGED\b/.test(String(error))) throw error;
        say(`  The network of this computer changed, so the browser opens the page again: ${tries}`);
        await page.waitForTimeout(1_000);
      }
  };

  /** Everything about the page, for a person who was not there. */
  const fails = async (why: string) => {
    const folder = mkdtempSync(join(tmpdir(), "kitshn-login-page-"));
    const text = await textOf();
    writeFileSync(join(folder, "page.txt"), text);
    await page.screenshot({ path: join(folder, "page.png"), fullPage: true }).catch(() => {});
    const press = await page.evaluate<string[]>(PRESSABLE).catch(() => []);
    const robots = ROBOTS.test(text)
      ? ["It looks like a check for robots. Nobody should work around that."]
      : [];
    const says = `The page says: ${short(text, 500)}`;
    const end = `Its text and a picture are in ${folder}`;
    return new Error(
      [`${email}: ${why}`, ...way.slice(-20), ...robots, says, "Somebody can press:", ...press, end].join(
        "\n  ",
      ),
    );
  };
  const place = (text: string): Place | undefined => {
    const url = new URL(page.url());
    if (url.host === host && !url.pathname.startsWith("/cdn-cgi/")) return "the map";
    if (status === 401 || status === 403) return "refused";
    return PAGES.find(([, words]) => words.test(text))?.[0];
  };
  /**
   * Opens an address and presses what a person would press, until one of these places. It always ends: after six times
   * `waitMs` whatever happens, and as much again while Cloudflare is not ready. It presses the same thing on the same page at most twice.
   */
  const goes = async (to: string, ...until: Place[]): Promise<Place> => {
    const pressed = new Map<string, number>();
    let [lost, again, since] = [0, false, Date.now()];
    const [began, most] = [Date.now(), 6 * waitMs];
    let [waited, what] = [0, "kitshn"];
    const notReady = async () =>
      new Unstable(
        (await fails(`met no ${what} at Cloudflare ${lost} times, after ${logins} logins.`)).message,
      );
    await opens(() => page.goto(to));
    for (
      ;
      Date.now() - since < waitMs && Date.now() < began + most + waited;
      await page.waitForTimeout(250)
    ) {
      const text = await textOf();
      const launcher = NO_LAUNCHER.test(text);
      if (launcher || (new URL(page.url()).host === host && status === 404)) {
        const now = Date.now();
        what = launcher ? "App Launcher" : "kitshn";
        lost++;
        if (waited > most) throw await notReady();
        say(`  Cloudflare has no ${what} here yet, so the browser opens the map again: ${lost}`);
        await page.waitForTimeout(Math.min(launcher ? 8_000 : 2_000, waitMs / 4));
        await opens(() => page.goto(to));
        since = Date.now();
        waited += since - now;
        pressed.clear();
        continue;
      }
      const at = place(text);
      if (at !== undefined) has.add(at);
      if (at !== undefined && until.includes(at)) return at;
      if (ROBOTS.test(text)) break;
      try {
        if (new URL(page.url()).host === login.host) {
          if (logins >= MOST_LOGINS) break;
          logins++;
          await page.getByLabel("Email").fill(email);
          await page.getByLabel("Key").fill(login.runKey);
          await page.getByRole("button", { name: "Sign in" }).click();
          await page.waitForURL((url) => url.host !== login.host);
          since = Date.now();
        }
        for (const name of has.has("a new passkey") ? WITH_PASSKEY : PRESSES) {
          const seen = (found: Locator) => found.filter({ visible: true }).first();
          const button = seen(page.getByRole("button", { name }).or(page.getByRole("link", { name })));
          const thing = (await button.count()) > 0 ? button : seen(page.getByText(name));
          const key = `${text} ${String(name)}`;
          const times = pressed.get(key) ?? 0;
          if (times > 1 || (await thing.count()) === 0 || !(await thing.isEnabled())) continue;
          // Another page came in between. The next look reads that one first.
          if ((await textOf()) !== text) break;
          pressed.set(key, times + 1);
          say(`  page: ${short(text)}\n  pressed: ${short(await thing.innerText())}`);
          await thing.click({ timeout: 5_000 });
          since = Date.now();
          break;
        }
      } catch {
        // The page changed under the hand. The next look finds the new one.
      }
      // After "Save", and where a login forgets the way, a person opens the address again, once.
      if (!again && Date.now() - since > Math.min(waitMs / 2, 8_000)) {
        again = true;
        await opens(() => page.goto(to));
        since = Date.now();
      }
    }
    if (lost > 2) throw await notReady();
    throw await fails(`did not get to "${until.join('" or "')}", after ${logins} logins.`);
  };
  const token = async () =>
    (await context.cookies(`https://${host}/`)).find(({ name }) => name === "CF_Authorization")?.value;
  return { page, way, opens, goes, fails, token };
}

/** The same token with one more day, and the seal of before. */
export function longer(token: string): string {
  const [head, claims = "", seal] = token.split(".");
  const read = JSON.parse(Buffer.from(claims, "base64url").toString()) as { exp: number };
  const more = Buffer.from(JSON.stringify({ ...read, exp: read.exp + 86_400 })).toString("base64url");
  return [head, more, seal].join(".");
}

/** Throws unless only the owner gets the map, only with their passkey, and only with the token of Cloudflare. */
export async function provesLogin(
  host: string,
  login: Login,
  people: { readonly owner: string; readonly stranger: string },
  browser: Pick<Browser, "newContext">,
  say: (line: string) => void = console.log,
  get: (url: string, init: RequestInit) => Promise<Response> = fetch,
  waitMs = 30_000,
): Promise<void> {
  const map = `https://${host}/`;
  /** What a plain request for the map gets: the login of Cloudflare, or something of kitshn itself. */
  const asks = async (who: string, token: string | undefined, wanted: "Cloudflare" | "kitshn") => {
    const headers = { ...(token !== undefined && { cookie: `CF_Authorization=${token}` }) };
    for (
      const end = Date.now() + 6 * waitMs;
      ;
      await new Promise((resolve) => setTimeout(resolve, waitMs / 15))
    ) {
      const answer = await get(`${map}api/state`, { redirect: "manual", headers });
      const [text, to] = [await answer.text(), answer.headers.get("location") ?? ""];
      if (answer.status === 404 && NOT_YET.test(text)) {
        if (Date.now() > end) throw new Unstable("/api/state stayed a 404 of Cloudflare.");
        continue;
      }
      const atLogin = answer.status === 302 && new URL(to, map).host.endsWith(TEAM);
      // kitshn answers in JSON, also when it refuses. Access never does.
      if (wanted === "Cloudflare" ? atLogin : text.startsWith("{")) return;
      const got = `${answer.status} ${to.split(/[?#]/)[0]} ${short(text, 200)}`;
      const finding = text.startsWith("{") ? "A FINDING: Cloudflare lets this through. " : "";
      throw new Error(`${finding}${who} should get an answer of ${wanted}, and got: ${got}`);
    }
  };
  const person = (email: string) => visitor(browser, host, login, email, waitMs, say);

  const owner = await person(people.owner);
  for (const _ of ["the first", "the next"]) {
    const at = await owner.goes(map, "no passkey yet", "asks for the passkey", "the map", "refused");
    if (at === "asks for the passkey")
      throw await owner.fails("has a passkey of an earlier run, which the clean-up left.");
    if (at !== "no passkey yet") throw await owner.fails(`should need a passkey first, and got: ${at}.`);
  }
  await asks("The owner without a passkey", await owner.token(), "Cloudflare");
  say("ok: Cloudflare takes the login of the owner, and gives no map without a passkey.");

  await owner.goes(map, "the map");
  // What the install guide promises on a new map.
  for (const name of ["Private", "Cloudflare edge"])
    await owner.page
      .getByText(name, { exact: true })
      // Beside each name stands a hidden tooltip with the same text.
      .filter({ visible: true })
      .first()
      .waitFor()
      .catch(async () => {
        throw await owner.fails(`A FAULT of kitshn: the map does not show "${name}".`);
      });
  const picture = join(mkdtempSync(join(tmpdir(), "kitshn-map-")), "map.png");
  await owner.page.screenshot({ path: picture });
  say(`ok: the owner registers a passkey, and the map shows what the guide promises. A picture: ${picture}`);

  const token = (await owner.token()) ?? "";
  await asks("The owner", token, "kitshn");
  await asks("A token with a later end", longer(token), "Cloudflare");
  say("ok: Cloudflare refuses a token with a later end, and takes its own.");

  const stranger = await person(people.stranger);
  const at = await stranger.goes(map, "refused", "no passkey yet", "the map");
  if (at !== "refused") throw await stranger.fails(`A FINDING: a stranger is not refused, and got: ${at}.`);
  await asks("The stranger", await stranger.token(), "Cloudflare");
  say("ok: Cloudflare refuses a stranger of the same provider, before any page for a passkey.");

  const second = await person(people.owner);
  const team = owner.way.map((each) => each.split(/[ /]+/)[2]).find((each) => each?.endsWith(TEAM));
  const then = await second.goes(`https://${team}/AddMfaDevice`, "asks for the passkey", "a new passkey");
  if (then === "a new passkey")
    throw await second.fails("A FINDING: a browser without the first passkey registers another one.");
  say("ok: Cloudflare asks for the first passkey before the owner can add another one.");
}

export type Owner = Awaited<ReturnType<typeof ownerOf>>;
/** The owner of a used kitshn on its page. Each step says where it stopped. */
export async function ownerOf(
  host: string,
  login: Login,
  email: string,
  browser: Pick<Browser, "newContext">,
  say: (line: string) => void = console.log,
  waitMs = 30_000,
) {
  const owner = await visitor(browser, host, login, email, waitMs, say);
  const { page, way } = owner;
  const map = () => owner.goes(`https://${host}/`, "the map");
  await map();
  const press = (name: string) => page.getByRole("button", { name, exact: true }).first().click();
  const room = "The first Room after Resume";
  const showsRoom = () => page.getByLabel(`Room ${room}`, { exact: true }).first().waitFor();
  const step = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    const start = Date.now();
    const answer = await run().catch(async (error: unknown) => {
      throw await owner.fails(`stopped at "${what}": ${String(error).split("\n")[0]}`);
    });
    say(`ok: ${what}, after ${Math.round((Date.now() - start) / 1000)} s.`);
    return answer;
  };
  return {
    /** A kitshn from a copy is closed until then. */
    resumes: () =>
      step("the owner resumes kitshn with their passkey", async () => {
        await press("Resume kitshn");
        await page.getByText(/kitshn runs again/).waitFor();
        await press("Close");
      }),
    makesRoom: () =>
      step("a Room that the owner makes is still there after a reload", async () => {
        await press("New");
        await page.getByText("New Room", { exact: true }).click();
        await page.getByLabel("Name", { exact: true }).fill(room);
        await press("Create Room");
        await showsRoom();
        await owner.opens(() => page.reload());
        await showsRoom();
      }),
    /** By itself, some minutes after Resume. The page then loads again, with this marker. */
    changesOver: () =>
      step("kitshn changes over to the new approvals", () =>
        page
          .locator('meta[name="kitshn-identity"][content="1"]')
          .waitFor({ state: "attached", timeout: 20 * waitMs }),
      ),
    opensMap: () =>
      step("the map opens after the update, with that Room", async () => {
        // The page stayed open during the update, as with a person.
        for (const each of way.filter((each) => /^[45]\d\d /.test(each))) say(`  The open page got ${each}`);
        await map();
        await showsRoom();
      }),
    /** false: kitshn says that nothing changed since the last copy, so it made none. */
    makesCopy: () =>
      step("the owner makes a copy of kitshn", async () => {
        await map();
        await press("Menu");
        await page.getByRole("menuitem", { name: "Settings" }).click();
        await press("Make a copy now");
        const says = page.getByText(/^(Made a copy|Nothing changed since the last copy)/).first();
        way.length = 0;
        return (await says.innerText()).startsWith("Made");
      }),
    /** As `kitshn deploy` on a computer does it for an app that is there. */
    deploysAgain: (cardId: string, call: object) =>
      step("an old app deploys again to its own card", async () => {
        const answer = await page.evaluate<{ data?: { cardId?: string; created?: boolean } }>(
          `fetch("/op/deploy.ensure_card", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(call))} }).then((answer) => answer.json())`,
        );
        if (answer.data?.cardId !== cardId || answer.data.created !== false)
          throw new Error(`it got ${JSON.stringify(answer).slice(0, 300)}`);
      }),
  };
}
