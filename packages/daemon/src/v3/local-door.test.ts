import { type JobId, PASS_TTL_MS, SESSION_CLOSE, newPassId } from "@kitshn/core/client";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { type Socket, connect as connectTcp, createServer } from "node:net";
import { connect as connectTls } from "node:tls";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type OpenSocket,
  Session as ClientSession,
  pumpJob,
  sessionKey,
  webSocket,
} from "../../../kitshn/src/v3/session.ts";
import { runJobSession } from "../../../kitshn/src/v3/remote.ts";
import { Jobs } from "./jobs.ts";
import { LocalDoor } from "./local-door.ts";
import type { LocalDoorAt, Service } from "./protocol.ts";
import { type MachinePlugin, PluginHost } from "./plugin.ts";
import { SessionServer } from "./sessions.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";

const demo: MachinePlugin = {
  name: "demo",
  version: "1.0.0",
  capability: { targets: ["place"] },
  ops: {
    "demo.bulk": {
      mode: "session",
      level: "use",
      async open(_context, io) {
        await io.write(Buffer.alloc(2 * 1024 * 1024, 77), "stdout");
        return { code: 0, signal: null };
      },
    },
    /** As large as `size` says. No block is like another, so a missing one shows. */
    "demo.large": {
      mode: "session",
      level: "use",
      async open(_context, io) {
        for (const block of blocks()) await io.write(block, "stdout");
        return { code: 0, signal: null };
      },
    },
    "demo.hello": {
      mode: "session",
      level: "use",
      async open(_context, io) {
        await io.write(new TextEncoder().encode("hello"), "stdout");
        return { code: 0, signal: null };
      },
    },
    "demo.wait": {
      mode: "session",
      level: "use",
      open: ({ signal }) =>
        new Promise((done) => signal?.addEventListener("abort", () => done({ code: 1, signal: null }))),
    },
  },
};
const HOST = "127.0.0.1";
const BLOCK = 1024 * 1024;
let size = 0;
function* blocks() {
  const block = Buffer.alloc(BLOCK, 7);
  for (let i = 0; i < size / BLOCK; i++) {
    block.writeUInt32LE(i);
    yield block;
  }
}
const freePort = () => Bun.listen({ hostname: HOST, port: 0, socket: { data() {} } });

/** What kitshn heard on one connection. */
const listener = () => {
  const said: (LocalDoorAt | null)[] = [];
  return { said, localNetwork: (at: LocalDoorAt | null) => (said.push(at), true) };
};

/** A session endpoint with its door to the local network, here the loopback address. */
async function machine(options: { service?: Service; host?: string } = {}) {
  const data = tempFolder();
  const redeemed: string[] = [];
  const reports: string[] = [];
  const jobs = new Jobs({
    data,
    shimCommand: async () => ["false"],
    log: () => {},
    report: (jobId, event) => (reports.push(`${jobId} ${event.kind}`), true),
  });
  const state = { lease: true, wanted: true, addresses: [HOST], op: "demo.hello" };
  const logs: string[] = [];
  const server = new SessionServer({
    generation: () => "g",
    authorized: () => state.lease,
    jobs,
    host: new PluginHost([demo]),
    redeem: async ({ passId }) => {
      // As the Worker does: one Pass opens one Session.
      if (redeemed.includes(passId)) throw new Error("the Pass is used");
      redeemed.push(passId);
      const spec = { kind: "op", op: state.op, cardId: C("box"), caller: owner, input: {} } as const;
      return { jobId: `j${redeemed.length}` as JobId, spec };
    },
    log: () => {},
    home: data,
  });
  server.listen({ port: 0 });
  const free = freePort();
  const { port } = free;
  free.stop(true);
  const service = server.service as { kind: "port"; port: number };
  const door = new LocalDoor({
    service: options.service ?? service,
    port,
    wanted: () => state.wanted && state.lease,
    log: (line) => logs.push(line),
    addresses: () => state.addresses,
  });
  onTestFinished(() => {
    door.close();
    server.stop();
    jobs.close();
  });
  const kitshn = listener();
  await door.tell(kitshn);
  const at = kitshn.said[0]!;
  let names = 0;
  /** A grant as kitshn gives it, for a caller that the machine expects. */
  const grant = (change: { certificate?: string; name?: string; tunnel?: string } = {}) => {
    const name = `n${++names}.local.invalid`;
    door.expect(name);
    const pass = newPassId();
    return {
      pass,
      jobId: "j" as JobId,
      placeId: C("box"),
      direct: `${change.tunnel ?? `ws://${HOST}:${service.port}`}/session?pass=${pass}`,
      local: { ...at, name: change.name ?? name, certificate: change.certificate ?? at.certificate },
    };
  };
  return { door, at, port, grant, redeemed, reports, server, service, state, logs };
}

