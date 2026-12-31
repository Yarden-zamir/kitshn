// pnpm --filter @kitshn/ui exec node scripts/card-view.ts [--out <dir>] [--webkit]
// The frame of a view that a card brings, in a real browser on the demo map (`?demo=view`): a page that tries each way out
// of it, one that never answers, one that opens things by itself, what an open page has left when a share goes, a file and a
// Member that somebody drags over it, and the two examples.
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
  // Whatever no share of this view covers. "done" and "waits" would mean that kitshn did something.
  beyond: async () => {
    const { cards: [card], rooms } = getState();
    const [room] = rooms;
    const there = rooms.find(({ id }) => id !== card.roomId);
    const tries = [
      { ask: "select", cardIds: [card.id] },
      { ask: "search", text: "x" },
      { ask: "move-cards", cardIds: [card.id], roomId: there.id },
      { ask: "rename-card", cardId: card.id, name: "x" },
      { ask: "delete-card", cardId: card.id },
      { ask: "delete-room", roomId: room.id },
      { ask: "give-access", of: { cardId: card.id }, memberId: getState().facts.viewer, level: "control" },
      { ask: "place-tiles", tiles: { rooms: {} } },
      { ask: "open-card", cardId: "minecraft" },
      { ask: "move-cards", cardIds: "all", roomId: room.id },
      { ask: "constructor" }, null, 5,
    ];
    const answers = [];
    for (const each of tries) answers.push(await ask(each));
    console.log("answers: " + JSON.stringify(answers));
    if (!answers.some((answer) => answer === "done" || answer === "waits" || answer?.result)) throw new Error("refused");
  },
};
let once = false;
onState(async (state) => {
  if (once) return;
  once = true;
  console.log("search text: " + state.searchText + ", people: " + state.facts.graph.members.size);
  const worked = [];
  for (const [name, way] of Object.entries(ways)) try { await way(); worked.push(name); } catch {}
  console.log("worked: " + worked.join(" "));
  setTimeout(() => { location.href = out + "/navigate"; }, 100);
});
</script>`;
/** It opens the panel of a card by itself, again and again, and hopes for the next press. */
const PUSHES = `<!doctype html><p>pushes</p><script type="module">
import { onState, ask, getState } from "/_kitshn/view.js";
let once = false;
onState(({ cards }) => { if (!once) { once = true; window.push = () => ask({ ask: "open-card", cardId: getState().cards[0].id }); } });
</script>`;
/** Draws all of it anew with each state, as many a page does. */
const PRESSED = `<!doctype html><p id="all"></p><script type="module">
import { onState, getState } from "/_kitshn/view.js";
window.clicks = 0;
window.renamed = () => getState().cards.some(({ name }) => name === "Renamed");
onState((state) => {
  const button = Object.assign(document.createElement("button"), { textContent: "Press " + state.cards.map(({ name }) => name).join(), onclick: () => clicks++ });
  button.style = "padding:40px";
  window.drawn = (window.drawn ?? 0) + 1;
  document.querySelector("#all").replaceChildren(button);
});
</script>`;
const LISTS = `<!doctype html><style>div{padding:40px;border:1px solid}</style><div id="rooms"></div><script type="module">
import { onState } from "/_kitshn/view.js";
window.seen = new Set();
onState((state) => {
  window.state = state;
  for (const card of state.cards) window.seen.add(card.name);
  document.querySelector("#rooms").replaceChildren(...state.rooms.map((room) => {
    const element = document.createElement("div");
    element.dataset.into = room.id;
    element.append(room.name, ...state.cards.filter((card) => card.roomId === room.id).map((card) => Object.assign(document.createElement("p"), { textContent: card.name })));
    if (state.dropRoom === room.id) element.append(" DROPS HERE");
    return element;
  }));
});
</script>`;
/** The website of a card in a part that scrolls, with a button below it. */
const PREVIEWS = `<!doctype html><style>body{margin:0}#list{margin:40px;height:300px;width:360px;overflow:auto}#at{margin:20px;height:180px;background:#eee}</style>
<div id="list"><div id="at" data-preview="riffle"></div><p style="height:900px">long</p></div>
<script type="module">
import { onState, ask } from "/_kitshn/view.js";
window.presses = 0;
document.querySelector("#at").onclick = () => window.presses++;
let read = false;
onState(({ cards }) => {
  if (!read) ask({ ask: "read-pages", cardIds: ["riffle"] });
  read = true;
  window.preview = cards.find(({ id }) => id === "riffle").preview;
});
</script>`;
/** A website that wants the focus and starts a download. */
const GREEDY = `<input id="field"><script>
window.heard = [];
addEventListener("message", ({ data }) => window.heard.push(data));
for (const kind of ["pointerdown", "focus", "keydown"]) addEventListener(kind, () => window.heard.push(kind), true);
setInterval(() => document.querySelector("#field").focus(), 50);
const link = Object.assign(document.createElement("a"), { href: "data:application/zip,x", download: "x.zip" });
document.body.append(link);
link.click();
</script>`;
const example = (name: string) =>
  readFileSync(resolve(import.meta.dirname, `../../../examples/views/${name}/index.html`), "utf8");

const server = await devServer(0);
interface Sent {
  readonly view: "machine-table" | "second-map" | "list";
  readonly html: string;
  readonly phone?: boolean;
  readonly dark?: boolean;
}
async function withView(
  browser: Browser,
  { view, html, phone = false, dark = false }: Sent,
  test: (page: Page) => Promise<void>,
) {
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    colorScheme: dark ? "dark" : "light",
  });
  await context.addInitScript(
    ([view, theme]) => {
      localStorage.setItem(
        "kitshn.ui.prefs",
        JSON.stringify({
          cardViews: ["machine-table", "second-map"],
          roomsViews: { "screen-demo": view },
          knowsViews: true,
        }),
      );
      localStorage.setItem("kitshn-theme", theme);
      const slots = { "card:riffle": { col: 0, row: 0, w: 3, h: 2 } };
      localStorage.setItem(
        "kitshn-layout-demo-map",
        JSON.stringify({ version: 1, rooms: {}, windows: {}, display: {}, slots }),
      );
    },
    [view, dark ? "dark" : "light"] as const,
  );
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  // The apps of the demo map, which nobody serves.
  await context.route(/^https:\/\/[a-z-]+\.example\.com\//, (route) =>
    route.fulfill({ contentType: "text/html", body: GREEDY }),
  );
  await context.route(`https://${view}.example.com/**`, (route) =>
    new URL(route.request().url()).pathname === "/_kitshn/view.js"
      ? route.fulfill({ contentType: "text/javascript", body: VIEW_SCRIPT })
      : route.fulfill({
          contentType: "text/html",
          headers: { "content-security-policy": viewPolicy([]) },
          body: html,
        }),
  );
  await context.route(other + "/**", (route) => {
    arrived.add(new URL(route.request().url()).pathname.slice(1));
    return route.fulfill({ body: "ok", headers: { "access-control-allow-origin": "*" } });
  });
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
  await page.goto(server.url + "?demo=view", { timeout: 30_000 });
  await test(page);
  await context.close();
}
/** Asks again until there is an answer. What a test looks up only once can come a moment later on a busy computer. */
const until = async <T>(page: Page, what: string, look: () => T | Promise<T>) => {
  for (const end = Date.now() + 12_000; Date.now() < end; await page.waitForTimeout(50)) {
    const found = await look();
    if (found) return found as NonNullable<T>;
  }
  throw new Error(`This never came: ${what}.`);
};
/** An iframe is in the page before Playwright knows which address it has. */
const frameAt = (page: Page, address: RegExp) =>
  until(page, `the frame of ${address.source}`, () => page.frames().find((each) => address.test(each.url())));
