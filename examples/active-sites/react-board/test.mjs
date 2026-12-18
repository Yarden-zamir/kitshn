// Exercise the installed package and CLI with real HMR and real Site sockets, all on loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { chromium } from "playwright";
import { createServer } from "vite";

const browser = await chromium.launch();
const root = mkdtempSync(".hmr-");
for (const file of [
  "Board.tsx",
  "client.ts",
  "main.tsx",
  "index.html",
  "style.css",
  "vite.config.ts",
  "tsconfig.json",
])
  copyFileSync(file, root + "/" + file);
const vite = await createServer({ root, server: { host: "127.0.0.1", port: 0 } });
const source = readFileSync("Board.tsx", "utf8");
async function exercise(dev, identity) {
  const args = dev ? ["--upstream", vite.resolvedUrls.local[0]] : ["--no-build"];
  const proc = spawn(process.execPath, ["node_modules/kitshn/dist/kitshn.mjs", "try", ...args], {
    env: { ...process.env, KITSHN_TRY_AS: identity },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(proc, "exit");
  const context = await browser.newContext();
  try {
    let origin;
    for await (const line of createInterface({ input: proc.stdout })) {
      console.log(line);
      origin = line.match(/runs at (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      if (origin) break;
    }
    assert.ok(origin);
    const first = await context.newPage();
    const sockets = [];
    const reads = [];
    first.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === "/_kitshn/me" || path === "/_kitshn/data/notes") reads.push(path);
    });
    first.on("websocket", (ws) => sockets.push(ws.url()));
    first.on("pageerror", (error) => console.error(error));
    await first.goto(origin);
    await first.getByText("No notes yet.").waitFor();
    await first.getByText(identity, { exact: true }).waitFor();
    // Wait for the actual SDK socket to open and for reads triggered by its first connected event.
    await first.evaluate(async () => {
      const { onEvent } = await import("/_kitshn/sdk.js");
      await new Promise((resolve) => {
        const stop = onEvent((event) => {
          if (event.type === "connected") {
            stop();
            resolve();
          }
        });
      });
    });
    await first.waitForLoadState("networkidle");
    console.log("Initial reads", dev ? "Vite" : "dist", identity, JSON.stringify(reads));
    assert.deepEqual(reads, ["/_kitshn/me", "/_kitshn/data/notes"]);
    if (identity === "view") {
      await first.getByText("Read only").waitFor();
      assert.equal(await first.getByRole("button", { name: "Add note" }).count(), 0);
      const status = await first.evaluate(
        async () =>
          (
            await fetch("/_kitshn/data/notes", {
              method: "POST",
              headers: { "x-kitshn-requested": "1", "Content-Type": "application/json" },
              body: JSON.stringify({ text: "refused" }),
            })
          ).status,
      );
      assert.equal(status, 403);
    } else {
      const second = await context.newPage();
      await second.goto(origin);
      await second.getByText("No notes yet.").waitFor();
      for (const [author, reader, text] of [
        [first, second, "Water the basil"],
        [second, first, "Mail is on the table"],
      ]) {
        await author.getByLabel("Note", { exact: true }).fill(text);
        await author.getByRole("button", { name: "Add note" }).click();
        await reader.getByText(text).waitFor();
      }
      assert.ok(sockets.some((url) => url.startsWith(origin.replace("http:", "ws:") + "_kitshn/live")));
      if (dev) {
        assert.ok(sockets.some((url) => url.startsWith(origin.replace("http:", "ws:") + "?")));
        await first.getByLabel("Note", { exact: true }).fill("unsent");
        writeFileSync(root + "/Board.tsx", source.replace("House notes", "Kitchen notes"));
        await first.getByRole("heading", { name: "Kitchen notes" }).waitFor();
        assert.equal(await first.getByLabel("Note", { exact: true }).inputValue(), "unsent");
        await first.route("**/_kitshn/me", (route) => route.fulfill({ status: 503, json: {} }), { times: 1 });
        await first.evaluate(() => window.dispatchEvent(new Event("focus")));
        await first.getByRole("alert").first().waitFor();
        assert.equal(await first.getByLabel("Note", { exact: true }).inputValue(), "unsent");
        await first.evaluate(() => window.dispatchEvent(new Event("focus")));
        await first.getByRole("alert").first().waitFor({ state: "hidden" });
      }
    }
    if (!dev && process.env.CAPTURE_DIR) {
      for (const [width, height] of [
        [960, 680],
        [390, 844],
      ]) {
        for (const colorScheme of ["light", "dark"]) {
          await first.setViewportSize({ width, height });
          await first.emulateMedia({ colorScheme });
          assert.ok(await first.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          await first.screenshot({
            path: `${process.env.CAPTURE_DIR}/${identity}-${width}-${colorScheme}.png`,
          });
        }
      }
    }
    console.log("PASS", dev ? "Vite" : "dist", identity);
  } finally {
    await context.close();
    proc.kill("SIGTERM");
    await exited;
  }
}
try {
  await vite.listen();
  for (const dev of [true, false]) for (const identity of ["use", "view"]) await exercise(dev, identity);
} finally {
  await vite.close();
  await browser.close();
  rmSync(root, { recursive: true, force: true });
}