/** A line to `port` that carries `rate` bytes a second to the caller, and stops after `stop.at` bytes until `stop.goes`. */
async function slowLine(port: number, rate: number) {
  const stop = { at: Infinity, goes: Promise.resolve() };
  const line = { port: 0, passed: 0, stop, cut: () => {} };
  const server = createServer((near) => {
    const far = connectTcp(port, HOST);
    line.cut = () => {
      // An end without a reset: the WebSocket client of Bun can miss a reset, and then only the keepalive finds it.
      near.unpipe(far).resume().end();
      far.destroy();
    };
    near.on("error", () => far.destroy()).pipe(far);
    far.on("error", () => near.destroy());
    void (async () => {
      for await (const bytes of far as AsyncIterable<Buffer>)
        for (let at = 0; at < bytes.length; at += 16_384) {
          const part = bytes.subarray(at, at + 16_384);
          if (line.passed >= stop.at) await stop.goes;
          if (!near.write(part)) await Promise.race([once(near, "drain"), once(near, "close")]);
          line.passed += part.length;
          if (rate !== Infinity) await Bun.sleep((part.length / rate) * 1000);
        }
      near.end();
    })().catch(() => near.destroy());
  }).listen(0, HOST);
  await once(server, "listening");
  onTestFinished(() => void server.close());
  line.port = (server.address() as { port: number }).port;
  return line;
}

/** A way to `port` that loses each pong of the client, as a proxy could. */
async function losesPongs(port: number) {
  const way = { port: 0, lost: 0 };
  const server = createServer((near) => {
    const far = connectTcp(port, HOST);
    far.on("error", () => near.destroy()).pipe(near);
    let rest = Buffer.alloc(0);
    let upgraded = false;
    near.on("error", () => far.destroy());
    near.on("end", () => far.end());
    near.on("data", (bytes: Buffer) => {
      rest = Buffer.concat([rest, bytes]);
      if (!upgraded) {
        const head = rest.indexOf("\r\n\r\n") + 4;
        if (head < 4) return;
        far.write(rest.subarray(0, head));
        rest = rest.subarray(head);
        upgraded = true;
      }
      // A frame of a client: two bytes, the longer lengths, the mask, the content.
      while (rest.length >= 2) {
        const short = rest[1]! & 127;
        const header = 6 + (short === 126 ? 2 : short === 127 ? 8 : 0);
        if (rest.length < header) return;
        const length =
          short === 126 ? rest.readUInt16BE(2) : short === 127 ? Number(rest.readBigUInt64BE(2)) : short;
        if (rest.length < header + length) return;
        if ((rest[0]! & 15) === 10) way.lost += 1;
        else far.write(rest.subarray(0, header + length));
        rest = rest.subarray(header + length);
      }
    });
  }).listen(0, HOST);
  await once(server, "listening");
  onTestFinished(() => void server.close());
  way.port = (server.address() as { port: number }).port;
  return way;
}

const DEAD = "ws://127.0.0.1:1";
async function open(grant: Parameters<typeof ClientSession.open>[0], socket: OpenSocket = webSocket) {
  return ClientSession.open(grant, await sessionKey(), { kind: "direct", headers: {} }, socket);
}
async function hello(session: ClientSession) {
  let out = "";
  const exit = await pumpJob(session, {
    stdin: null,
    stderr: () => {},
    stdout: (bytes) => void (out += new TextDecoder().decode(bytes)),
  });
  return `${out} ${exit.code}`;
}
const reaches = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connectTcp({ host: HOST, port }, () => (socket.destroy(), done(true)));
    socket.on("error", () => done(false));
  });

