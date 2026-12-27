import { signAttestation, verifyAttestation, verifyPluginCall } from "@kitshn/core/attest";
import { newMachineKey, type MachinePrivateKey } from "@kitshn/core/machine";
import {
  CLIENT_HEADER,
  CLIENT_VERSION,
  LOCAL_ROUTE_HEADER,
  decodeFrame,
  encodeFrame,
} from "@kitshn/core/client";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { existsSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { opClient, runCli } from "kitshn/v3";
import { daemonFetch } from "./daemon-fetch.ts";
import {
  ExposureOutcomes,
  LinkClosedError,
  MachineInfo,
  PluginStates,
  type Connection,
  setStateOverLink,
} from "./connect.ts";
import { linkSocketPath } from "./daemon.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable, serveLinks } from "./link.ts";
import { opening } from "./opening.ts";
import { PluginHost } from "./plugin.ts";
import { MachinePolicy } from "./policy.ts";
import { decodeWorkerMessage, type LocalStatus, V3_PROTOCOL } from "./protocol.ts";
import { OWNER_ONLY, type SocketAccess, exposureProblem, servePlugins, socketAccess } from "./socket.ts";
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
    close: () => socket.end(),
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

type Answer = { status: number; body: unknown };

async function setup(
  worker: Connection | null | (() => Connection | null) = null,
  options: {
    key?: MachinePrivateKey | null;
    answer?: Answer;
    access?: SocketAccess;
    respond?: () => Response;
    /** The machine facts; by default those of a daemon that kitshn accepted. */
    machine?: MachineInfo;
    /** Lets a plugin wait for the first policy this long. */
    openingMs?: number;
    allowedPlugins?: readonly string[];
  } = {},
) {
  const folder = tempFolder();
  const key = options.key === undefined ? await newMachineKey() : options.key;
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  const fakeFetch = (async (url: URL | string, init?: RequestInit) => {
    const body = await new Response(init?.body).text();
    calls.push({ url: String(url), headers: new Headers(init?.headers), body });
    if (options.respond !== undefined) return options.respond();
    const answer = options.answer ?? { status: 200, body: { ok: true, data: { cardId: "new" } } };
    return Response.json(answer.body, { status: answer.status });
  }) as typeof fetch;
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] });
  const machine = options.machine ?? new MachineInfo("m1");
  if (options.machine === undefined) machine.accept({ machineName: "Kitchen Mac", zone: "example.com" });
  const deps = {
    host: new PluginHost([]),
    machine,
    grants: new GrantTable(),
    access: new AccessTable(),
    ...(options.openingMs === undefined
      ? { reach: new ReachTable(() => true) }
      : { reach: new ReachTable(), until: opening(options.openingMs) }),
    states: new PluginStates(),
    exposures: new ExposureOutcomes(),
    worker: typeof worker === "function" ? worker : () => worker,
    linkSocket: join(folder, "link.sock"),
    log: () => {},
    status: async (): Promise<LocalStatus> => ({
      version: "3.0.0-test",
      protocol: V3_PROTOCOL,
      connected: worker !== null,
      machineId: "m1",
      ...machine.get(),
      server: "https://kit.example",
      plugins: [],
      grantsCount: 0,
    }),
    keys: () => jwks,
    identity: {
      server: "https://kit.example",
      machineId: "m1",
      clientId: "m1-client",
      clientSecret: "m1-secret",
      attestKey: () => key,
    },
    allowedPlugins: new Set(options.allowedPlugins ?? ["t3code"]),
    fetch: fakeFetch,
    now: () => 1_000_000,
  };
  const path = join(folder, "plugins.sock");
  const server = await servePlugins(path, deps, options.access ?? OWNER_ONLY);
  onTestFinished(() => server.stop());
  const token = (claims: string | Record<string, string>) =>
    new SignJWT(typeof claims === "string" ? { email: claims } : claims)
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer("https://team.example.com")
      .setAudience("aud-app")
      .setExpirationTime("5m")
      .sign(privateKey);
  return { ...deps, path, token, key, calls, server };
}

const t3 = {
  type: "register",
  id: "1",
  plugin: "t3code",
  version: "0.9.0",
  ops: [
    { name: "t3code.logs", mode: "call", level: "use" },
    { name: "t3code.logs_live", mode: "session", level: "use" },
  ],
};

describe("the first list of machines", () => {
  const peers = [{ cardId: C("t3-two"), machineId: "two", address: "two.example.com" }];

  it.each([
    ["the machines", peers],
    ["a list that is really empty", []],
  ])("comes with the first policy: %s", async (_, list) => {
    const { path, reach, host } = await setup(null, { openingMs: 5000 });
    let policy = false;
    reach.authority = () => policy;
    const client = pluginClient(path);
    client.send(t3);
    await Bun.sleep(150);
    expect([client.received, host.report()]).toEqual([[], []]);
    policy = true;
    reach.replace(list);
    expect(await client.reply("1")).toMatchObject({ ok: true, data: { peers: list } });
    expect(client.received.filter(({ type }) => type === "reach-changed")).toEqual([]);
  });

  it("is no empty list without a policy: the plugin hears why, and connects again", async () => {
    const { path, reach, host } = await setup(null, { openingMs: 100 });
    reach.authority = () => false;
    const client = pluginClient(path);
    client.send(t3);
    const error = expect.stringContaining("did not say yet which machines");
    expect(await client.reply("1")).toEqual({ type: "reply", id: "1", ok: false, error });
    await client.closed;
    expect(host.report()).toEqual([]);
  });
});

it.skipIf(process.platform === "win32")(
  "leaves no plugin socket after a stop, and the one of a crash refuses at once",
  async () => {
    const { path, server } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    server.stop();
    await client.closed;
    expect(existsSync(path)).toBe(false);
    const listens = `require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`;
    const crashed = Bun.spawn([process.execPath, "-e", listens], { stdout: "pipe" });
    await crashed.stdout.getReader().read();
    crashed.kill("SIGKILL");
    await crashed.exited;
    expect(existsSync(path)).toBe(true);
    const refused = await new Promise((resolve) => connectSocket(path).on("error", resolve));
    expect(refused).toMatchObject({ code: "ECONNREFUSED" });
  },
);

describe("the state of a plugin while kitshn is away", () => {
  const away = () => {
    const writes: unknown[] = [];
    let lost = 0;
    const link = {
      up: false,
      accepted: true,
      async setState(_plugin: string, blob: unknown) {
        writes.push(blob);
        if (lost-- > 0) throw new LinkClosedError();
      },
    };
    const worker = () => (link.up ? (link as unknown as Connection) : null);
    return { writes, worker, link, lose: (count: number) => (lost = count) };
  };
  const write = (blob: unknown, rev?: string) => ["t3code", blob, rev, "machine"] as const;

  it("waits for the next connection, and is written again when its answer got lost", async () => {
    const { writes, worker, link, lose } = away();
    lose(1);
    const done = setStateOverLink(worker, [...write("a")], Date.now() + 5000);
    await Bun.sleep(50);
    expect(writes).toEqual([]);
    link.up = true;
    await done;
    expect(writes).toEqual(["a", "a"]);
  });

  it("is not written again when it names its revision, because kitshn could have it already", async () => {
    const { writes, worker, link, lose } = away();
    lose(1);
    link.up = true;
    await expect(setStateOverLink(worker, [...write("a", "4")], Date.now() + 5000)).rejects.toThrow("closed");
    expect(writes).toEqual(["a"]);
  });

  it("fails after its time, and keeps the order of a plugin", async () => {
    const { writes, worker, link, lose } = away();
    await expect(setStateOverLink(worker, [...write("a")], Date.now())).rejects.toThrow("not connected");
    // The older write goes out twice, and never after the newer one.
    lose(1);
    const { path } = await setup(worker);
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    for (const blob of ["old", "new"]) client.send({ type: "state-set", id: blob, blob });
    await Bun.sleep(50);
    link.up = true;
    await Promise.all([client.reply("old"), client.reply("new")]);
    expect(writes).toEqual(["old", "old", "new"]);
  });
});

