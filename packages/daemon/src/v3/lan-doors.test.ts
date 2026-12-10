import { describe, expect, it, onTestFinished } from "vitest";
import { connect } from "node:net";
import { LanDoors, wantedDoors } from "./lan-doors.ts";
import { C } from "./testkit.ts";

/** A free TCP port of loopback. */
async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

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
});
