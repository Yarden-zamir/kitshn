// Screenshots and timings of the 21-Room demo map (`?demo=large`) of a built UI, to compare two builds:
//
//   pnpm --filter @kitshn/ui exec vite build --outDir /tmp/kmap/after
//   pnpm --filter @kitshn/ui exec node scripts/map-readable.ts --dist /tmp/kmap/after --out /tmp/kmap/shots [--only shots|timing|drag] [--against /tmp/kmap/before]
//
// The timings are thread CPU time from a trace. With `--against` both builds get the same Room places and take turns, so
// the load of the computer and the number of Rooms on the screen are the same for both.
import { mkdirSync, readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Browser, type Page, chromium } from "playwright";
import { OFFLINE, offline } from "./offline.ts";

const { values } = parseArgs({
  options: {
    dist: { type: "string" },
    out: { type: "string", default: "/tmp/kmap/shots" },
    only: { type: "string" },
    against: { type: "string" },
  },
});
if (!values.dist) throw new Error("Name the built UI with --dist.");
const out = resolve(values.out);
mkdirSync(out, { recursive: true });

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const servers: Server[] = [];
/** Serves a built UI and returns the address of its demo map. */
async function serve(dist: string): Promise<string> {
  const server = createServer((req, res) => {
    const path = normalize(new URL(req.url ?? "/", "http://x").pathname);
    try {
      const body = readFileSync(join(dist, path === "/" ? "index.html" : path));
      res.writeHead(200, { "content-type": TYPES[extname(path === "/" ? ".html" : path)] ?? "text/html" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}/?demo=large`;
}
const url = await serve(resolve(values.dist));

const VIEWS = { laptop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;
type ViewName = keyof typeof VIEWS;
type Theme = "light" | "dark";

interface OpenOptions {
  readonly lens?: "links" | undefined;
  readonly url?: string;
  /** A saved layout, as the demo map keeps it. */
  readonly layout?: string;
  /** "Overview mode below"; the default of the setting when absent. */
  readonly overviewBelow?: number;
}

async function open(browser: Browser, view: ViewName, theme: Theme, options: OpenOptions = {}) {
  const context = await browser.newContext({
    viewport: VIEWS[view],
    deviceScaleFactor: 2,
    colorScheme: theme,
    hasTouch: view === "phone",
    isMobile: view === "phone",
  });
  await context.addInitScript(
    ([lensId, shown, layout, prefs]) => {
      if (prefs) localStorage.setItem("kitshn.ui.prefs", prefs);
      localStorage.setItem("kitshn-theme", shown);
      if (layout) localStorage.setItem("kitshn-layout-demo-map", layout);
      if (lensId)
        sessionStorage.setItem(
          "kitshn.ui.lens.v1",
          JSON.stringify({ id: lensId, kinds: { store: true, needs: true, peer: true } }),
        );
    },
    [
      options.lens ?? "",
      theme,
      options.layout ?? "",
      JSON.stringify({
        roomsViews: { "screen-demo": "map" },
        knowsViews: true,
        ...(options.overviewBelow === undefined ? {} : { overviewBelow: options.overviewBelow }),
      }),
    ] as const,
  );
  const stayingHere = await offline(context);
  const page = await context.newPage();
  await stayingHere(page.goto(options.url ?? url));
  await page.locator(".world .tile").first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  return page;
}

const zoomNow = (page: Page) =>
  page.evaluate(() => Number.parseInt(document.querySelector(".zoom")?.textContent ?? "0", 10));

/** Zooms with the wheel around the first Room until the zoom label shows `target` percent. */
async function zoomTo(page: Page, target: number) {
  for (let i = 0; i < 12; i += 1) {
    const now = await zoomNow(page);
    if (now === target) break;
    await page.evaluate(
      (delta) => {
        const { left, top } = document.querySelector(".world .room")!.getBoundingClientRect();
        const map = document.querySelector(".map")!;
        const send = (init: WheelEventInit) =>
          map.dispatchEvent(new WheelEvent("wheel", { cancelable: true, ...init }));
        send({ clientX: left, clientY: top, deltaY: delta, ctrlKey: true });
        const box = map.getBoundingClientRect();
        send({ deltaX: left - box.left - 24, deltaY: top - box.top - 70 });
      },
      -Math.log(target / now) * 100,
    );
  }
  await page.waitForTimeout(500);
}

async function shots(browser: Browser, view: ViewName, theme: Theme) {
  const page = await open(browser, view, theme);
  const shot = (name: string) => page.screenshot({ path: join(out, `${view}-${name}-${theme}.png`) });
  await shot("open");
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  await page.waitForTimeout(700);
  await shot("fit");
  const fit = await zoomNow(page);
  if (view === "laptop") {
    await page.locator('.world [data-card="home-assistant"]').hover();
    await page.waitForTimeout(300);
    await shot("hover");
    await page.mouse.move(0, 0);
  }
  // Either side of the zoom where names turn into lines.
  for (const zoom of view === "laptop" ? [60, 66, 100] : [45, 65, 100]) {
    await zoomTo(page, zoom);
    await shot(String(zoom));
  }
  await page.context().close();
  const links = await open(browser, view, theme, { lens: "links" });
  await zoomTo(links, 65);
  await links.screenshot({ path: join(out, `${view}-links-${theme}.png`) });
  await links.context().close();
  if (view === "laptop") {
    const text = await open(browser, view, theme, { overviewBelow: 0 });
    await text.getByRole("button", { name: "Fit", exact: true }).click();
    await text.waitForTimeout(700);
    await text.screenshot({ path: join(out, `${view}-off-${theme}.png`) });
    await text.context().close();
  }
  console.log(`${view} ${theme}: Fit is ${fit}%`);
}

interface TraceEvent {
  readonly name: string;
  readonly ph: string;
  readonly tdur?: number;
  readonly dur?: number;
}

/** Thread CPU milliseconds of the page while `run` works, by kind. */
async function traced(page: Page, run: () => Promise<void>) {
  const cdp = await page.context().newCDPSession(page);
  const events: TraceEvent[] = [];
  cdp.on("Tracing.dataCollected", ({ value }) => events.push(...(value as unknown as TraceEvent[])));
  await cdp.send("Tracing.start", {
    transferMode: "ReportEvents",
    traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] },
  });
  await run();
  const done = new Promise<void>((resolveDone) => cdp.once("Tracing.tracingComplete", () => resolveDone()));
  await cdp.send("Tracing.end");
  await done;
  await cdp.detach();
  const of = (names: readonly string[]) => {
    const found = events.filter((event) => event.ph === "X" && names.includes(event.name));
    const ms = found.map((event) => (event.tdur ?? 0) / 1000);
    return { sum: ms.reduce((a, b) => a + b, 0), max: Math.max(0, ...ms) };
  };
  return {
    script: of(["FunctionCall", "FireAnimationFrame"]).sum,
    style: of(["UpdateLayoutTree"]).sum,
    layout: of(["Layout"]).sum,
    paint: of(["Paint", "PrePaint", "Layerize", "Commit"]).sum,
    raster: of(["RasterTask"]).sum,
    longest: Math.max(of(["UpdateLayoutTree"]).max, of(["Layout"]).max, of(["FunctionCall"]).max),
  };
}

/** One wheel event per animation frame, as a trackpad sends them. */
const wheel = (page: Page, steps: readonly (readonly [dx: number, dy: number, ctrl: boolean])[]) =>
  page.evaluate(async (list) => {
    const map = document.querySelector(".map")!;
    for (const [deltaX, deltaY, ctrlKey] of list) {
      map.dispatchEvent(
        new WheelEvent("wheel", { clientX: 700, clientY: 450, deltaX, deltaY, ctrlKey, cancelable: true }),
      );
      await new Promise(requestAnimationFrame);
    }
    await new Promise((done) => setTimeout(done, 400));
  }, steps);

const FRAMES = 60;
const pan = Array.from(
  { length: FRAMES },
  (_, i) => [i < FRAMES / 2 ? 14 : -14, i < 30 ? 8 : -8, false] as const,
);
const zoom = Array.from({ length: FRAMES }, (_, i) => [0, i < FRAMES / 2 ? 3.6 : -3.6, true] as const);

/** One pointer move per animation frame: a press on `from`, a way over the Rooms, and Escape, so nothing is saved. */
const drag = (page: Page, from: string) =>
  page.evaluate(async (selector) => {
    const box = document.querySelector(selector)!.getBoundingClientRect();
    const start = { x: box.left + 12, y: box.top + 8 };
    const send = (on: EventTarget, type: string, x: number, y: number) =>
      on.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          buttons: 1,
          clientX: x,
          clientY: y,
        }),
      );
    send(document.querySelector(selector)!, "pointerdown", start.x, start.y);
    for (let i = 1; i <= 60; i += 1) {
      const turn = (i / 60) * Math.PI * 2;
      send(
        window,
        "pointermove",
        start.x + 260 * Math.sin(turn) + i * 3,
        start.y + 200 * (1 - Math.cos(turn)),
      );
      await new Promise(requestAnimationFrame);
    }
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((done) => setTimeout(done, 400));
  }, from);

/** The places of the Rooms in the build under test, as a saved layout. */
async function placesOf(browser: Browser): Promise<string> {
  const page = await open(browser, "laptop", "light");
  const layout = await page.evaluate(() => ({
    version: 1,
    rooms: Object.fromEntries(
      [...document.querySelectorAll<HTMLElement>(".world .room:has([data-grid])")].map((room) => [
        room.querySelector<HTMLElement>("[data-grid]")!.dataset["grid"],
        {
          x: Number.parseFloat(room.style.left),
          y: Number.parseFloat(room.style.top),
          cols: Math.round((room.offsetWidth - 14) / 122),
        },
      ]),
    ),
  }));
  await page.context().close();
  return JSON.stringify(layout);
}

const ROUNDS = 4;
async function timing(
  browser: Browser,
  builds: Readonly<Record<string, string>>,
  layout: string,
  what: "camera" | "drag",
  lens?: "links",
) {
  const pages: Record<string, Page> = {};
  for (const [name, build] of Object.entries(builds)) {
    pages[name] = await open(browser, "laptop", "light", { lens, url: build, layout });
    await zoomTo(pages[name], 100);
  }
  const runs: Record<string, Awaited<ReturnType<typeof traced>>[]> = {};
  for (let round = 0; round < ROUNDS; round += 1)
    for (const [name, page] of Object.entries(pages)) {
      await page.bringToFront();
      if (what === "camera")
        (runs[`zoom 100-34-100 % · ${name}`] ??= []).push(await traced(page, () => wheel(page, zoom)));
      await zoomTo(page, 60);
      if (what === "camera") {
        (runs[`pan at 60 % · ${name}`] ??= []).push(await traced(page, () => wheel(page, pan)));
        await zoomTo(page, 100);
        continue;
      }
      const card = '.world [data-card="home-assistant"]';
      (runs[`drag a card · ${name}`] ??= []).push(await traced(page, () => drag(page, card)));
      (runs[`drag a Room · ${name}`] ??= []).push(await traced(page, () => drag(page, ".world .room-tab")));
      // The sharing panel follows its Room on every frame.
      const access = page.locator(".world .room:not(.private) .room-actions .btn").first();
      await access.dispatchEvent("click");
      (runs[`pan with sharing open · ${name}`] ??= []).push(await traced(page, () => wheel(page, pan)));
      await access.dispatchEvent("click");
      await zoomTo(page, 100);
    }
  for (const [name, list] of Object.entries(runs).sort(([one], [two]) => two.localeCompare(one))) {
    const median = (key: keyof (typeof list)[number]) =>
      list.map((run) => run[key]).sort((one, two) => one - two)[Math.floor(list.length / 2)]!;
    const cells = (["script", "style", "layout", "paint", "raster", "longest"] as const).map(
      (key) => `${key} ${median(key).toFixed(1)}`,
    );
    console.log(`${lens ?? "clean"} · ${name} (${FRAMES} frames, CPU ms): ${cells.join(" · ")}`);
  }
  for (const page of Object.values(pages)) await page.context().close();
}

const browser = await chromium.launch(OFFLINE);
try {
  if (values.only === undefined || values.only === "shots") {
    const themes = ["light", "dark"] as const;
    const views = ["laptop", "phone"] as const;
    await Promise.all(themes.flatMap((theme) => views.map((view) => shots(browser, view, theme))));
  }
  if (values.only !== "shots") {
    const what = values.only === "drag" ? "drag" : "camera";
    const builds = { after: url, ...(values.against && { before: await serve(resolve(values.against)) }) };
    const layout = await placesOf(browser);
    await timing(browser, builds, layout, what);
    if (what === "camera") await timing(browser, builds, layout, what, "links");
  }
} finally {
  await browser.close();
  for (const server of servers) server.close();
}
