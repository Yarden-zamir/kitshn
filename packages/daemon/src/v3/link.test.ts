import { once } from "node:events";
import { type AddressInfo, connect, createServer } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ReachTable, linkListener, linkTarget } from "./link.ts";
import { C, until } from "./testkit.ts";
import { machine } from "./tls-helper.fixture.ts";

const reachOf = (address: string) => {
  const reach = new ReachTable(() => true);
  reach.replace([{ cardId: C("peer"), machineId: "m2", address }]);
  return reach;
};

describe("linkTarget (the direct path)", () => {
  it("goes to the bare hostname of the peer, with the path and query of the request", () => {
    expect(linkTarget(reachOf("peer.example.com"), new URL("http://link/peer/api/x?y=1"), "https")).toEqual({
      cardId: "peer",
      target: new URL("https://peer.example.com/api/x?y=1"),
    });
  });

  it("refuses an address that is no bare hostname, and never throws", () => {
    for (const address of [
      "https://evil.example.com",
      "evil.example.com/steal",
      "user@evil.example.com",
      "evil.example.com:8443",
      "evil example.com",
      "[::1",
    ])
      expect(linkTarget(reachOf(address), new URL("http://link/peer/x"), "https"), address).toMatchObject({
        status: 502,
      });
  });
});

describe("linkTarget (Sessions)", () => {
  it("reaches the session host of a place for its session path, and nothing else", () => {
    const reach = new ReachTable(() => true);
    const url = (path: string) => new URL(`http://link${path}`);
    expect(linkTarget(reach, url("/m1/session?pass=abc"), "https", "example.com")).toEqual({
      cardId: null,
      target: new URL("https://kitshn-s-m1.example.com/session?pass=abc"),
    });
    for (const [path, zone] of [
      ["/m1/session?pass=abc", null],
      ["/m1/other", "example.com"],
      ["/a.b/session", "example.com"],
      ["/M1/session", "example.com"],
    ] as const)
      expect(linkTarget(reach, url(path), "https", zone), path).toHaveProperty("error");
  });
});

describe("a WebSocket to another machine", () => {
  it("asks nothing for a caller that left before the TLS connection was up", async () => {
    const far = await machine("localhost");
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    onTestFinished(() => void vi.unstubAllEnvs());
    // The other machine answers the dial only when the caller is gone.
    const left = Promise.withResolvers<void>();
    let [dials, closed, asked] = [0, false, 0];
    const line = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (near) => {
      dials += 1;
      near.on("error", () => near.destroy()).on("close", () => (closed = true));
      void left.promise.then(() => {
        const on = connect({ port: far.port, host: "127.0.0.1", allowHalfOpen: true }).on("error", () => {});
        near.pipe(on).pipe(near);
      });
    }).listen(0, "127.0.0.1");
    const cardId = C("app");
    const reach = new ReachTable(() => true);
    reach.replace([{ cardId, machineId: "m2", address: "app.example.com" }]);
    await once(line, "listening");
    const target = new URL(`https://localhost:${(line.address() as AddressInfo).port}/ws`);
    const link = linkListener(() => ({ cardId, target }), {
      reach,
      token: () => ({ clientId: "id", clientSecret: "secret" }),
      log: () => {},
      silentMs: 30,
      through: async () => ((asked += 1), "yes"),
    });
    link.listener.listen(0, "127.0.0.1");
    await once(link.listener, "listening");
    onTestFinished(() => {
      link.stop();
      line.close();
    });
    const caller = connect((link.listener.address() as AddressInfo).port, "127.0.0.1");
    caller.write("GET /ws HTTP/1.1\r\nhost: app\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n");
    await until(() => dials === 1, "the dial");
    caller.resume().end();
    await until(() => caller.destroyed, "the caller left");
    left.resolve();
    await until(() => closed, "the end of the dial", 3000);
    await Bun.sleep(100);
    expect([far.seen.text, asked]).toEqual(["", 0]);
  });
});