describe("local plugin socket", () => {
  it("reports display metadata without granting new operations", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    const presentation = { label: "Example", icon: "bot" };
    client.send({ ...t3, presentation });
    expect(await client.reply("1")).toMatchObject({ ok: true });
    expect(host.report()).toEqual([
      { plugin: t3.plugin, version: t3.version, external: true, ops: t3.ops, presentation },
    ]);
  });
  it("refuses duplicate operations and declarations outside an integration's scope", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send({ ...t3, ops: [t3.ops[0], t3.ops[0]] });
    expect(await client.reply("1")).toMatchObject({ ok: false, error: "duplicate operation t3code.logs" });
    await client.closed;
    for (const extra of [
      { capability: { targets: ["place"] } },
      { capability: { workload: ["site"] } },
      { presentation: { label: "Example", icon: "https://invalid.example/icon" } },
      { ops: [{ ...t3.ops[0], lowersAccess: true }] },
      { verifier: {} },
    ]) {
      const peer = pluginClient(path);
      peer.send({ ...t3, ...extra });
      await peer.closed;
      expect(host.report()).toEqual([]);
    }
  });
  it("registers a plugin, reports its ops and drops it when the socket closes", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    expect(await client.reply("1")).toMatchObject({ ok: true, data: { protocol: V3_PROTOCOL } });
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

  it("sends a final revocation but no checks or updates for a foreign card", async () => {
    const { path, grants } = await setup();
    const own = { cardId: C("owned"), capabilities: ["external:t3code"], public: true, rows: [] };
    const other = { ...own, cardId: C("foreign"), capabilities: ["external:other"] };
    grants.replace([own], "a");
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    grants.replace([other], "b");
    expect(await client.next("grants-changed")).toEqual({ type: "grants-changed", cardIds: ["owned"] });
    client.send({ type: "check", id: "check", cardId: "foreign", headers: {}, level: "view" });
    expect(await client.reply("check")).toMatchObject({ ok: true, data: { allowed: false, visitor: null } });
  });

  it("isolates leased client permissions by local card and plugin, including remote destinations", async () => {
    const { path, calls, grants, access, reach } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    const read = (id: string, cardId = "entry") => {
      client.send({ type: "client-grants", id, cardId });
      return client.reply(id);
    };
    const local = {
      memberId: "client-1",
      entryPlaceId: "m1",
      connectionId: "connection",
      cardId: "entry",
      placeId: "m1",
      level: "use" as const,
      op: "t3code.mcp.read",
      endsAt: null,
    };
    const remote = { ...local, cardId: "remote", placeId: "m2", endsAt: 45_000 };
    const other = { ...local, op: "t3.mcp.read", memberId: "different" };
    const entry = {
      cardId: C("entry"),
      capabilities: ["external:t3code", "external:t3"],
      public: false,
      rows: [],
    };
    const active = { paused: false, grants: [local, remote, other] };
    grants.replace([{ ...entry, clientGrants: active }], "legacy");
    expect(await read("unleased")).toMatchObject({ ok: false });
    let now = 1_000;
    const policy = new MachinePolicy(
      { grants, access, reach, sync: async () => {}, log: () => {}, close: () => {} },
      () => now,
      () => 0,
    );
    onTestFinished(() => policy.clear());
    const push = async (revision: number, clientGrants?: typeof active) => {
      const message = decodeWorkerMessage({
        type: "grants",
        hash: String(revision),
        places: [],
        policy: {
          revision,
          issuedAt: 1_000,
          expiresAt: 90_000,
          teamDomain: null,
          cards: [],
          peers: [],
          revoked: [],
          transitions: [],
        },
        tables: [
          { ...entry, ...(clientGrants ? { clientGrants } : {}) },
          { ...entry, cardId: "other", capabilities: ["external:t3"], clientGrants: active },
        ],
      });
      if (message.type !== "grants" || !message.policy) throw new Error("missing policy");
      return policy.apply(message.policy, { tables: message.tables, places: [], peers: [], revoked: [] });
    };
    expect(await push(1)).toBe(true);
    expect(await read("old-worker")).toMatchObject({ ok: false });
    client.received.length = 0;
    const changed = async (id: string) => {
      const reply = await read(id);
      expect(client.received.splice(0).filter((message) => message["type"] === "grants-changed")).toEqual([
        { type: "grants-changed", cardIds: ["entry"] },
      ]);
      return reply;
    };
    const visitors: unknown[] = [];
    grants.onChange((ids) => visitors.push(ids));
    expect(await push(2, active)).toBe(true);
    expect(await changed("active")).toEqual({
      type: "reply",
      id: "active",
      ok: true,
      data: { paused: false, grants: [local, remote] },
    });
    for (const id of ["other", "remote", "missing"])
      expect(await read(id, id)).toMatchObject({
        ok: false,
        error: "no current client policy for this integration and card",
      });
    expect(grants.check(entry.cardId, null, "view").allowed).toBe(false);
    expect(await push(3, { ...active, paused: true })).toBe(true);
    expect((await changed("pause"))["data"]).toEqual({ paused: true, grants: [local, remote] });
    expect(await push(4, { paused: true, grants: [] })).toBe(true);
    expect((await changed("lockdown"))["data"]).toEqual({ paused: true, grants: [] });
    expect(await push(5, active)).toBe(true);
    expect((await changed("resume"))["data"]).toEqual({ paused: false, grants: [local, remote] });
    now = 45_000;
    expect((await changed("wake"))["data"]).toEqual({ paused: false, grants: [local] });
    expect(await push(6, { paused: false, grants: [] })).toBe(true);
    expect(await push(5, active)).toBe(false);
    expect((await changed("revoked"))["data"]).toEqual({ paused: false, grants: [] });
    expect(visitors).toEqual([]);
    expect(await push(7, active)).toBe(true);
    expect((await changed("replaced"))["data"]).toEqual({ paused: false, grants: [local] });
    now = 90_000;
    expect(await changed("expired")).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("tells a plugin to recheck its own visitors when only the Access cutoff changes", async () => {
    const { path, grants, access } = await setup();
    const cardId = C("app");
    grants.replace([{ cardId, capabilities: ["external:t3code"], public: false, rows: [] }], "h");
    const apply = (passkeyAfter: number) =>
      access.replace(
        "team.example.com",
        [cardId, C("foreign")].map((id) => ({
          cardId: id,
          audiences: [{ aud: id, passkey: false, passkeyAfter }],
        })),
      );
    apply(1);
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    apply(2);
    expect(await client.next("grants-changed")).toEqual({ type: "grants-changed", cardIds: ["app"] });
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
          capabilities: ["external:t3code"],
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
      visitor: { externalId: "ann@x.io", leafId: "ann" },
    });
    expect((await client.reply("c2"))["data"]).toMatchObject({ allowed: false });
    expect((await client.reply("c2"))["data"]).not.toHaveProperty("visitor.leafId");
    expect((await client.reply("c2"))["data"]).toMatchObject({
      reason: "the visitor holds less than control",
    });
    expect((await client.reply("c3"))["data"]).toEqual({
      allowed: false,
      visitor: null,
      reason: "no valid visitor token",
    });
  });

  it("refuses a plugin name that the machine does not allow", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send({ ...t3, plugin: "stranger", ops: [] });
    expect(await client.reply("1")).toMatchObject({
      ok: false,
      error: expect.stringContaining("the plugin stranger is not allowed on this machine (allowed: t3code)"),
    });
    await client.closed;
    expect(host.report()).toEqual([]);
  });

  it("refuses a plugin name that a recipe field or the kernel uses, and a recipe schema outside the subset", async () => {
    for (const plugin of ["env", "deploy", "card"]) {
      const { path, host } = await setup(null, { allowedPlugins: [plugin] });
      const client = pluginClient(path);
      client.send({ ...t3, plugin, ops: [] });
      expect(await client.reply("1")).toMatchObject({
        ok: false,
        error: expect.stringContaining("pick another name"),
      });
      await client.closed;
      expect(host.report()).toEqual([]);
    }
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send({ ...t3, recipe: { schema: { type: "string", pattern: "^a" } } });
    expect(await client.reply("1")).toMatchObject({
      ok: false,
      error: expect.stringContaining("the keyword pattern, which kitshn does not support"),
    });
    await client.closed;
    expect(host.report()).toEqual([]);
  });

  it("reports the recipe schema and capabilities of an external plugin", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    const recipe = { schema: { type: "object", properties: { release: { type: "string" } } }, env: true };
    client.send({ ...t3, recipe });
    expect(await client.reply("1")).toMatchObject({ ok: true });
    expect(host.report()).toEqual([expect.objectContaining({ plugin: "t3code", external: true, recipe })]);
  });

  it("reports the drop accepts of an external plugin, and refuses one that names no call op of it", async () => {
    const accepts = [{ label: "Open logs", extensions: [".log"], op: "t3code.logs" }];
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send({ ...t3, accepts });
    expect(await client.reply("1")).toMatchObject({ ok: true });
    expect(host.report()).toEqual([expect.objectContaining({ plugin: "t3code", accepts })]);

    const second = await setup();
    const stray = pluginClient(second.path);
    stray.send({
      ...t3,
      accepts: [{ label: "Tail", urlPatterns: ["https://x.io/"], op: "t3code.logs_live" }],
    });
    expect(await stray.reply("1")).toMatchObject({
      ok: false,
      error: expect.stringContaining("no call op of t3code"),
    });
    await stray.closed;
    expect(second.host.report()).toEqual([]);
  });

  it("knows a machine visitor as its place and says why a check fails", async () => {
    const { path, grants, access, token, reach } = await setup(null, { allowedPlugins: ["t3", "t3code"] });
    reach.replace([
      { cardId: C("peer"), machineId: "m2", machineName: "Kitchen laptop", address: "peer.example.com" },
    ]);
    access.replace("team.example.com", [
      { cardId: C("app"), audiences: [{ aud: "aud-app", passkey: false }] },
    ]);
    const row = (verifier: "place" | "person", externalId: string, needsPasskey = false) => ({
      leafId: externalId as never,
      verifier,
      externalId,
      level: "use" as const,
      needsPasskey,
    });
    grants.replace(
      [
        {
          cardId: C("app"),
          capabilities: ["external:t3", "external:t3code"],
          public: false,
          rows: [
            { ...row("place", "m2"), displayName: "Kitchen laptop" },
            { ...row("person", "pk@x.io", true), displayName: "Hidden" },
          ],
        },
      ],
      "h1",
      [{ placeId: C("m2"), clientId: "m2-client" }],
    );
    const client = pluginClient(path);
    client.send({ ...t3, plugin: "t3", ops: [] });
    expect((await client.reply("1"))["data"]).toMatchObject({ peers: [{ machineName: "Kitchen laptop" }] });
    const otherPlugin = pluginClient(path);
    otherPlugin.send(t3);
    expect((await otherPlugin.reply("1"))["data"]).not.toHaveProperty("peers.0.machineName");
    const machine = { "cf-access-jwt-assertion": await token({ common_name: "m2-client" }) };
    const other = { "cf-access-jwt-assertion": await token({ common_name: "m3-client" }) };
    const passkey = { "cf-access-jwt-assertion": await token("pk@x.io") };
    client.send({ type: "check", id: "c1", cardId: "app", level: "use", headers: machine });
    client.send({ type: "check", id: "c2", cardId: "app", level: "use", headers: other });
    client.send({ type: "check", id: "c3", cardId: "app", level: "use", headers: passkey });
    client.send({ type: "check", id: "c4", cardId: "elsewhere", level: "view", headers: machine });
    otherPlugin.send({ type: "check", id: "other", cardId: "app", level: "use", headers: machine });
    expect((await otherPlugin.reply("other"))["data"]).not.toHaveProperty("visitor.displayName");
    expect((await client.reply("c1"))["data"]).toEqual({
      allowed: true,
      visitor: { verifier: "place", externalId: "m2", passkey: false, displayName: "Kitchen laptop" },
      reason: null,
    });
    expect((await client.reply("c2"))["data"]).toEqual({
      allowed: false,
      visitor: { verifier: "token", externalId: "m3-client", passkey: false },
      reason: "the visitor holds no grant on this card",
    });
    const denied = (await client.reply("c3"))["data"];
    expect(denied).toMatchObject({ reason: "this grant needs a passkey login" });
    expect(denied).not.toHaveProperty("visitor.displayName");
    expect(denied).not.toHaveProperty("visitor.leafId");
    expect((await client.reply("c4"))["data"]).toMatchObject({
      reason: "the card is outside this integration's scope",
    });
    grants.replace([{ ...grants.get(C("app"))!, public: true }], "public");
    client.send({ type: "check", id: "public", cardId: "app", level: "view", headers: passkey });
    expect((await client.reply("public"))["data"]).toEqual({
      allowed: true,
      visitor: { verifier: "person", externalId: "pk@x.io", passkey: false },
      reason: null,
    });
  });

  it("gives peers on register and pushes reach-changed only when the list changes", async () => {
    const { path, reach } = await setup();
    const peer = { cardId: C("peer"), machineId: "m2", address: "peer.example.com" };
    reach.replace([peer]);
    const client = pluginClient(path);
    client.send(t3);
    expect((await client.reply("1"))["data"]).toMatchObject({ peers: [peer] });
    reach.replace([peer]);
    reach.replace([]);
    expect(await client.next("reach-changed")).toEqual({ type: "reach-changed", peers: [] });
    expect(client.received.filter((message) => message["type"] === "reach-changed")).toHaveLength(1);
  });

  it("attests a subject of the plugin with the machine key", async () => {
    const { path, key } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({
      type: "attest",
      id: "a1",
      subject: "thread-abc",
      labels: { agent: "codex" },
      ttlMs: 10 ** 9,
    });
    client.send({ type: "attest", id: "a2", subject: "a/b" });
    const reply = (await client.reply("a1"))["data"] as { token: string; exp: number; externalId: string };
    expect(reply.externalId).toBe("m1/t3code:thread-abc");
    // A TTL above 24 hours is clamped.
    expect(reply.exp).toBe(1_000_000 + 24 * 60 * 60 * 1000);
    const check = await verifyAttestation(reply.token, () => key!.x, 1_000_001);
    expect(check).toEqual({
      ok: true,
      payload: {
        v: 1,
        placeId: "m1",
        plugin: "t3code",
        subject: "thread-abc",
        labels: { agent: "codex" },
        exp: reply.exp,
      },
    });
    expect(await client.reply("a2")).toMatchObject({ ok: false, error: "a subject has no /" });
  });

  it("does not attest without a machine key", async () => {
    const { path } = await setup(null, { key: null });
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({ type: "attest", id: "a1", subject: "agents" });
    expect(await client.reply("a1")).toMatchObject({
      ok: false,
      error: expect.stringContaining("no machine.key"),
    });
  });

  it("calls an op as the attested subject with the machine's Access token", async () => {
    const { path, key, calls } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({
      type: "call-op",
      id: "o1",
      op: "card.move",
      input: { cardId: "t3", toRoomId: "dev" },
      subject: "agents",
      intent: "tidy up",
    });
    expect(await client.reply("o1")).toMatchObject({ ok: true, data: { cardId: "new" } });
    const [call] = calls;
    expect(call?.url).toBe("https://kit.example/op/card.move");
    expect(call?.headers.get("cf-access-client-id")).toBe("m1-client");
    expect(call?.headers.get("cf-access-client-secret")).toBe("m1-secret");
    expect(call?.headers.get("x-kitshn-intent")).toBe("tidy%20up");
    expect(call?.headers.get("x-kitshn-plugin")).toBeNull();
    const check = await verifyAttestation(call!.headers.get("x-kitshn-attest")!, () => key!.x, 1_000_001);
    expect(check).toMatchObject({ ok: true, payload: { subject: "agents", exp: 1_000_000 + 5 * 60 * 1000 } });
    expect(JSON.parse(call!.body)).toEqual({ cardId: "t3", toRoomId: "dev" });
  });

  it("reports an Ask of call-op with its id", async () => {
    const { path } = await setup(null, { answer: { status: 202, body: { ok: false, askId: "ask-1" } } });
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({ type: "call-op", id: "o1", op: "card.set_public", input: {}, subject: "agents" });
    expect(await client.reply("o1")).toMatchObject({ ok: false, askId: "ask-1" });
  });

  it("limits bare card operations to the plugin's own capability", async () => {
    const { path, calls, key } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    const create = (capabilities: object) => ({ name: "Thread", roomId: "dev", placeId: null, capabilities });
    client.send({
      type: "call-op",
      id: "o1",
      op: "card.create",
      input: create({ "external:t3code": { type: "thread" } }),
    });
    client.send({
      type: "call-op",
      id: "o2",
      op: "card.create",
      input: create({ workload: { driver: "compose" } }),
    });
    client.send({ type: "call-op", id: "o3", op: "wire.set", input: {} });
    client.send({
      type: "call-op",
      id: "o4",
      op: "card.set_capability",
      input: { cardId: "c1", capability: "external:other", config: {} },
    });
    expect(await client.reply("o1")).toMatchObject({ ok: true });
    expect(await client.reply("o2")).toMatchObject({
      ok: false,
      error: expect.stringContaining("exactly its own capability external:t3code"),
    });
    expect(await client.reply("o4")).toMatchObject({
      ok: false,
      error: expect.stringContaining("only its own capability external:t3code"),
    });
    expect(await client.reply("o3")).toMatchObject({
      ok: false,
      error: expect.stringContaining("needs a subject"),
    });
    expect(calls).toHaveLength(1);
    // The machine key signs the plugin name and the place, so the Access service token alone cannot name a plugin.
    const signed = await verifyPluginCall(
      String(calls[0]?.headers.get("x-kitshn-plugin")),
      () => key!.x,
      1_000_001,
    );
    expect(signed).toEqual({
      ok: true,
      payload: { v: 1, placeId: "m1", plugin: "t3code", exp: 1_000_000 + 60_000 },
    });
    expect(calls[0]?.headers.get("x-kitshn-attest")).toBeNull();
  });

  it("sends no bare call-op without a machine key", async () => {
    const { path, calls } = await setup(null, { key: null });
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    const input = { name: "Thread", roomId: "dev", placeId: null, capabilities: { "external:t3code": {} } };
    client.send({ type: "call-op", id: "o1", op: "card.create", input });
    expect(await client.reply("o1")).toMatchObject({
      ok: false,
      error: expect.stringContaining("no machine.key"),
    });
    expect(calls).toHaveLength(0);
  });

  it("lets a plugin expose only cards that hold its own external capability", () => {
    const table = (capabilities?: string[]) => ({
      cardId: C("c"),
      ...(capabilities === undefined ? {} : { capabilities }),
      public: false,
      rows: [],
    });
    expect(exposureProblem("t3code", table(["external:t3code"]), C("c"))).toBeNull();
    expect(exposureProblem("t3code", table(["actions", "external:t3code"]), C("c"))).toBeNull();
    expect(exposureProblem("t3code", null, C("c"))).toContain("not placed on this machine");
    // Another plugin's capability, a built-in one, and a table with none expose nothing.
    for (const capabilities of [
      ["external:claude-proxy"],
      ["external:t3codex"],
      ["workload"],
      ["place"],
      undefined,
    ])
      expect(exposureProblem("t3code", table(capabilities), C("c"))).toContain("exposes only cards");
  });

  it("routes Worker ops to the plugin process", async () => {
    const { path, host } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    const answer = host.call("t3code.logs", { cardId: C("t3"), caller: owner, input: { tail: 5 } });
    const op = await client.next("op");
    expect(op).toMatchObject({ op: "t3code.logs", cardId: "t3", input: { tail: 5 } });
    client.send({ type: "result", id: op["id"], ok: true, data: { text: "hello" } });
    expect(await answer).toEqual({ text: "hello" });
  });

  it("names the link proxy only for a reached card, and relays exposures and state", async () => {
    const { path, reach, grants, states, host, linkSocket } = await setup();
    reach.replace([{ cardId: C("peer"), machineId: "m2", address: "peer.example.com" }]);
    grants.replace(
      [
        { cardId: C("t3"), capabilities: ["external:t3code"], public: false, rows: [] },
        { cardId: C("app"), capabilities: ["workload"], public: false, rows: [] },
      ],
      "h",
    );
    states.set("t3code", "machine", { projects: 2 }, "r1");
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    expect(await client.next("state")).toEqual({
      type: "state",
      blob: { projects: 2 },
      rev: "r1",
      scope: "machine",
    });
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
    // A placed card without this plugin's capability takes no exposure of it.
    client.send({ type: "expose", id: "e0", exposures: [{ ...tunnel, cardId: "app" }] });
    expect(await client.reply("e0")).toMatchObject({
      ok: false,
      error: expect.stringContaining("exposes only cards with its capability external:t3code"),
    });
    // A card with its own capability takes an exposure at once, with no bare call-op since the daemon started.
    client.send({ type: "expose", id: "e1", exposures: [tunnel] });
    await client.reply("e1");
    expect(host.exposures()).toEqual([tunnel]);
    client.send({ type: "expose", id: "e2", exposures: [{ ...tunnel, cardId: "elsewhere" }] });
    expect(await client.reply("e2")).toMatchObject({ ok: false });
    // A socket path could name Docker or kitshn's own sockets.
    const docker = { ...tunnel, service: { kind: "unix", path: "/var/run/docker.sock" } };
    client.send({ type: "expose", id: "e3", exposures: [docker] });
    expect(await client.reply("e3")).toMatchObject({
      ok: false,
      error: expect.stringContaining("loopback port"),
    });
    expect(host.exposures()).toEqual([tunnel]);
  });
});