describe("the direct route of a Session", () => {
  it("opens the port only until the announced caller is in", async () => {
    const { port, grant } = await machine();
    expect(await reaches(port)).toBe(false);
    const expected = grant({ tunnel: DEAD });
    expect(await reaches(port)).toBe(true);
    const session = await open(expected);
    expect(session.local).toBe(true);
    expect(await reaches(port)).toBe(false);
    expect(await hello(session)).toBe("hello 0");
  });

  it("takes only the certificate that came with the Pass, whatever a variable says", async () => {
    const here = await machine();
    const other = await machine();
    const before = process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    onTestFinished(() => {
      if (before === undefined) delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
      else process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = before;
    });
    process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
    // Another machine, this machine before its last start, and none at all.
    const { service, port } = here;
    const lastStart = new LocalDoor({
      service,
      port,
      wanted: () => true,
      log: () => {},
      addresses: () => [HOST],
    });
    const old = listener();
    await lastStart.tell(old);
    for (const certificate of [other.at.certificate, old.said[0]!.certificate, ""]) {
      const grant = here.grant({ certificate });
      const session = await open(grant);
      expect(session.local, certificate.slice(0, 40)).toBe(false);
      expect(await hello(session)).toBe("hello 0");
      await expect(open(here.grant({ certificate, tunnel: DEAD }))).rejects.toThrow();
    }
    expect(here.redeemed).toHaveLength(3);
  });

  it("shows a stranger nothing: no certificate for a wrong, a used or a missing name", async () => {
    const { port, grant, at } = await machine();
    const { name } = grant().local;
    const look = (servername?: string) =>
      new Promise<string>((done) => {
        const socket = connectTls(
          { host: HOST, port, rejectUnauthorized: false, ...(servername ? { servername } : {}) },
          () => {
            done(socket.getPeerCertificate().raw ? "certificate" : "none");
            socket.destroy();
          },
        );
        socket.on("error", () => done("none"));
        socket.on("close", () => done("none"));
      });
    expect(await look("other.local.invalid")).toBe("none");
    expect(await look()).toBe("none");
    expect(await look(name)).toBe("certificate");
    expect(await look(name)).toBe("none");
    // The certificate names nothing of this machine.
    expect(
      Buffer.from(at.certificate.replace(/-----[^-]+-----|\s/g, ""), "base64").toString("latin1"),
    ).toMatch(/local/);
  });

  it("spends the Pass once when both routes answer at the same moment, and the loser leaves no trace", async () => {
    const { grant, redeemed, reports, server } = await machine();
    for (const winner of [0, 1]) {
      const waiting: (() => void)[] = [];
      // Holds each nonce until both are here, then lets them in at once.
      const together: OpenSocket = (url, headers, events, local) =>
        webSocket(
          url,
          headers,
          {
            ...events,
            text: (text) => {
              if (!text.includes("nonce")) return events.text(text);
              waiting[local ? 0 : 1] = () => events.text(text);
              if (waiting[0] && waiting[1]) {
                waiting[winner]!();
                waiting[1 - winner]!();
              }
            },
          },
          local,
        );
      const session = await ClientSession.open(
        grant(),
        await sessionKey(),
        { kind: "direct", headers: {} },
        // The first argument that is not `webSocket` itself still opens real sockets.
        together,
      );
      expect(session.local).toBe(winner === 0);
      expect(await hello(session)).toBe("hello 0");
    }
    await until(() => reports.length === 4 && server.size === 0, "every Session to end");
    expect(redeemed).toHaveLength(2);
    expect(reports).toEqual(["j1 start", "j1 exit", "j2 start", "j2 exit"]);
  });

  it("goes through the tunnel at once when the direct route refuses, and after 100 ms when it is silent", async () => {
    const { grant, door } = await machine();
    const refused = grant();
    door.close();
    let start = performance.now();
    expect((await open(refused)).local).toBe(false);
    expect(performance.now() - start).toBeLessThan(90);
    const mute = Bun.listen({ hostname: HOST, port: 0, socket: { data() {} } });
    onTestFinished(() => mute.stop(true));
    const silent = grant();
    start = performance.now();
    const session = await open({ ...silent, local: { ...silent.local, port: mute.port } });
    expect(session.local).toBe(false);
    expect(performance.now() - start).toBeGreaterThanOrEqual(95);
  });

  it("holds at most 16 callers without a name, and works on beside a flood", async () => {
    const { port, grant, door } = await machine();
    door.expect("waits.local.invalid");
    let held = 0;
    const flood = Array.from({ length: 2000 }, () => {
      const socket = connectTcp({ host: HOST, port }, () => held++);
      socket.on("error", () => {});
      socket.on("close", () => held--);
      return socket;
    });
    // The other work of the daemon goes on: a Session through the tunnel in the middle of it.
    const through = await open({ ...grant(), local: undefined } as never);
    expect(await hello(through)).toBe("hello 0");
    // Before the 2 s of the ones that got in are over.
    await until(() => held > 0 && held <= 4, "the flood to be turned away", 1500);
    for (const socket of flood) socket.destroy();
    await Bun.sleep(50);
    expect(await hello(await open(grant()))).toBe("hello 0");
  });

  it("keeps the port open for a second caller until that one is in, or its name ran out", async () => {
    const { port, grant, door } = await machine();
    const [first, second] = [grant({ tunnel: DEAD }), grant({ tunnel: DEAD })];
    expect((await open(first)).local).toBe(true);
    expect(await reaches(port)).toBe(true);
    expect((await open(second)).local).toBe(true);
    expect(await reaches(port)).toBe(false);
    // The Pass of a third one ends before it comes.
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const late = grant({ tunnel: DEAD });
    vi.advanceTimersByTime(PASS_TTL_MS - 1);
    door.expect("other.local.invalid");
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    expect(await reaches(port)).toBe(true);
    await expect(open(late)).rejects.toThrow();
  });

  it("lets a caller with a name and no valid Pass into nothing", async () => {
    const { grant, redeemed, reports } = await machine();
    const { local } = grant();
    const answer = await fetch(`https://${HOST}:${local.port}/session`, {
      tls: { ca: local.certificate, serverName: local.name, checkServerIdentity: () => undefined },
      headers: { host: local.name },
    } as RequestInit).then(
      (response) => response.status,
      () => "refused",
    );
    expect([401, 404, "refused"]).toContain(answer);
    const used = grant({ tunnel: DEAD });
    expect(await hello(await open(used))).toBe("hello 0");
    const again = grant({ tunnel: DEAD });
    // A Pass that somebody used already, and one with a key that is not its own, both end at the redeem.
    await expect(open({ ...again, pass: used.pass, direct: used.direct })).rejects.toThrow("4401");
    expect(redeemed).toHaveLength(1);
    expect(reports.filter((line) => line.endsWith("start"))).toHaveLength(1);
  });

  it.each([
    ["sends nothing", () => {}],
    [
      "sends its name byte by byte",
      (socket: Socket) => {
        // The start of a real ClientHello, one byte each 50 ms.
        const hello = Buffer.from("16030100c8010000c40303", "hex");
        let i = 0;
        const drip = setInterval(() => socket.write(hello.subarray(i, ++i)), 50);
        socket.on("close", () => clearInterval(drip));
      },
    ],
  ])("ends a connection that %s after 2 s", async (_what, then) => {
    const { port, grant } = await machine();
    grant();
    const start = performance.now();
    await new Promise<void>((done) => {
      const socket = connectTcp({ host: HOST, port }, () => then(socket));
      socket.on("error", () => {});
      socket.on("close", () => done());
    });
    expect(performance.now() - start).toBeGreaterThan(1500);
    expect(performance.now() - start).toBeLessThan(4000);
  });

  // Only Linux answers on every address of 127.0.0.0/8, and one address gets 4 connections.
  it.skipIf(process.platform !== "linux")("turns the 17th connection without a name away", async () => {
    const { port, grant } = await machine();
    grant();
    const closed: number[] = [];
    for (let i = 0; i < 17; i++) {
      const socket = connectTcp({ host: HOST, port, localAddress: `127.0.0.${2 + Math.floor(i / 4)}` });
      onTestFinished(() => void socket.destroy());
      socket.on("error", () => {});
      socket.on("close", () => closed.push(i));
      await new Promise((done) => socket.once("connect", done));
    }
    await until(() => closed.length > 0, "one to be turned away", 1000);
    expect(closed).toEqual([16]);
  });

  it("goes through the tunnel when the machine takes the direct dial and then stays silent", async () => {
    const mute = Bun.listen({ hostname: HOST, port: 0, socket: { data() {} } });
    onTestFinished(() => mute.stop(true));
    const { grant, redeemed } = await machine({ service: { kind: "port", port: mute.port } });
    const session = await open(grant());
    expect(session.local).toBe(false);
    expect(await hello(session)).toBe("hello 0");
    expect(redeemed).toHaveLength(1);
  });

  it("waits for a slow direct dial when the tunnel is down, and says what the tunnel says when both fail", async () => {
    const { grant, state, door } = await machine();
    const slowly: OpenSocket = (url, headers, events, local) =>
      webSocket(
        url,
        headers,
        local
          ? {
              ...events,
              text: (text) =>
                text.includes("nonce") ? void setTimeout(() => events.text(text), 400) : events.text(text),
            }
          : events,
        local,
      );
    expect((await open(grant({ tunnel: DEAD }), slowly)).local).toBe(true);
    const both = grant({ tunnel: DEAD });
    door.close();
    const error = await open(both).catch((reason: unknown) => String(reason));
    expect(error).toContain("the Session did not open");
    // An error never names where the machine is on its network.
    expect(error).not.toContain(HOST + ":" + both.local.port);
    expect(state.lease).toBe(true);
  });

  it("ends a direct Session with the lease, a removed machine and a lockdown, as through the tunnel", async () => {
    const { grant, state, server, door, port } = await machine();
    const direct = () => open(grant({ tunnel: DEAD }));
    state.op = "demo.wait";
    // The policy closes every Session in a lockdown, and when kitshn refuses a machine that somebody removed.
    const locked = await direct();
    door.close();
    server.close(null, SESSION_CLOSE.revoked, "lockdown");
    expect(await locked.ended).toEqual({ code: SESSION_CLOSE.revoked, reason: "lockdown" });
    const session = await direct();
    const waiting = grant({ tunnel: DEAD });
    state.lease = false;
    door.close();
    session.send({ channel: "keepalive", stream: 0 });
    expect((await session.ended).code).toBe(SESSION_CLOSE.lease);
    await expect(open(waiting)).rejects.toThrow();
    // Without a lease nobody is expected, even if kitshn still says so.
    door.expect("n9.local.invalid");
    expect(await reaches(port)).toBe(false);
  });

  it("keeps a Session that runs when it takes nobody new", async () => {
    const { door, port, grant } = await machine();
    const session = await open(grant({ tunnel: DEAD }));
    door.close();
    expect(await reaches(port)).toBe(false);
    expect(await hello(session)).toBe("hello 0");
  });
});

