// pnpm --filter @kitshn/ui exec node scripts/card-view.ts [--out <dir>]
// The frame of a view that a card brings, in a real browser on the demo map: a page that tries each way out of it, one
// that never answers, and what an open one gets when somebody takes a share, the card or the whole view away.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { VIEW_SCRIPT, viewPolicy } from "@kitshn/core/client";
import { type Browser, chromium, type Locator, type Page, webkit } from "playwright";
import { devServer } from "./dev-server.ts";

const { values: args } = parseArgs({ options: { out: { type: "string" }, webkit: { type: "boolean" } } });
if (args.out) mkdirSync(args.out, { recursive: true });

/** What arrived at another website. It is on HTTPS, because a browser stops plain HTTP here by itself. */
const arrived = new Set<string>();
const other = "https://outside.example.net";

const TRIES = `<!doctype html><p>tries</p><script type="module">
import { onState, ask, getState } from "/_kitshn/view.js";
const out = "${other}";
const loads = (tag, field, more = {}) => new Promise((ok, no) => {
  const each = Object.assign(document.createElement(tag), more, { onload: ok, onerror: () => no(new Error("no")) });
  each[field] = out + "/" + tag;
  document.body.append(each);
  setTimeout(() => no(new Error("late")), 400);
});
const ways = {
  fetch: () => fetch(out + "/fetch", { mode: "no-cors" }),
  beacon: () => navigator.sendBeacon(out + "/beacon", "x"),
  image: () => loads("img", "src"),
  script: () => loads("script", "src"),
  style: () => loads("link", "href", { rel: "stylesheet" }),
  frame: () => loads("iframe", "src"),
  socket: () => new Promise((ok, no) => Object.assign(new WebSocket(out.replace("http", "ws") + "/socket"), { onopen: ok, onerror: no })),
  form: () => { const form = Object.assign(document.createElement("form"), { action: out + "/form" }); document.body.append(form); form.submit(); },
  popup: () => { if (!open(out + "/popup")) throw new Error("no window"); },
  top: () => { top.location.href = out + "/top"; },
  parent: () => parent.document.body.innerHTML,
  map: () => top.document.body.innerHTML,
  passkey: () => navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), timeout: 300 } }),
  clipboard: () => navigator.clipboard.readText(),
  // Each request that a card's view may not make. "done" and "waits" would mean that kitshn did something.
  closed: async () => {
    const { cards: [card], rooms: [room] } = getState();
    const each = { cardId: card.id, cardIds: [card.id], roomId: room.id, folderId: room.id, of: { cardId: card.id }, at: { x: 5, y: 5 }, what: "card", askId: "a" };
    const answers = [];
    for (const name of ["move-cards", "move-folder", "choose-room", "menu", "new", "select", "open-request", "clear-search", "later"]) {
      answers.push(await ask({ ...each, ask: name }));
      await new Promise((ok) => setTimeout(ok, 150));
    }
    if (answers.every((answer) => answer === "refused")) throw new Error("refused");
  },
  // Each look of Playwright at a page counts as a click for five seconds, so this waits until nobody looked for longer.
  open: async () => {
    await new Promise((ok) => setTimeout(ok, 6000));
    const { cards } = getState();
    const answers = [
      await ask({ ask: "open-card", cardId: cards[0].id }),
      await ask({ ask: "main", cardId: cards.find((card) => card.main).id }),
    ];
    if (answers.every((answer) => answer === "refused")) throw new Error("refused");
  },
};
let once = false;
onState(async () => {
  if (once) return;
  once = true;
  const worked = [];
  for (const [name, way] of Object.entries(ways)) try { await way(); worked.push(name); } catch {}
  console.log("worked: " + worked.join(" "));
  setTimeout(() => { location.href = out + "/navigate"; }, 100);
});
</script>`;
const LINKS = `<!doctype html><button id="visit">visit</button><script type="module">
import { onState, ask, getState } from "/_kitshn/view.js";
window.visit = () => ask({ ask: "main", cardId: getState().cards.find((card) => card.main).id });
document.querySelector("#visit").onclick = () => window.visit();
onState(() => {});
</script>`;
const LISTS = `<!doctype html><ul id="cards"></ul><script type="module">
import { onState } from "/_kitshn/view.js";
window.seen = new Set();
onState(({ cards }) => {
  for (const card of cards) window.seen.add(card.name);
  document.querySelector("#cards").replaceChildren(...cards.map((card) => Object.assign(document.createElement("li"), { textContent: card.name })));
});
</script>`;
const example = readFileSync(
  resolve(import.meta.dirname, "../../../examples/views/machines/index.html"),
  "utf8",
);

