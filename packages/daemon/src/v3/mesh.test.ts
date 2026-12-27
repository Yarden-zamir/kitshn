import { once } from "node:events";
import { existsSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { request } from "node:http";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { APP_EVENT_BODY_MAX_BYTES, APP_EVENT_BURST, APP_EVENT_REFILL_MS, AppEvents } from "./app-events.ts";
import { connectSafeUnixSocket, meshSocketFolder, meshSocketOf, safeUnixSocketPath } from "./apphost.ts";
import { GrantTable, type PlacedGrants } from "./grants.ts";
import { ReachTable, peerTarget } from "./link.ts";
import { OpRefused } from "./machine-ops.ts";
import {
  CardMeshSockets,
  clientRowUids,
  meshPortOf,
  meshRoutes,
  resolveMeshHost,
  serveMesh,
} from "./mesh.ts";
import { opening } from "./opening.ts";
import type { MeshProxyTarget } from "@kitshn/core/client";
import type { Peer } from "./protocol.ts";
import type { Passes } from "./session-health.ts";
import { C, tempFolder, until } from "./testkit.ts";

const peer = (cardId: string, address: string): Peer => ({ cardId: C(cardId), machineId: "m2", address });
const reachOf = (...peers: Peer[]) => {
  const reach = new ReachTable(() => true);
  reach.replace(peers);
  return reach;
};

describe("meshPortOf", () => {
  it("is on by default, accepts on or a decimal port, turns off with off or 0, and rejects non-decimal values", () => {
    expect(meshPortOf({})).toBe(4783);
    expect(meshPortOf({ KITSHN_MESH_PORT: "" })).toBe(4783);
    expect(meshPortOf({ KITSHN_MESH_PORT: "on" })).toBe(4783);
    expect(meshPortOf({ KITSHN_MESH_PORT: "ON" })).toBe(4783);
    expect(meshPortOf({ KITSHN_MESH_PORT: "9000" })).toBe(9000);
    expect(meshPortOf({ KITSHN_MESH_PORT: "0" })).toBeNull();
    expect(meshPortOf({ KITSHN_MESH_PORT: "OFF" })).toBeNull();
    for (const bad of ["70000", "-1", "x", "1.5", "0x10", "1e3"])
      expect(() => meshPortOf({ KITSHN_MESH_PORT: bad })).toThrow();
  });
});

describe("meshRoutes and resolveMeshHost", () => {
  it("reaches a peer by the first label of its address, any case, any port", () => {
    const reach = reachOf(peer("grocer", "groceries.example.com"));
    expect(meshRoutes(reach.list(), 4783)).toEqual([
      {
        slug: "groceries",
        cardId: "grocer",
        url: "http://groceries.kitshn.localhost:4783",
        address: "groceries.example.com",
        capabilities: [],
      },
    ]);
    for (const host of [
      "groceries.kitshn.localhost:4783",
      "Groceries.Kitshn.Localhost",
      "grocer.kitshn.localhost",
    ])
      expect(resolveMeshHost(reach, host, 4783), host).toEqual({ peer: reach.get(C("grocer")) });
  });

  it("refuses an ambiguous slug with 409 and both card URLs, and a card id always wins", () => {
    const reach = reachOf(
      peer("a1", "app.one.com"),
      peer("b2", "app.two.com"),
      peer("Docs", "notes.example.com"),
      peer("c3", "docs.example.com"),
    );
    const found = resolveMeshHost(reach, "app.kitshn.localhost:4783", 4783);
    expect(found).toMatchObject({ status: 409 });
    expect((found as { error: string }).error).toContain(
      "a1.kitshn.localhost:4783 or b2.kitshn.localhost:4783",
    );
    expect(resolveMeshHost(reach, "a1.kitshn.localhost", 4783)).toEqual({ peer: reach.get(C("a1")) });
    expect(resolveMeshHost(reach, "docs.kitshn.localhost", 4783)).toEqual({ peer: reach.get(C("Docs")) });
    const routes = meshRoutes(reach.list(), 1);
    expect(routes.map((route) => [route.url, route.ambiguous ?? false])).toEqual([
      ["http://a1.kitshn.localhost:1", true],
      ["http://b2.kitshn.localhost:1", true],
      ["http://notes.kitshn.localhost:1", false],
      ["http://c3.kitshn.localhost:1", true],
    ]);
  });

  it("refuses every Host outside *.kitshn.localhost, and a card that the reach list lacks, with 403", () => {
    const reach = reachOf(peer("grocer", "groceries.example.com"));
    for (const host of [
      undefined,
      "",
      "127.0.0.1:4783",
      "localhost",
      "evil.example.com",
      "groceries.kitshn.localhost.evil.com",
      "a.groceries.kitshn.localhost",
      "xkitshn.localhost",
      "stranger.kitshn.localhost",
    ])
      expect(resolveMeshHost(reach, host, 4783), String(host)).toMatchObject({ status: 403 });
    expect(resolveMeshHost(reach, "kitshn.localhost:4783", 4783)).toEqual({ index: true });
  });

  it("names a proxy card by its slug and keeps every path below its base path", () => {
    const llm: Peer = {
      cardId: C("llm"),
      machineId: "edge",
      address: "kit.example.com/proxy/llm",
      capabilities: ["proxy"],
      slug: "anthropic-api",
    };
    const reach = reachOf(llm, peer("grocer", "groceries.example.com"));
    expect(meshRoutes(reach.list(), 1)[0]).toEqual({
      slug: "anthropic-api",
      cardId: "llm",
      url: "http://anthropic-api.kitshn.localhost:1",
      address: "kit.example.com/proxy/llm",
      capabilities: ["proxy"],
    });
    expect(resolveMeshHost(reach, "anthropic-api.kitshn.localhost", 1)).toEqual({ peer: llm });
    // An exposed hostname label always wins over a proxy free-text slug, so a slug cannot shadow or 409 a real peer.
    const spoof: Peer = {
      cardId: C("spoof"),
      machineId: "edge",
      address: "kit.example.com/proxy/spoof",
      capabilities: ["proxy"],
      slug: "groceries",
    };
    const withSpoof = reachOf(spoof, peer("grocer", "groceries.example.com"));
    expect(resolveMeshHost(withSpoof, "groceries.kitshn.localhost", 1)).toEqual({
      peer: withSpoof.get(C("grocer")),
    });
    expect(meshRoutes(withSpoof.list(), 1).find((route) => route.cardId === "spoof")).toMatchObject({
      url: "http://spoof.kitshn.localhost:1",
      ambiguous: true,
    });
    const target = (path: string) => {
      const found = peerTarget(llm, path, "https");
      return "error" in found ? found.status : found.target.href;
    };
    expect(target("/v1/messages?beta=1")).toBe("https://kit.example.com/proxy/llm/v1/messages?beta=1");
    expect(target("")).toBe("https://kit.example.com/proxy/llm");
    expect(target("/../../op/state.export")).toBe(400);
    expect(target("/%2e%2e/other")).toBe(400);
    expect(target("@evil.com/x")).toBe(400);
    // Only a plain base path counts: anything else is no address, so the machine token goes nowhere.
    for (const address of [
      "kit.example.com/proxy/other",
      "kit.example.com/proxy/llm/",
      "kit.example.com/../op",
      "kit.example.com/a?b",
      "evil/proxy/llm",
    ])
      expect(peerTarget({ ...llm, address }, "/x", "https"), address).toMatchObject({ status: 502 });
    expect(peerTarget({ ...llm, capabilities: ["workload"] }, "/x", "https")).toMatchObject({ status: 502 });
  });

  it("follows the reach list live", () => {
    const reach = reachOf(peer("grocer", "groceries.example.com"));
    reach.replace([]);
    expect(resolveMeshHost(reach, "groceries.kitshn.localhost", 4783)).toMatchObject({ status: 403 });
    reach.replace([peer("grocer", "groceries.example.com")]);
    expect(resolveMeshHost(reach, "groceries.kitshn.localhost", 4783)).toHaveProperty("peer");
  });
});

/** A raw HTTP request, so the test sets any Host (fetch does not). */
function send(
  port: number,
  host: string,
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
) {
  return new Promise<{
    status: number;
    body: string;
    headers: Record<string, string | string[] | undefined>;
  }>((done, failed) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { host, ...init.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", failed);
    req.end(init.body);
  });
}

describe("serveMesh on loopback", () => {
  it("lets a request wait for the first policy after a start, and never lets it through before", async () => {
    const reached: string[] = [];
    const app = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        reached.push(new URL(req.url).pathname);
        return server.upgrade(req) ? undefined : new Response("here");
      },
      websocket: { open: (ws) => void ws.send("here"), message() {} },
    });
    onTestFinished(() => void app.stop(true));
    const start = async (ms: number) => {
      const reach = new ReachTable(() => true);
      let policy = false;
      reach.authority = () => policy;
      const mesh = await serveMesh(0, {
        reach,
        token: () => null,
        log: () => {},
        localTargets: () => ({ kind: "port", port: app.port! }),
        until: opening(ms),
      });
      onTestFinished(() => mesh.stop());
      const get = (name: string) => send(mesh.port!, `${name}.kitshn.localhost:${mesh.port}`, `/${name}`);
      const allow = (...names: string[]) => {
        policy = true;
        reach.replace(
          names.map((name) => ({ cardId: C(name), machineId: "m1", address: name, local: true })),
        );
      };
      return { get, allow, port: mesh.port! };
    };
    const { get, allow, port } = await start(5000);
    const waits = [get("shop"), get("other")];
    const live = new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, {
        headers: { host: `shop.kitshn.localhost:${port}` },
      } as never);
      ws.onmessage = ({ data }) => (resolve(data), ws.close());
    });
    await Bun.sleep(150);
    expect(reached).toEqual([]);
    allow("shop");
    const [shop, other] = await Promise.all(waits);
    expect([shop!.body, other!.status, await live]).toEqual(["here", 403, "here"]);
    expect(reached.toSorted()).toEqual(["/live", "/shop"]);
    // Without kitshn it answers as before, only later.
    const alone = await start(150);
    expect((await alone.get("shop")).status).toBe(403);
  });

  it("ends a request whose machine gives no answer at all with 504, and lets a slow app take its time", async () => {
    let answer = Promise.withResolvers<void>();
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        if (new URL(request.url).pathname === "/open")
          return new Response(
            new ReadableStream({
              async start(stream) {
                stream.enqueue(new TextEncoder().encode("first "));
                await answer.promise;
                stream.enqueue(new TextEncoder().encode("last"));
                stream.close();
              },
            }),
          );
        await answer.promise;
        return new Response("late");
      },
    });
    onTestFinished(() => void upstream.stop(true));
    let through: Passes = "no";
    const asked: string[] = [];
    const lines: string[] = [];
    const audits: number[] = [];
    const mesh = await serveMesh(0, {
      reach: reachOf(peer("grocer", `127.0.0.1:${upstream.port}`)),
      token: () => ({ clientId: "id", clientSecret: "secret" }),
      log: (line) => lines.push(line),
      audit: (_card, _name, status) => audits.push(status),
      scheme: "http",
      silentMs: 30,
      through: async (machineId) => {
        asked.push(machineId);
        return through;
      },
    });
    onTestFinished(() => mesh.stop());
    const port = mesh.port!;
    const host = `grocer.kitshn.localhost:${port}`;

    const lost = await send(port, host, "/page");
    expect(lost).toMatchObject({ status: 504 });
    expect(lost.body).toContain("through Cloudflare from the other machine");
    // Two looks in a row, both at the machine of the card.
    expect(asked).toHaveLength(2);
    expect(new Set(asked).size).toBe(1);
    expect(audits).toEqual([0]);
    expect(lines).toEqual([
      `link: 127.0.0.1:${upstream.port} failed: no answer comes through Cloudflare from the other machine.`,
    ]);

    // An answer that began goes on, although nothing else gets through any more.
    const open = send(port, host, "/open");
    await Bun.sleep(150);
    expect(asked).toHaveLength(2);
    // The machine answers, so the app may think as long as it wants.
    through = "yes";
    const slow = send(port, host, "/page");
    await until(() => asked.length === 3, "a look at the machine");
    await Bun.sleep(100);
    answer.resolve();
    expect(await slow).toMatchObject({ status: 200, body: "late" });
    expect(await open).toMatchObject({ status: 200, body: "first last" });

    // A caller that leaves first still leaves a line.
    answer = Promise.withResolvers<void>();
    const socket = connect(port, "127.0.0.1");
    socket.write(`GET /page HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    await until(() => asked.length === 4, "the next look");
    socket.destroy();
    await until(() => lines.length === 2, "the line of the caller that left");
    expect(lines[1]).toContain("and the caller left");
    answer.resolve();

    // A WebSocket that nobody answers ends the same way.
    through = "no";
    answer = Promise.withResolvers<void>();
    const upgrade = connect(port, "127.0.0.1");
    let said = "";
    upgrade.on("data", (chunk) => (said += String(chunk)));
    upgrade.write(
      `GET /page HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    await until(() => said.includes("504 Gateway Timeout"), "the 504 of the WebSocket");
    answer.resolve();
  });

  it("forwards path, query, body and WebSocket with the machine token, and drops a removed Wire at once", async () => {
    const seen: Array<{ path: string; body: string; headers: Headers }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, server) {
        if (server.upgrade(req, { data: undefined })) return undefined;
        const url = new URL(req.url);
        seen.push({ path: `${url.pathname}${url.search}`, body: await req.text(), headers: req.headers });
        return new Response("from peer", {
          status: 201,
          headers: [
            ["set-cookie", "CF_Authorization=x"],
            ["set-cookie", "app=1"],
          ],
        });
      },
      websocket: { message: (ws, message) => void ws.send(`echo ${String(message)}`) },
    });
    onTestFinished(() => void upstream.stop(true));
    const reach = reachOf(peer("grocer", `127.0.0.1:${upstream.port}`));
    const audits: unknown[] = [];
    const mesh = await serveMesh(0, {
      reach,
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: () => {},
      audit: (cardId, name, status) => audits.push({ cardId, name, status }),
      scheme: "http",
    });
    onTestFinished(() => mesh.stop());
    const port = mesh.port!;
    const host = `grocer.kitshn.localhost:${port}`;

    const answer = await send(port, host, "/api/items?x=1", {
      method: "POST",
      body: "payload",
      headers: {
        "CF-Access-Client-Id": "caller",
        "CF-Access-Client-Secret": "caller-secret",
        cookie: "CF_Authorization=caller; theme=dark",
        origin: `http://${host}`,
      },
    });
    expect(answer).toMatchObject({ status: 201, body: "from peer" });
    expect(answer.headers["set-cookie"]).toEqual(["app=1"]);
    expect(seen[0]).toMatchObject({ path: "/api/items?x=1", body: "payload" });
    expect(seen[0]!.headers.get("cf-access-client-id")).toBe("machine-id");
    expect(seen[0]!.headers.get("cf-access-client-secret")).toBe("machine-secret");
    expect(seen[0]!.headers.get("cookie")).toBe("theme=dark");
    expect(seen[0]!.headers.get("origin")).toBe(`http://127.0.0.1:${upstream.port}`);
    expect(audits).toEqual([{ cardId: "grocer", name: "POST:/api/items", status: 201 }]);

    // A page of another site never gets the machine's token, nor does a Host that rebinds to loopback.
    expect(
      (await send(port, host, "/", { method: "POST", headers: { origin: "https://evil.example.com" } }))
        .status,
    ).toBe(403);
    expect(
      (
        await send(port, host, "/", {
          headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
        })
      ).status,
    ).toBe(403);
    // Cross-site iframes and POST navigations are refused; top-level GET document navigation is allowed.
    expect(
      (
        await send(port, host, "/", {
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "iframe",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(port, host, "/", {
          method: "POST",
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(port, host, "/api/nav", {
          headers: {
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        })
      ).status,
    ).toBe(201);
    expect((await send(port, `evil.example.com:${port}`, "/")).status).toBe(403);
    // Sessions stay on link.sock: a place id is no peer here.
    expect((await send(port, `m1.kitshn.localhost:${port}`, "/session?pass=p")).status).toBe(403);
    const index = await send(port, `kitshn.localhost:${port}`, "/");
    expect(JSON.parse(index.body)).toMatchObject({
      routes: [{ cardId: "grocer", url: `http://grocer.kitshn.localhost:${port}` }],
    });
    expect((await send(port, `kitshn.localhost:${port}`, "/", { method: "POST" })).status).toBe(404);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { host } } as unknown as string[]);
    const echoed = new Promise<string>((done, failed) => {
      ws.onmessage = (event) => done(String(event.data));
      ws.onerror = () => failed(new Error("the WebSocket failed"));
    });
    ws.onopen = () => ws.send("hi");
    expect(await echoed).toBe("echo hi");
    ws.close();

    reach.replace([]);
    expect((await send(port, host, "/api/items")).status).toBe(403);
    expect(seen).toHaveLength(2);
  });

  it("streams an endpoint call to its kitshn route with the machine token", async () => {
    const seen: Array<{ path: string; body: string; headers: Headers }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({ path: `${url.pathname}${url.search}`, body: await req.text(), headers: req.headers });
        const events = ["event: a\ndata: 1\n\n", "event: b\ndata: 2\n\n"];
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = events.shift();
            if (next === undefined) return controller.close();
            controller.enqueue(new TextEncoder().encode(next));
            await new Promise((resolve) => setTimeout(resolve, 5));
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    onTestFinished(() => void upstream.stop(true));
    const reach = reachOf({
      cardId: C("llm"),
      machineId: "edge",
      address: `127.0.0.1:${upstream.port}/proxy/llm`,
      capabilities: ["proxy"],
      slug: "anthropic-api",
    });
    const mesh = await serveMesh(0, {
      reach,
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: () => {},
      scheme: "http",
    });
    onTestFinished(() => mesh.stop());
    const port = mesh.port!;
    const answer = await send(port, `anthropic-api.kitshn.localhost:${port}`, "/v1/messages?beta=true", {
      method: "POST",
      body: '{"stream":true}',
      headers: { "x-api-key": "dummy", "content-type": "application/json" },
    });
    expect(answer).toMatchObject({ status: 200, body: "event: a\ndata: 1\n\nevent: b\ndata: 2\n\n" });
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    expect(seen[0]).toMatchObject({ path: "/proxy/llm/v1/messages?beta=true", body: '{"stream":true}' });
    expect(seen[0]!.headers.get("cf-access-client-id")).toBe("machine-id");
    expect(seen[0]!.headers.get("cf-access-client-secret")).toBe("machine-secret");
    // A dotted path stays below the endpoint route of kitshn.
    await send(port, `anthropic-api.kitshn.localhost:${port}`, "/../../op/state.export");
    expect(seen[1]?.path).toBe("/proxy/llm/op/state.export");
  });

  it("keeps running with the mesh off when the port is in use", async () => {
    const holder = createServer();
    await new Promise<void>((done) => holder.listen(0, "127.0.0.1", done));
    onTestFinished(() => void holder.close());
    const port = (holder.address() as { port: number }).port;
    const logs: string[] = [];
    const mesh = await serveMesh(port, {
      reach: new ReachTable(() => true),
      token: () => null,
      log: (line) => logs.push(line),
    });
    expect(mesh.port).toBeNull();
    expect(logs.join("\n")).toContain(`the port ${port} is in use`);
    mesh.stop();
  });
});