describe("what a machine tells kitshn", () => {
  it("names its addresses once for each connection, and again when the Wi-Fi changes", async () => {
    const { door, state, port, grant } = await machine();
    const kitshn = listener();
    await door.tell(kitshn);
    await door.tell(kitshn);
    expect(kitshn.said.map((at) => at?.addresses)).toEqual([[HOST]]);
    const waiting = grant({ tunnel: DEAD });
    state.addresses = ["10.9.9.9"];
    await door.tell(kitshn);
    expect(kitshn.said.at(-1)?.addresses).toEqual(["10.9.9.9"]);
    // Who waited for the old address finds nobody there.
    expect(await reaches(port)).toBe(false);
    await expect(open(waiting)).rejects.toThrow();
    state.addresses = [];
    await door.tell(kitshn);
    expect(kitshn.said.at(-1)).toBeNull();
    const said = kitshn.said.length;
    await door.tell(null);
    expect(kitshn.said).toHaveLength(said);
  });

  it("says nothing at all when it is switched off, and takes back what it said before", async () => {
    const { door, state, port } = await machine();
    const kitshn = listener();
    await door.tell(kitshn);
    state.wanted = false;
    await door.tell(kitshn);
    expect(kitshn.said).toEqual([expect.anything(), null]);
    door.expect("n8.local.invalid");
    expect(await reaches(port)).toBe(false);
    // The next connection, and the next start of the daemon.
    const next = listener();
    await door.tell(next);
    const service = { kind: "port", port: 1 } as const;
    await new LocalDoor({ service, port, wanted: () => false, log: () => {}, addresses: () => [HOST] }).tell(
      next,
    );
    expect(next.said).toEqual([]);
  });

  it("logs no address when the port does not open", async () => {
    const { door, state, logs } = await machine();
    state.addresses = ["192.0.2.55"];
    door.expect("n7.local.invalid");
    await until(() => logs.length > 0, "a line in the log");
    expect(logs[0]).toContain("did not open");
    expect(logs.join()).not.toContain("192.0.2");
  });
});

