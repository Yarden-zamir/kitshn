import { once } from "node:events";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { cut, endTogether, onceOver } from "./ends.ts";
import { until } from "./v3/testkit.ts";

const MB = 1_000_000;
const IDLE_MS = 600;

/** A connection of the daemon (`inner`) and who is at its other end (`outer`), who closes only when the test says so. */
async function side() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const outer = connect({ port, host: "127.0.0.1", allowHalfOpen: true }).on("error", () => {});
  const [inner] = (await once(server, "connection")) as [Socket];
  server.close();
  onTestFinished(() => {
    outer.destroy();
    inner.destroy();
  });
  return { inner, outer };
}
/** A visitor and an app with the daemon between them. */
async function pair() {
  const [visitor, app] = [await side(), await side()];
  endTogether(visitor.inner, app.inner, IDLE_MS);
  visitor.inner.pipe(app.inner).pipe(visitor.inner);
  return { visitor, app };
}
/** As much as the system does not take by itself, so it waits in the daemon. */
const LARGE = 20 * MB;
/** The app sent its last bytes and left. All of them wait in the daemon, for a visitor that reads nothing yet. */
async function lastBytes(leaves: (app: Socket) => void = (app) => app.end(), size = LARGE) {
  const { visitor, app } = await pair();
  visitor.outer.pause();
  app.inner.unpipe(visitor.inner);
  for (let sent = 0; sent < size; sent += 50_000) visitor.inner.write(Buffer.alloc(50_000, 1));
  leaves(app.outer);
  app.inner.resume();
  await until(() => app.inner.destroyed, "the app left");
  expect(visitor.inner.writableLength).toBeGreaterThan(size / 2);
  return visitor;
}
/** Reads it all, `rate` bytes a millisecond, and closes at the end. */
async function read({ outer }: { outer: Socket }, rate = Infinity) {
  let arrived = 0;
  outer.on("data", ({ length }) => {
    arrived += length;
    if (rate === Infinity) return;
    outer.pause();
    setTimeout(() => outer.resume(), length / rate);
  });
  outer.on("end", () => outer.end()).resume();
  await until(() => outer.destroyed, "the end", 10_000);
  return arrived;
}

