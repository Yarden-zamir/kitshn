// Run pnpm --filter @kitshn/edge dev-start. It starts the local server with the command of docs/README.md and opens the
// map as an owner. The tests replace the entry of the Worker or call it directly, so only this notices when the runtime
// refuses the entry itself.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const dir = mkdtempSync(join(tmpdir(), "kitshn-dev-"));
const origin = `http://localhost:${await freePort()}`;
// In place of `.dev.vars` and the saved map, so a run leaves the ones of this checkout alone.
writeFileSync(join(dir, "vars"), "DEV_IDENTITY=owner@example.com\nDEV_DEMO=1\n");
const options = ["--env-file", join(dir, "vars"), "--persist-to", join(dir, "state")];
const server = spawn("pnpm", ["run", "dev:v3", "--port", new URL(origin).port, ...options], {
  cwd: join(import.meta.dirname, ".."),
  stdio: ["ignore", "inherit", "inherit"],
  detached: true,
});
let ended = false;
const end = new Promise<void>((resolve) =>
  server.on("exit", () => {
    ended = true;
    resolve();
  }),
);

/** The first answer of the server. The build of the UI runs before it. */
async function firstPage(): Promise<Response> {
  const until = Date.now() + 180_000;
  while (Date.now() < until) {
    assert(!ended, "The local server ended before it answered. Its error is above.");
    const page = await fetch(origin).catch(() => null);
    if (page !== null) return page;
    await sleep(250);
  }
  throw new Error("The local server did not answer within 3 minutes.");
}

try {
  const page = await firstPage();
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.match(html, /<title>kitshn<\/title>/, "The address does not show the map.");
  const script = /<script type="module"[^>]* src="([^"]+)"/.exec(html)?.[1];
  assert(script, "The page of the map names no script.");
  const code = await fetch(new URL(script, origin));
  assert.match(code.headers.get("content-type") ?? "", /javascript/, `${script} is no script.`);

  const state = await fetch(`${origin}/api/state`);
  assert.equal(state.status, 200, "DEV_IDENTITY does not sign in.");
  const { cards } = (await state.json()) as { cards: unknown[] };
  assert(cards.length > 0, "DEV_DEMO does not fill the map.");
  console.log(`The local server shows the map at ${origin} with ${cards.length} Cards of the demo.`);
} finally {
  // The whole group: pnpm, Wrangler and the runtime.
  if (!ended) process.kill(-server.pid!, "SIGTERM");
  await end;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