describe("the end of an invitation", () => {
  it("closes the port when the caller breaks off after its name", async () => {
    const here = await machine();
    const stale = await machine();
    const session = await open(here.grant({ certificate: stale.at.certificate }));
    expect(session.local).toBe(false);
    expect(await reaches(here.port)).toBe(false);
    expect(await hello(session)).toBe("hello 0");
  });

  it("closes the port when the switch went off while kitshn was away", async () => {
    const here = await machine();
    here.grant();
    expect(await reaches(here.port)).toBe(true);
    await here.door.tell(null);
    here.state.wanted = false;
    const next = listener();
    await here.door.tell(next);
    expect(await reaches(here.port)).toBe(false);
    expect(next.said).toEqual([]);
  });

  it("closes the port even before kitshn is back", async () => {
    const here = await machine();
    here.grant();
    here.state.wanted = false;
    await here.door.tell(null);
    expect(await reaches(here.port)).toBe(false);
  });

  it("gets in with one name although it dials two addresses at once", async () => {
    const here = await machine();
    here.state.addresses = [HOST, "::1"];
    await here.door.tell(listener());
    for (let i = 0; i < 12; i++) {
      const g = here.grant();
      const addresses = i % 2 ? [HOST, "[::1]"] : ["[::1]", HOST];
      const s = await open({ ...g, local: { ...g.local, addresses } });
      expect(s.local).toBe(true);
      expect(await hello(s)).toBe("hello 0");
      expect(await reaches(here.port)).toBe(false);
    }
    expect(here.logs).toEqual([]);
    expect(here.redeemed).toHaveLength(12);
  });

  it("sends a caller to the tunnel while four strangers wait, and lets the next one in", async () => {
    const here = await machine();
    const grant = here.grant();
    const idle: Socket[] = [];
    let active = 0;
    try {
      for (let i = 0; i < 4; i++)
        await new Promise<void>((done) => {
          const s = connectTcp({ host: HOST, port: here.port }, () => {
            active++;
            done();
          });
          s.on("error", () => {});
          s.on("close", () => active--);
          idle.push(s);
        });
      const result = await open(grant);
      expect(active).toBe(4);
      expect(result.local).toBe(false);
      expect(await hello(result)).toBe("hello 0");
      await Bun.sleep(2150);
      expect(active).toBe(0);
      const next = await open(here.grant());
      expect(next.local).toBe(true);
      expect(await hello(next)).toBe("hello 0");
    } finally {
      for (const s of idle) s.destroy();
    }
  });
});

