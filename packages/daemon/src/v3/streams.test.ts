// A stream that the version before handed over (kept.ts): who may go on with it. restart.test.ts runs the handover
// itself, over real updates.
import { dlopen } from "bun:ffi";
import { once } from "node:events";
import { openSync, writeFileSync } from "node:fs";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { adopt } from "../kept.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { LanDoors } from "./lan-doors.ts";
import { ReachTable } from "./link.ts";
import { serveMesh } from "./mesh.ts";
import { opening } from "./opening.ts";
import { bindProxy, stopProxy } from "./plugins/compose-release.ts";
import { C, tempFolder } from "./testkit.ts";
import { tunnelGate } from "./tunnel-gate.ts";

const mac = process.platform === "darwin";
const dup = (socket: Socket) =>
  dlopen(mac ? "libSystem.dylib" : "libc.so.6", { dup: { args: ["i32"], returns: "i32" } }).symbols.dup(
    (socket as unknown as { _handle: { fd: number } })._handle.fd,
  );

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Both ends of one connection. The second one is that of the daemon, which never read from it. */
async function connection() {
  const server = createServer({ pauseOnConnect: true }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const outer = connect((server.address() as AddressInfo).port, "127.0.0.1");
  const [inner] = (await once(server, "connection")) as [Socket];
  server.close();
  const seen = { text: "", closed: false, socket: outer };
  outer.on("data", (data) => (seen.text += String(data)));
  outer.on("error", () => outer.destroy());
  outer.on("close", () => (seen.closed = true));
  onTestFinished(() => void outer.destroy());
  const fd = dup(inner);
  // The switch closes everything but the copy.
  inner.destroy();
  return { seen, fd };
}

/** Starts as after an update: the version before had this stream on the port, and its caller sends "early" meanwhile. */
async function handedOver(port: number, info: object) {
  const [near, far] = [await connection(), await connection()];
  const stream = { key: `tcp:127.0.0.1:${port}`, info, near: [near.fd, "Zmlyc3Qg"], far: [far.fd, ""] };
  const file = join(tempFolder(), "kept");
  writeFileSync(
    file,
    JSON.stringify({ files: [near.fd, far.fd], listeners: [], resting: [], children: [], streams: [stream] }),
  );
  adopt({ KITSHN_KEPT: String(openSync(file, "r")) });
  near.seen.socket.write("early ");
  return { caller: near.seen, app: far.seen };
}

const settled = () => Bun.sleep(200);
/** What the app got, and whether the caller still has the stream. */
const state = ({ caller, app }: Awaited<ReturnType<typeof handedOver>>) => [app.text, !caller.closed];

describe.skipIf(process.platform === "win32")("a stream of the tunnel gate", () => {
  const cardId = C("app");
  const hostname = "app.example.com";
  const ann = { verifier: "person" as const, externalId: "ann@x.io", passkey: false };
  const row = { ...ann, level: "view" as const, leafId: "ann" as never, needsPasskey: false };
  const table = { cardId, public: false, tunnelHosts: [hostname], rows: [row] };
  const audiences = [{ aud: "app", passkey: false }];

  async function start(openingMs = 5000, extra: object = {}) {
    const grants = new GrantTable();
    const access = new AccessTable();
    let policy = false;
    grants.authority = () => policy;
    const port = await freePort();
    const service = { kind: "port" as const, port: 4000 };
    const route = { plugin: "test", kind: "tunnel" as const, cardId, hostname, service };
    const routes = [route];
    const rules = { teamDomain: "team.example", card: { cardId, audiences } };
    const stream = await handedOver(port, { hostname, url: "/live", route, visitor: ann, rules, ...extra });
    const gate = await tunnelGate(grants, access, () => routes, port, undefined, opening(openingMs));
    onTestFinished(() => gate.stop());
    const allow = (next: object = {}, logins: object = {}) => {
      access.replace("team.example", [{ cardId, audiences: [{ ...audiences[0]!, ...logins }] }]);
      policy = true;
      grants.replace([{ ...table, ...next }], "1");
    };
    return { ...stream, grants, routes, allow };
  }

  it("waits for the policy, and then goes on where it was", async () => {
    const gate = await start();
    await settled();
    expect(state(gate)).toEqual(["", true]);
    gate.allow();
    await settled();
    expect(state(gate)).toEqual(["first early ", true]);
    gate.app.socket.write("answer");
    await settled();
    expect(gate.caller.text).toBe("answer");
    // From here on it is a stream like every other one.
    gate.grants.replace([{ ...table, rows: [] }], "2");
    await settled();
    expect([gate.caller.closed, gate.app.closed]).toEqual([true, true]);
  });

  it.each([
    ["the visitor lost the card", { rows: [] }, {}],
    ["the card lost the address", { tunnelHosts: [] }, {}],
    ["the visitor signed out everywhere", {}, { signedOutAt: 1 }],
  ])("passes no byte when %s meanwhile", async (_, next, logins) => {
    const gate = await start(600);
    gate.allow(next, logins);
    await Bun.sleep(900);
    expect(state(gate)).toEqual(["", false]);
    expect(gate.app.closed).toBe(true);
  });

  const now = Math.floor(Date.now() / 1000);
  const login = {
    iss: "https://team.example",
    email: ann.externalId,
    aud: "app",
    exp: now + 300,
    iat: now - 5,
  };
  const other = { passkeyBefore: now, passkeyFor: { emails: ["other@x.io"], after: now - 30 } };

  // A version from before the saved login wrote none.
  it.each([true, false])(
    "goes on after a change for somebody else, with a saved login: %s",
    async (saved) => {
      const stream = await start(5000, saved ? { login } : {});
      stream.allow();
      await settled();
      expect(state(stream)).toEqual(["first early ", true]);
      stream.allow({}, other);
      await settled();
      expect(state(stream)).toEqual(["first early ", saved]);
      stream.allow({}, { ...other, signedOutAt: now });
      await settled();
      expect(stream.caller.closed).toBe(true);
    },
  );

  it("starts with a changed proof for somebody else, and ends with a login that ended", async () => {
    const changed = await start(300, { login });
    changed.allow({}, other);
    const ended = await start(300, { login: { ...login, exp: now - 1 } });
    ended.allow();
    await Bun.sleep(500);
    expect(state(changed)).toEqual(["first early ", true]);
    expect(state(ended)).toEqual(["", false]);
  });

  it("passes no byte to another service, and none without a policy", async () => {
    const [moved, alone] = [await start(600), await start(600)];
    moved.routes[0] = { ...moved.routes[0]!, service: { kind: "port", port: 4001 } };
    moved.allow();
    await Bun.sleep(900);
    expect([state(moved), state(alone)]).toEqual([
      ["", false],
      ["", false],
    ]);
  });
});

describe.skipIf(process.platform === "win32")(
  "a stream of the mesh, of a LAN door and of a Compose app",
  () => {
    const peer = { cardId: C("shop"), machineId: "m1", address: "shop", local: true as const };

    it.each([
      ["goes on to the same app", [peer], 4000, ["first early ", true]],
      ["ends with the Wire", [], 4000, ["", false]],
      ["ends when the app moved", [peer], 4001, ["", false]],
    ])("of the mesh %s", async (_, peers, appPort, expected) => {
      const port = await freePort();
      const reach = new ReachTable();
      const host = `shop.kitshn.localhost:${port}`;
      const stream = await handedOver(port, {
        request: { method: "GET", url: "/live", headers: { host } },
        route: { cardId: "shop", href: "http://127.0.0.1:4000/live", unix: null },
      });
      const mesh = await serveMesh(port, {
        reach,
        token: () => null,
        log: () => {},
        localTargets: () => ({ kind: "port", port: appPort }),
        until: opening(600),
      });
      onTestFinished(() => mesh.stop());
      await settled();
      expect(state(stream)).toEqual(["", true]);
      reach.authority = () => true;
      reach.replace(peers);
      await Bun.sleep(700);
      expect(state(stream)).toEqual(expected);
    });

    it("of the mesh to another machine has the same name in the TLS helper as before", async () => {
      const port = await freePort();
      const reach = new ReachTable(() => true);
      reach.replace([{ cardId: C("shop"), machineId: "m2", address: "shop.example.com" }]);
      const host = `shop.kitshn.localhost:${port}`;
      const stream = await handedOver(port, {
        request: { method: "GET", url: "/live", headers: { host } },
        route: { cardId: "shop", href: "https://shop.example.com/live", unix: null },
        helped: "its-name",
      });
      const named: Array<[string, Socket]> = [];
      const mesh = await serveMesh(port, {
        reach,
        token: () => null,
        log: () => {},
        helper: {
          open: () => Promise.reject(new Error("no new stream")),
          idOf: () => undefined,
          goesOn: (id, socket) => void named.push([id, socket]),
        },
      });
      onTestFinished(() => mesh.stop());
      await settled();
      expect(state(stream)).toEqual(["first early ", true]);
      expect(named.map(([id, { destroyed }]) => [id, destroyed])).toEqual([["its-name", false]]);
      // The visitor leaves, and the helper has to hear of it.
      stream.caller.socket.destroy();
      await settled();
      expect(named[0]![1].destroyed).toBe(true);
    });

    it.each([
      ["goes on through the door of its card", "web", ["first early ", true]],
      ["ends when the port belongs to another card now", "db", ["", false]],
    ])("of a LAN door %s", async (_, cardId, expected) => {
      const port = await freePort();
      const service = { kind: "port" as const, port: 4000 };
      const stream = await handedOver(port, { cardId: "web", service });
      const doors = new LanDoors({
        host: "127.0.0.1",
        log: () => {},
        localService: () => service,
        until: opening(300),
      });
      onTestFinished(() => doors.stop());
      await doors.sync(new Map([[C(cardId), port]]));
      await Bun.sleep(500);
      expect(state(stream)).toEqual(expected);
    });

    it.each([
      ["goes on for its card, on the slot that it had", "web", ["first early ", true]],
      ["ends when the port belongs to another card now", "db", ["", false]],
    ])("of a Compose app %s", async (_, card, expected) => {
      const data = tempFolder();
      const port = await freePort();
      const stream = await handedOver(port, { cardId: "web" });
      onTestFinished(() => stopProxy(data, C(card)));
      // New callers go to another slot.
      await bindProxy(
        data,
        C(card),
        port,
        { port: await freePort(), has: async () => true, refuses: () => {} },
        true,
      );
      await settled();
      expect(state(stream)).toEqual(expected);
    });
  },
);
