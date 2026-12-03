import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { connect as connectSocket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { PluginStates, type Connection } from "./connect.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable, serveLinks } from "./link.ts";
import { PluginHost, type StreamSink } from "./plugin.ts";
import { type LocalStatus, V3_PROTOCOL } from "./protocol.ts";
import { servePlugins } from "./socket.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";

/** A plugin process: sends lines and records what the daemon sends. */
function pluginClient(path: string) {
  const socket = connectSocket(path);
  const received: Array<Record<string, unknown>> = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      received.push(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
      buffer = buffer.slice(newline + 1);
    }
  });
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  onTestFinished(() => void socket.destroy());
  return {
    received,
    closed,
    send: (message: unknown) => socket.write(`${JSON.stringify(message)}\n`),
    async reply(id: string) {
      await until(
        () => received.some((message) => message["type"] === "reply" && message["id"] === id),
        `reply ${id}`,
      );
      return received.find((message) => message["type"] === "reply" && message["id"] === id)!;
    },
    async next(type: string) {
      await until(() => received.some((message) => message["type"] === type), `a ${type} message`);
      return received.find((message) => message["type"] === type)!;
    },
  };
}

async function setup(worker: Connection | null = null) {
  const folder = tempFolder();
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });
  const deps = {
    host: new PluginHost([]),
    grants: new GrantTable(),
    access: new AccessTable(),
    reach: new ReachTable(),
    states: new PluginStates(),
    worker: () => worker,
    linkSocket: join(folder, "link.sock"),
    log: () => {},
    status: (): LocalStatus => ({
      version: "3.0.0-test",
      protocol: V3_PROTOCOL,
      connected: worker !== null,
      machineId: "m1",
      server: "https://kit.example",
      plugins: [],
      grantsCount: 0,
    }),
    keys: () => jwks,
  };
  const path = join(folder, "plugins.sock");
  const server = await servePlugins(path, deps);
  onTestFinished(() => server.stop());
  const token = (email: string) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer("https://team.example.com")
      .setAudience("aud-app")
      .setExpirationTime("5m")
      .sign(privateKey);
  return { ...deps, path, token };
}

const t3 = {
  type: "register",
  id: "1",
  plugin: "t3code",
  version: "0.9.0",
  ops: [
    { name: "t3code.logs", mode: "call", level: "use" },
    { name: "t3code.logs_live", mode: "stream", level: "use" },
  ],
};