describe("plugin socket: machine name, groups, Ask status, error codes and shared state", () => {
  it("answers register and status with the name of the place and the zone", async () => {
    const { path } = await setup();
    const client = pluginClient(path);
    client.send({ type: "status", id: "s" });
    expect((await client.reply("s"))["data"]).toMatchObject({
      machineId: "m1",
      machineName: "Kitchen Mac",
      zone: "example.com",
    });
    client.send(t3);
    expect((await client.reply("1"))["data"]).toMatchObject({
      machineId: "m1",
      machineName: "Kitchen Mac",
      zone: "example.com",
    });
  });

  it("pushes the zone and the name of the first accept to a plugin that registered before it", async () => {
    const machine = new MachineInfo("m1");
    const { path } = await setup(null, { machine });
    const early = pluginClient(path);
    early.send(t3);
    expect((await early.reply("1"))["data"]).toMatchObject({ machineName: "m1", zone: null });
    machine.accept({ machineName: "Kitchen Mac", zone: "example.com" });
    expect(await early.next("machine-changed")).toEqual({
      type: "machine-changed",
      machineName: "Kitchen Mac",
      zone: "example.com",
    });
    // A reconnect with the same answer, or with one of a Worker that names neither, changes nothing.
    machine.accept({ machineName: "Kitchen Mac", zone: "example.com" });
    machine.accept({ machineName: null, zone: null });
    machine.accept({ machineName: "Pantry Mac", zone: null });
    await until(
      () => early.received.some((message) => message["machineName"] === "Pantry Mac"),
      "the rename",
    );
    expect(early.received.filter((message) => message["type"] === "machine-changed")).toEqual([
      { type: "machine-changed", machineName: "Kitchen Mac", zone: "example.com" },
      { type: "machine-changed", machineName: "Pantry Mac", zone: "example.com" },
    ]);
  });

  it("pushes what kitshn did with the exposures of a plugin, checks a dropped list again, and replays on register", async () => {
    const { path, grants, host, exposures } = await setup();
    grants.replace([{ cardId: C("t3"), capabilities: ["external:t3code"], public: false, rows: [] }], "h");
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    const tunnel = {
      kind: "tunnel",
      cardId: "t3",
      hostname: "t3.example.com",
      service: { kind: "port", port: 3773 },
    };
    const expose = async (id: string) => {
      client.send({ type: "expose", id, exposures: [tunnel] });
      expect(await client.reply(id)).toMatchObject({ ok: true });
    };
    await expose("e1");
    const held = { cardId: C("t3"), hostname: "t3.example.com" };
    const collision = {
      accepted: [],
      dropped: [{ ...held, reason: "t3.example.com belongs to the card other" }],
    };
    // The outcome of another plugin stays with that plugin.
    exposures.set("compose", { accepted: [], dropped: [{ ...held, reason: "not for t3code" }] });
    exposures.set("t3code", collision);
    expect(await client.next("exposures-changed")).toEqual({ type: "exposures-changed", ...collision });
    // The same list again changes no bucket, but the Worker must check the dropped hostname again.
    const changes: string[] = [];
    host.onChange((change) => changes.push(change));
    await expose("e2");
    expect(changes).toEqual(["exposures"]);
    exposures.set("t3code", collision);
    exposures.set("t3code", { accepted: [held], dropped: [] });
    await until(
      () => client.received.filter((message) => message["type"] === "exposures-changed").length === 2,
      "the outcome with no collision",
    );
    // With nothing dropped, the same list again reaches nobody.
    await expose("e3");
    expect(changes).toEqual(["exposures"]);
    expect(client.received.filter((message) => message["type"] === "exposures-changed")).toEqual([
      { type: "exposures-changed", ...collision },
      { type: "exposures-changed", accepted: [held], dropped: [] },
    ]);
    // A plugin that connects again hears the current outcome of the exposures that it left.
    client.close();
    await until(() => host.report().length === 0, "the plugin to leave");
    const again = pluginClient(path);
    again.send(t3);
    await again.reply("1");
    expect(await again.next("exposures-changed")).toEqual({
      type: "exposures-changed",
      accepted: [held],
      dropped: [],
    });
  });

  it("signs the group of a subject into its attestation, and drops a plugin that sends a bad group", async () => {
    const { path, key, calls } = await setup();
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({ type: "attest", id: "a1", subject: "thread-1", group: "agents" });
    const reply = (await client.reply("a1"))["data"] as { token: string };
    expect(await verifyAttestation(reply.token, () => key!.x, 1_000_001)).toMatchObject({
      ok: true,
      payload: { subject: "thread-1", group: "agents" },
    });
    client.send({
      type: "call-op",
      id: "o1",
      op: "card.move",
      input: {},
      subject: "thread-2",
      group: "agents",
    });
    await client.reply("o1");
    const check = await verifyAttestation(calls[0]!.headers.get("x-kitshn-attest")!, () => key!.x, 1_000_001);
    expect(check).toMatchObject({ ok: true, payload: { subject: "thread-2", group: "agents" } });
    // A group has the form of a plugin name; anything else breaks the contract.
    client.send({ type: "attest", id: "a2", subject: "thread-1", group: "Agents Group" });
    await client.closed;
  });

  it("passes the error code of kitshn on a refused call-op", async () => {
    const refused = { ok: false, error: { code: "not-found", message: "No card t3-gone." } };
    const { path } = await setup(null, { answer: { status: 404, body: refused } });
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({ type: "call-op", id: "o1", op: "card.delete", input: { cardId: "t3-gone" } });
    expect(await client.reply("o1")).toEqual({
      type: "reply",
      id: "o1",
      ok: false,
      error: "card.delete: No card t3-gone.",
      code: "not-found",
    });
  });

  it("reads the status of an Ask as the attested subject only", async () => {
    const view = {
      id: "ask/1",
      state: "approved",
      answeredBy: "owner",
      chosenDuration: "once",
      expiresAt: 2_000_000,
      text: "more fields stay out",
    };
    const { path, key, calls } = await setup(null, { answer: { status: 200, body: view } });
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({ type: "ask-status", id: "q1", askId: "ask/1", subject: "thread-1" });
    expect((await client.reply("q1"))["data"]).toEqual({
      id: "ask/1",
      state: "approved",
      answer: { by: "owner", duration: "once" },
      expiresAt: 2_000_000,
    });
    expect(calls[0]?.url).toBe("https://kit.example/api/asks/ask%2F1");
    expect(calls[0]?.headers.get("cf-access-client-id")).toBe("m1-client");
    const check = await verifyAttestation(calls[0]!.headers.get("x-kitshn-attest")!, () => key!.x, 1_000_001);
    expect(check).toMatchObject({ ok: true, payload: { subject: "thread-1" } });
    // A call without a subject makes no Ask, so a read without one would only see Asks of the machine or another plugin.
    client.send({ type: "ask-status", id: "q2", askId: "ask/1" });
    expect(await client.reply("q2")).toMatchObject({ ok: false, error: expect.stringContaining("subject") });
    expect(calls).toHaveLength(1);
  });

  it("answers a missing Ask with its code", async () => {
    const missing = { ok: false, error: { code: "not-found", message: "No such Ask." } };
    const { path } = await setup(null, { answer: { status: 404, body: missing } });
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    client.send({ type: "ask-status", id: "q1", askId: "gone", subject: "thread-1" });
    expect(await client.reply("q1")).toMatchObject({ ok: false, code: "not-found" });
  });

  it("relays the shared state of the plugin and writes it with its scope", async () => {
    const writes: unknown[][] = [];
    const worker = {
      accepted: true,
      setState: async (...args: unknown[]) => void writes.push(args),
    } as unknown as Connection;
    const { path, states } = await setup(worker);
    states.set("t3code", "shared", { projects: ["all"] }, "4");
    states.set("other", "shared", { secret: 1 }, "1");
    const client = pluginClient(path);
    client.send(t3);
    await client.reply("1");
    expect(await client.next("state")).toEqual({
      type: "state",
      blob: { projects: ["all"] },
      rev: "4",
      scope: "shared",
    });
    states.set("t3code", "shared", { projects: [] }, "5");
    await until(() => client.received.filter((message) => message["type"] === "state").length === 2);
    expect(client.received.filter((message) => message["type"] === "state").map((m) => m["rev"])).toEqual([
      "4",
      "5",
    ]);
    client.send({ type: "state-set", id: "s1", blob: { projects: [1] }, expectedRev: "5", scope: "shared" });
    client.send({ type: "state-set", id: "s2", blob: { mine: 1 } });
    await client.reply("s1");
    await client.reply("s2");
    expect(writes).toEqual([
      ["t3code", { projects: [1] }, "5", "shared"],
      ["t3code", { mine: 1 }, undefined, "machine"],
    ]);
  });
});

