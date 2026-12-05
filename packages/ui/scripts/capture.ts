// Screenshots of the v3 UI for pull requests, from the built-in demo source (`?demo=1`, no Worker):
//
//   pnpm --filter @kitshn/ui capture [--out <dir>] [--port <n>]
//
// It starts `vite dev` on 127.0.0.1 (a free port unless --port names one), takes each shot in Chromium, and stops the server. Files land in --out,
// by default /tmp/kitshn-v3-captures, as `<view>-<shot>-<theme>.png`. Do not commit them.
// Chromium comes once with `pnpm --filter @kitshn/ui exec playwright install chromium`.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Page, chromium } from "playwright";

type Theme = "light" | "dark";
type Lod = "overview" | "full";
interface View {
  readonly name: "desktop" | "mobile";
  readonly width: number;
  readonly height: number;
  readonly themes: readonly Theme[];
  readonly shots: readonly Shot[];
}
type Shot = "fit" | "full" | "overview" | "settings";

const VIEWS: readonly View[] = [
  {
    name: "desktop",
    width: 1440,
    height: 900,
    themes: ["light", "dark"],
    shots: ["fit", "full", "overview", "settings"],
  },
  { name: "mobile", width: 390, height: 844, themes: ["light", "dark"], shots: ["fit"] },
];

const { values } = parseArgs({
  options: { out: { type: "string" }, port: { type: "string" } },
  strict: true,
});
// pnpm runs the script in packages/ui; INIT_CWD is the folder where you typed the command.
const here = process.env["INIT_CWD"] ?? process.cwd();
const out = resolve(here, values.out ?? "/tmp/kitshn-v3-captures");
const port = values.port === undefined ? 0 : Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port ${values.port} is no port.`);
mkdirSync(out, { recursive: true });

/** Probes `wanted` (0 = any free port) on 127.0.0.1 so an explicit busy `--port` fails fast instead of hitting another server. */
const reservePort = (wanted: number) =>
  new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(wanted, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address ? done(address.port) : fail(new Error("no free port")),
      );
    });
  });

/** `vite dev` in its own process group, so `stop` also ends the children that Vite starts. */
async function devServer() {
  const chosen = await reservePort(port);
  const child = spawn(
    "npx",
    ["--no", "vite", "dev", "--host", "127.0.0.1", "--port", String(chosen), "--strictPort"],
    { cwd: resolve(import.meta.dirname, ".."), detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error("vite dev did not start.");
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const stop = async () => {
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        // The group ended already.
      }
    };
    kill("SIGTERM");
    const late = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((done) => setTimeout(() => done(true), 5000)),
    ]);
    if (late) kill("SIGKILL");
  };
  process.once("exit", () => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group ended already.
    }
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => process.exit(signal === "SIGINT" ? 130 : 143));
  let log = "";
  const onLog = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-4000);
  };
  child.stdout.on("data", onLog);
  child.stderr.on("data", onLog);
  let gone = false;
  void exited.then(() => {
    gone = true;
  });
  const url = `http://127.0.0.1:${chosen}/`;
  for (let tries = 0; tries < 120; tries++) {
    if (gone) throw new Error(`vite dev exited before it answered:\n${log}`);
    const up = await fetch(url).then(
      (answer) => answer.ok,
      () => false,
    );
    if (up) return { url, stop };
    await new Promise((done) => setTimeout(done, 500));
  }
  await stop();
  throw new Error(`vite dev did not answer within a minute:\n${log}`);
}

/** Clicks a zoom button until the map shows `lod`; each click zooms by 1.2 around the centre. */
async function zoomTo(page: Page, lod: Lod) {
  const map = page.locator(".map[data-lod]");
  const button = page.getByRole("button", { name: lod === "overview" ? "Zoom out" : "Zoom in" });
  for (let clicks = 0; clicks < 20; clicks++) {
    if ((await map.getAttribute("data-lod")) === lod) return;
    await button.click();
  }
  throw new Error(`The map did not reach the ${lod} detail level after 20 zoom clicks.`);
}

async function shoot(page: Page, shot: Shot) {
  const fit = page.getByRole("button", { name: "Fit", exact: true });
  await fit.click();
  if (shot === "full" || shot === "overview") {
    await page.waitForTimeout(350);
    await zoomTo(page, shot);
  }
  if (shot === "settings") {
    await page.getByRole("button", { name: "Panels ▾" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "Settings" }).waitFor();
  }
  // Pan and zoom ease in; let the last frame settle.
  await page.waitForTimeout(400);
}

const server = await devServer();
const browser = await chromium.launch();
const files: string[] = [];
try {
  for (const view of VIEWS) {
    for (const theme of view.themes) {
      for (const shot of view.shots) {
        const context = await browser.newContext({
          viewport: { width: view.width, height: view.height },
          deviceScaleFactor: 2,
          colorScheme: theme,
          ...(view.name === "mobile" ? { isMobile: true, hasTouch: true } : {}),
        });
        // A sandboxed preview iframe throws on `localStorage`, so the theme goes to the top window only.
        await context.addInitScript((value) => {
          if (window === window.top) localStorage.setItem("kitshn-theme", value);
        }, theme);
        const page = await context.newPage();
        await page.goto(`${server.url}?demo=1`);
        await page.getByRole("application", { name: "Rooms map" }).waitFor();
        await page.waitForLoadState("networkidle");
        await shoot(page, shot);
        const file = resolve(out, `${view.name}-${shot}-${theme}.png`);
        await page.screenshot({ path: file });
        files.push(file);
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await server.stop();
}
console.log(files.join("\n"));