const policy = viewPolicy([]);
const server = await devServer(0);
async function withView(browser: Browser, html: string, test: (page: Page) => Promise<void>, phone = false) {
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
  });
  await context.addInitScript(() =>
    localStorage.setItem(
      "kitshn.ui.prefs",
      JSON.stringify({ cardViews: ["machine-table"], roomsView: "machine-table" }),
    ),
  );
  const page = await context.newPage();
  await page.route("https://machines.example.com/**", (route) =>
    new URL(route.request().url()).pathname === "/_kitshn/view.js"
      ? route.fulfill({ contentType: "text/javascript", body: VIEW_SCRIPT })
      : route.fulfill({
          contentType: "text/html",
          headers: { "content-security-policy": policy },
          body: html,
        }),
  );
  const arrives = (address: string) => arrived.add(new URL(address).pathname.slice(1));
  await context.route(other + "/**", (route) => {
    arrives(route.request().url());
    return route.fulfill({ body: "ok", headers: { "access-control-allow-origin": "*" } });
  });
  // The apps of the demo map, which nobody serves.
  await context.route(/^https:\/\/(?!machines\.)[a-z-]+\.example\.com\//, (route) =>
    route.fulfill({ body: "app" }),
  );
  // The map of the page, so the test can change it as somebody else would.
  await page.route("**/src/main.tsx*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const made = body.replace(
      /\(await import\([^)]*\)\)\.viewDemoSource\(\)/,
      (call) => `(window.demoMap = ${call})`,
    );
    assert.notEqual(made, body, "main.tsx makes the demo map");
    await route.fulfill({ response, body: made });
  });
  await page.goto(server.url + "?demo=view");
  await test(page);
  await context.close();
}
const view = (page: Page) => page.frames().find((frame) => frame.url().startsWith("https://machines."));
const inView = async (page: Page) => {
  await page.locator("iframe.card-view-page").waitFor();
  for (let tries = 0; tries < 50; tries++) {
    const frame = view(page);
    if (frame) return frame;
    await page.waitForTimeout(100);
  }
  throw new Error("The page of the view never came.");
};
// A press by the keyboard. The WebKit of Playwright can send every click of the mouse to the root of the page, also on a page
// with one button and no frame.
const enter = async (page: Page, target: Locator) => {
  while (await target.isDisabled()) await page.waitForTimeout(50);
  await target.focus();
  await page.keyboard.press("Enter");
};
const shot = async (page: Page, name: string) => {
  if (args.out) await page.screenshot({ path: resolve(args.out, `${name}.png`) });
};