describe("plugin socket access", () => {
  const unknown = () => null;

  it("is 0600 by default, 0660 on request or with a group, and never wider", () => {
    expect(socketAccess({ mode: undefined, group: undefined }, unknown)).toEqual(OWNER_ONLY);
    expect(socketAccess({ mode: "0600", group: undefined }, unknown)).toEqual({ mode: 0o600, group: null });
    expect(socketAccess({ mode: "0660", group: undefined }, unknown)).toEqual({ mode: 0o660, group: null });
    expect(socketAccess({ mode: undefined, group: "1001" }, unknown)).toEqual({ mode: 0o660, group: 1001 });
    expect(socketAccess({ mode: "0660", group: 1001 }, unknown)).toEqual({ mode: 0o660, group: 1001 });
    expect(socketAccess({ mode: undefined, group: "kitshn-plugins" }, () => 42)).toEqual({
      mode: 0o660,
      group: 42,
    });
    for (const mode of ["0666", "0777", "0640", "660", 0o660, ""])
      expect(() => socketAccess({ mode, group: undefined }, unknown)).toThrow(/0600 or 0660/);
    expect(() => socketAccess({ mode: "0600", group: "1001" }, unknown)).toThrow(/needs the mode 0660/);
    expect(() => socketAccess({ mode: undefined, group: "nobody-here" }, unknown)).toThrow(/does not exist/);
    expect(() => socketAccess({ mode: undefined, group: ["x"] }, unknown)).toThrow(
      /group name or a numeric gid/,
    );
  });

  it("serves the socket with the group and the mode 0660", async () => {
    const gid = process.getgid!();
    const { path } = await setup(null, { access: { mode: 0o660, group: gid } });
    const stats = statSync(path);
    expect(stats.mode & 0o777).toBe(0o660);
    expect(stats.gid).toBe(gid);
    const owner = await setup();
    expect(statSync(owner.path).mode & 0o777).toBe(0o600);
  });
});

