// K-701 and the proxy bridges of Compose cards: the OS-user check of the loopback mesh, the proxies of a card from its
// own grant table (protocol 4.5), the signed card-call token, `proxy.sock` and the loopback bridge of Docker Desktop.
import { CARD_CALL_HEADER, verifyCardCall } from "@kitshn/core/attest";
import type { MeshProxyTarget } from "@kitshn/core/client";
import { newMachineKey, type MachinePrivateKey } from "@kitshn/core/machine";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { meshSocketOf } from "./apphost.ts";
import { GrantTable, type PlacedGrants } from "./grants.ts";
import { ReachTable, linkHeaders } from "./link.ts";
import {
  BRIDGES_FILE,
  CardMeshSockets,
  type ProcNet,
  cardMeshPeers,
  clientRowUids,
  peerUidProblem,
  procAddress,
  proxySocketOf,
  serveMesh,
  uidCheckStatus,
} from "./mesh.ts";
import { C, tempFolder } from "./testkit.ts";

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
/** One row of `/proc/net/tcp[6]`, as the kernel writes it. */
const row = (local: string, remote: string, state: string, uid: number) =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1 0000000000000000 20 4 30 10 -1\n`;

const DAEMON = 1000;
const OTHER = 1001;
/** 127.0.0.1:40000 calls the mesh on 127.0.0.1:4783 (0x12AF). */
const V4_CLIENT = "0100007F:9C40";
const V4_SERVER = "0100007F:12AF";
const V6_LOOPBACK = "00000000000000000000000001000000";
const V6_MAPPED = "0000000000000000FFFF00000100007F";

function proc(
  files: Record<string, string | NodeJS.ErrnoException>,
  platform: NodeJS.Platform = "linux",
): ProcNet {
  return {
    platform,
    littleEndian: true,
    uid: () => DAEMON,
    read: (path) => {
      const file = files[path];
      if (file === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      if (typeof file !== "string") throw file;
      return file;
    },
  };
}

const v4Connection = {
  remoteAddress: "127.0.0.1",
  remotePort: 40_000,
  localAddress: "127.0.0.1",
  localPort: 4783,
};

describe("procAddress", () => {
  it("writes IPv4, IPv6 and IPv4-mapped addresses as /proc/net/tcp[6] does, in the byte order of the CPU", () => {
    expect(procAddress("127.0.0.1", true)).toEqual({ v4: "0100007F", v6: V6_MAPPED });
    expect(procAddress("127.0.0.1", false)).toEqual({
      v4: "7F000001",
      v6: "00000000000000000000FFFF7F000001",
    });
    expect(procAddress("::1", true)).toEqual({ v4: null, v6: V6_LOOPBACK });
    expect(procAddress("::ffff:127.0.0.1", true)).toEqual({ v4: "0100007F", v6: V6_MAPPED });
    expect(procAddress("fe80::1%lo", true)?.v6).toBe("000080FE000000000000000001000000");
    expect(procAddress("not-an-ip", true)).toBeNull();
    expect(procAddress("1:2:3", true)).toBeNull();
  });
});

describe("peerUidProblem (K-701)", () => {
  it("lets the daemon's own OS user through by the client-side row of an IPv4 connection", () => {
    const tcp =
      HEADER + row(V4_SERVER, "00000000:0000", "0A", DAEMON) + row(V4_CLIENT, V4_SERVER, "01", DAEMON);
    expect(peerUidProblem(v4Connection, proc({ "/proc/net/tcp": tcp, "/proc/net/tcp6": HEADER }))).toBeNull();
    // FIN_WAIT1 and FIN_WAIT2 are client states too.
    for (const state of ["04", "05"])
      expect(
        peerUidProblem(
          v4Connection,
          proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, state, DAEMON) }),
        ),
      ).toBeNull();
  });

  it("never takes the daemon's own reversed row for the caller's", () => {
    // The listener's accepted socket: local = the mesh, remote = the caller, owned by the daemon.
    const reversed = row(V4_SERVER, V4_CLIENT, "01", DAEMON);
    expect(peerUidProblem(v4Connection, proc({ "/proc/net/tcp": HEADER + reversed }))).toContain("not in");
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + reversed + row(V4_CLIENT, V4_SERVER, "01", OTHER) }),
      ),
    ).toContain("only the OS user of the daemon");
  });

  it("refuses another OS user, and ignores rows in other states", () => {
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "01", OTHER) }),
      ),
    ).toContain("K-701");
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "06", DAEMON) }),
      ),
    ).toContain("not in");
  });

  it("reads IPv6 and IPv4-mapped clients from /proc/net/tcp6", () => {
    const v6 = { remoteAddress: "::1", remotePort: 40_000, localAddress: "::1", localPort: 4783 };
    const tcp6 = HEADER + row(`${V6_LOOPBACK}:9C40`, `${V6_LOOPBACK}:12AF`, "01", DAEMON);
    expect(peerUidProblem(v6, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": tcp6 }))).toBeNull();
    const otherTcp6 = HEADER + row(`${V6_LOOPBACK}:9C40`, `${V6_LOOPBACK}:12AF`, "01", OTHER);
    expect(peerUidProblem(v6, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": otherTcp6 }))).toContain(
      "K-701",
    );
    // An IPv6 client socket that dialed ::ffff:127.0.0.1 has its row in tcp6; the listener sees plain IPv4.
    const mapped = HEADER + row(`${V6_MAPPED}:9C40`, `${V6_MAPPED}:12AF`, "01", DAEMON);
    expect(
      peerUidProblem(v4Connection, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": mapped })),
    ).toBeNull();
    const dual = { ...v4Connection, remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" };
    expect(
      peerUidProblem(dual, proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "01", DAEMON) })),
    ).toBeNull();
  });

  it("fails closed when Linux gives no table, and checks nothing where the OS has none", () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    expect(peerUidProblem(v4Connection, proc({}))).toContain("cannot read /proc/net/tcp");
    expect(
      peerUidProblem(v4Connection, proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": denied })),
    ).toContain("tcp6");
    const v6 = { remoteAddress: "::1", remotePort: 40_000, localAddress: "::1", localPort: 4783 };
    expect(peerUidProblem(v6, proc({ "/proc/net/tcp": HEADER }))).toContain("tcp6");
    // A kernel with IPv6 off has no tcp6, and no IPv6 caller either.
    expect(
      peerUidProblem(
        v4Connection,
        proc({ "/proc/net/tcp": HEADER + row(V4_CLIENT, V4_SERVER, "01", DAEMON) }),
      ),
    ).toBeNull();
    expect(peerUidProblem({ ...v4Connection, remotePort: undefined }, proc({}))).toContain("no addresses");
    expect(peerUidProblem(v4Connection, proc({}, "darwin"))).toBeNull();
    expect(peerUidProblem(v4Connection, proc({}, "win32"))).toBeNull();
  });

  it("reads only rows with both addresses and a client state", () => {
    const text =
      HEADER + row(V4_CLIENT, V4_SERVER, "01", 7) + row(V4_CLIENT, V4_SERVER, "0A", 8) + "garbage\n";
    expect(clientRowUids(text, V4_CLIENT, V4_SERVER)).toEqual([7]);
    expect(clientRowUids(text, V4_SERVER, V4_CLIENT)).toEqual([]);
  });
});

describe("uidCheckStatus", () => {
  it("is off with the mesh off, enforced on Linux with procfs, and unsupported elsewhere", () => {
    expect(uidCheckStatus(false, proc({ "/proc/net/tcp": HEADER }))).toBe("off");
    expect(uidCheckStatus(true, proc({ "/proc/net/tcp": HEADER }))).toBe("enforced");
    expect(uidCheckStatus(true, proc({}))).toBe("unsupported");
    expect(uidCheckStatus(true, proc({ "/proc/net/tcp": HEADER }, "darwin"))).toBe("unsupported");
  });
});

const get = (port: number, host: string, path = "/") =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const call = request({ host: "127.0.0.1", port, path, headers: { host } }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    call.on("error", reject);
    call.end();
  });

describe("serveMesh with the OS-user check", () => {
  const options = (procNet: ProcNet) => ({
    reach: new ReachTable(() => true),
    token: () => ({ clientId: "id", clientSecret: "secret" }),
    log: () => {},
    scheme: "http" as const,
    procNet,
  });

  it("answers 403 before reading a request when Linux shows the caller as no client of the daemon's user", async () => {
    const mesh = await serveMesh(0, options(proc({ "/proc/net/tcp": HEADER, "/proc/net/tcp6": HEADER })));
    onTestFinished(() => mesh.stop());
    expect(mesh.uidCheck).toBe("enforced");
    const answer = await get(mesh.port!, "kitshn.localhost");
    expect(answer.status).toBe(403);
    expect(answer.body).toContain("not in /proc/net/tcp");
  });

  it("fails closed when procfs cannot be read, and reports the check as unsupported", async () => {
    const mesh = await serveMesh(0, options(proc({})));
    onTestFinished(() => mesh.stop());
    expect(mesh.uidCheck).toBe("unsupported");
    expect((await get(mesh.port!, "kitshn.localhost")).status).toBe(403);
  });

  it("serves the index where the OS has no table", async () => {
    const mesh = await serveMesh(0, options(proc({}, "darwin")));
    onTestFinished(() => mesh.stop());
    expect(mesh.uidCheck).toBe("unsupported");
    expect(await get(mesh.port!, "kitshn.localhost")).toEqual({ status: 200, body: '{"routes":[]}' });
  });

  it.runIf(process.platform === "linux")(
    "lets this test's own OS user through the real /proc/net/tcp",
    async () => {
      const mesh = await serveMesh(0, {
        reach: new ReachTable(() => true),
        token: () => null,
        log: () => {},
        scheme: "http",
      });
      onTestFinished(() => mesh.stop());
      expect(mesh.uidCheck).toBe("enforced");
      expect((await get(mesh.port!, "kitshn.localhost")).status).toBe(200);
    },
  );
});

describe("linkHeaders of a proxy peer", () => {
  it("drops the caller's Authorization and Cookie, and lets kitshn's extra headers replace the caller's", () => {
    const raw = ["Authorization", "Bearer stolen", "Cookie", "a=1", "X-Card", "caller", "Accept", "*/*"];
    expect(
      linkHeaders(raw, null, undefined, undefined, { proxy: true, extraHeaders: { "x-card": "kitshn" } }),
    ).toEqual([
      ["Accept", "*/*"],
      ["x-card", "kitshn"],
    ]);
    expect(linkHeaders(raw, null)).toEqual([
      ["Authorization", "Bearer stolen"],
      ["Cookie", "a=1"],
      ["X-Card", "caller"],
      ["Accept", "*/*"],
    ]);
  });
});

// ── the proxy bridges of a Compose card ──────────────────────────────────────

const target = (cardId: string, slug: string | null, address: string): MeshProxyTarget => ({
  cardId: C(cardId),
  slug,
  address,
});
const table = (cardId: string, meshProxies?: readonly MeshProxyTarget[]): PlacedGrants => ({
  cardId: C(cardId),
  public: false,
  rows: [],
  ...(meshProxies === undefined ? {} : { meshProxies }),
});

describe("cardMeshPeers", () => {
  it("reaches what the grant table names, with no Wire of the machine", () => {
    const grants = new GrantTable();
    grants.replace(
      [
        table("app", [
          target("llm", "claude", "kit.example.com/proxy/llm"),
          target("raw", null, "kit.example.com/proxy/raw"),
        ]),
      ],
      "h1",
    );
    expect(cardMeshPeers(grants, C("app"))).toEqual([
      {
        cardId: "llm",
        machineId: "kitshn",
        address: "kit.example.com/proxy/llm",
        capabilities: ["proxy"],
        slug: "claude",
      },
      { cardId: "raw", machineId: "kitshn", address: "kit.example.com/proxy/raw", capabilities: ["proxy"] },
    ]);
    grants.authority = () => false;
    expect(cardMeshPeers(grants, C("app"))).toEqual([]);
  });
});

const send = (
  where: { socketPath: string } | { port: number },
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const call = request(
      {
        ...("port" in where ? { host: "127.0.0.1", port: where.port } : { socketPath: where.socketPath }),
        path,
        method: init.method ?? "GET",
        headers: { host: "host.docker.internal", ...init.headers },
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    call.on("error", reject);
    call.end(init.body);
  });

async function world(platform: NodeJS.Platform, log: string[] = []) {
  const seen: Array<{ path: string; headers: Headers }> = [];
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      seen.push({ path: `${url.pathname}${url.search}`, headers: req.headers });
      return new Response("from kitshn");
    },
  });
  onTestFinished(() => void upstream.stop(true));
  const key: MachinePrivateKey = await newMachineKey();
  const grants = new GrantTable();
  const proxies = [target("llm", "claude", `127.0.0.1:${upstream.port}/proxy/llm`)];
  grants.replace([table("app", proxies), table("events", [])], "h1");
  const data = tempFolder();
  const start = async () => {
    const sockets = new CardMeshSockets({
      data,
      grants,
      reach: new ReachTable(() => true),
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: (text) => log.push(text),
      scheme: "http",
      platform,
      cardCall: { placeId: "place-1", key: () => key, now: () => 1_000_000 },
    });
    onTestFinished(() => sockets.stop());
    await sockets.sync();
    return sockets;
  };
  return { seen, key, grants, sockets: await start(), data, proxies, start };
}

describe("CardMeshSockets proxy bridges", () => {
  it("signs X-Kitshn-Card-Call for the card and the proxy, and never passes the caller's credentials on", async () => {
    const { seen, key, data } = await world("linux");
    const answer = await send({ socketPath: proxySocketOf(data, C("app")) }, "/claude/v1/messages", {
      headers: {
        authorization: "Bearer stolen",
        cookie: "session=1",
        "x-kitshn-card-call": "forged",
        "cf-access-client-id": "stolen",
      },
    });
    expect(answer).toEqual({ status: 200, body: "from kitshn" });
    const headers = seen[0]!.headers;
    expect(seen[0]!.path).toBe("/proxy/llm/v1/messages");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("cf-access-client-id")).toBe("machine-id");
    const token = headers.get(CARD_CALL_HEADER)!;
    expect(token).not.toBe("forged");
    const checked = await verifyCardCall(
      token,
      (placeId) => (placeId === "place-1" ? key.x : null),
      1_000_001,
    );
    expect(checked).toMatchObject({
      ok: true,
      payload: { placeId: "place-1", cardId: "app", proxyId: "llm" },
    });
  });

  it("serves proxies only on proxy.sock, and app events and proxies on mesh.sock", async () => {
    const { data, sockets } = await world("linux");
    const proxySocket = proxySocketOf(data, C("app"));
    expect(statSync(proxySocket).mode & 0o777).toBe(0o666);
    expect(existsSync(meshSocketOf(data, C("app")))).toBe(true);
    const event = { method: "POST", body: "{}", headers: { "content-type": "application/json" } };
    expect((await send({ socketPath: proxySocket }, "/_kitshn/event", event)).status).toBe(404);
    expect((await send({ socketPath: proxySocket }, "/_kitshn/anything")).body).toContain("only proxies");
    expect((await send({ socketPath: meshSocketOf(data, C("app")) }, "/claude/x")).status).toBe(200);
    // Linux: the sidecar reaches proxy.sock; a card with no proxy has no bridge.
    expect(sockets.bridgeInfo(C("app"))).toEqual({ mode: "sidecar", socketPath: proxySocket });
    expect(sockets.bridgeInfo(C("events"))).toBeNull();
    expect(sockets.bridges()).toEqual([]);
  });

  it("gives Docker Desktop a loopback bridge behind a secret, and closes it when the card loses its proxies", async () => {
    const { seen, grants, sockets } = await world("darwin");
    const info = sockets.bridgeInfo(C("app"));
    if (info?.mode !== "loopback") throw new Error(`expected a loopback bridge, got ${JSON.stringify(info)}`);
    expect(info.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sockets.bridges()).toEqual([C("app")]);
    expect(sockets.bridgeInfo(C("events"))).toBeNull();
    const at = { port: info.port };
    expect(await send(at, `/${info.secret}/llm/v1/models`)).toEqual({ status: 200, body: "from kitshn" });
    expect(seen.at(-1)?.path).toBe("/proxy/llm/v1/models");
    expect(seen.at(-1)?.headers.get(CARD_CALL_HEADER)).toBeTruthy();
    expect((await send(at, "/wrong/llm/v1/models")).status).toBe(404);
    expect((await send(at, `/${info.secret.slice(0, -1)}x/llm/v1/models`)).status).toBe(404);
    expect((await send(at, `/${info.secret}/_kitshn/event`, { method: "POST", body: "{}" })).status).toBe(
      404,
    );
    expect(
      (await send(at, `/${info.secret}/llm/x`, { headers: { origin: "http://evil.example" } })).status,
    ).toBe(403);
    expect((await send(at, `/${info.secret}/other/x`)).status).toBe(403);
    expect(seen).toHaveLength(1);

    grants.replace([table("app", []), table("events", [])], "h2");
    await sockets.sync();
    expect(sockets.bridgeInfo(C("app"))).toBeNull();
    expect(sockets.bridges()).toEqual([]);
    await expect(send(at, `/${info.secret}/llm/v1/models`)).rejects.toThrow();
  });

  it("keeps the port and the secret of a bridge over a restart, privately, until the card loses its proxies", async () => {
    const log: string[] = [];
    const { grants, sockets, data, proxies, start } = await world("darwin", log);
    const file = join(data, BRIDGES_FILE);
    const first = sockets.bridgeInfo(C("app"));
    if (first?.mode !== "loopback") throw new Error("expected a loopback bridge");
    const through = () => send({ port: first.port }, `/${first.secret}/llm/v1/models`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The lease ends before the daemon does, and nothing is forgotten.
    grants.authority = () => false;
    grants.replace([], "");
    await sockets.sync();
    sockets.stop();
    await expect(through()).rejects.toThrow();
    const next = await start();
    expect(next.bridges()).toEqual([]);
    grants.authority = () => true;
    grants.replace([table("app", proxies)], "h2");
    await next.sync();
    expect(next.bridgeInfo(C("app"))).toEqual(first);
    expect((await through()).status).toBe(200);
    expect(log.join()).not.toContain(first.secret);
    grants.replace([table("web")], "h3");
    await next.sync();
    expect(readFileSync(file, "utf8")).toBe("{}");
    grants.replace([table("app", proxies)], "h4");
    await next.sync();
    expect(next.bridgeInfo(C("app"))).not.toMatchObject({ secret: first.secret });
  });

  it("gives a bridge a new secret too when another program has its port, and starts with a broken file", async () => {
    const { sockets, data, start } = await world("darwin");
    const first = sockets.bridgeInfo(C("app"));
    if (first?.mode !== "loopback") throw new Error("expected a loopback bridge");
    sockets.stop();
    const other = createServer().listen(first.port, "127.0.0.1");
    await once(other, "listening");
    onTestFinished(() => void other.close());
    const second = (await start()).bridgeInfo(C("app"));
    if (second?.mode !== "loopback") throw new Error("expected a loopback bridge");
    expect(second.port).not.toBe(first.port);
    expect(second.secret).not.toBe(first.secret);
    writeFileSync(join(data, BRIDGES_FILE), '{"app":{"port":0,"secret":"x"}}');
    expect((await start()).bridgeInfo(C("app"))).toMatchObject({
      secret: expect.stringMatching(/^[\w-]{43}$/),
    });
  });

  it("serves no Unix socket on Windows, and still the loopback bridge", async () => {
    const { data, sockets } = await world("win32");
    expect(sockets.cards()).toEqual([]);
    expect(existsSync(proxySocketOf(data, C("app")))).toBe(false);
    expect(sockets.bridgeInfo(C("app"))?.mode).toBe("loopback");
  });

  it("counts a bridge only once its port and secret are on the disk, and opens it with the next sync", async () => {
    const { grants, sockets, data, proxies } = await world("win32");
    const file = join(data, BRIDGES_FILE);
    const blocked = `${file}.${process.pid}.tmp`;
    mkdirSync(blocked);
    grants.replace([table("app", proxies), table("shop", proxies)], "h2");
    await sockets.sync();
    expect([sockets.bridges(), sockets.bridgeInfo(C("shop"))]).toEqual([["app"], null]);
    rmdirSync(blocked);
    await sockets.sync();
    expect(sockets.bridges()).toEqual(["app", "shop"]);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual(["app", "shop"]);
  });
});