describe("a direct Session", () => {
  it.each(["cancel", "lease", "stop"])("ends as one through the tunnel does: %s", async (how) => {
    const here = await machine();
    here.state.op = "demo.wait";
    const a = await open(here.grant()),
      b = await open({ ...here.grant(), local: undefined } as never);
    expect(a.local).toBe(true);
    expect(b.local).toBe(false);
    if (how === "stop") here.server.stop();
    else if (how === "lease") {
      here.state.lease = false;
      here.door.close();
      here.server.close(null, SESSION_CLOSE.lease, "expired");
    } else here.server.close(["j1", "j2"], SESSION_CLOSE.revoked, "cancel");
    const ends = await Promise.all([a.ended, b.ended]);
    expect(ends[0].code).toBe(ends[1].code);
    expect(here.server.size).toBe(0);
  });

  it("leaves no socket of the way that lost", async () => {
    let active = 0;
    const silent = Bun.listen({
      hostname: HOST,
      port: 0,
      socket: {
        open() {
          active++;
        },
        data() {},
        close() {
          active--;
        },
      },
    });
    try {
      const here = await machine();
      const g = here.grant();
      const s = await open({ ...g, local: { ...g.local, port: silent.port } });
      expect(s.local).toBe(false);
      expect(await hello(s)).toBe("hello 0");
      await Bun.sleep(300);
      expect(active).toBe(0);
    } finally {
      silent.stop(true);
    }
  });

  describe.each(["direct", "tunnel"] as const)("the output of a Session over the way: %s", (way) => {
    /** A Session of `demo.large` whose only way is a slow line. */
    const start = async (bytes: number, rate = Infinity, stop = {}) => {
      const here = await machine();
      here.state.op = "demo.large";
      size = bytes;
      const line = await slowLine(way === "direct" ? here.port : here.service.port, rate);
      Object.assign(line.stop, stop);
      const grant = here.grant({ tunnel: way === "direct" ? DEAD : `ws://${HOST}:${line.port}` });
      const { local, ...tunnel } = grant;
      const session = await open(
        way === "direct" ? { ...grant, local: { ...local, port: line.port } } : tunnel,
      );
      expect(session.local).toBe(way === "direct");
      return { ...here, line, session };
    };
    /** Reads all of it, `slow` ms for each part. */
    const read = async (session: ClientSession, slow = 0) => {
      const hash = createHash("sha256");
      const exit = await pumpJob(session, {
        stdin: null,
        stderr() {},
        async stdout(bytes) {
          hash.update(bytes);
          if (slow > 0) await Bun.sleep(slow);
        },
      });
      const whole = createHash("sha256");
      for (const block of blocks()) whole.update(block);
      expect(hash.digest("hex")).toBe(whole.digest("hex"));
      return exit.code;
    };

    it("comes whole over a slow line", async () => {
      const { session } = await start(6 * BLOCK, 4_000_000);
      expect(await read(session)).toBe(0);
    }, 20_000);

    it("comes whole when it is large and its reader is slow", async () => {
      const { session } = await start(200 * BLOCK);
      expect(await read(session, 1)).toBe(0);
    }, 60_000);

    it("ends only once the client has everything, also when the line stops at the end", async () => {
      const goes = Promise.withResolvers<void>();
      const { session, line, server } = await start(3 * BLOCK, Infinity, {
        at: 2 * BLOCK,
        goes: goes.promise,
      });
      const code = read(session);
      await until(() => line.passed >= 2 * BLOCK, "most of it", 5000);
      await Bun.sleep(1000);
      expect(server.size).toBe(1);
      goes.resolve();
      expect(await code).toBe(0);
      await until(() => server.size === 0, "the end of the Session");
    }, 20_000);

    it("says why the machine ended it, also when much is still on its way", async () => {
      const { session, line, state } = await start(20 * BLOCK, 4_000_000);
      const code = read(session).catch((error: Error) => error.message);
      await until(() => line.passed > BLOCK, "a part of it", 5000);
      state.lease = false;
      expect(await code).toContain(String(SESSION_CLOSE.lease));
    }, 20_000);

    it("never looks like a success when the line breaks, and says how much came", async () => {
      const { session, line } = await start(20 * BLOCK, 20_000_000);
      let arrived = 0;
      const io = {
        err() {},
        env: {},
        write: async (bytes: Uint8Array) => void (arrived += bytes.byteLength),
      };
      const code = runJobSession(io as never, session, false, null, undefined, { cardId: "box", jobId: "j" });
      const said = code.then(
        (exit) => `exit ${exit}`,
        (error: Error) => error.message,
      );
      await until(() => arrived > BLOCK, "a part of it", 5000);
      line.cut();
      expect(await said).toContain(`Its output is not complete: ${arrived} bytes arrived.`);
    }, 20_000);
  });

  it("ends at the exit code, not at the close, when no pong ever comes", async () => {
    const here = await machine();
    const way = await losesPongs(here.service.port);
    const { local: _, ...grant } = here.grant({ tunnel: `ws://${HOST}:${way.port}` });
    const session = await open(grant);
    // Nobody reads yet, so the client does not close by itself. The machine still waits for the answer to its last ping.
    await until(() => way.lost === 1, "the lost pong");
    expect(here.server.size).toBe(1);
    const began = performance.now();
    expect(await hello(session)).toBe("hello 0");
    expect(performance.now() - began).toBeLessThan(1000);
    // The close of the client ends it, so no update waits for it.
    await until(() => here.server.size === 0, "the end of the Session", 1000);
  });

  // Longer than the 20 s after which a silent direct route counts as gone.
  it("survives a receiver that takes nothing for 21 s", async () => {
    const here = await machine();
    here.state.op = "demo.bulk";
    const s = await open(here.grant());
    expect(s.local).toBe(true);
    s.watchClosely();
    const chunks: Buffer[] = [];
    const exit = await pumpJob(s, {
      stdin: null,
      stderr() {},
      async stdout(bytes) {
        if (!chunks.length) await Bun.sleep(21500);
        chunks.push(Buffer.from(bytes));
      },
    });
    expect(exit.code).toBe(0);
    expect(Buffer.concat(chunks).equals(Buffer.alloc(2 * 1024 * 1024, 77))).toBe(true);
  }, 27000);
});