describe("the link proxy (K-1609)", () => {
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
    const reach = new ReachTable(() => true);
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

  it("computes linkSocketPath and rejects collisions with plugins.sock", () => {
    expect(linkSocketPath("/var/lib/kitshn", "/run/kitshn-plugins/plugins.sock", OWNER_ONLY, "linux")).toBe(
      "/var/lib/kitshn/link.sock",
    );
    expect(
      linkSocketPath(
        "/var/lib/kitshn",
        "/run/kitshn-plugins/plugins.sock",
        { mode: 0o660, group: 1005 },
        "linux",
      ),
    ).toBe("/run/kitshn-plugins/link.sock");
    expect(
      linkSocketPath("C:\\kitshn", "\\\\.\\pipe\\kitshn-plugins", { mode: 0o660, group: 1005 }, "win32"),
    ).toBe("\\\\.\\pipe\\kitshn-link");
    expect(() =>
      linkSocketPath(
        "/var/lib/kitshn",
        "/run/kitshn-plugins/link.sock",
        { mode: 0o660, group: 1005 },
        "linux",
      ),
    ).toThrow(/collides with link\.sock/);
    expect(() => linkSocketPath("/var/lib/kitshn", "/var/lib/kitshn/link.sock", OWNER_ONLY, "linux")).toThrow(
      /collides with link\.sock/,
    );
    const root = tempFolder();
    const data = join(root, "data");
    mkdirSync(data);
    const alias = join(root, "data-alias");
    symlinkSync(data, alias);
    expect(() => linkSocketPath(data, join(alias, "link.sock"), OWNER_ONLY, "linux")).toThrow(
      /collides with link\.sock/,
    );
    const sub = join(data, "sub");
    mkdirSync(sub);
    const pivot = join(root, "pivot");
    symlinkSync(sub, pivot);
    expect(() => linkSocketPath(data, `${pivot}/../link.sock`, OWNER_ONLY, "linux")).toThrow(
      /collides with link\.sock/,
    );
  });

  it("serves link.sock with mode 0660 and group, and cleans up if chown fails", async () => {
    const folder = tempFolder();
    const gid = process.getgid!();
    const socket = join(folder, "link.sock");
    const peer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("ok-group-link"),
    });
    onTestFinished(() => void peer.stop(true));
    const reach = new ReachTable(() => true);
    reach.replace([{ cardId: C("peer"), machineId: "m2", address: `127.0.0.1:${peer.port}` }]);
    const links = await serveLinks(
      socket,
      {
        reach,
        token: () => ({ clientId: "id", clientSecret: "secret" }),
        log: () => {},
        audit: () => {},
        scheme: "http",
      },
      { mode: 0o660, group: gid },
    );
    onTestFinished(() => links.stop());
    const stats = statSync(socket);
    expect(stats.mode & 0o777).toBe(0o660);
    expect(stats.gid).toBe(gid);
    const res = await fetch("http://link/peer/ping", { unix: socket });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-group-link");

    // Non-root chown to an unowned gid fails cleanly: rejects promise and removes socket.
    if (process.getuid?.() !== 0) {
      const badSocket = join(folder, "bad-link.sock");
      await expect(
        serveLinks(
          badSocket,
          {
            reach,
            token: () => ({ clientId: "id", clientSecret: "secret" }),
            log: () => {},
            audit: () => {},
          },
          { mode: 0o660, group: 0 },
        ),
      ).rejects.toThrow();
      expect(existsSync(badSocket)).toBe(false);
    }
  });
});