describe("same-machine peers", () => {
  it("go straight to the loopback port of the card, with no machine token, and over a Unix socket too", async () => {
    const seen: Headers[] = [];
    const app = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen.push(req.headers);
        return new Response(`local ${new URL(req.url).pathname}`);
      },
    });
    onTestFinished(() => void app.stop(true));
    const socketPath = `${process.env["TMPDIR"] ?? "/tmp"}/kitshn-mesh-${crypto.randomUUID().slice(0, 8)}.sock`;
    const viaSocket = Bun.serve({ unix: socketPath, fetch: () => new Response("over the socket") });
    onTestFinished(() => void viaSocket.stop(true));
    const reach = reachOf(
      { cardId: C("web"), machineId: "m1", address: "web", local: true },
      { cardId: C("sock"), machineId: "m1", address: "sock", local: true },
      { cardId: C("idle"), machineId: "m1", address: "idle", local: true },
    );
    const mesh = await serveMesh(0, {
      reach,
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: () => {},
      scheme: "http",
      localTargets: (cardId) =>
        cardId === "web"
          ? { kind: "port", port: app.port! }
          : cardId === "sock"
            ? { kind: "unix", path: socketPath }
            : null,
    });
    onTestFinished(() => mesh.stop());
    const port = mesh.port!;
    expect(await send(port, `web.kitshn.localhost:${port}`, "/hello")).toMatchObject({
      status: 200,
      body: "local /hello",
    });
    expect(seen[0]!.get("cf-access-client-id")).toBeNull();
    expect(await send(port, `sock.kitshn.localhost:${port}`, "/")).toMatchObject({
      status: 200,
      body: "over the socket",
    });
    // A card that serves nothing yet answers 502, never a request elsewhere.
    expect((await send(port, `idle.kitshn.localhost:${port}`, "/")).status).toBe(502);
    expect(mesh.routes().map((route) => route.slug)).toEqual(["web", "sock", "idle"]);
  });
});