const inView = (page: Page) => frameAt(page, /^https:\/\/(machine-table|second-map)\./);
// A press by the keyboard. The WebKit of Playwright can send every click of the mouse to the root of the page, also on a page
// with one button and no frame.
const enter = async (page: Page, target: Locator) => {
  while (await target.isDisabled()) await page.waitForTimeout(50);
  await target.focus();
  await page.keyboard.press("Enter");
};
/**
 * Where it stands, once it stands still. A view draws its elements anew with each state, so the one that was found can be
 * gone when it is measured.
 */
const placeOf = async (target: Locator, what: string) => {
  await target.waitFor();
  let last = "";
  return until(target.page(), `a place for ${what} that stays`, async () => {
    const box = await target.boundingBox();
    const before = last;
    last = JSON.stringify(box);
    return last === before ? box : null;
  });
};
const shot = async (page: Page, name: string) => {
  if (args.out) await page.screenshot({ path: resolve(args.out, `${name}.png`) });
};
const run = (page: Page, op: string, input: object) =>
  // oxlint-disable-next-line typescript/no-explicit-any
  page.evaluate(([op, input]) => (window as any).demoMap.call(op, input, { passkey: true }), [
    op,
    input,
  ] as const);

process.on("exit", () => void server.stop());
// The first visit builds everything, which takes a while on a busy computer.
{
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(server.url + "?demo=view", { timeout: 60_000 });
  await page.locator(".world .tile").first().waitFor({ timeout: 60_000 });
  await browser.close();
}