describe("plugin socket: forward of the CLI of a user that cannot read machine.json", () => {
  const claim = { placeId: "m1", plugin: "t3code", subject: "thread-1" };
  const NOW = 1_000_000;

  /** Sends one forward with `parts` of body and returns every message of the daemon until it closes. */
  async function forward(
    path: string,
    message: { attest: string; path?: string; headers?: Record<string, string> },
    parts: string[] = ['{"cardId":"app"}'],
  ) {
    const client = pluginClient(path);
    client.send({
      type: "forward",
      path: "/op/state.read",
      headers: { "content-type": "application/json" },
      ...message,
    });
    for (const part of parts)
      client.send({ type: "forward-data", data: Buffer.from(part).toString("base64") });
    client.send({ type: "forward-end" });
    await client.closed;
    return client.received;
  }

  it("sends one request as the attested subject with the machine token, and streams the answer back", async () => {
    const encoder = new TextEncoder();
    const s = await setup(null, {
      respond: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("line 1\n"));
              controller.enqueue(encoder.encode("line 2\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/plain" } },
        ),
    });
    const { token } = await signAttestation(s.key!, claim, NOW);
    const received = await forward(s.path, { attest: token, path: "/op/compose.logs_live" }, [
      '{"cardId"',
      "",
      ':"app"}',
    ]);
    expect(s.calls).toHaveLength(1);
    const [call] = s.calls;
    expect(call!.url).toBe("https://kit.example/op/compose.logs_live");
    expect(call!.body).toBe('{"cardId":"app"}');
    expect(Object.fromEntries(call!.headers)).toEqual({
      "content-type": "application/json",
      "cf-access-client-id": "m1-client",
      "cf-access-client-secret": "m1-secret",
      "x-kitshn-attest": token,
      "kitshn-client": `cli/${CLIENT_VERSION}`,
    });
    expect(received[0]).toEqual({ type: "forward-head", status: 200, contentType: "text/plain" });
    const text = received
      .filter((message) => message["type"] === "forward-data")
      .map((message) => Buffer.from(String(message["data"]), "base64").toString())
      .join("");
    expect(text).toBe("line 1\nline 2\n");
    expect(received.at(-1)).toEqual({ type: "forward-end", error: null });
  });

  it("preserves the CLI request id through the attested daemon socket", async () => {
    const s = await setup(null);
    const { token } = await signAttestation(s.key!, claim, NOW);
    const server = "https://kit.example";
    const client = opClient(
      server,
      async () => ({}),
      daemonFetch(s.path, server, () => token),
    );
    expect(await client.call("room.create", {}, { requestId: "create-room" })).toEqual({
      ok: true,
      data: { cardId: "new" },
    });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.headers.get("x-kitshn-request-id")).toBe("create-room");
    // The daemon says for the CLI which version calls, so kitshn does not count it as an old one.
    expect(s.calls[0]!.headers.get(CLIENT_HEADER)).toBe(`cli/${CLIENT_VERSION}`);
  });

  it("passes the wish for a direct route on, and an older daemon never gets it", async () => {
    const s = await setup(null);
    const { token } = await signAttestation(s.key!, claim, NOW);
    const server = "https://kit.example";
    for (const local of [true, false]) {
      const fetch = daemonFetch(s.path, server, () => token, local);
      const client = opClient(server, async () => ({}), fetch);
      expect((await client.call("room.create", {})).ok).toBe(true);
      // This test runs in Bun, as the installed CLI does, so the CLI says that it can use the route.
      expect(s.calls.at(-1)!.headers.has(LOCAL_ROUTE_HEADER)).toBe(local);
    }
  });

  it("forwards x-kitshn-no-ask, x-kitshn-intent and x-kitshn-ask-duration without letting caller headers override auth", async () => {
    const s = await setup(null);
    const { token } = await signAttestation(s.key!, claim, NOW);
    const received = await forward(s.path, {
      attest: token,
      path: "/op/state.read",
      headers: {
        "x-kitshn-no-ask": "1",
        "x-kitshn-intent": "shell%20completion",
        "x-kitshn-ask-duration": "15m",
      },
    });
    expect(received.at(-1)).toEqual({ type: "forward-end", error: null });
    expect(Object.fromEntries(s.calls[0]!.headers)).toEqual({
      "x-kitshn-no-ask": "1",
      "x-kitshn-intent": "shell%20completion",
      "x-kitshn-ask-duration": "15m",
      "cf-access-client-id": "m1-client",
      "cf-access-client-secret": "m1-secret",
      "x-kitshn-attest": token,
      "kitshn-client": `cli/${CLIENT_VERSION}`,
    });
  });

  it("refuses a tampered, foreign, expired or unallowed attestation, and calls kitshn for none", async () => {
    const s = await setup(null);
    const key = s.key!;
    const valid = (await signAttestation(key, claim, NOW)).token;
    const other = (await signAttestation(key, { ...claim, subject: "thread-2" }, NOW)).token;
    const cases: Array<[string, RegExp]> = [
      [`${other.split(".")[0]}.${valid.split(".")[1]}`, /not valid: the token does not carry a signature/],
      [
        (await signAttestation(await newMachineKey(), claim, NOW)).token,
        /not valid: the token does not carry a signature/,
      ],
      [
        (await signAttestation(key, { ...claim, placeId: "m2" }, NOW)).token,
        /not valid: the place m2 has no machine key/,
      ],
      [(await signAttestation(key, claim, 0, 1000)).token, /not valid: the token expired/],
      [
        (await signAttestation(key, { ...claim, plugin: "nix" }, NOW)).token,
        /plugin nix, which this machine does not allow/,
      ],
      ["no-token", /not valid: the token is not <payload>.<signature>/],
    ];
    for (const [attest, error] of cases) {
      const received = await forward(s.path, { attest });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ type: "forward-end", error: expect.stringMatching(error) });
    }
    // A forward with no attestation breaks the contract, so the daemon closes the socket with no answer.
    expect(await forward(s.path, { attest: "" })).toEqual([]);
    expect(s.calls).toEqual([]);
  });

  it("refuses a machine with no machine.key", async () => {
    const s = await setup(null, { key: null });
    const received = await forward(s.path, { attest: "a.b" });
    expect(received[0]).toMatchObject({
      type: "forward-end",
      error: expect.stringContaining("no machine.key"),
    });
    expect(s.calls).toEqual([]);
  });

  it("refuses other paths, credential and plugin headers, and a forward of a registered plugin", async () => {
    const s = await setup(null);
    const attest = (await signAttestation(s.key!, claim, NOW)).token;
    const cases: Array<[{ path?: string; headers?: Record<string, string> }, RegExp]> = [
      [{ path: "/op/passkey/card.delete" }, /no passkey op/],
      [{ path: "/agent/run" }, /only \/op\/<op> and \/mcp, not \/agent\/run/],
      [{ path: "/op/../agent/run" }, /only \/op\/<op> and \/mcp/],
      [{ path: "/api/asks/a1" }, /only \/op\/<op> and \/mcp, not \/api\/asks\/a1/],
      [{ path: "/op//passkey/card.delete" }, /no passkey op/],
      [{ path: "/op/PASSKEY/card.delete" }, /no passkey op/],
      [{ path: "/op/passkey" }, /no passkey op/],
      [{ path: "/op/state.read?x=1" }, /no query or fragment/],
      [{ path: "/op/state.read#x" }, /no query or fragment/],
      [{ path: "/op/foo/bar" }, /only \/op\/<op> and \/mcp, not \/op\/foo\/bar/],
      [{ path: "/op/state.read/" }, /only \/op\/<op> and \/mcp/],
      [{ path: "/op/%73tate.read" }, /only \/op\/<op> and \/mcp/],
      [{ path: "/mcp/x" }, /only \/op\/<op> and \/mcp/],
      [{ path: "https://evil.example/op/x" }, /leaves the kitshn server/],
      [{ headers: { "x-kitshn-plugin": "p.s" } }, /no x-kitshn-plugin header/],
      [{ headers: { "CF-Access-Client-Id": "id" } }, /no CF-Access-Client-Id header/],
      [{ headers: { "x-kitshn-attest": attest } }, /no x-kitshn-attest header/],
    ];
    for (const [message, error] of cases) {
      const received = await forward(s.path, { attest, ...message });
      expect(received[0]).toMatchObject({ type: "forward-end", error: expect.stringMatching(error) });
    }
    expect(s.calls).toEqual([]);
    const plugin = pluginClient(s.path);
    plugin.send({ type: "register", id: "r", plugin: "t3code", version: "1", ops: [] });
    await plugin.reply("r");
    plugin.send({ type: "forward", attest, path: "/op/state.read", headers: {} });
    await plugin.closed;
    // A forward connection takes no register or status either.
    for (const message of [
      { type: "register", id: "r", plugin: "t3code", version: "1", ops: [] },
      { type: "status", id: "s" },
    ]) {
      const client = pluginClient(s.path);
      client.send({ type: "forward", attest, path: "/op/state.read", headers: {} });
      client.send(message);
      await client.closed;
      expect(client.received.filter((sent) => sent["type"] === "reply")).toEqual([]);
    }
    expect(s.calls).toEqual([]);
  });

  it("forwards nothing with no attestation: the logs bridge is gone (#389)", async () => {
    const s = await setup(null);
    for (const path of ["/op/compose.logs", "/op/card.delete", "/mcp"]) {
      const client = pluginClient(s.path);
      client.send({ type: "forward", headers: { "content-type": "application/json" }, path });
      client.send({ type: "forward-end" });
      await client.closed;
      expect(client.received[0]).toMatchObject({
        type: "forward-end",
        error: expect.stringContaining("only a request with an attestation"),
      });
    }
    expect(s.calls).toEqual([]);
  });

  it("forwards /mcp with each header that the CLI sends there", async () => {
    const answer = {
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "state_read", description: "Reads." }] },
    };
    const s = await setup(null, { respond: () => Response.json(answer) });
    const attest = (await signAttestation(s.key!, claim, NOW)).token;
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["tool", "list"], {
      env: { KITSHN_SERVER: "https://kit.example" },
      cwd: tempFolder(),
      write: () => {},
      fetch: daemonFetch(s.path, "https://kit.example", () => attest),
      credentials: async () => ({}),
      out: (text) => void out.push(text),
      err: (text) => void err.push(text),
    });
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(out.join("\n")).toContain("state_read");
    expect(s.calls[0]!.url).toBe("https://kit.example/mcp");
    expect(s.calls[0]!.headers.get("accept")).toBe("application/json, text/event-stream");
  });
});