describe("the end of two connections that carry one stream", () => {
  it("waits as long as the visitor takes something, also when it sends a lot", async () => {
    const visitor = await lastBytes((app) => app.end(), 3 * LARGE);
    const began = performance.now();
    const talk = setInterval(() => visitor.outer.writable && visitor.outer.write(Buffer.alloc(300_000)), 10);
    onTestFinished(() => clearInterval(talk));
    expect(await read(visitor, 30_000)).toBe(3 * LARGE);
    // All of it took longer than one may take nothing.
    expect(performance.now() - began).toBeGreaterThan(2 * IDLE_MS);
  }, 15_000);

  it.each([
    ["only waits", false],
    ["talks all the time", true],
  ])("ends for a visitor that takes nothing and %s", async (_, talks) => {
    const { inner, outer } = await lastBytes();
    const left = performance.now();
    const talk = talks ? setInterval(() => outer.write("x"), 20) : undefined;
    onTestFinished(() => clearInterval(talk));
    await until(() => inner.destroyed, "the end", 5000);
    expect(performance.now() - left).toBeGreaterThan(IDLE_MS - 100);
    expect(performance.now() - left).toBeLessThan(IDLE_MS * 3);
  });

  it("ends at once when the daemon takes the visitor away in that time", async () => {
    const visitor = await lastBytes();
    visitor.inner.destroy();
    expect(await read(visitor)).toBeLessThan(LARGE / 2);
  });

  it("closes the app at once when the daemon takes the visitor away, and the other way round", async () => {
    for (const [gone, other] of [
      ["visitor", "app"],
      ["app", "visitor"],
    ] as const) {
      const both = await pair();
      both[gone].inner.destroy();
      await until(() => both[other].inner.destroyed, `the end of the ${other}`, IDLE_MS / 3);
    }
  });

  it("counts until both are gone, so whoever takes the access away also stops the last bytes of a visitor", async () => {
    const { visitor, app } = await pair();
    let over = false;
    onceOver(visitor.inner, () => (over = true));
    app.outer.pause();
    // As at a visitor who sent it all and left: it waits in the daemon.
    for (let sent = 0; sent < LARGE; sent += 50_000) app.inner.write(Buffer.alloc(50_000, 1));
    visitor.outer.resume().on("end", () => {});
    visitor.outer.end();
    await until(() => visitor.inner.destroyed, "the visitor left");
    await Bun.sleep(50);
    expect([app.inner.destroyed, over]).toEqual([false, false]);
    cut(visitor.inner);
    expect(await read(app)).toBeLessThan(LARGE / 2);
    expect(over).toBe(true);
  });

  it.each([
    ["left", (visitor: Socket) => visitor.end()],
    ["broke off", (visitor: Socket) => visitor.destroy()],
  ])("does not let an app send for long to a visitor that %s", async (_, leaves) => {
    const { visitor, app } = await pair();
    let sent = 0;
    const more = () => {
      while (!app.outer.destroyed && app.outer.write(Buffer.alloc(64 * 1024))) sent += 64 * 1024;
    };
    app.outer.on("drain", more);
    more();
    visitor.outer.resume();
    await until(() => sent > 5 * MB, "a download");
    leaves(visitor.outer);
    await until(() => app.inner.destroyed, "the end", IDLE_MS / 2);
  });

  it("brings the last bytes of a visitor to a slow app", async () => {
    const { visitor, app } = await pair();
    app.outer.pause();
    visitor.outer.on("end", () => {}).resume();
    visitor.outer.end(Buffer.alloc(LARGE, 1));
    // It still answers a visitor that left.
    visitor.inner.once("close", () => app.outer.write(Buffer.alloc(2 * MB)));
    expect(await read(app, 20_000)).toBe(LARGE);
  }, 15_000);

  it("brings what came from an app that broke off, and then a reset", async () => {
    const visitor = await lastBytes((app) => app.resetAndDestroy());
    let problem = "";
    visitor.outer.on("error", ({ code }: NodeJS.ErrnoException) => (problem = code ?? "error"));
    // Bun forgets what it did not read before a reset, so this one reads at once.
    expect(await read(visitor)).toBe(LARGE);
    expect(problem).toBe("ECONNRESET");
  });

  it("waits with the reset until a slow visitor has everything", async () => {
    const visitor = await lastBytes((app) => app.resetAndDestroy());
    let reset = 0;
    visitor.inner.once("close", () => (reset = performance.now()));
    await Bun.sleep(IDLE_MS / 2);
    expect([reset, visitor.inner.writableEnded]).toEqual([0, false]);
    await read(visitor);
    expect(reset).toBeGreaterThan(0);
  });

  it("waits with the reset also for what only the system still holds", async () => {
    /** Writes to a visitor that reads nothing, up to `most` or until the system takes no more. */
    const fill = async (most = Infinity) => {
      const both = await pair();
      both.visitor.outer.pause();
      let sent = 0;
      for (; sent < most && both.visitor.inner.writableLength === 0; sent += 20_000) {
        both.visitor.inner.write(Buffer.alloc(20_000));
        await Bun.sleep(2);
      }
      return { ...both, sent, whole: both.visitor.inner.writableLength === 0 };
    };
    // A little less than it takes. That is not always the same.
    let filled = await fill();
    for (let i = 0; i < 10 && !filled.whole; i++) filled = await fill((await fill()).sent - 60_000);
    expect(filled.whole).toBe(true);
    const { visitor, app } = filled;
    app.outer.resetAndDestroy();
    await until(() => app.inner.destroyed, "the break");
    await Bun.sleep(IDLE_MS / 3);
    expect(visitor.inner.destroyed).toBe(false);
    await read(visitor);
    expect(visitor.inner.destroyed).toBe(true);
  }, 15_000);

  it("ends without a reset after an app that finished", async () => {
    const visitor = await lastBytes();
    let problem = "";
    visitor.outer.on("error", ({ code }: NodeJS.ErrnoException) => (problem = code ?? "error"));
    expect(await read(visitor)).toBe(LARGE);
    expect(problem).toBe("");
  });
});
