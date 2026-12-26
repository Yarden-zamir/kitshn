// Two pages of the Site behind `kitshn try`, and the same Site framed by a page of another origin, all on loopback.
// Needs the packaged CLI (see README) and Chromium for Playwright. TILE_SHOTS=<folder> keeps screenshots.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { chromium } from "playwright";

const cli =
  process.env.KITSHN_CLI ?? new URL("../../../packages/kitshn/dist/kitshn.mjs", import.meta.url).pathname;
const shots = process.env.TILE_SHOTS;
const browser = await chromium.launch();

// A port that was free a moment ago; kitshn try takes no port 0.
async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function preview(identity, fn) {
  const proc = spawn(process.execPath, [cli, "try", "--port", String(await freePort())], {
    cwd: new URL(".", import.meta.url).pathname,
    env: { ...process.env, KITSHN_TRY_AS: identity },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(proc, "exit");
  try {
    let origin;
    for await (const line of createInterface({ input: proc.stdout })) {
      origin = line.match(/runs at (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      if (origin) break;
    }
    assert.ok(origin, "kitshn try printed its address");
    await fn(origin);
  } finally {
    proc.kill("SIGINT");
    await exited;
  }
}

const cell = (page, x, y) => page.getByRole("button", { name: new RegExp(`^Cell ${x}, ${y}:`) });

await preview("use", async (origin) => {
  const context = await browser.newContext();
  const [a, b] = [await context.newPage(), await context.newPage()];
  for (const page of [a, b]) {
    page.on("pageerror", (error) => assert.fail(error));
    await page.goto(origin);
    await page.getByText("Live", { exact: true }).waitFor();
  }

  // A stroke on one page shows on the other, and symmetry repaints both.
  await a.getByLabel("sea").check();
  await cell(a, 1, 2).click();
  await cell(b, 1, 2).and(b.locator('[aria-label$=": sea"]')).waitFor();
  await b.getByLabel("Symmetry").selectOption("quad");
  await cell(a, 6, 5).and(a.locator('[aria-label$=": sea"]')).waitFor();

  // A write from outside the page, as an agent's site.rows_mutate makes it, arrives live; a wrong one is named.
  await b.evaluate(async () => {
    const { default: kitshn } = await import("/_kitshn/sdk.js");
    await kitshn.collection("strokes").add({ x: 4, y: 4, color: "coral", epoch: 0 });
    await kitshn.collection("strokes").add({ x: 12, y: 0, color: "coral", epoch: 0 });
  });
  await cell(a, 4, 4).and(a.locator('[aria-label$=": coral"]')).waitFor();
  await a.getByText(/1 stroke broke a rule/).waitFor();
  if (shots) await a.screenshot({ path: `${shots}/tile-studio-live.png`, fullPage: true });

  // Take back the last own stroke, then a new canvas starts empty for both pages.
  await a.getByRole("button", { name: "Take back my last stroke" }).click();
  await a.getByRole("button", { name: "New canvas" }).click();
  await cell(b, 1, 2).and(b.locator('[aria-label$=": paper"]')).waitFor();

  // The same page in a frame of another origin: it starts, goes live and paints without top navigation.
  const host = createServer((_, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      `<!doctype html><title>Chat</title><p>A message with a Site card:</p>` +
        `<iframe title="Tile Studio" src="${origin}" width="900" height="700" referrerpolicy="no-referrer" ` +
        `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"></iframe>`,
    );
  }).listen(0, "127.0.0.1");
  await once(host, "listening");
  try {
    const chat = await context.newPage();
    await chat.goto(`http://localhost:${host.address().port}/`);
    const framed = chat.frameLocator("iframe");
    await framed.getByText(/^Live/).waitFor();
    await framed.getByLabel("leaf").check();
    await cell(framed, 0, 0).click();
    await cell(a, 0, 0).and(a.locator('[aria-label$=": leaf"]')).waitFor();
    if (shots) await chat.screenshot({ path: `${shots}/tile-studio-framed.png` });
  } finally {
    host.close();
  }
  await context.close();
});

// A reader watches live and cannot paint: the buttons are off and the Site itself refuses the write.
await preview("view", async (origin) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(origin);
  await page.getByText(/may watch, not paint/).waitFor();
  assert.equal(await cell(page, 0, 0).isDisabled(), true);
  const status = await page.evaluate(
    async () =>
      (
        await fetch("/_kitshn/data/strokes", {
          method: "POST",
          headers: { "x-kitshn-requested": "1", "content-type": "application/json" },
          body: JSON.stringify({ x: 0, y: 0, color: "ink", epoch: 0 }),
        })
      ).status,
  );
  assert.equal(status, 403);
  if (shots) await page.screenshot({ path: `${shots}/tile-studio-reader.png`, fullPage: true });
});

await browser.close();
console.log("tile-studio: live, framed and reader checks passed");