describe("plugin socket: Sessions of a session op", () => {
  it("passes whole frames both ways, refuses a broken one, and ends the Session when the plugin leaves", async () => {
    const { path, host } = await setup();
    const plugin = pluginClient(path);
    plugin.send(t3);
    await plugin.reply("1");
    const route = host.session("t3code.logs_live");
    if (route.kind !== "external") throw new Error("t3code is an external plugin");
    const toClient: Uint8Array[] = [];
    const ends: Array<string | null> = [];
    const peer = {
      send: (frame: Uint8Array) => void toClient.push(frame),
      end: (error: string | null) => void ends.push(error),
    };
    const context = { cardId: C("app"), caller: owner, input: { tail: 10 } };
    const session = route.open(context, peer);
    expect(await plugin.next("session-open")).toEqual({
      type: "session-open",
      session: 1,
      op: "t3code.logs_live",
      cardId: "app",
      caller: owner,
      input: { tail: 10 },
    });
    const stdout = encodeFrame({ channel: "stdout", stream: 0, bytes: new TextEncoder().encode("hi") });
    plugin.send({ type: "session-frame", session: 1, frame: Buffer.from(stdout).toString("base64") });
    await until(() => toClient.length === 1, "the frame for the client");
    expect(decodeFrame(toClient[0]!)).toMatchObject({ channel: "stdout", stream: 0 });
    session.frame(encodeFrame({ channel: "credit", stream: 0, bytes: 2 }));
    const credit = (await plugin.next("session-frame")) as { frame: string };
    expect(decodeFrame(Buffer.from(credit.frame, "base64"))).toEqual({
      channel: "credit",
      stream: 0,
      bytes: 2,
    });
    // A frame that breaks the layout never reaches the client.
    plugin.send({
      type: "session-frame",
      session: 1,
      frame: Buffer.from([99, 0, 0, 0, 0]).toString("base64"),
    });
    await until(() => ends.length === 1, "the end of the broken Session");
    expect(ends[0]).toContain("sent a broken frame");
    expect(await plugin.next("session-close")).toEqual({ type: "session-close", session: 1 });
    expect(toClient).toHaveLength(1);
    // A second Session ends when the plugin closes its socket.
    route.open(context, peer);
    await until(() => plugin.received.filter((message) => message["type"] === "session-open").length === 2);
    plugin.close();
    await until(() => ends.length === 2, "the end of the second Session");
    expect(ends[1]).toContain("closed its socket");
  });
});