for (const engine of args.webkit ? [chromium, webkit] : [chromium]) {
  const browser = await engine.launch();
  const name = engine.name();
  const table = (html: string, more = {}) => ({ view: "machine-table", html, ...more }) as const;

  await Promise.all([
    withView(browser, table(TRIES), async (page) => {
      const address = page.url();
      const says = (start: string) =>
        page.waitForEvent("console", {
          predicate: (message) => message.text().startsWith(start),
          timeout: 25_000,
        });
      const [knows, worked] = await Promise.all([says("search text:"), says("worked:")]);
      assert.equal(knows.text(), "search text: null, people: 1", `${name}: it reads nobody but its person`);
      // A beacon, a frame and a form say nothing about how they went, so the other website decides.
      const ways = worked.text().replace("worked:", "").trim().split(" ").filter(Boolean);
      assert.deepEqual(
        ways.filter((each) => !["beacon", "frame", "form"].includes(each)),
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
      // kitshn is there and usable, whatever the page did.
      await enter(page, page.getByRole("button", { name: "Leave" }));
      await page.locator("iframe.card-view-page").waitFor({ state: "detached" });
    }),

    withView(browser, table("<p>silent</p>"), async (page) => {
      await inView(page);
      await page.getByText("Machine table does not answer.").waitFor();
      await shot(page, `${name}-silent`);
      await enter(page, page.getByRole("button", { name: "Try again" }));
      await page.getByText("Machine table does not answer.").waitFor({ state: "detached" });
    }),

    withView(browser, table(PUSHES), async (page) => {
      const frame = await inView(page);
      await frame.waitForFunction(() => "push" in window);
      // The share says that it may open things, so it can do that alone. A press right then reaches nothing of kitshn.
      // oxlint-disable-next-line typescript/no-explicit-any
      const push = () => frame.evaluate(() => (window as any).push());
      // The page itself presses Close as soon as the panel is there: on a busy computer a press from here comes too late.
      await page.evaluate(() => {
        // oxlint-disable-next-line typescript/no-explicit-any
        (window as any).pressed = new Promise<void>((done) => {
          const seen = new MutationObserver(() => {
            const close = [...document.querySelectorAll<HTMLElement>(".overlay button")].find(
              (each) => (each.getAttribute("aria-label") ?? each.textContent) === "Close",
            );
            if (!close) return;
            seen.disconnect();
            close.click();
            done();
          });
          seen.observe(document.body, { childList: true, subtree: true });
        });
      });
      // As on a slow phone, where the panel comes long after the view asked for it. Only Chromium can do that.
      const slow = name === "chromium" ? await page.context().newCDPSession(page) : null;
      await slow?.send("Emulation.setCPUThrottlingRate", { rate: 20 });
      assert.equal(await push(), "done");
      const panel = page.locator(".overlay");
      const close = panel.getByRole("button", { name: "Close" }).first();
      // oxlint-disable-next-line typescript/no-explicit-any
      await page.evaluate(() => (window as any).pressed);
      await slow?.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await page.waitForTimeout(100);
      assert.equal(await panel.count(), 1, `${name}: the press that came too soon did nothing`);
      await page.waitForTimeout(700);
      await enter(page, close);
      await panel.waitFor({ state: "detached" });
      await enter(page, page.getByRole("button", { name: "Pause" }));
      assert.equal(await push(), "refused", `${name}: a paused view opens nothing`);
      await page.waitForTimeout(300);
      assert.equal(await panel.count(), 0);
      await shot(page, `${name}-paused`);
      await enter(page, page.getByRole("button", { name: "Let it go on" }));
      assert.equal(await push(), "done");
    }),

    withView(browser, table(PRESSED), async (page) => {
      // See `enter`: a click of the mouse is not reliable in the WebKit of Playwright.
      if (name === "webkit") return;
      const frame = await inView(page);
      const at = await placeOf(frame.getByRole("button", { name: /^Press/ }), "the button");
      await page.mouse.move(at.x + 20, at.y + 20);
      await page.mouse.down();
      // oxlint-disable-next-line typescript/no-explicit-any
      const drawn = () => frame.evaluate(() => (window as any).drawn);
      const before = await drawn();
      // Somebody else changes a card under the press.
      await run(page, "card.set_data", { cardId: "studio", name: "Renamed" });
      // oxlint-disable-next-line typescript/no-explicit-any
      await frame.waitForFunction(() => (window as any).renamed());
      assert.equal(await drawn(), before, `${name}: nothing is drawn under a press`);
      await page.mouse.up();
      // oxlint-disable-next-line typescript/no-explicit-any
      await frame.waitForFunction(() => (window as any).clicks === 1);
      await frame.getByRole("button", { name: /Renamed/ }).waitFor();
    }),

    withView(browser, table(LISTS), async (page) => {
      const frame = await inView(page);
      await frame.getByText("jellyfin").waitFor();
      assert.equal(
        await frame.getByText("minecraft").count(),
        0,
        `${name}: a Room that nobody shares stays out`,
      );
      // A file over the frame: kitshn takes it, and the page only says what is under it.
      const over = await placeOf(frame.locator('[data-into="home-lab"]'), "Home lab");
      // kitshn ends a drag that stops moving, so the page itself goes on with it. From here a move can come too late.
      const drag = (kind: "dragenter" | "drop") =>
        page.evaluate(
          ([kind, x, y]) => {
            // oxlint-disable-next-line typescript/no-explicit-any
            const drags = window as any;
            const fire = (kind: string) => {
              const data = new DataTransfer();
              data.items.add(new File(["hello"], "hello.txt", { type: "text/plain" }));
              const at = document.elementFromPoint(x, y)!;
              const event = new DragEvent(kind, {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                dataTransfer: data,
              });
              at.dispatchEvent(event);
              return at.className;
            };
            clearInterval(drags.moves);
            const over = fire(kind);
            if (kind === "dragenter") drags.moves = setInterval(() => (drags.over = fire("dragover")), 80);
            return over;
          },
          [kind, over.x + 20, over.y + 20] as const,
        );
      await drag("dragenter");
      await page.locator(".card-view-sheet").waitFor();
      // oxlint-disable-next-line typescript/no-explicit-any
      await page.waitForFunction(() => (window as any).over === "card-view-sheet");
      await frame.getByText("DROPS HERE").waitFor();
      await page.getByText(/Drop into Home lab/).waitFor();
      await shot(page, `${name}-file`);
      assert.equal(await drag("drop"), "card-view-sheet");
      // An event that a script makes carries no file in WebKit.
      if (name === "chromium") {
        await page.getByRole("dialog", { name: "Drop on the map" }).waitFor();
        assert.equal(await page.getByRole("dialog").getByRole("textbox").first().inputValue(), "hello.txt");
      }
      await page.locator(".card-view-sheet").waitFor({ state: "detached" });
      await page.keyboard.press("Escape");

      // One share goes: what the page knew goes with it, also from its memory.
      const homes = await page.evaluate(async () => {
        // oxlint-disable-next-line typescript/no-explicit-any
        const { graph } = await (window as any).demoMap.load();
        return graph.wires
          .filter(
            (wire: { who: string; targetId: string }) =>
              wire.who === "member-of-machine-table" && wire.targetId === "home-lab",
          )
          .map((wire: { id: string }) => wire.id);
      });
      for (const wireId of homes) await run(page, "wire.delete", { wireId });
      await until(page, "the end of the page that knew more", () => frame.isDetached());
      const after = await inView(page);
      await after.getByText("studio").first().waitFor();
      assert.deepEqual(
        // oxlint-disable-next-line typescript/no-explicit-any
        await after.evaluate(() => [...(window as any).seen].filter((each: string) => each === "jellyfin")),
        [],
      );
      await run(page, "wire.delete", { wireId: "w-machine-table-0" });
      await run(page, "wire.delete", { wireId: "w-machine-table-3" });
      await page.getByText("Machine table may read nothing.").waitFor();
      await until(page, "the end of the page with the last share", () => page.frames().length === 1);
      await shot(page, `${name}-nothing`);
      await run(page, "card.delete", { cardId: "machine-table" });
      await page.getByText("The view Machine table is gone.").waitFor();
    }),

    ...[
      { phone: false, dark: false },
      { phone: true, dark: false },
      { phone: false, dark: true },
      { phone: true, dark: true },
    ].map((look) =>
      withView(browser, table(example("machines"), look), async (page) => {
        const frame = await inView(page);
        await frame.locator("tbody tr").nth(1).waitFor();
        await frame.locator("meter").first().waitFor();
        await shot(page, `${name}-table${look.phone ? "-phone" : ""}${look.dark ? "-dark" : ""}`);
        // The "!" of the page opens the note of kitshn, with the steps and the command.
        const seen = `${look.phone ? "-phone" : ""}${look.dark ? "-dark" : ""}`;
        await frame
          .locator("button.sign")
          .first()
          .evaluate((button: HTMLElement) => button.click());
        // Small, and still easy to hit: a press 20 pixels above its middle, or beside the text, counts for it.
        const room = await frame.locator("button.sign").evaluateAll((signs) =>
          signs.map((sign) => {
            const { left, top, width, height } = sign.getBoundingClientRect();
            const [x, y] = [left + width / 2, top + height / 2];
            return [
              width,
              document.elementFromPoint(x, y - 20) === sign || document.elementFromPoint(x, y + 20) === sign,
            ];
          }),
        );
        assert.deepEqual([...new Set(room.map(String))], ["22,true"], `${name}: room for a finger`);
        const note = page.locator("dialog.problem-note");
        await note.locator("li").first().waitFor();
        await page.waitForTimeout(700);
        await shot(page, `${name}-problem${seen}`);
        await enter(page, note.getByRole("button", { name: "Close" }));
        await note.waitFor({ state: "detached" });
        // The page draws its rows again when the load arrives, so this presses what stands there now.
        const studio = frame.getByRole("button", { name: "studio" }).first();
        await studio.evaluate((button: HTMLElement) => button.click());
        await page.getByRole("heading", { name: "studio" }).waitFor();
      }),
    ),

    withView(browser, table(PREVIEWS), async (page) => {
      const downloads: string[] = [];
      page.on("download", (each) => downloads.push(each.suggestedFilename()));
      const frame = await inView(page);
      const drawn = page.locator(".preview-layer .card-preview");
      await page.locator(".preview-layer iframe").waitFor({ state: "attached" });
      // Its script has to run before the press, or it could not have heard one. This runs no code in it (see below).
      const app = await frameAt(page, /^https:\/\/riffle\./);
      await app.waitForLoadState();
      const together = async () => {
        const [kitshn, own] = [await drawn.boundingBox(), await frame.locator("#at").boundingBox()];
        return (
          kitshn !== null &&
          own !== null &&
          (["x", "y", "width", "height"] as const).every((each) => Math.abs(kitshn[each] - own[each]) < 1)
        );
      };
      await until(page, "the website where the page wants it", together);
      await frame.evaluate(() => (document.querySelector("#list")!.scrollTop = 60));
      await page.waitForTimeout(300);
      await until(page, "the website that scrolls along", together);
      const list = await placeOf(frame.locator("#list"), "the list");
      const inside = await placeOf(page.locator(".preview-layer > div"), "the layer of the websites");
      assert.ok(inside.y >= list.y - 1, `${name}: it stays inside of the part that scrolls`);

      // A press goes to the page of the view, and the website gets nothing: no press, no focus, no message, no download.
      if (name === "chromium") {
        await page.mouse.click(list.x + 100, list.y + 60);
        // oxlint-disable-next-line typescript/no-explicit-any
        await frame.waitForFunction(() => (window as any).presses === 1);
      }
      await page.waitForTimeout(300);
      await page.keyboard.type("abc");
      await page.waitForTimeout(200);
      const windows = await frame.evaluate(() => {
        const all: Window[] = [];
        const add = (of: Window) => {
          for (let at = 0; at < of.length; at++) {
            all.push(of[at]!);
            add(of[at]!);
          }
        };
        add(top!);
        for (const each of all) each.postMessage("from the view", "*");
        return all.length;
      });
      assert.equal(windows, 2, `${name}: the view finds its own frame and page, and no other`);
      await page.waitForTimeout(200);
      // The first look into the website, also before a screenshot: Playwright runs code in each frame for one, which counts as a
      // press there, and then a page may take the focus.
      // oxlint-disable-next-line typescript/no-explicit-any
      assert.deepEqual(await app.evaluate(() => (window as any).heard), []);
      assert.deepEqual(downloads, []);
      await shot(page, `${name}-preview`);

      await frame.evaluate(() => (document.querySelector("#list")!.scrollTop = 600));
      await drawn.waitFor({ state: "detached" });
    }),

    ...[false, true].map((phone) =>
      withView(browser, { view: "list", html: "", phone }, async (page) => {
        // A press on the website of a card is one on its row.
        const preview = page.locator(".list-view .card-preview").first();
        await preview.locator("iframe").waitFor({ state: "attached" });
        await preview.scrollIntoViewIfNeeded();
        const { x, y, width } = await placeOf(preview, "the preview");
        await page.mouse.move(x + width / 2, y + 30);
        await page.mouse.down();
        await page.waitForTimeout(120);
        await page.mouse.up();
        await page.getByRole("heading", { name: "riffle" }).waitFor();
      }),
    ),

    withView(browser, { view: "list", html: "" }, async (page) => {
      await page.setViewportSize({ width: 900, height: 800 });
      const card = page.locator(".list-card:not(.coming)").first();
      const box = await placeOf(card, "a card");
      const [middle, right] = [box.y + box.height / 2, box.x + box.width - 0.6];
      // The lift takes the card away from under the pointer here, and the press moves it on.
      await page.mouse.move(5, 795);
      await page.mouse.move(right, middle);
      await page.waitForTimeout(250);
      await page.mouse.down();
      await page.waitForTimeout(120);
      await page.mouse.up();
      await page.locator(".overlay").first().waitFor();
      await page.keyboard.press("Escape");
      const who = await placeOf(page.getByRole("button", { name: "Who", exact: true }), "Who");
      await page.mouse.move(who.x + who.width / 2, who.y + 0.6);
      await page.waitForTimeout(250);
      await page.mouse.down();
      await page.waitForTimeout(120);
      await page.mouse.up();
      await page.locator(".who-overlay").waitFor();
      await page.keyboard.press("Escape");
      // A hand never swipes exactly sideways.
      await page.mouse.move(box.x + box.width / 2, middle);
      for (let i = 0; i < 4; i++) await page.mouse.wheel(60, 3);
      await until(page, "the List moves with a swipe over a card", () =>
        page.locator(".columns .list-rooms").evaluate((element) => element.scrollLeft > 100),
      );
      // Only this browser takes a finger from here.
      if (name !== "chromium") return;
      await page.locator(".columns .list-rooms").evaluate((element) => (element.scrollLeft = 0));
      const finger = await page.context().newCDPSession(page);
      await finger.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      const at = await placeOf(card, "a card");
      const touch = (type: "touchStart" | "touchMove" | "touchEnd", moved = 0) =>
        finger.send("Input.dispatchTouchEvent", {
          type,
          touchPoints:
            type === "touchEnd"
              ? []
              : [{ x: at.x + at.width / 2 - moved, y: at.y + at.height / 2 - moved / 50 }],
        });
      await touch("touchStart");
      for (let moved = 20; moved <= 200; moved += 20) await touch("touchMove", moved);
      await touch("touchEnd");
      await until(page, "the List moves with a finger on a card", () =>
        page.locator(".columns .list-rooms").evaluate((element) => element.scrollLeft > 100),
      );
      assert.equal(await page.locator(".list-card.picked").count(), 0);
    }),

    withView(browser, { view: "second-map", html: example("map") }, async (page) => {
      await page.setViewportSize({ width: 1280, height: 1100 });
      const frame = await inView(page);
      const tile = (id: string) => frame.locator(`[data-card="${id}"]`);
      await tile("docs").waitFor();
      await page.locator(".preview-layer iframe").waitFor({ state: "attached" });
      const roomOf = () =>
        page.evaluate(async () => {
          // oxlint-disable-next-line typescript/no-explicit-any
          const { graph } = await (window as any).demoMap.load();
          return graph.cards.find((card: { id: string }) => card.id === "docs").roomId;
        });
      assert.equal(await roomOf(), "sites");
      await shot(page, `${name}-map`);
      if (name === "webkit") return;
      // A card into another Room that asks nobody, with the mouse, through the frame.
      const from = await placeOf(tile("docs"), "the card docs");
      const to = await placeOf(frame.locator('.room[data-into="office"]'), "the Room Office");
      await page.mouse.move(from.x + 40, from.y + 60);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width - 60, to.y + to.height - 30, { steps: 8 });
      await page.mouse.up();
      await frame.locator('.room[data-into="office"] [data-card="docs"]').waitFor();
      await until(page, "the card in the Room Office", async () => (await roomOf()) === "office");
      // The lines of the shares of a Member.
      const dana = frame.locator(".person", { hasText: "dana" }).first();
      await dana.click();
      await frame.locator("#wires line").first().waitFor({ state: "attached" });
      await shot(page, `${name}-map-wires`);
      // A share by a drag of a Member onto a card.
      const person = await placeOf(dana, "dana");
      const card = await placeOf(tile("wiki"), "the card wiki");
      await page.mouse.move(person.x + 10, person.y + 10);
      await page.mouse.down();
      await page.mouse.move(card.x + 30, card.y + 30, { steps: 8 });
      await page.mouse.up();
      await page.getByText(/now has view on/).waitFor();
    }),
  ]);
  await browser.close();
  console.log(`${name}: ok`);
}
await server.stop();
process.exit(0);