describe("local plugin socket", () => {
  it("registers a plugin, reports its ops and drops it when the socket closes", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    expect(await client.reply("1")).toMatchObject({ ok: true, data: { protocol: "3.0.0" } });
    expect(host.report()).toEqual([{ plugin: "t3code", version: "0.9.0", external: true, ops: t3.ops }]);
    const second = pluginClient(path);
    second.send(t3);
    expect(await second.reply("1")).toMatchObject({
      ok: false,
      error: "a plugin named t3code is already registered",
    });
    await second.closed;
    client.send({ type: "nonsense" });
    await client.closed;
    await until(() => host.report().length === 0, "the plugin to go");
  });

  it("answers status with no register, so kitshn status reads the daemon", async () => {
    const { path } = await setup();
    const client = pluginClient(path);
    client.send({ type: "status", id: "s" });
    expect(await client.reply("s")).toMatchObject({
      ok: true,
      data: { protocol: V3_PROTOCOL, connected: false, machineId: "m1", grantsCount: 0 },
    });
  });

  it("refuses ops of another plugin and any message before register", async () => {
    const { path } = await setup();
    const thief = pluginClient(path);
    thief.send({ ...t3, ops: [{ name: "compose.deploy", mode: "call", level: "control" }] });
    expect(await thief.reply("1")).toMatchObject({
      ok: false,
      error: "t3code cannot register compose.deploy",
    });
    const early = pluginClient(path);
    early.send({ type: "link", id: "2", cardId: "peer" });
    await early.closed;
  });

  it("checks visitors from their Access token and pushes grants-changed", async () => {
    const { path, grants, access, token } = await setup();
    access.replace("team.example.com", [
      { cardId: C("app"), audiences: [{ aud: "aud-app", passkey: false }] },
    ]);
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    grants.replace(
      [
        {
          cardId: C("app"),
          public: false,
          rows: [
            {
              leafId: "ann" as never,
              verifier: "person",
              externalId: "ann@x.io",
              level: "use",
              needsPasskey: false,
            },
          ],
        },
      ],
      "h1",
    );
    expect(await client.next("grants-changed")).toEqual({ type: "grants-changed", cardIds: ["app"] });
    const headers = { "cf-access-jwt-assertion": await token("ann@x.io") };
    client.send({ type: "check", id: "c1", cardId: "app", level: "use", headers });
    client.send({ type: "check", id: "c2", cardId: "app", level: "control", headers });
    client.send({ type: "check", id: "c3", cardId: "app", level: "view", headers: {} });
    expect((await client.reply("c1"))["data"]).toMatchObject({
      allowed: true,
      visitor: { externalId: "ann@x.io" },
    });
    expect((await client.reply("c2"))["data"]).toMatchObject({ allowed: false });
    expect((await client.reply("c3"))["data"]).toEqual({ allowed: false, visitor: null });
  });

  it("routes Worker ops and streams to the plugin process", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    const answer = host.call("t3code.logs", { cardId: C("t3"), caller: owner, input: { tail: 5 } });
    const op = await client.next("op");
    expect(op).toMatchObject({ op: "t3code.logs", cardId: "t3", input: { tail: 5 } });
    client.send({ type: "result", id: op["id"], ok: true, data: { text: "hello" } });
    expect(await answer).toEqual({ text: "hello" });

    const chunks: string[] = [];
    const controller = new AbortController();
    const sink: StreamSink = {
      write: (bytes) => chunks.push(new TextDecoder().decode(bytes)),
      signal: controller.signal,
    };
    const streamed = host.stream("t3code.logs_live", { cardId: C("t3"), caller: owner, input: null }, sink);
    const open = await client.next("stream-open");
    client.send({
      type: "stream-data",
      stream: open["stream"],
      data: Buffer.from("line 1\n").toString("base64"),
    });
    client.send({ type: "stream-end", stream: open["stream"], error: null });
    await streamed;
    expect(chunks).toEqual(["line 1\n"]);

    const followed = host.stream("t3code.logs_live", { cardId: C("t3"), caller: owner, input: null }, sink);
    await until(() => client.received.filter((message) => message["type"] === "stream-open").length === 2);
    controller.abort();
    await followed;
    expect(await client.next("stream-close")).toMatchObject({ type: "stream-close" });
  });

  it("names the link proxy only for a reached card, and relays exposures and state", async () => {
    const { path, reach, grants, states, host, linkSocket } = await setup();
    reach.replace([{ cardId: C("peer"), machineId: "m2", address: "peer.example.com" }]);
    grants.replace([{ cardId: C("t3"), public: false, rows: [] }], "h");
    states.set("t3code", { projects: 2 }, "r1");
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    expect(await client.next("state")).toEqual({ type: "state", blob: { projects: 2 }, rev: "r1" });
    client.send({ type: "link", id: "l1", cardId: "peer" });
    client.send({ type: "link", id: "l2", cardId: "stranger" });
    expect((await client.reply("l1"))["data"]).toEqual({ socket: linkSocket, path: "/peer/" });
    expect(await client.reply("l2")).toMatchObject({
      ok: false,
      error: "this machine reaches no card stranger",
    });
    const tunnel = {
      kind: "tunnel",
      cardId: "t3",
      hostname: "t3.example.com",
      service: { kind: "port", port: 3773 },
    };
    client.send({ type: "expose", id: "e1", exposures: [tunnel] });
    await client.reply("e1");
    expect(host.exposures()).toEqual([tunnel]);
    client.send({ type: "expose", id: "e2", exposures: [{ ...tunnel, cardId: "elsewhere" }] });
    expect(await client.reply("e2")).toMatchObject({ ok: false });
    client.send({ type: "state-set", id: "s1", blob: {} });
    expect(await client.reply("s1")).toMatchObject({
      ok: false,
      error: "the daemon is not connected to kitshn",
    });
  });
});

describe("Path A link proxy", () => {
  it("forwards to the peer with the machine token, never the caller's Access headers, and audits the call", async () => {
    const folder = tempFolder();
    const seen: Array<{ path: string; headers: Headers; body: string }> = [];
    const peer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        seen.push({
          path: new URL(request.url).pathname,
          headers: request.headers,
          body: await request.text(),
        });
        return new Response("from peer", {
          status: 201,
          headers: [
            ["set-cookie", "CF_Authorization=secret"],
            ["set-cookie", "app=1"],
          ],
        });
      },
    });
    onTestFinished(() => void peer.stop(true));
    const reach = new ReachTable();
    reach.replace([{ cardId: C("peer"), machineId: "m2", address: `127.0.0.1:${peer.port}` }]);
    const audits: unknown[] = [];
    const socket = join(folder, "link.sock");
    const links = await serveLinks(socket, {
      reach,
      token: () => ({ clientId: "machine-id", clientSecret: "machine-secret" }),
      log: () => {},
      audit: (cardId, name, status) => audits.push({ cardId, name, status }),
      scheme: "http",
    });
    onTestFinished(() => links.stop());
    const answer = await fetch("http://link/peer/api/run?x=1", {
      unix: socket,
      method: "POST",
      body: "payload",
      headers: {
        "CF-Access-Client-Id": "caller-id",
        cookie: "CF_Authorization=caller; theme=dark",
        "kitshn-audit-name": "threads.create",
      },
    });
    expect(answer.status).toBe(201);
    expect(await answer.text()).toBe("from peer");
    expect(answer.headers.getSetCookie()).toEqual(["app=1"]);
    expect(seen[0]?.path).toBe("/api/run");
    expect(seen[0]?.body).toBe("payload");
    expect(seen[0]?.headers.get("cf-access-client-id")).toBe("machine-id");
    expect(seen[0]?.headers.get("cookie")).toBe("theme=dark");
    expect(seen[0]?.headers.get("kitshn-audit-name")).toBeNull();
    expect(audits).toEqual([{ cardId: "peer", name: "threads.create", status: 201 }]);
    const refused = await fetch("http://link/stranger/x", { unix: socket });
    expect(refused.status).toBe(403);
  });
});