describe("startup and plugin handover", () => {
  it("waits when plugins.sock opens before the policy constructor runs", async () => {
    const { path, reach, host, grants, access } = await setup(null, { openingMs: 2000 });
    const client = pluginClient(path);
    client.send(t3);
    await Bun.sleep(100);
    const early = client.received.length;
    const policy = new MachinePolicy({
      grants,
      access,
      reach,
      sync: async () => {},
      log: () => {},
      close: () => {},
    });
    onTestFinished(() => policy.clear());
    policy.clear();
    const peers = [{ cardId: C("shop"), machineId: "two", address: "shop.example.com" }];
    const now = Date.now();
    await policy.apply(
      {
        revision: 1,
        issuedAt: now,
        expiresAt: now + 60_000,
        teamDomain: null,
        cards: [],
        peers,
        revoked: [],
        transitions: [],
      },
      { tables: [], places: [], peers, revoked: [] },
    );
    expect(early).toBe(0);
    expect(await client.reply("1")).toMatchObject({ ok: true, data: { peers } });
    expect(host.report()).toHaveLength(1);
  });

  it("accepts register and the following state-set in one write", async () => {
    const writes: unknown[] = [];
    const worker = {
      accepted: true,
      async setState(_: string, blob: unknown) {
        writes.push(blob);
      },
    };
    const { path, reach } = await setup(worker as unknown as Connection, { openingMs: 2000 });
    let ready = false;
    reach.authority = () => ready;
    const socket = connectSocket(path);
    onTestFinished(() => void socket.destroy());
    const next = { type: "state-set", id: "s", blob: "first" };
    socket.write(JSON.stringify(t3) + "\n" + JSON.stringify(next) + "\n");
    await Bun.sleep(100);
    ready = true;
    reach.replace([]);
    await until(() => writes.length > 0 || socket.destroyed, "write or close");
    expect(writes).toEqual(["first"]);
  });

  it("tells a plugin why it is refused, whatever it sent with its registration", async () => {
    const { path } = await setup(null, { allowedPlugins: ["other"] });
    const client = pluginClient(path);
    client.send(t3);
    client.send({ type: "state-set", id: "s", blob: "first" });
    expect(await client.reply("1")).toMatchObject({ ok: false });
    await client.closed;
    expect(client.received).toHaveLength(1);
  });

  it("keeps writes in order across a plugin reconnect", async () => {
    const writes: unknown[] = [];
    const worker = {
      accepted: true,
      async setState(_: string, blob: unknown) {
        writes.push(blob);
      },
    };
    let up = false;
    let tried = false;
    const { path, host } = await setup(() => {
      tried = true;
      return up ? (worker as unknown as Connection) : null;
    });
    const a = pluginClient(path);
    a.send(t3);
    await a.reply("1");
    a.send({ type: "state-set", id: "a", blob: "old" });
    await until(() => tried, "old write waiting");
    a.close();
    await until(() => host.report().length === 0, "unregister");
    const b = pluginClient(path);
    b.send(t3);
    await b.reply("1");
    up = true;
    b.send({ type: "state-set", id: "b", blob: "new" });
    await b.reply("b");
    await Bun.sleep(350);
    expect(writes.at(-1)).toBe("new");
  });
});
