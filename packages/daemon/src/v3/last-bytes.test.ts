// An app sends its last bytes and closes, while a slow visitor still reads. Every way of a visitor to an app of this
// machine has to bring all of it.
import { once } from "node:events";
import { type IncomingMessage, get } from "node:http";
import { type AddressInfo, connect, createServer } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { AccessTable, GrantTable } from "./grants.ts";
import { LanDoors } from "./lan-doors.ts";
import { ReachTable } from "./link.ts";
import { serveMesh } from "./mesh.ts";
import { bindProxy, stopProxy } from "./plugins/compose-release.ts";
import { C, tempFolder, until } from "./testkit.ts";
import { tunnelGate } from "./tunnel-gate.ts";

const HOST = "127.0.0.1";
const MB = 1_000_000;
const cardId = C("app");
const portOf = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
async function freePort() {
  const server = createServer().listen(0, HOST);
  await once(server, "listening");
  const port = portOf(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

type Kind = "TCP" | "HTTP" | "WebSocket";
const HEAD = {
  TCP: () => "",
  HTTP: (size: number) => `HTTP/1.1 200 OK\r\ncontent-length: ${size}\r\nconnection: close\r\n\r\n`,
  WebSocket: () => "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n",
};

/** An app that answers whoever says something with `size` bytes and closes. */
async function app(kind: Kind, size: number) {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.on("data", () => {});
      socket.write(HEAD[kind](size));
      socket.end(Buffer.alloc(size, 65));
    });
  }).listen(0, HOST);
  await once(server, "listening");
  onTestFinished(() => void server.close());
  return portOf(server);
}

interface Way {
  readonly port: number;
  readonly host: string;
  /** Takes the access away. Whoever reaches a Compose port may use it. */
  readonly forbid?: () => unknown;
}
const service = (port: number) => ({ kind: "port" as const, port });
const WAYS: Record<string, (app: number) => Promise<Way>> = {
  async "a LAN door"(app) {
    const port = await freePort();
    const doors = new LanDoors({ host: HOST, log: () => {}, localService: () => service(app) });
    onTestFinished(() => doors.stop());
    await doors.sync(new Map([[cardId, port]]));
    return { port, host: "app", forbid: () => doors.sync(new Map()) };
  },
  async "a Compose port"(app) {
    const [data, port] = [tempFolder(), await freePort()];
    onTestFinished(() => stopProxy(data, cardId));
    await bindProxy(data, cardId, port, app);
    return { port, host: "app" };
  },
  async "the tunnel gate"(app) {
    const [grants, access, hostname] = [new GrantTable(), new AccessTable(), "app.example.com"];
    const open = (isPublic: boolean) =>
      grants.replace([{ cardId, public: isPublic, tunnelHosts: [hostname], rows: [] } as never], "h");
    open(true);
    const route = { plugin: "test", kind: "tunnel" as const, cardId, hostname, service: service(app) };
    const gate = await tunnelGate(grants, access, () => [route], 0);
    onTestFinished(() => gate.stop());
    return { port: gate.port, host: hostname, forbid: () => open(false) };
  },
  async "the mesh"(app) {
    const port = await freePort();
    const reach = new ReachTable(() => true);
    reach.replace([{ cardId, machineId: "m1", address: "app", local: true }]);
    const options = { reach, token: () => null, log: () => {}, localTargets: () => service(app) };
    const mesh = await serveMesh(port, options);
    onTestFinished(() => mesh.stop());
    return { port, host: `app.kitshn.localhost:${port}`, forbid: () => reach.replace([]) };
  },
};

/** The bytes of the answer for a visitor of this kind, without its head. */
async function answerOf({ port, host }: Way, kind: Kind) {
  if (kind === "HTTP") {
    // It reads the marks of a chunked answer, too.
    const [answer] = (await once(get({ host: HOST, port, headers: { host }, agent: false }), "response")) as [
      IncomingMessage,
    ];
    return { bytes: answer, socket: answer.socket, early: 0 };
  }
  const socket = connect(port, HOST);
  if (kind === "TCP") return (socket.write("hello"), { bytes: socket, socket, early: 0 });
  socket.write(`GET / HTTP/1.1\r\nhost: ${host}\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`);
  const [first] = (await once(socket, "data")) as [Buffer];
  return { bytes: socket, socket, early: first.length - first.indexOf("\r\n\r\n") - 4 };
}

/** Reads `rate` bytes a second to the end. `talks`: it also sends something all the time. */
async function visit(way: Way, kind: Kind, rate: number, talks = false) {
  const { bytes, socket, early } = await answerOf(way, kind);
  onTestFinished(() => void socket.destroy());
  const seen = { arrived: early, problem: "" };
  bytes.on("data", ({ length }: Buffer) => {
    seen.arrived += length;
    bytes.pause();
    setTimeout(() => bytes.resume(), (length / rate) * 1000);
  });
  const talk = talks ? setInterval(() => socket.writable && socket.write("x"), 5) : undefined;
  bytes.on("error", ({ code }: NodeJS.ErrnoException) => (seen.problem = code ?? "error"));
  const end = new Promise((resolve) => bytes.once("close", resolve)).then(() => clearInterval(talk));
  return { seen, end };
}

const CASES = Object.keys(WAYS).flatMap((way) =>
  (["TCP", "HTTP", "WebSocket"] as const)
    .filter((kind) => (kind === "TCP") === (way === "a LAN door" || way === "a Compose port"))
    .flatMap((kind) => (kind === "HTTP" ? [false] : [false, true]).map((talks) => ({ way, kind, talks }))),
);

describe.skipIf(process.platform === "win32")("the last bytes of an app", () => {
  it.each(CASES)(
    "all arrive through $way over $kind, also when a visitor talks: $talks",
    async (run) => {
      for (const [size, rate] of [
        [8 * MB, 20 * MB],
        [200 * MB, 200 * MB],
      ] as const) {
        const way = await WAYS[run.way]!(await app(run.kind, size));
        const { seen, end } = await visit(way, run.kind, rate, run.talks);
        await end;
        expect({ missing: size - seen.arrived, problem: seen.problem }).toEqual({ missing: 0, problem: "" });
      }
    },
    30_000,
  );

  it.each(CASES.filter(({ way, talks }) => way !== "a Compose port" && !talks))(
    "do not arrive through $way over $kind once the access ended, also for a slow visitor",
    async ({ way: name, kind }) => {
      const size = 40 * MB;
      const way = await WAYS[name]!(await app(kind, size));
      const { seen, end } = await visit(way, kind, 5 * MB);
      await until(() => seen.arrived > MB, "a part of it", 5000);
      await way.forbid!();
      const { arrived } = seen;
      await end;
      // Only what the system had already.
      expect(seen.arrived - arrived).toBeLessThan(8 * MB);
    },
    15_000,
  );
});
