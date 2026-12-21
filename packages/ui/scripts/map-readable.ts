// Screenshots and timings of the 21-Room demo map (`?demo=large`) of a built UI, to compare two builds:
//
//   pnpm --filter @kitshn/ui exec vite build --outDir /tmp/kmap/after
//   pnpm --filter @kitshn/ui exec node scripts/map-readable.ts --dist /tmp/kmap/after --out /tmp/kmap/shots [--only shots|timing]
//
// The timings are thread CPU time from a trace, so another load on the computer changes them little.
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Browser, type Page, chromium } from "playwright";

const { values } = parseArgs({
  options: {
    dist: { type: "string" },
    out: { type: "string", default: "/tmp/kmap/shots" },
    only: { type: "string" },
  },
});
if (!values.dist) throw new Error("Name the built UI with --dist.");
const dist = resolve(values.dist);
const out = resolve(values.out);
mkdirSync(out, { recursive: true });

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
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
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
const url = `http://127.0.0.1:${address.port}/?demo=large`;

const VIEWS = { laptop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;
type ViewName = keyof typeof VIEWS;
type Theme = "light" | "dark";

async function open(browser: Browser, view: ViewName, theme: Theme, lens?: "links") {
  const context = await browser.newContext({
    viewport: VIEWS[view],
    deviceScaleFactor: 2,
    colorScheme: theme,
    hasTouch: view === "phone",
    isMobile: view === "phone",
  });
  await context.addInitScript(
    ([lensId, shown]) => {
      localStorage.setItem("kitshn-theme", shown!);
      if (lensId)
        sessionStorage.setItem(
          "kitshn.ui.lens.v1",
          JSON.stringify({ id: lensId, kinds: { store: true, needs: true, peer: true } }),
        );
    },
    [lens ?? "", theme] as const,
  );
  const page = await context.newPage();
  await page.goto(url);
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
  for (const zoom of [45, 65, 100]) {
    await zoomTo(page, zoom);
    await shot(String(zoom));
  }
  await page.context().close();
  const links = await open(browser, view, theme, "links");
  await zoomTo(links, 65);
  await links.screenshot({ path: join(out, `${view}-links-${theme}.png`) });
  await links.context().close();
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

async function timing(browser: Browser, lens?: "links") {
  const page = await open(browser, "laptop", "light", lens);
  await zoomTo(page, 100);
  const runs: Record<string, Awaited<ReturnType<typeof traced>>[]> = {};
  for (let round = 0; round < 5; round += 1) {
    (runs["zoom 100-34-100 %"] ??= []).push(await traced(page, () => wheel(page, zoom)));
    await zoomTo(page, 60);
    (runs["pan at 60 %"] ??= []).push(await traced(page, () => wheel(page, pan)));
    await zoomTo(page, 100);
  }
  for (const [name, list] of Object.entries(runs)) {
    const median = (key: keyof (typeof list)[number]) =>
      list.map((run) => run[key]).sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
    const cells = (["script", "style", "layout", "paint", "raster", "longest"] as const).map(
      (key) => `${key} ${median(key).toFixed(1)}`,
    );
    console.log(`${lens ?? "clean"} · ${name} (${FRAMES} frames, CPU ms): ${cells.join(" · ")}`);
  }
  await page.context().close();
}

const browser = await chromium.launch();
try {
  if (values.only !== "timing") {
    const themes = ["light", "dark"] as const;
    const views = ["laptop", "phone"] as const;
    await Promise.all(themes.flatMap((theme) => views.map((view) => shots(browser, view, theme))));
  }
  if (values.only !== "shots") {
    await timing(browser);
    await timing(browser, "links");
  }
} finally {
  await browser.close();
  server.close();
}
