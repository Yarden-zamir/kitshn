// After the production build, run pnpm --filter @kitshn/ui exec node scripts/tabs.ts [--out <dir>].
// Open tabs against two builds: which ones reload themselves, which ones ask, and what a hidden tab requests.
// The second build is the first one with other entry names. A Playwright page is always visible, so the script
// overrides `document.visibilityState`; the clock is Playwright's too. With --out it saves a PNG of each prompt.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type BrowserContextOptions, type Page, type WebSocketRoute, chromium } from "playwright";
import { askBody, stateBody } from "../src/lib/kernel-fixture.ts";
import { IDLE_MS, LOGIN_COOLDOWN_MS, RULES_IDLE_MS, SETTLE_MS } from "../src/lib/reload.ts";

const { values: args } = parseArgs({ options: { out: { type: "string" } } });
if (args.out) mkdirSync(args.out, { recursive: true });

const origin = "https://home.example";
const dist = (file: string) => readFileSync(resolve(import.meta.dirname, "../dist", file));
const { entries } = JSON.parse(dist("ui.json").toString()) as { entries: string[] };
assert.equal(entries.length, 2, "The build names the map and the Approval page");
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml" } as const;

type Build = "a" | "b";
/** `/assets/index-1234.js` of build b is `/assets/b-index-1234.js`, everywhere the build names it. */
const nameIn = (build: Build, entry: string) =>
  entry.replace("/assets/", build === "a" ? "/assets/" : "/assets/b-");
const rename = (build: Build, text: string) =>
  entries.reduce((all, entry) => {
    const file = entry.slice("/assets/".length);
    return build === "a" ? all : all.replaceAll(file, `b-${file}`);
  }, text);

/** One open tab and the Worker behind it. */
interface Tab {
  readonly page: Page;
  readonly world: {
    /** The build that is live, and the one that a stale cache still serves as the page. */
    live: Build;
    html: Build | null;
    login: boolean;
    /** An owner turned combined approvals on after the page loaded, so the Worker refuses its reads. */
    rules: boolean;
  };
  /** Every request path since the last `requests.length = 0`. */
  readonly requests: string[];
  readonly loads: () => number;
  readonly build: () => Promise<Build>;
  /** `notice`: the socket stays and the Worker says that another release runs. `drop`: a forced update cuts it. */
  readonly deploy: (sign?: "notice" | "drop") => Promise<void>;
  readonly send: (event: object) => void;
  readonly pass: (ms: number) => Promise<void>;
  readonly show: (visible: boolean) => Promise<void>;
  readonly prompt: ReturnType<Page["getByRole"]>;
}

const browser = await chromium.launch();