describe("the own mesh socket of a card", () => {
  /** One HTTP request over a Unix socket. */
  const sendUnix = (
    socketPath: string,
    host: string,
    path: string,
    init: { method?: string; body?: string; headers?: Record<string, string> } = {},
  ) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const call = request(
        { socketPath, path, method: init.method ?? "GET", headers: { host, ...init.headers } },
        (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      call.on("error", reject);
      call.end(init.body);
    });

  const table = (cardId: string, meshProxies?: readonly MeshProxyTarget[]): PlacedGrants => ({
    cardId: C(cardId),
    public: false,
    rows: [],
    ...(meshProxies === undefined ? {} : { meshProxies }),
  });

  /**
   * kitshn on loopback: it records each call. The card app names the proxy llm and nothing else.
   */
  async function world(appEvents?: AppEvents) {
    const seen: Array<{ path: string; body: string; headers: Headers }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        seen.push({ path: `${url.pathname}${url.search}`, body: await req.text(), headers: req.headers });
        return new Response("from kitshn", { headers: { "content-type": "text/plain" } });
      },
    });
    onTestFinished(() => void upstream.stop(true));
    const grants = new GrantTable();
    const llm: MeshProxyTarget = {
      cardId: C("llm"),
      slug: "anthropic-api",
      address: `127.0.0.1:${upstream.port}/proxy/llm`,
    };
    grants.replace([table("app", [llm]), table("web"), table("bare", [])], "h1");
    const data = tempFolder();
    const sockets = new CardMeshSockets({
      data,
      grants,
      reach: new ReachTable(() => true),
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: () => {},
      scheme: "http",
      ...(appEvents === undefined ? {} : { appEvents }),
    });
    onTestFinished(() => sockets.stop());
    await sockets.sync();
    return { seen, llm, grants, sockets, data, socket: meshSocketOf(data, C("app")) };
  }

  it("makes its socket in one step, as the others are", async () => {
    const own = process.umask();
    const { umask } = process;
    const later: Array<Promise<number>> = [];
    process.umask = ((mask?: number) => {
      if (mask === 0o111) later.push(Promise.resolve().then(() => umask()));
      return mask === undefined ? umask() : umask(mask);
    }) as typeof process.umask;
    onTestFinished(() => void (process.umask = umask));
    await world();
    expect(later.length).toBeGreaterThan(0);
    expect(new Set(await Promise.all(later))).toEqual(new Set([own]));
  });

  it("reaches a uses-linked proxy by path or by Host, with the machine token and no header of Cloudflare or kitshn", async () => {
    const { seen, socket } = await world();
    expect(statSync(socket).mode & 0o777).toBe(0o666);
    const answer = await sendUnix(socket, "unix", "/anthropic-api/v1/messages?beta=true", {
      method: "POST",
      body: '{"model":"x"}',
      headers: {
        "content-type": "application/json",
        "cf-access-client-id": "stolen",
        "cf-connecting-ip": "1.2.3.4",
        "x-kitshn-v3-caller": "owner",
        cookie: "CF_Authorization=stolen",
      },
    });
    expect(answer).toEqual({ status: 200, body: "from kitshn" });
    expect(seen[0]).toMatchObject({ path: "/proxy/llm/v1/messages?beta=true", body: '{"model":"x"}' });
    const headers = seen[0]!.headers;
    expect(headers.get("cf-access-client-id")).toBe("machine-id");
    expect(headers.get("cf-access-client-secret")).toBe("machine-secret");
    expect(headers.get("cf-connecting-ip")).toBeNull();
    expect(headers.get("x-kitshn-v3-caller")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("content-type")).toBe("application/json");

    expect(await sendUnix(socket, "anthropic-api.kitshn.localhost", "/v1/models")).toEqual({
      status: 200,
      body: "from kitshn",
    });
    expect(await sendUnix(socket, "localhost", "/llm/v1/models")).toMatchObject({ status: 200 });
    // A dotted path names no proxy, and below a Host it stays below the route of the proxy.
    expect((await sendUnix(socket, "unix", "/anthropic-api/../../op/state.export")).status).toBe(403);
    await sendUnix(socket, "anthropic-api.kitshn.localhost", "/../../op/state.export");
    expect(seen.slice(1).map((each) => each.path)).toEqual([
      "/proxy/llm/v1/models",
      "/proxy/llm/v1/models",
      "/proxy/llm/op/state.export",
    ]);
    expect(JSON.parse((await sendUnix(socket, "unix", "/")).body)).toEqual({
      cardId: "app",
      proxies: [{ slug: "anthropic-api", cardId: "llm" }],
    });
  });

  it("refuses everything that the card does not name", async () => {
    const { seen, socket } = await world();
    for (const [host, path] of [
      ["unix", "/openai-api/v1/models"],
      ["openai-api.kitshn.localhost", "/v1/models"],
      ["unix", "/other/v1/models"],
      ["unix", "/grocer/"],
      ["grocer.kitshn.localhost", "/"],
      ["unix", "/db/"],
      ["unix", "/ghost/"],
      ["evil.example.com.kitshn.localhost", "/"],
    ] as const)
      expect((await sendUnix(socket, host, path)).status, `${host}${path}`).toBe(403);
    expect((await sendUnix(socket, "unix", "/", { method: "POST" })).status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("keeps a mounted socket folder across policy expiry and renewal", async () => {
    const { llm, grants, sockets, data, socket } = await world();
    const folder = meshSocketFolder(data, C("app"));
    const inode = statSync(folder).ino;
    grants.authority = () => false;
    grants.replace([], "stale");
    await sockets.sync();
    expect(sockets.cards()).toEqual([]);
    expect(statSync(folder).ino).toBe(inode);
    grants.authority = () => true;
    grants.replace([table("app", [llm])], "fresh");
    await sockets.sync();
    expect(statSync(folder).ino).toBe(inode);
    expect((await sendUnix(socket, "unix", "/anthropic-api/x")).status).toBe(200);
  });

  it("blocks the next request on the open socket when the uses link goes", async () => {
    const { llm, grants, socket } = await world();
    expect((await sendUnix(socket, "unix", "/anthropic-api/x")).status).toBe(200);
    grants.replace([table("app", []), table("web")], "h2");
    expect((await sendUnix(socket, "unix", "/anthropic-api/x")).status).toBe(403);
    grants.replace([table("app", [llm]), table("web")], "h3");
    expect((await sendUnix(socket, "unix", "/anthropic-api/x")).status).toBe(200);
  });

  it("answers 400 on a malformed request target without crashing the daemon (B1)", async () => {
    const { socket } = await world();
    expect((await sendUnix(socket, "unix", "//[/x")).status).toBe(400);
    // The socket stays alive for the next good request.
    expect((await sendUnix(socket, "unix", "/anthropic-api/ok")).status).toBe(200);
  });

  it("serves a socket only for a card with meshProxies, and deletes it when the card leaves the grant table", async () => {
    const { grants, sockets, data, socket } = await world();
    expect(sockets.cards()).toEqual([C("app"), C("bare")]);
    expect(existsSync(meshSocketOf(data, C("web")))).toBe(false);
    grants.replace([table("web")], "h2");
    await sockets.sync();
    expect(sockets.cards()).toEqual([]);
    expect(existsSync(socket)).toBe(false);
  });
  /** The daemon's side of `app.event`: what it publishes, and whether some subscription takes the event. */
  function appEventsOf(init: { takes?: boolean | null; fail?: unknown; waitMs?: number } = {}) {
    const published: unknown[] = [];
    let now = 1_000_000;
    let takes = init.takes === undefined ? true : init.takes;
    const appEvents = new AppEvents({
      ops: (async (name: string, input: unknown) => {
        published.push({ name, input });
        if (init.fail !== undefined) throw init.fail;
        return { id: (input as { id: string }).id, deliveries: 1, skipped: 0 };
      }) as never,
      takes: () => takes,
      log: () => {},
      now: () => now,
      waitMs: init.waitMs ?? 0,
    });
    return {
      appEvents,
      published,
      tick: (ms: number) => (now += ms),
      setTakes: (next: boolean | null) => (takes = next),
    };
  }
  const json = { "content-type": "application/json" };
  const signal = (socket: string, body: unknown, headers: Record<string, string> = json) =>
    sendUnix(socket, "unix", "/_kitshn/event", { method: "POST", body: JSON.stringify(body), headers });

  it("sends a signal of the app as an app.event of the card that the socket names, never another card", async () => {
    const { appEvents, published } = appEventsOf();
    const { seen, data } = await world(appEvents);
    // A card with no proxy has its socket too: its proxy routes stay refused, and its signals go out.
    const bare = meshSocketOf(data, C("bare"));
    const answer = await signal(bare, { name: "inbox.ready", data: { items: 3 } });
    expect(answer.status).toBe(202);
    expect(JSON.parse(answer.body)).toMatchObject({ deliveries: 1 });
    expect(published).toEqual([
      {
        name: "events.publish",
        input: {
          id: expect.stringMatching(/^app-/),
          type: "app.event",
          subject: "bare",
          data: { cardId: "bare", name: "inbox.ready", data: { items: 3 } },
        },
      },
    ]);
    // The app cannot name a card: the body takes only name and data.
    expect((await signal(bare, { name: "x", cardId: "app" })).status).toBe(400);
    expect((await sendUnix(bare, "unix", "/anthropic-api/v1/models")).status).toBe(403);
    expect((await sendUnix(bare, "anthropic-api.kitshn.localhost", "/_kitshn/event")).status).toBe(403);
    expect(published).toHaveLength(1);
    expect(seen).toEqual([]);
  });

  it("refuses a bad signal before it costs a call", async () => {
    const { appEvents, published } = appEventsOf();
    const { socket } = await world(appEvents);
    const huge = { name: "big", data: { text: "x".repeat(APP_EVENT_BODY_MAX_BYTES + 1) } };
    const tooMuchData = { name: "big", data: { text: "x".repeat(4500) } };
    const cjk = { name: "utf8", data: { text: "漢".repeat(2000) } };
    for (const [answer, status] of [
      [await sendUnix(socket, "unix", "/_kitshn/event"), 405],
      [await signal(socket, { name: "ok" }, { "content-type": "text/plain" }), 415],
      [await signal(socket, huge), 413],
      [await signal(socket, tooMuchData), 400],
      [await signal(socket, { name: "Bad Name" }), 400],
      [await signal(socket, { name: "ok", data: [1, 2] }), 400],
      [await signal(socket, ["ok"]), 400],
      [await sendUnix(socket, "unix", "/_kitshn/event", { method: "POST", body: "{", headers: json }), 400],
      [await sendUnix(socket, "unix", "/_kitshn/other", { method: "POST", body: "{}", headers: json }), 404],
    ] as const)
      expect(answer.status, answer.body).toBe(status);
    expect(published).toEqual([]);
    // Non-ASCII UTF-8 JSON within the 4096-character data cap fits under the byte cap.
    expect((await signal(socket, cjk)).status).toBe(202);
    expect(published).toHaveLength(1);
  });

  it("limits each card to a burst of signals and one more per refill", async () => {
    const { appEvents, published, tick } = appEventsOf();
    const { socket, data } = await world(appEvents);
    for (let sent = 0; sent < APP_EVENT_BURST; sent += 1)
      expect((await signal(socket, { name: "tick" })).status).toBe(202);
    const limited = await signal(socket, { name: "tick" });
    expect(limited.status).toBe(429);
    // Another card has its own bucket.
    expect((await signal(meshSocketOf(data, C("bare")), { name: "tick" })).status).toBe(202);
    tick(APP_EVENT_REFILL_MS);
    expect((await signal(socket, { name: "tick" })).status).toBe(202);
    expect((await signal(socket, { name: "tick" })).status).toBe(429);
    expect(published).toHaveLength(APP_EVENT_BURST + 2);
  });

  it("costs no call when no subscription takes app.event, and tells the app when kitshn does not take it", async () => {
    const quiet = appEventsOf({ takes: false });
    const { socket } = await world(quiet.appEvents);
    expect(JSON.parse((await signal(socket, { name: "a" })).body)).toEqual({ deliveries: 0 });
    quiet.setTakes(null);
    expect((await signal(socket, { name: "a" })).status).toBe(503);
    expect(quiet.published).toEqual([]);

    const paused = appEventsOf({ fail: new OpRefused("kitshn is paused.", "paused", 409) });
    const pausedWorld = await world(paused.appEvents);
    expect((await signal(pausedWorld.socket, { name: "a" })).status).toBe(503);
    const refused = appEventsOf({ fail: new OpRefused("not your card.", "refused", 403) });
    const refusedWorld = await world(refused.appEvents);
    expect(await signal(refusedWorld.socket, { name: "a" })).toEqual({
      status: 403,
      body: JSON.stringify({ error: "not your card." }),
    });
  });

  it("lets a signal wait for kitshn, and sends it again under the same id", async () => {
    const { appEvents, published, setTakes } = appEventsOf({ takes: null, waitMs: 5000 });
    const { socket } = await world(appEvents);
    const waits = signal(socket, { name: "a" });
    await Bun.sleep(100);
    expect(published).toEqual([]);
    setTakes(true);
    expect((await waits).status).toBe(202);

    const calls: string[] = [];
    const lost = new AppEvents({
      ops: (async (_name: string, input: { id: string }) => {
        calls.push(input.id);
        // kitshn took it, and its answer got lost. The second call meets an answer of a deploy.
        if (calls.length === 1) throw new TypeError("fetch failed");
        if (calls.length === 2) throw new OpRefused("a deploy", null, 503);
        return { id: input.id, deliveries: 0, skipped: 1 };
      }) as never,
      takes: () => true,
      log: () => {},
    });
    const second = await world(lost);
    expect((await signal(second.socket, { name: "a" })).status).toBe(202);
    expect(calls).toHaveLength(3);
    expect(new Set(calls).size).toBe(1);
  });

  it("says that kitshn may have a signal already when no answer came", async () => {
    let answer: Error = new TypeError("reply lost");
    const events = new AppEvents({
      ops: () => Promise.reject(answer),
      takes: () => true,
      log: () => {},
      waitMs: 300,
    });
    const { socket } = await world(events);
    const unsure = await signal(socket, { name: "inbox.ready" });
    expect([unsure.status, unsure.body.includes("may have it already")]).toEqual([503, true]);
    answer = new OpRefused("a deploy", null, 503);
    const refused = await signal(socket, { name: "inbox.ready" });
    expect([refused.status, refused.body.includes("did not take it")]).toEqual([503, true]);
  });

  it("drops the signal of an app that left before kitshn was back, because the app may send it again", async () => {
    const { appEvents, published, setTakes } = appEventsOf({ takes: null, waitMs: 5000 });
    const { socket } = await world(appEvents);
    const call = request({ socketPath: socket, path: "/_kitshn/event", method: "POST", headers: json });
    call.on("error", () => {});
    call.end(JSON.stringify({ name: "a" }));
    await Bun.sleep(100);
    call.destroy();
    await Bun.sleep(100);
    setTakes(true);
    await Bun.sleep(600);
    expect(published).toEqual([]);
  });

  it("refuses /_kitshn/event without app events, and on the loopback mesh port", async () => {
    const { socket } = await world();
    expect((await signal(socket, { name: "a" })).status).toBe(404);
    const mesh = await serveMesh(0, {
      reach: reachOf(),
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: () => {},
      scheme: "http",
    });
    onTestFinished(() => mesh.stop());
    const post = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const call = request(
          {
            host: "127.0.0.1",
            port: mesh.port!,
            path: "/_kitshn/event",
            method: "POST",
            headers: { host, ...json },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        call.on("error", reject);
        call.end('{"name":"a"}');
      });
    expect(await post("kitshn.localhost")).toBe(404);
    expect(await post("app.kitshn.localhost")).toBe(403);
  });

  it("refuses symlinked Unix sockets escaping the app socket directory (including at connect time) and ignores inode-0 /proc/net/tcp rows", async () => {
    const dir = tempFolder();
    const appDir = join(dir, "s");
    const slotDir = join(appDir, "a");
    const outsideDir = join(dir, "outside");
    mkdirSync(slotDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const realSock = join(slotDir, "default.sock");
    const realServer = Bun.serve({ unix: realSock, fetch: () => new Response("ok") });
    onTestFinished(() => void realServer.stop(true));

    const outsideSock = join(outsideDir, "plugins.sock");
    const outsideServer = Bun.serve({ unix: outsideSock, fetch: () => new Response("secret") });
    onTestFinished(() => void outsideServer.stop(true));

    const inFolderLink = join(appDir, "default.sock");
    symlinkSync(join("a", "default.sock"), inFolderLink);
    const escapingLink = join(appDir, "escaped.sock");
    symlinkSync(outsideSock, escapingLink);

    expect(safeUnixSocketPath(realSock)).toBeTruthy();
    expect(safeUnixSocketPath(inFolderLink)).toBeTruthy();
    expect(safeUnixSocketPath(escapingLink)).toBeNull();

    const outsideLink = join(outsideDir, "return.sock");
    symlinkSync(realSock, outsideLink);
    const roundTrip = join(appDir, "round-trip.sock");
    symlinkSync(outsideLink, roundTrip);
    expect(safeUnixSocketPath(roundTrip)).toBeNull();

    let previous = realSock;
    for (let hop = 1; hop <= 9; hop++) {
      const next = join(appDir, `link-${hop}.sock`);
      symlinkSync(previous, next);
      expect(safeUnixSocketPath(next) !== null).toBe(hop <= 8);
      previous = next;
    }

    const verifiedSock = await connectSafeUnixSocket(inFolderLink);
    verifiedSock.destroy();
    await expect(connectSafeUnixSocket(escapingLink)).rejects.toThrow();

    // /proc/net/tcp rows with inode 0 (e.g. TIME_WAIT / half-closed / kernel orphan) are ignored.
    const table = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:C350 0100007F:12AF 01 00000000:00000000 00:00000000 00000000     0        0 0 1 0",
      "   1: 0100007F:C350 0100007F:12AF 01 00000000:00000000 00:00000000 00000000  1000        0 54321 1 0",
    ].join("\n");
    expect(clientRowUids(table, "0100007F:C350", "0100007F:12AF")).toEqual([1000]);
  });
});

it.each([
  ["reaches the other machine through the helper", true],
  ["sends nothing when the Wire went while the helper connected", false],
])("a WebSocket to another machine %s", async (_, stays) => {
  let got = "";
  const other = createServer((socket) => void socket.on("data", (data) => (got += String(data))));
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  onTestFinished(() => void other.close());
  const { port } = other.address() as { port: number };
  const reach = reachOf(peer("far", "far.example.com"));
  const asked: string[] = [];
  const mesh = await serveMesh(0, {
    reach,
    token: () => ({ clientId: "id", clientSecret: "secret" }),
    log: () => {},
    helper: {
      async open(host, to) {
        asked.push(`${host}:${to}`);
        const socket = connect(port, "127.0.0.1");
        await once(socket, "connect");
        if (!stays) reach.replace([]);
        return socket;
      },
      idOf: () => "id",
      goesOn: () => {},
    },
  });
  onTestFinished(() => mesh.stop());
  const client = connect(mesh.port!, "127.0.0.1");
  onTestFinished(() => void client.destroy());
  client.on("error", () => {});
  let closed = false;
  client.on("close", () => (closed = true)).resume();
  client.write(
    `GET /live HTTP/1.1\r\nHost: far.kitshn.localhost:${mesh.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
  );
  await Bun.sleep(200);
  expect([asked, closed]).toEqual([["far.example.com:443"], !stays]);
  if (stays) expect(got).toContain("CF-Access-Client-Secret: secret");
  else expect(got).toBe("");
});

describe("mesh requests during startup", () => {
  async function starting() {
    const reach = new ReachTable(() => true);
    let ready = false;
    let port: number | null = null;
    reach.authority = () => ready;
    const mesh = await serveMesh(0, {
      reach,
      token: () => null,
      log: () => {},
      localTargets: () => (port === null ? null : { kind: "port", port }),
      until: opening(2000),
    });
    onTestFinished(() => mesh.stop());
    return {
      meshPort: mesh.port!,
      host: "shop.kitshn.localhost:" + mesh.port,
      expose(value: number) {
        port = value;
      },
      policy() {
        ready = true;
        reach.replace([{ cardId: C("shop"), machineId: "m1", address: "shop", local: true }]);
      },
    };
  }

  it("waits for a local plugin that exposes its service just after policy", async () => {
    const app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") });
    onTestFinished(() => void app.stop(true));
    const { meshPort, host, policy, expose } = await starting();
    const result = send(meshPort, host, "/");
    await Bun.sleep(100);
    policy();
    await Bun.sleep(150);
    expose(app.port!);
    expect((await result).status).toBe(200);
  });

  it("waits for nothing else: a card that the policy does not name is refused at once", async () => {
    const { meshPort, policy } = await starting();
    policy();
    const begun = performance.now();
    expect((await send(meshPort, "other.kitshn.localhost", "/")).status).toBe(403);
    expect(performance.now() - begun).toBeLessThan(1000);
    // The app of this one never comes back, and the caller hears that when the opening ends.
    expect((await send(meshPort, "shop.kitshn.localhost", "/")).status).toBe(502);
    expect(performance.now() - begun).toBeGreaterThan(1500);
  });

  it("keeps a body supplied before the policy", async () => {
    const app = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => new Response(await req.text()),
    });
    onTestFinished(() => void app.stop(true));
    const { meshPort, host, policy, expose } = await starting();
    expose(app.port!);
    const body = "mix".repeat(65000);
    const result = send(meshPort, host, "/", { method: "POST", body });
    await Bun.sleep(150);
    policy();
    const answer = await result;
    expect(answer.body.length).toBe(body.length);
    expect(answer.body === body).toBe(true);
  });

  it("starts no upgrade when the caller disconnects while waiting", async () => {
    let connects = 0;
    const app = createServer((socket) => {
      connects++;
      socket.destroy();
    });
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    onTestFinished(() => void app.close());
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const { meshPort, host, policy, expose } = await starting();
    expose(address.port);
    const client = connect(meshPort, "127.0.0.1");
    onTestFinished(() => void client.destroy());
    await once(client, "connect");
    client.write("GET / HTTP/1.1\r\nHost: " + host + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    await Bun.sleep(60);
    client.resetAndDestroy();
    await Bun.sleep(100);
    policy();
    await Bun.sleep(150);
    expect(connects).toBe(0);
  });

  it("keeps upgrade head and subsequent bytes through the wait", async () => {
    let seen = "";
    const app = createServer((socket) => {
      socket.on("data", (bytes) => {
        seen += bytes.toString();
      });
      onTestFinished(() => void socket.destroy());
    });
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    onTestFinished(() => void app.close());
    const address = app.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    const { meshPort, host, policy, expose } = await starting();
    expose(address.port);
    const client = connect(meshPort, "127.0.0.1");
    onTestFinished(() => void client.destroy());
    await once(client, "connect");
    client.write(
      "GET / HTTP/1.1\r\nHost: " + host + "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nHEAD",
    );
    await Bun.sleep(60);
    client.write("LATER");
    await Bun.sleep(60);
    expect(seen).toBe("");
    policy();
    await Bun.sleep(250);
    expect(seen.split("\r\n\r\n")[1]).toBe("HEADLATER");
  });
});
