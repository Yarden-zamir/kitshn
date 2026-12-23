// Run pnpm --filter @kitshn/ui site-worker [firefox] [webkit]. Without a name it uses Chromium.
// A page of an app with `spa` must load the same with and without a service worker of the app. Only a real browser knows
// what it sends when a service worker passes a page on, so this asks `siteNavigation` with a real one.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { siteNavigation } from "@kitshn/core/paths";
import { chromium, firefox, webkit } from "playwright";

/** How apps pass a page on: as it is, changed, and asked for before the worker runs. */
const PASSES = {
  whole: "fetch(event.request)",
  changed: "fetch(event.request, { cache: 'no-store' })",
  preloaded: "event.preloadResponse.then((page) => page ?? fetch(event.request))",
};
const workerOf = (pass: string) => `
  addEventListener("install", () => skipWaiting());
  addEventListener("activate", (event) => event.waitUntil(
    Promise.resolve(registration.navigationPreload?.enable()).then(() => clients.claim())));
  addEventListener("fetch", (event) => { if (event.request.mode === "navigate") event.respondWith(${pass}); });`;

const server = createServer((request, response) => {
  const url = new URL(request.url!, "http://site.test");
  const pass = /^\/([a-z]+)\.js$/.exec(url.pathname)?.[1];
  if (pass !== undefined && Object.hasOwn(PASSES, pass)) {
    response.setHeader("content-type", "text/javascript");
    response.end(workerOf(PASSES[pass as keyof typeof PASSES]));
    return;
  }
  const headers = new Headers(Object.entries(request.headers).map(([name, value]) => [name, String(value)]));
  const page = url.pathname === "/" || siteNavigation({ url: url.href, method: request.method!, headers });
  response.writeHead(page ? 200 : 404, { "content-type": "text/html" });
  response.end(page ? "<!doctype html><title>The app</title>" : "Not found.");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://localhost:${(server.address() as AddressInfo).port}`;

const named = [firefox, webkit].filter((kind) => process.argv.includes(kind.name()));
try {
  for (const kind of named.length > 0 ? named : [chromium]) {
    const browser = await kind.launch();
    try {
      for (const pass of Object.keys(PASSES)) {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(origin);
        await page.evaluate(async (file) => {
          const inCharge = new Promise((resolve) =>
            navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }),
          );
          await navigator.serviceWorker.register(file);
          await inCharge;
        }, `/${pass}.js`);
        const label = `${kind.name()} ${pass}`;
        assert.equal((await page.goto(`${origin}/albums/7`))?.status(), 200, label);
        assert.equal((await page.reload())?.status(), 200, `${label}, loaded again`);
        assert.equal(await page.title(), "The app", label);
        // A call of a script with a wrong path still learns that nothing is there.
        assert.equal(await page.evaluate(async () => (await fetch("/albums/7")).status), 404, label);
        await context.close();
      }
      console.log(`${kind.name()} ${browser.version()}: a page loads through each service worker.`);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}