async function tab(path: string, run: (tab: Tab) => Promise<void>, options: BrowserContextOptions = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const world: Tab["world"] = { live: "a", html: null, login: true, rules: false };
  const requests: string[] = [];
  const errors: string[] = [];
  const sockets = new Set<WebSocketRoute>();
  let loads = 0;
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.clock.install();
  await context.addInitScript(() => {
    const hidden = () => sessionStorage.getItem("test:hidden") === "1";
    Object.defineProperty(document, "visibilityState", { get: () => (hidden() ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { get: hidden });
  });
  await context.routeWebSocket(/\/ws(\?|$)/, (socket) => {
    sockets.add(socket);
    socket.onClose(() => sockets.delete(socket));
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const { pathname } = url;
    requests.push(pathname);
    const file = (build: Build, name: string) => {
      const type = TYPES[name.split(".").at(-1) as keyof typeof TYPES];
      return route.fulfill({ contentType: type, body: rename(build, dist(name).toString()) });
    };
    if (pathname === "/" || pathname.startsWith("/ask/")) {
      loads += 1;
      // A page that loads now follows the new rules.
      world.rules = false;
      return file(world.html ?? world.live, pathname === "/" ? "index.html" : "ask.html");
    }
    if (pathname.startsWith("/assets/")) return file(world.live, pathname.slice(1).replace("/b-", "/"));
    if (pathname === "/favicon.svg") return file("a", "favicon.svg");
    if (!world.login)
      return pathname === "/ui.json"
        ? route.fulfill({ contentType: "text/html", body: "<title>Sign in</title>" })
        : route.fulfill({ status: 401, json: {} });
    if (pathname === "/ui.json")
      return route.fulfill({ json: { entries: entries.map((entry) => nameIn(world.live, entry)) } });
    if (pathname === "/api/state" && world.rules)
      return route.fulfill({ status: 403, headers: { "Kitshn-Identity": "on" }, json: {} });
    if (pathname === "/api/state")
      return route.fulfill({ headers: { "Kitshn-Identity": "off" }, json: { ...stateBody(), admin: true } });
    if (pathname === "/api/asks/ask-1") return route.fulfill({ json: ask });
    if (pathname === "/api/asks/pending") return route.fulfill({ json: { asks: [ask] } });
    if (pathname.startsWith("/api/asks")) return route.fulfill({ json: { asks: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  const ask = askBody({ expiresAt: Date.now() + 86_400_000 });
  const ready = () => page.getByText("Riffle").first().waitFor();
  const settle = () => page.waitForTimeout(150);
  const pass = async (ms: number) => {
    await page.clock.fastForward(ms);
    await settle();
  };
  try {
    await page.goto(origin + path);
    await ready();
    await page.mouse.move(300, 300);
    await run({
      page,
      world,
      requests,
      loads: () => loads,
      build: async () => {
        await ready();
        const script = page.locator('script[type="module"][src^="/assets/"]').first();
        return (await script.getAttribute("src"))!.startsWith("/assets/b-") ? "b" : "a";
      },
      async deploy(sign = "notice") {
        world.live = "b";
        if (sign === "notice") {
          assert.ok(sockets.size > 0, "The tab has a live socket");
          sockets.forEach((socket) => socket.send('{"type":"release.changed"}'));
          await settle();
          return pass(SETTLE_MS);
        }
        for (const socket of sockets) await socket.close();
        sockets.clear();
        await pass(1_000);
        assert.ok(sockets.size > 0, "The tab connects again after the deploy");
        await pass(SETTLE_MS);
      },
      send: (event) => sockets.forEach((socket) => socket.send(JSON.stringify(event))),
      pass,
      async show(visible) {
        const set = () =>
          page.evaluate((next) => {
            sessionStorage.setItem("test:hidden", next ? "0" : "1");
            document.dispatchEvent(new Event("visibilitychange"));
          }, visible);
        await set().catch(async (error) => {
          // The tab may reload itself in this moment. The page after that gets the same.
          if (!String(error).includes("Execution context was destroyed")) throw error;
          await ready();
          await set();
        });
        await settle();
      },
      prompt: page.getByRole("button", { name: /New version|Sign in again|Access rules changed/ }),
    });
    assert.deepEqual(errors, []);
  } catch (error) {
    console.log(path, { loads, requests, errors }, (await page.locator("body").ariaSnapshot()).slice(-2_000));
    throw error;
  } finally {
    await context.close();
  }
}

/** The cases that hold for the map and for the Approval page. */
const BOTH: Readonly<Record<string, (tab: Tab) => Promise<void>>> = {
  async "a hidden tab reloads itself, once"({ show, deploy, build, loads, pass, prompt }) {
    await show(false);
    await deploy();
    assert.equal(await build(), "b");
    await pass(IDLE_MS * 2);
    await show(true);
    assert.equal(loads(), 2);
    assert.equal(await prompt.count(), 0);
  },
  async "a deploy that cuts the socket reaches a hidden tab too"({ show, deploy, build, loads }) {
    await show(false);
    await deploy("drop");
    assert.equal(await build(), "b");
    assert.equal(loads(), 2);
  },
  async "a visible tab asks while somebody uses it, and reloads once nobody touched it for two minutes"(tab) {
    const { page, deploy, build, loads, pass, prompt } = tab;
    await deploy();
    await prompt.waitFor();
    for (let turn = 0; turn < 3; turn += 1) {
      await page.mouse.move(300 + turn, 310);
      await pass(IDLE_MS - 10_000);
    }
    assert.equal(loads(), 1);
    await pass(IDLE_MS);
    assert.equal(await build(), "b");
    assert.equal(loads(), 2);
  },
  async "the button reloads now"({ deploy, build, prompt }) {
    await deploy();
    await prompt.click();
    assert.equal(await build(), "b");
  },
  async "a stale cache that serves the old page gets one reload, then the button"(tab) {
    const { world, show, deploy, loads, pass, prompt } = tab;
    world.html = "a";
    await show(false);
    await deploy();
    for (let turn = 0; turn < 3; turn += 1) {
      await show(true);
      await pass(IDLE_MS);
      await show(false);
    }
    assert.equal(loads(), 2);
    await show(true);
    await prompt.waitFor();
  },
  async "an expired login or no answer never reloads a hidden tab"({
    world,
    show,
    deploy,
    loads,
    pass,
    requests,
  }) {
    world.login = false;
    await show(false);
    requests.length = 0;
    await deploy();
    await pass(IDLE_MS * 2);
    assert.ok(requests.includes("/ui.json"));
    assert.equal(loads(), 1);
  },
  async "100 changes request nothing from a hidden tab, and one read when it returns"(tab) {
    const { show, send, pass, requests, loads } = tab;
    await show(false);
    requests.length = 0;
    for (let turn = 0; turn < 50; turn += 1) {
      send({ type: "graph.changed", changeId: `change-${turn}` });
      send({ type: "ask.created", askId: "ask-1" });
    }
    await pass(60_000);
    assert.deepEqual(requests, []);
    await show(true);
    await pass(1_000);
    // The version check is a static file. Each kind of state is read once.
    assert.equal(requests.filter((path) => path === "/ui.json").length, 1);
    const reads = requests.filter((path) => path !== "/ui.json");
    assert.ok(reads.length > 0);
    assert.equal(new Set(reads).size, reads.length, reads.join(" "));
    assert.equal(loads(), 1);
  },
};

/** Work outside a dialog that only this tab holds: the notes of a card, and a picked duration of an Ask. */
const DRAFTS = {
  "/": {
    start: async (page: Page) => {
      await page.getByRole("button", { name: /^Riffle, / }).click();
      await page.getByRole("textbox", { name: /Notes/ }).fill("Feeds for the family");
    },
    kept: (page: Page) => page.getByRole("textbox", { name: /Notes/ }).inputValue(),
    value: "Feeds for the family",
  },
  "/ask/ask-1": {
    start: (page: Page) => page.getByRole("button", { name: "24 hours" }).click(),
    kept: (page: Page) => page.getByRole("button", { name: "24 hours" }).getAttribute("aria-pressed"),
    value: "true",
  },
} as const;

const newScreen = async (page: Page) => {
  await page.keyboard.press("Control+k");
  await page.keyboard.type("New Screen");
  await page.keyboard.press("Enter");
  const field = page.getByRole("dialog").getByRole("textbox").first();
  await field.fill("Attic");
  return field;
};

/** The Worker refuses the next read of the map, because an owner turned combined approvals on. */
const changeRules = async ({ world, send, page }: Tab) => {
  world.rules = true;
  send({ type: "graph.changed", changeId: null });
  await page.getByRole("button", { name: /Access rules changed/ }).waitFor();
  // No second message with a Retry that cannot work.
  assert.equal(await page.getByText(/Could not reload the map/).count(), 0);
};

const MAP: typeof BOTH = {
  async "a change of combined approvals reloads the tab once nobody uses it, and never one with a draft"(
    tab,
  ) {
    const { page, build, loads, pass, world, prompt } = tab;
    const field = await newScreen(page);
    await changeRules(tab);
    await pass(IDLE_MS * 2);
    assert.equal(loads(), 1);
    assert.equal(await field.inputValue(), "Attic");
    await page.keyboard.press("Escape");
    await pass(RULES_IDLE_MS / 2);
    assert.equal(loads(), 1);
    assert.equal(await prompt.count(), 1);
    // The new page has the new rules.
    world.rules = false;
    await pass(RULES_IDLE_MS);
    await prompt.waitFor({ state: "detached" });
    await build();
    assert.equal(loads(), 2);
  },
  async "a draft survives the deploy, two idle minutes and a hidden tab, and the tab reloads after it"(tab) {
    const { page, show, deploy, build, loads, pass } = tab;
    const field = await newScreen(page);
    await deploy();
    await pass(IDLE_MS * 2);
    await show(false);
    await pass(IDLE_MS);
    await show(true);
    assert.equal(await field.inputValue(), "Attic");
    assert.equal(loads(), 1);
    await page.keyboard.press("Escape");
    await pass(IDLE_MS);
    assert.equal(await build(), "b");
  },
  async "an expired login keeps a draft, then signs in once and does not loop"(tab) {
    const { page, world, send, loads, pass, prompt } = tab;
    const field = await newScreen(page);
    world.login = false;
    send({ type: "graph.changed", changeId: null });
    await pass(IDLE_MS * 2);
    assert.equal(await field.inputValue(), "Attic");
    assert.equal(loads(), 1);
    await page.keyboard.press("Escape");
    await prompt.click();
    await page
      .getByText(/Your session expired/)
      .first()
      .waitFor();
    await pass(LOGIN_COOLDOWN_MS / 2);
    await pass(LOGIN_COOLDOWN_MS / 4);
    assert.equal(loads(), 2);
  },
};

const cases = [
  ...(["/", "/ask/ask-1"] as const).map((path) => ({
    name: "the button warns about a draft, and only the person can lose it",
    path,
    async run({ page, deploy, show, pass, loads, build, prompt }: Tab) {
      const { start, kept, value } = DRAFTS[path];
      await start(page);
      await deploy();
      await prompt.click();
      await page.getByRole("button", { name: "Not now" }).click();
      await show(false);
      await pass(IDLE_MS);
      await show(true);
      assert.equal(await kept(page), value);
      assert.equal(loads(), 1);
      await prompt.click();
      await page.getByRole("button", { name: "Lose it and reload" }).click();
      assert.equal(await build(), "b");
    },
  })),
  ...Object.entries(BOTH).flatMap(([name, run]) => ["/", "/ask/ask-1"].map((path) => ({ name, path, run }))),
  ...Object.entries(MAP).map(([name, run]) => ({ name, path: "/", run })),
];
const look = (width: number, colorScheme: "light" | "dark"): BrowserContextOptions => ({
  colorScheme,
  viewport: { width, height: width === 390 ? 844 : 800 },
  deviceScaleFactor: 2,
  ...(width === 390 ? { isMobile: true, hasTouch: true } : {}),
});
try {
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        await tab(next.path, next.run);
        console.log("passed", next.path, next.name);
      }
    }),
  );
  if (args.out)
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [390, 1280]) {
        await tab(
          "/",
          async (each) => {
            await changeRules(each);
            await each.page.screenshot({ path: resolve(args.out!, `rules-${width}-${colorScheme}.png`) });
          },
          look(width, colorScheme),
        );
        for (const [name, path] of [
          ["map", "/"],
          ["ask", "/ask/ask-1"],
        ] as const)
          await tab(
            path,
            async ({ page, deploy, prompt }) => {
              await deploy();
              await prompt.waitFor();
              const file = (label: string) =>
                resolve(args.out!, `${name}-${width}-${colorScheme}${label}.png`);
              await page.screenshot({ path: file("") });
              await DRAFTS[path].start(page);
              await prompt.click();
              await page.getByText(/You have unfinished work here/).waitFor();
              await page.screenshot({ path: file("-draft") });
            },
            look(width, colorScheme),
          );
      }
} finally {
  await browser.close();
}
