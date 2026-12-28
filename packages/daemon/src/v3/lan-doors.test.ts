import { mkdirSync, symlinkSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { freePort } from "../../../kitshn/src/try.ts";
import { LanDoors, wantedDoors } from "./lan-doors.ts";
import { C, tempFolder } from "./testkit.ts";

const ask = (port: number, text: string) =>
  new Promise<string>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => socket.write(text));
    let answer = "";
    socket.on("data", (chunk) => {
      answer += chunk.toString();
      socket.end();
    });
    socket.on("close", () => resolve(answer));
    socket.on("error", reject);
  });

describe("LAN doors", () => {
  it("takes the doors of the grant table: only cards with a lanPort", () => {
    expect([...wantedDoors([{ cardId: C("web"), lanPort: 8080 }, { cardId: C("db") }])]).toEqual([
      [C("web"), 8080],
    ]);
  });

  it("opens a door to the card's loopback port, reopens it on a new port, and closes it when the door goes", async () => {
    const echo = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: (socket, data) => void socket.write(`card got ${data.toString()}`) },
    });
    onTestFinished(() => echo.stop(true));
    const doors = new LanDoors({
      host: "127.0.0.1",
      log: () => {},
      localService: (cardId) => (cardId === "web" ? { kind: "port", port: echo.port } : null),
    });
    onTestFinished(() => doors.stop());
    const first = await freePort();
    await doors.sync(new Map([[C("web"), first]]));
    expect(doors.list()).toEqual([{ cardId: C("web"), port: first, problem: null }]);
    expect(await ask(first, "hi")).toBe("card got hi");

    const second = await freePort();
    await doors.sync(new Map([[C("web"), second]]));
    expect(await ask(second, "again")).toBe("card got again");
    await expect(ask(first, "gone")).rejects.toThrow();

    await doors.sync(new Map());
    expect(doors.list()).toEqual([]);
  });

  it("opens no door on the port of another card, and opens it once the port is free (K-824)", async () => {
    const logs: string[] = [];
    let holder: ReturnType<typeof C> | null = C("notes");
    const doors = new LanDoors({
      host: "127.0.0.1",
      log: (line) => logs.push(line),
      localService: () => null,
      holder: (asked, cardId) => (asked === port && cardId === "web" ? holder : null),
    });
    onTestFinished(() => doors.stop());
    const port = await freePort();
    const wanted = new Map([[C("web"), port]]);
    for (let twice = 0; twice < 2; twice++) await doors.sync(wanted);
    expect(doors.list()).toEqual([
      { cardId: C("web"), port, problem: expect.stringContaining("belongs to notes"), held: true },
    ]);
    expect(logs).toHaveLength(1);
    await expect(ask(port, "x")).rejects.toThrow();
    holder = null;
    await doors.sync(wanted);
    expect(doors.list()).toEqual([{ cardId: C("web"), port, problem: null }]);
    await doors.sync(new Map());
    expect(doors.list()).toEqual([]);
  });

  it("shows why a door cannot open, and drops a connection to a card that serves nothing", async () => {
    const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    onTestFinished(() => taken.stop(true));
    const doors = new LanDoors({ host: "127.0.0.1", log: () => {}, localService: () => null });
    onTestFinished(() => doors.stop());
    await doors.sync(new Map([[C("web"), taken.port]]));
    expect(doors.list()[0]?.problem).toContain("in use");
    const port = await freePort();
    await doors.sync(new Map([[C("idle"), port]]));
    expect(await ask(port, "x")).toBe("");
  });

  it("opens a door again once its port is free, after a bind that failed", async () => {
    const port = await freePort();
    const taken = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    const doors = new LanDoors({
      host: "127.0.0.1",
      log: () => {},
      localService: () => ({ kind: "port", port: echo.port }),
    });
    const echo = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: (socket, data) => void socket.write(`card got ${data.toString()}`) },
    });
    onTestFinished(() => echo.stop(true));
    onTestFinished(() => doors.stop());
    await doors.sync(new Map([[C("web"), port]]));
    expect(doors.list()[0]?.problem).toContain("in use");
    taken.stop(true);
    await doors.sync(new Map([[C("web"), port]]));
    expect(doors.list()).toEqual([{ cardId: C("web"), port, problem: null }]);
    expect(await ask(port, "back")).toBe("card got back");
  });

  it("swaps the ports of two cards in one sync, with an open connection on each", async () => {
    const card = (name: string) => {
      const server = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data: (socket, data) => void socket.write(`${name} got ${data.toString()}`) },
      });
      onTestFinished(() => server.stop(true));
      return server.port;
    };
    const ports = new Map([
      ["a", card("a")],
      ["b", card("b")],
    ]);
    const doors = new LanDoors({
      host: "127.0.0.1",
      log: () => {},
      localService: (cardId) => ({ kind: "port", port: ports.get(cardId)! }),
    });
    onTestFinished(() => doors.stop());
    const [one, two] = [await freePort(), await freePort()];
    await doors.sync(
      new Map([
        [C("a"), one],
        [C("b"), two],
      ]),
    );
    // A connection that stays open must not keep the port of its door.
    const held = connect({ host: "127.0.0.1", port: one });
    held.on("error", () => {});
    await new Promise((resolve) => held.once("connect", resolve));
    await doors.sync(
      new Map([
        [C("a"), two],
        [C("b"), one],
      ]),
    );
    expect(doors.list().toSorted((x, y) => (x.cardId < y.cardId ? -1 : 1))).toEqual([
      { cardId: C("a"), port: two, problem: null },
      { cardId: C("b"), port: one, problem: null },
    ]);
    expect(await ask(one, "hi")).toBe("b got hi");
    expect(await ask(two, "hi")).toBe("a got hi");
    held.destroy();
  });

  it("runs syncs that overlap one after the other, so a card takes a port that another door just left", async () => {
    const echo = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: (socket, data) => void socket.write(`card got ${data.toString()}`) },
    });
    onTestFinished(() => echo.stop(true));
    const doors = new LanDoors({
      host: "127.0.0.1",
      log: () => {},
      localService: () => ({ kind: "port", port: echo.port }),
    });
    onTestFinished(() => doors.stop());
    const [one, two] = [await freePort(), await freePort()];
    // The daemon starts a sync on each grant push and never waits for the one before.
    const first = doors.sync(new Map([[C("a"), one]]));
    const second = doors.sync(
      new Map([
        [C("a"), two],
        [C("b"), one],
      ]),
    );
    await Promise.all([first, second]);
    expect(doors.list().toSorted((x, y) => (x.cardId < y.cardId ? -1 : 1))).toEqual([
      { cardId: C("a"), port: two, problem: null },
      { cardId: C("b"), port: one, problem: null },
    ]);
    expect(await ask(one, "hi")).toBe("card got hi");
  });

  it("forwards a valid in-folder Unix socket and refuses an escaping Unix socket symlink (K-818)", async () => {
    const dir = tempFolder();
    const appDir = join(dir, "s");
    const slotDir = join(appDir, "a");
    const outsideDir = join(dir, "outside");
    mkdirSync(slotDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    let outsideHits = 0;
    const outsideSock = join(outsideDir, "secret.sock");
    const outside = Bun.listen({
      unix: outsideSock,
      socket: {
        data(socket) {
          outsideHits += 1;
          socket.write("SECRET");
        },
      },
    });
    onTestFinished(() => outside.stop(true));

    const appSock = join(slotDir, "default.sock");
    const app = Bun.listen({
      unix: appSock,
      socket: { data: (socket, data) => void socket.write(`unix got ${data.toString()}`) },
    });
    onTestFinished(() => app.stop(true));

    const validLink = join(appDir, "valid.sock");
    symlinkSync(join("a", "default.sock"), validLink);
    const escapedLink = join(appDir, "escaped.sock");
    symlinkSync(outsideSock, escapedLink);

    const doors = new LanDoors({
      host: "127.0.0.1",
      log: () => {},
      localService: (cardId) =>
        cardId === "good"
          ? { kind: "unix", path: validLink }
          : cardId === "evil"
            ? { kind: "unix", path: escapedLink }
            : null,
    });
    onTestFinished(() => doors.stop());
    const [goodPort, evilPort] = [await freePort(), await freePort()];
    await doors.sync(
      new Map([
        [C("good"), goodPort],
        [C("evil"), evilPort],
      ]),
    );
    expect(await ask(goodPort, "hi")).toBe("unix got hi");
    expect(await ask(evilPort, "hi")).toBe("");
    expect(outsideHits).toBe(0);
  });
});
