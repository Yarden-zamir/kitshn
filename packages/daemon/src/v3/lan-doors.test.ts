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
});