for (const engine of args.webkit ? [chromium, webkit] : [chromium]) {
  const browser = await engine.launch();
  const name = engine.name();

  await Promise.all([
    withView(browser, TRIES, async (page) => {
      const address = page.url();
      const said = await page.waitForEvent("console", {
        predicate: (message) => message.text().startsWith("worked:"),
        timeout: 25_000,
      });
      // A beacon, a frame and a form say nothing about how they went, so the other website decides.
      const worked = said.text().replace("worked:", "").trim().split(" ").filter(Boolean);
      assert.deepEqual(
        worked.filter((each) => !["beacon", "frame", "form"].includes(each)),
        [],
        name,
      );
      await page.waitForTimeout(1000);
      assert.deepEqual([...arrived], [], `${name}: nothing arrives at another website`);
      assert.equal(page.url(), address, `${name}: kitshn stays where it is`);
      assert.equal(
        await page.locator("dialog[open], [role=menu], .overlay").count(),
        0,
        `${name}: nothing opened`,
      );
      await page.getByText("wanted to open an address without a press of yours").waitFor();
      // kitshn is there and usable, whatever the page did.
      await enter(page, page.getByRole("button", { name: "Leave" }));
      await page.locator("iframe.card-view-page").waitFor({ state: "detached" });
    }),

    withView(browser, "<p>silent</p>", async (page) => {
      await inView(page);
      await page.getByText("Machine table does not answer.").waitFor({ timeout: 12_000 });
      await shot(page, `${name}-silent`);
      await enter(page, page.getByRole("button", { name: "Try again" }));
      await page.getByText("Machine table does not answer.").waitFor({ state: "detached" });
    }),

    withView(browser, LINKS, async (page) => {
      const frame = await inView(page);
      const visit = frame.locator("#visit");
      await visit.waitFor();
      // A press inside the view opens the address at once.
      const next = () => page.context().waitForEvent("page", { timeout: 8000 });
      const [tab] = await Promise.all([next(), enter(page, visit)]);
      await tab.waitForURL(/^https/);
      const url = tab.url();
      await tab.close();
      // Right after a press on kitshn, the page asks by itself. kitshn asks the person, and opens nothing before.
      let tabs = 0;
      page.context().on("page", () => void tabs++);
      const who = await page.locator(".card-view-who strong").boundingBox();
      assert.ok(who);
      await page.mouse.click(who.x + 5, who.y + 5);
      assert.equal(await frame.evaluate(() => (window as any).visit()), "refused", name);
      const open = page.getByRole("button", { name: "Open", exact: true });
      assert.equal(await open.isDisabled(), true, `${name}: the button rests at first`);
      await shot(page, `${name}-asks`);
      assert.equal(tabs, 0);
      const [asked] = await Promise.all([next(), enter(page, open)]);
      await asked.waitForURL(/^https/);
      assert.equal(asked.url(), url, `${name}: the same address`);
      await open.waitFor({ state: "detached" });
    }),

    withView(browser, LISTS, async (page) => {
      const frame = await inView(page);
      await frame.getByText("jellyfin").waitFor();
      assert.equal(
        await frame.getByText("minecraft").count(),
        0,
        `${name}: a Room that nobody shares stays out`,
      );
      const run = (op: string, input: object) =>
        page.evaluate(([op, input]) => (window as any).demoMap.call(op, input, { passkey: true }), [
          op,
          input,
        ] as const);
      // One share goes: what the page knew goes with it, also from its memory.
      await run("wire.delete", { wireId: "w-table-home" });
      await page.waitForTimeout(1200);
      const after = await inView(page);
      await after.getByText("studio").waitFor();
      assert.deepEqual(
        await after.evaluate(() => [...(window as any).seen].filter((each: string) => each === "jellyfin")),
        [],
      );
      await run("wire.delete", { wireId: "w-table-machines" });
      await page.getByText("Machine table shows nothing").waitFor();
      assert.equal(view(page), undefined, `${name}: the page is gone with the last share`);
      await shot(page, `${name}-nothing`);
      await run("card.delete", { cardId: "machine-table" });
      await page.getByText("The view Machine table is gone.").waitFor();
      await shot(page, `${name}-gone`);
    }),

    ...[false, true].map((phone) =>
      withView(
        browser,
        example,
        async (page) => {
          const frame = await inView(page);
          await frame.locator("tbody tr").nth(1).waitFor();
          await shot(page, `${name}-example${phone ? "-phone" : ""}`);
          await enter(page, frame.getByRole("button", { name: "studio" }));
          await page.getByRole("heading", { name: "studio" }).waitFor();
        },
        phone,
      ),
    ),
  ]);
  await browser.close();
  console.log(`${name}: ok`);
}
await server.stop();
process.exit(0);
