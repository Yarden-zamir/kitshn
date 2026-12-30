import {
  connectText,
  fingerprintOf,
  newMachineKey,
  verifyText,
  type MachinePrivateKey,
} from "@kitshn/core/machine";
import { KEEPALIVE_MS, LEASE_MS, POLICY_REFRESH_MS } from "@kitshn/core/client";
import type { ServerWebSocket } from "bun";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type Connection,
  type ConnectionDeps,
  type ExecPort,
  JobHub,
  recoveryFiles,
  restartRevisions,
  type JobRunner,
  type MachineIdentity,
  DEAD_LINK,
  ExposureOutcomes,
  ASK_BEFORE_MS,
  LinkClosedError,
  LinkHealth,
  PluginStates,
  PROTOCOL_ERROR,
  connect,
  connectLoop,
  redeemOverLink,
  transportErrorCode,
  wsTransport,
  FAST_RETRY_MS,
  FAST_RETRY_WINDOW_MS,
  nextConnectDelay,
} from "./connect.ts";
import { MachinePolicy } from "./policy.ts";
import { readIdentity } from "./daemon.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { type MachinePlugin, PluginHost } from "./plugin.ts";
import {
  CONNECT_PING,
  CONNECT_PONG,
  FIRST_INSTALLATION,
  V3_PROTOCOL,
  decodeDaemonMessage,
  type DaemonV3Message,
  type JobCommand,
} from "./protocol.ts";
import { C, holdTimers, owner, tempFolder, until } from "./testkit.ts";

/** A Worker that records what the daemon sends and lets the test send to it. */
function fakeWorker() {
  const texts: DaemonV3Message[] = [];
  /** Binary messages: protocol 4 sends none on `/connect`. */
  let binary = 0;
  const seen: { headers: Headers | null; closed: number | null } = { headers: null, closed: null };
  /** Whether the Worker answers `CONNECT_PING`, as the auto-response of the Durable Object does. */
  const pongs = { answer: true, pings: 0 };
  let socket: ServerWebSocket<unknown> | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, bunServer) {
      seen.headers = request.headers;
      return bunServer.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 });
    },
    websocket: {
      open(ws) {
        socket = ws;
      },
      message(ws, message) {
        if (message === CONNECT_PING) {
          pongs.pings += 1;
          if (pongs.answer) ws.send(CONNECT_PONG);
          return;
        }
        if (typeof message === "string") texts.push(decodeDaemonMessage(JSON.parse(message)));
        else binary += 1;
      },
      close(_ws, code) {
        seen.closed = code;
      },
    },
  });
  onTestFinished(() => void server.stop(true));
  return {
    server: `http://127.0.0.1:${server.port}`,
    texts,
    binary: () => binary,
    seen,
    pongs,
    send: (message: unknown) => socket!.send(JSON.stringify(message)),
    open: () => socket !== null,
    async next<T extends DaemonV3Message["type"]>(
      type: T,
      from = 0,
    ): Promise<Extract<DaemonV3Message, { type: T }>> {
      await until(() => texts.slice(from).some((message) => message.type === type), `a ${type} message`);
      return texts.slice(from).find((message) => message.type === type) as Extract<
        DaemonV3Message,
        { type: T }
      >;
    },
  };
}

/** The cards of the `demo.wait` ops that started, and of those whose signal aborted. */
const waits = { started: [] as Array<string | null>, aborted: [] as Array<string | null> };

const demo: MachinePlugin = {
  name: "demo",
  version: "1.0.0",
  capability: { targets: ["place"] },
  exposures: () => [
    { kind: "tunnel", cardId: C("app"), hostname: "app.example.com", service: { kind: "port", port: 3000 } },
  ],
  ops: {
    "demo.echo": {
      mode: "call",
      level: "use",
      run: async (context) => ({ echo: context.input, card: context.cardId }),
    },
    "demo.wait": {
      mode: "call",
      level: "use",
      run: (context) =>
        new Promise((resolve) => {
          waits.started.push(context.cardId);
          context.signal?.addEventListener("abort", () => {
            waits.aborted.push(context.cardId);
            resolve(null);
          });
        }),
    },
    "demo.fail": {
      mode: "call",
      level: "use",
      run: async () => {
        throw new Error("it broke");
      },
    },
  },
};

/** The `grants` message of a Worker, with a lease of two minutes. */
function snapshot(tables: readonly object[], revision = 1) {
  const issuedAt = Date.now();
  return {
    type: "grants",
    tables,
    places: [],
    hash: String(revision),
    policy: {
      revision,
      issuedAt,
      expiresAt: issuedAt + 120_000,
      teamDomain: null,
      cards: [],
      peers: [],
      transitions: [],
      revoked: [],
    },
  };
}

async function setup(
  options: {
    key?: MachinePrivateKey | null;
    jobs?: JobRunner;
    identity?: (server: string) => MachineIdentity;
    onAccepted?: ConnectionDeps["onAccepted"];
    host?: PluginHost;
    exposures?: ExposureOutcomes;
    extra?: Partial<ConnectionDeps>;
  } = {},
) {
  const worker = fakeWorker();
  const key = options.key === undefined ? await newMachineKey() : options.key;
  const grants = new GrantTable();
  const states = new PluginStates();
  const access = new AccessTable();
  const policy = new MachinePolicy({
    grants,
    access,
    reach: new ReachTable(() => true),
    close: () => {},
    sync: async () => {},
    log: () => {},
  });
  onTestFinished(() => policy.clear());
  const deps: ConnectionDeps = {
    identity: options.identity?.(worker.server) ?? {
      server: worker.server,
      machineId: "m1",
      signingKey: async () => key,
      attestKey: () => key,
      clientId: "cid",
      clientSecret: "secret",
    },
    version: "3.0.0-test",
    bootId: "boot-1",
    os: "test",
    user: "kitshn",
    host: options.host ?? new PluginHost([demo]),
    access,
    policy,
    states,
    jobs: options.jobs ?? { run: async () => ({ ok: true, output: "done" }) },
    log: () => {},
    ...(options.onAccepted === undefined ? {} : { onAccepted: options.onAccepted }),
    ...(options.exposures === undefined ? {} : { exposures: options.exposures }),
    ...options.extra,
  };
  let connection: Parameters<NonNullable<Parameters<typeof connect>[1]>>[0] | null = null;
  const closed = connect(deps, (opened) => (connection = opened));
  await until(worker.open, "the WebSocket");
  // The fake Worker sees the socket open before the daemon's own `open` event runs, so wait for that too.
  await until(() => connection !== null, "the daemon side of the WebSocket");
  return { worker, key, grants, states, closed, deps, connection: () => connection! };
}

/** Runs the handshake and returns the index after the first status. */
async function handshake(worker: ReturnType<typeof fakeWorker>, accepted: Record<string, string> = {}) {
  worker.send({ type: "challenge", challenge: "c-123", fingerprint: "fp" });
  const answer = await worker.next("answer");
  worker.send({ type: "accepted", fingerprint: "fp", protocol: V3_PROTOCOL, ...accepted });
  await worker.next("exposures");
  return answer;
}

describe("/connect handshake (K-1704)", () => {
  it("sends the icon of an app only to a Worker that takes it", async () => {
    for (const [protocol, takes] of [
      ["4.27.0", false],
      [V3_PROTOCOL, true],
    ] as const) {
      const { worker, connection } = await setup();
      expect(connection().cardIcon(C("app"), null)).toBe(false);
      await handshake(worker, { protocol });
      expect(connection().cardIcon(C("app"), "data:image/png;base64,iVBORw0KGgo=")).toBe(takes);
      connection().cardHealth(C("app"), null);
      await worker.next("card-health");
      expect(worker.texts.some(({ type }) => type === "card-icon")).toBe(takes);
    }
  });

  it("opens with the Access token, signs the challenge for this host and names protocol 3", async () => {
    const { worker, key } = await setup();
    const answer = await handshake(worker);
    expect(worker.seen.headers?.get("cf-access-client-id")).toBe("cid");
    expect(worker.seen.headers?.get("cf-access-client-secret")).toBe("secret");
    expect(answer.protocol).toBe(V3_PROTOCOL);
    expect(await verifyText(key!.x, connectText(worker.server, "m1", "c-123"), answer.signature)).toBe(true);
    const status = await worker.next("status");
    // K-638: the Worker signs `exec.ssh` certificates for this user only.
    expect(status.user).toBe("kitshn");
    // The Worker tells a restart of the daemon from a reconnect by this id.
    expect(status.bootId).toBe("boot-1");
    expect(status.generation).toHaveLength(36);
    expect(status.plugins).toEqual([
      {
        plugin: "demo",
        version: "1.0.0",
        external: false,
        capability: { targets: ["place"] },
        ops: [
          { name: "demo.echo", mode: "call", level: "use" },
          { name: "demo.wait", mode: "call", level: "use" },
          { name: "demo.fail", mode: "call", level: "use" },
        ],
      },
    ]);
    expect((await worker.next("exposures")).exposures).toHaveLength(1);
  });

  it("drops a socket whose handshake does not finish in time, and keeps one that kitshn knows has no key", async () => {
    const deadline = holdTimers(50);
    // A socket that went half-open before the challenge: nothing ever comes.
    const silent = await setup({ extra: { handshakeMs: 50 } });
    deadline.fire();
    expect(await silent.closed).toBe(DEAD_LINK);
    const keyless = await setup({ key: null, extra: { handshakeMs: 50 } });
    keyless.worker.send({ type: "challenge", challenge: "c", fingerprint: null });
    await until(() => !keyless.connection().handshaking, "the challenge to arrive");
    deadline.fire();
    // The link still lives: the daemon reads the next message, and refuses it as it came before `accepted`.
    keyless.worker.send(snapshot([]));
    expect(await keyless.closed).toBe(PROTOCOL_ERROR);
  });

  it("logs only the system error code when the WebSocket cannot connect", async () => {
    const { deps } = await setup();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const identity = { ...deps.identity, server: server.url.href };
    await server.stop(true);
    const logs: string[] = [];
    expect(await connect({ ...deps, identity, log: (line) => logs.push(line) })).toBe(1006);
    expect(logs).toEqual(["The kitshn WebSocket failed (ECONNREFUSED)."]);
    // TLS certificate failures do not start with `E`; non-identifier messages stay out of logs.
    expect(transportErrorCode({ code: "CERT_HAS_EXPIRED" })).toBe("CERT_HAS_EXPIRED");
    expect(transportErrorCode({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" })).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
    expect(transportErrorCode({ code: "ECONNREFUSED" })).toBe("ECONNREFUSED");
    expect(transportErrorCode({ code: "https://secret.example/connect" })).toBeNull();
    expect(transportErrorCode({ code: "A".repeat(65) })).toBeNull();
    expect(transportErrorCode(null)).toBeNull();
  });

  it("sends nothing on a socket that is not open yet, instead of throwing", async () => {
    const worker = fakeWorker();
    const ws = new WebSocket(worker.server.replace("http", "ws"));
    onTestFinished(() => ws.close());
    expect(ws.readyState).toBe(WebSocket.CONNECTING);
    expect(() => wsTransport(ws).send("early")).not.toThrow();
  });

  it("sends no status or answer without a key and closes on grants before acceptance", async () => {
    const { worker, closed } = await setup({ key: null });
    worker.send({ type: "challenge", challenge: "c", fingerprint: null });
    worker.send(snapshot([]));
    expect(await closed).toBe(PROTOCOL_ERROR);
    expect(worker.texts).toEqual([]);
  });

  it("signs with a key from kitshn join once the challenge names it, and makes it machine.key", async () => {
    const folder = tempFolder();
    const machineFile = join(folder, "machine.json");
    const keyFile = join(folder, "machine.key");
    const old = await newMachineKey();
    const fromCode = await newMachineKey();
    writeFileSync(
      machineFile,
      JSON.stringify({ server: "x", machineId: "m1", clientId: "cid", clientSecret: "s" }),
    );
    writeFileSync(keyFile, JSON.stringify(old), { mode: 0o600 });
    writeFileSync(`${keyFile}.rekey`, JSON.stringify(fromCode), { mode: 0o644 });
    const { worker } = await setup({ identity: (server) => readIdentity({ machineFile, keyFile, server }) });
    worker.send({ type: "challenge", challenge: "c-1", fingerprint: await fingerprintOf(fromCode.x) });
    const answer = await worker.next("answer");
    expect(await verifyText(fromCode.x, connectText(worker.server, "m1", "c-1"), answer.signature)).toBe(
      true,
    );
    expect(JSON.parse(readFileSync(keyFile, "utf8"))).toEqual(fromCode);
    expect(existsSync(`${keyFile}.rekey`)).toBe(false);
    if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  });

  it("keeps machine.key and a key from a code that the challenge does not name", async () => {
    const folder = tempFolder();
    const machineFile = join(folder, "machine.json");
    const keyFile = join(folder, "machine.key");
    const current = await newMachineKey();
    const refused = await newMachineKey();
    writeFileSync(
      machineFile,
      JSON.stringify({ server: "x", machineId: "m1", clientId: "cid", clientSecret: "s" }),
    );
    writeFileSync(keyFile, JSON.stringify(current));
    writeFileSync(`${keyFile}.rekey`, JSON.stringify(refused));
    const { worker } = await setup({ identity: (server) => readIdentity({ machineFile, keyFile, server }) });
    worker.send({ type: "challenge", challenge: "c-2", fingerprint: await fingerprintOf(current.x) });
    const answer = await worker.next("answer");
    expect(await verifyText(current.x, connectText(worker.server, "m1", "c-2"), answer.signature)).toBe(true);
    expect(JSON.parse(readFileSync(`${keyFile}.rekey`, "utf8"))).toEqual(refused);
  });

  it("closes on a message that does not decode", async () => {
    const { worker, closed } = await setup();
    await handshake(worker);
    worker.send({ type: "op", id: "1", op: "not an op" });
    expect(await closed).toBe(PROTOCOL_ERROR);
  });
});

describe("/connect after accepted", () => {
  it("budget/socket-quiet omits link-audit frames on an accepted socket", async () => {
    const { worker, connection } = await setup();
    await handshake(worker);
    connection().linkAudit(C("shop"), "read", 200);
    // A later frame on the same socket proves the preceding sends have arrived.
    connection().cardHealth(C("shop"), null);
    await worker.next("card-health");
    const types = worker.texts.map((message) => message.type);
    expect(types).not.toContain("link-audit");
    expect(types).not.toContain("card-status");
  });

  it("syncs the grant table and the plugin state", async () => {
    const { worker, grants, states } = await setup();
    await handshake(worker);
    worker.send(
      snapshot([
        {
          cardId: "app",
          public: false,
          rows: [
            { leafId: "ann", verifier: "person", externalId: "ann@x.io", level: "use", needsPasskey: false },
          ],
        },
      ]),
    );
    worker.send({ type: "state", plugin: "demo", blob: { want: 1 }, rev: "r1" });
    worker.send({ type: "state", plugin: "demo", blob: { all: 1 }, rev: "s1", scope: "shared" });
    await until(() => grants.hash === "1" && states.get("demo", "shared") !== null);
    expect(
      grants.check(C("app"), { verifier: "person", externalId: "ann@x.io", passkey: false }, "use").allowed,
    ).toBe(true);
    // A state with no scope is the machine's own; the shared one is kept apart.
    expect(states.get("demo", "machine")).toEqual({ blob: { want: 1 }, rev: "r1" });
    expect(states.get("demo", "shared")).toEqual({ blob: { all: 1 }, rev: "s1" });
  });

  it("gives the name of the place and the zone of the accept to the daemon", async () => {
    const accepted: unknown[] = [];
    const { worker } = await setup({ onAccepted: (handshake) => accepted.push(handshake) });
    await handshake(worker, { machineName: "Kitchen Mac", zone: "example.com" });
    expect(accepted).toEqual([{ machineName: "Kitchen Mac", zone: "example.com", sshCaPublicKey: null }]);
  });

  it("keeps external plugin buckets on disconnect and clears only on explicit expose([])", async () => {
    const host = new PluginHost([demo]);
    const { worker } = await setup({ host });
    await handshake(worker);
    const external = {
      name: "t3",
      version: "1.0.0",
      ops: [],
      call: async () => null,
      openSession: () => {
        throw new Error("no Sessions");
      },
    };
    host.registerExternal(external);
    // Registering without calling expose sends no empty bucket that would wipe stored Worker routes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3")).toEqual([]);
    const route = {
      kind: "tunnel" as const,
      cardId: C("t3-card"),
      hostname: "t3-mac.example.com",
      service: { kind: "port" as const, port: 3773 },
    };
    host.setExternalExposures("t3", [route]);
    await until(() => worker.texts.some((m) => m.type === "exposures" && m.plugin === "t3"));
    expect(worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3")).toEqual([
      { type: "exposures", plugin: "t3", exposures: [route] },
    ]);
    // Disconnecting the plugin does not clear its bucket on the Worker.
    host.unregisterExternal("t3");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3")).toHaveLength(1);
    // Explicitly calling expose([]) clears the bucket cleanly.
    host.registerExternal(external);
    host.setExternalExposures("t3", []);
    await until(() => worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3").length === 2);
    expect(worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3").at(-1)).toEqual({
      type: "exposures",
      plugin: "t3",
      exposures: [],
    });
  });

  it("keeps each exposure-result, and sends a bucket with a dropped hostname again on the next check", async () => {
    const host = new PluginHost([demo]);
    const exposures = new ExposureOutcomes();
    const heard: string[] = [];
    exposures.onChange((plugin, outcome) => heard.push(`${plugin} ${outcome.dropped.length}`));
    const { worker } = await setup({ host, exposures });
    await handshake(worker);
    host.registerExternal({
      name: "t3",
      version: "1.0.0",
      ops: [],
      call: async () => null,
      openSession: () => {
        throw new Error("no Sessions");
      },
    });
    host.setExternalExposures("t3", [
      {
        kind: "tunnel",
        cardId: C("t3-card"),
        hostname: "t3-mac.example.com",
        service: { kind: "port", port: 3773 },
      },
    ]);
    const sent = (plugin: string) =>
      worker.texts.filter((message) => message.type === "exposures" && message.plugin === plugin).length;
    await until(() => sent("t3") === 1);
    const held = { cardId: "t3-card", hostname: "t3-mac.example.com" };
    const collision = {
      type: "exposure-result",
      plugin: "t3",
      accepted: [],
      dropped: [{ ...held, reason: "t3-mac.example.com belongs to the card other" }],
    };
    worker.send(collision);
    // A reconnect brings the same answer again: it is no change.
    worker.send(collision);
    worker.send({ type: "exposure-result", plugin: "demo", accepted: [], dropped: [] });
    await until(() => heard.length === 2);
    expect(heard).toEqual(["t3 1", "demo 0"]);
    expect(exposures.get("t3")?.dropped).toEqual(collision.dropped);
    // Only the bucket with a dropped hostname goes out again.
    host.recheckExposures();
    await until(() => sent("t3") === 2);
    expect(sent("demo")).toBe(1);
    worker.send({ type: "exposure-result", plugin: "t3", accepted: [held], dropped: [] });
    await until(() => heard.length === 3);
    expect(exposures.get("t3")).toEqual({ accepted: [held], dropped: [] });
    host.recheckExposures();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent("t3")).toBe(2);
  });

  it("reports an address again when its card comes to this machine, and only then", async () => {
    const { worker } = await setup();
    await handshake(worker);
    const sent = () => worker.texts.filter(({ type }) => type === "exposures").length;
    const applied = () => worker.texts.filter(({ type }) => type === "policy-applied").length;
    worker.send(snapshot([]));
    await until(() => applied() === 1);
    // A Site that moves here serves before kitshn switches its place, so its first report comes too early.
    const early = { cardId: "app", hostname: "app.example.com", reason: "app is not placed here" };
    worker.send({ type: "exposure-result", plugin: "demo", accepted: [], dropped: [early] });
    // A renewed lease changes no card.
    worker.send(snapshot([], 2));
    await until(() => applied() === 2);
    expect(sent()).toBe(1);
    worker.send(snapshot([{ cardId: "app", public: true, rows: [] }], 3));
    await until(() => sent() === 2);
  });

  it("re-emits an external plugin's exposures if it disconnected while offline and reconnected after accepted", async () => {
    const host = new PluginHost([demo]);
    const external = {
      name: "t3",
      version: "1.0.0",
      ops: [],
      call: async () => null,
      openSession: () => {
        throw new Error("no Sessions");
      },
    };
    const route = {
      kind: "tunnel" as const,
      cardId: C("t3-card"),
      hostname: "t3-mac.example.com",
      service: { kind: "port" as const, port: 3773 },
    };
    // 1. Plugin exposes while daemon is offline, then disconnects before daemon connects.
    host.registerExternal(external);
    host.setExternalExposures("t3", [route]);
    host.unregisterExternal("t3");
    // 2. Daemon connects and completes handshake without t3.
    const { worker } = await setup({ host });
    await handshake(worker);
    expect(worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3")).toEqual([]);
    // 3. Plugin reconnects and re-exposes the exact same route: daemon must emit it to the Worker.
    host.registerExternal(external);
    host.setExternalExposures("t3", [route]);
    await until(() => worker.texts.some((m) => m.type === "exposures" && m.plugin === "t3"));
    expect(worker.texts.filter((m) => m.type === "exposures" && m.plugin === "t3")).toEqual([
      { type: "exposures", plugin: "t3", exposures: [route] },
    ]);
  });

  it("keeps the connection on grants and callers with the member ids of the v2 import", async () => {
    const { worker, grants, closed } = await setup();
    await handshake(worker);
    const leaves = [
      { leafId: "machine:mac-bbec10", externalId: "m@x.io" },
      { leafId: "repo:yarden-zamir/kitshn", externalId: "r@x.io" },
      { leafId: "actor-123/login:dev@yarden-zamir.com", externalId: "dev@yarden-zamir.com" },
      { leafId: "circle:owner", externalId: "o@x.io" },
    ];
    worker.send(
      snapshot([
        {
          cardId: "mac-bbec10",
          public: false,
          rows: leaves.map((leaf) => ({ ...leaf, verifier: "person", level: "use", needsPasskey: false })),
        },
      ]),
    );
    await until(() => grants.hash === "1", "the imported grants");
    for (const { externalId } of leaves)
      expect(
        grants.check(C("mac-bbec10"), { verifier: "person", externalId, passkey: false }, "use").allowed,
      ).toBe(true);
    const from = worker.texts.length;
    const caller = { leafId: leaves[2]!.leafId, verifier: "person", externalId: leaves[2]!.externalId };
    worker.send({ type: "op", id: "o1", op: "demo.echo", cardId: "mac-bbec10", caller, input: 1 });
    expect(await worker.next("result", from)).toEqual({
      type: "result",
      id: "o1",
      ok: true,
      data: { echo: 1, card: "mac-bbec10" },
    });
    expect(await Promise.race([closed, Promise.resolve("open")])).toBe("open");
  });

  it("answers call ops with their result or their error", async () => {
    const { worker } = await setup();
    await handshake(worker);
    const from = worker.texts.length;
    worker.send({ type: "op", id: "o1", op: "demo.echo", cardId: "app", caller: owner, input: { a: 1 } });
    worker.send({ type: "op", id: "o2", op: "demo.fail", cardId: null, caller: owner, input: null });
    worker.send({ type: "op", id: "o3", op: "nope.run", cardId: null, caller: owner, input: null });
    await until(() => worker.texts.slice(from).filter((message) => message.type === "result").length === 3);
    const results = worker.texts.slice(from).filter((message) => message.type === "result");
    expect(results).toContainEqual({
      type: "result",
      id: "o1",
      ok: true,
      data: { echo: { a: 1 }, card: "app" },
    });
    expect(results).toContainEqual({ type: "result", id: "o2", ok: false, error: "it broke" });
    expect(results).toContainEqual({
      type: "result",
      id: "o3",
      ok: false,
      error: "no plugin nope runs on this machine",
    });
  });

  it("stops an op that still runs when the connection closes, as nobody waits for its answer", async () => {
    const { worker, connection } = await setup();
    await handshake(worker);
    worker.send({ type: "op", id: "w1", op: "demo.wait", cardId: "waiting", caller: owner, input: null });
    await until(() => waits.started.includes("waiting"), "the op to start");
    expect(waits.aborted).not.toContain("waiting");
    connection().close();
    await until(() => waits.aborted.includes("waiting"), "the op to stop");
  });

  it("runs jobs one after another and reports each result", async () => {
    const order: string[] = [];
    const jobs: JobRunner = {
      async run(command: JobCommand) {
        order.push(`start ${command.kind}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(`end ${command.kind}`);
        if (command.kind === "restore") throw new Error("restore broke");
        return { ok: true, output: command.kind };
      },
    };
    const { worker } = await setup({ jobs });
    await handshake(worker);
    worker.send({ type: "job", id: 1, command: { kind: "update", version: "3.0.1" } });
    worker.send({
      type: "job",
      id: 2,
      command: {
        kind: "restore",
        cardId: "app",
        runId: "r1",
        beforeRunId: "r2",
        password: "pw",
        paths: ["data"],
      },
    });
    await until(() => worker.texts.filter((message) => message.type === "jobResult").length === 2);
    expect(order).toEqual(["start update", "end update", "start restore", "end restore"]);
    expect(worker.texts.filter((message) => message.type === "jobResult")).toEqual([
      { type: "jobResult", id: 1, result: { ok: true, output: "update" } },
      { type: "jobResult", id: 2, result: { ok: false, output: "restore broke" } },
    ]);
  });

  it("asks the Worker to store a plugin state and waits for its answer", async () => {
    const { worker, connection } = await setup();
    await handshake(worker);
    const stored = connection().setState("demo", { want: 2 });
    const request = await worker.next("state-set");
    expect(request).toMatchObject({ plugin: "demo", blob: { want: 2 } });
    // A machine state names no scope, so a Worker from before shared state reads it.
    expect("scope" in request).toBe(false);
    worker.send({ type: "request-answer", requestId: request.requestId, error: null });
    await expect(stored).resolves.toBeUndefined();
    const sharedFrom = worker.texts.length;
    const shared = connection().setState("demo", { all: 1 }, undefined, "shared");
    const sharedRequest = await worker.next("state-set", sharedFrom);
    expect(sharedRequest).toMatchObject({ plugin: "demo", scope: "shared" });
    worker.send({ type: "request-answer", requestId: sharedRequest.requestId, error: null });
    await expect(shared).resolves.toBeUndefined();
    const from = worker.texts.length;
    const refused = connection().setState("demo", "x");
    const second = await worker.next("state-set", from);
    worker.send({ type: "request-answer", requestId: second.requestId, error: "too big" });
    await expect(refused).rejects.toThrow("too big");
  });
});

describe("/connect keepalive", () => {
  it("pings kitshn, and drops a link whose ping gets no answer", async () => {
    const tick = holdTimers(40);
    const health = new LinkHealth();
    const { worker, closed } = await setup({ extra: { health, keepaliveMs: 40 } });
    await handshake(worker);
    for (let ping = 1; ping <= 3; ping++) {
      health.lastHeardAt = null;
      tick.fire();
      await until(() => health.lastHeardAt !== null, `the answer to ping ${ping}`);
      expect(worker.pongs.pings).toBe(ping);
    }
    const heard = health.lastHeardAt;
    // A half-open socket after a Worker deploy: the bytes go out, nothing comes back.
    worker.pongs.answer = false;
    tick.fire();
    await until(() => worker.pongs.pings === 4, "the ping with no answer");
    tick.fire();
    expect(await closed).toBe(DEAD_LINK);
    expect(health.lastHeardAt).toBe(heard);
  });

  it("measures a ping for kitshn status, and answers null when kitshn is silent", async () => {
    const deadline = holdTimers(50);
    const { worker, connection } = await setup();
    await handshake(worker);
    expect(await connection().ping(50)).toBeGreaterThanOrEqual(0);
    worker.pongs.answer = false;
    const silent = connection().ping(50);
    deadline.fire();
    expect(await silent).toBeNull();
  });
});

describe("/connect Jobs and Sessions", () => {
  function fakeExec() {
    const calls: unknown[] = [];
    const exec: ExecPort = {
      known: (jobIds) => jobIds.filter((jobId) => jobId !== "never-came"),
      start: async (jobId, spec, wait) => {
        calls.push({ start: jobId, kind: spec.kind, wait });
        if (spec.kind !== "run") throw new Error("no process");
        return wait === null ? {} : { code: 0, signal: null, stdout: "x", stderr: "", truncated: false };
      },
      stop: async (jobId, signal) => void calls.push({ stop: jobId, signal }),
      output: (jobId) => {
        calls.push({ output: jobId });
        return { out: "o", err: "", next: { out: 1, err: 0 }, done: true };
      },
      closeSessions: (jobIds, reason) => void calls.push({ close: jobIds, reason }),
      accepted: () => void calls.push("accepted"),
    };
    return { exec, calls };
  }

  it("answers job-start, job-stop and job-output with result, and passes sessions-close on", async () => {
    const { exec, calls } = fakeExec();
    const { worker } = await setup({ extra: { exec } });
    await handshake(worker);
    const spec = { kind: "run", argv: ["true"], cwd: null, env: {}, tty: false, stdin: false };
    worker.send({ type: "job-start", id: "a", jobId: "j1", spec, wait: null });
    worker.send({ type: "job-start", id: "b", jobId: "j2", spec, wait: { timeoutMs: 10, maxBytes: 5 } });
    worker.send({
      type: "job-start",
      id: "c",
      jobId: "j3",
      spec: { kind: "attach", jobId: "j1" },
      wait: null,
    });
    worker.send({ type: "job-stop", id: "d", jobId: "j1", signal: "TERM" });
    worker.send({ type: "job-output", id: "e", jobId: "j1", from: { out: 0, err: 0 }, maxBytes: 10 });
    worker.send({ type: "sessions-close", jobIds: ["j1"], reason: "revoked" });
    worker.send({ type: "jobs-known", id: "f", jobIds: ["j1", "never-came"] });
    await until(
      () => worker.texts.filter((message) => message.type === "result").length === 6,
      "six results",
    );
    const results = Object.fromEntries(
      worker.texts.flatMap((message) => (message.type === "result" ? [[message.id, message]] : [])),
    );
    expect(results["a"]).toEqual({ type: "result", id: "a", ok: true, data: {} });
    expect(results["b"]).toMatchObject({ ok: true, data: { code: 0, stdout: "x" } });
    expect(results["c"]).toEqual({ type: "result", id: "c", ok: false, error: "no process" });
    expect(results["d"]).toEqual({ type: "result", id: "d", ok: true, data: {} });
    expect(results["e"]).toMatchObject({ ok: true, data: { out: "o", done: true } });
    expect(results["f"]).toEqual({ type: "result", id: "f", ok: true, data: ["j1"] });
    expect(calls).toContain("accepted");
    expect(calls).toContainEqual({ close: ["j1"], reason: "revoked" });
  });

  it("redeems a Pass over /connect, and reports Jobs only on an accepted connection", async () => {
    const { worker, connection } = await setup();
    expect(connection().reportJob("j1" as never, { kind: "start" })).toBe(false);
    await handshake(worker);
    const request = { passId: "p".repeat(43), nonce: "n", proof: { signature: "s", jwk: { kty: "EC" } } };
    const redeemed = connection().redeem(request);
    const sent = await worker.next("session-redeem");
    expect(sent).toMatchObject(request);
    const job = { jobId: "j1", spec: { kind: "forward", ports: [22] } };
    worker.send({ type: "session-redeemed", requestId: sent.requestId, ok: true, job });
    expect(await redeemed).toEqual(job);
    const from = worker.texts.length;
    const refused = connection().redeem(request);
    const second = await worker.next("session-redeem", from);
    worker.send({ type: "session-redeemed", requestId: second.requestId, ok: false, error: "used" });
    await expect(refused).rejects.toThrow("used");
    expect(connection().reportJob("j1" as never, { kind: "exit", code: 0, signal: null })).toBe(true);
    expect(await worker.next("job-report")).toEqual({
      type: "job-report",
      jobId: "j1",
      event: { kind: "exit", code: 0, signal: null },
    });
  });

  it("waits for the next connection during a deploy, and gives up after the wait", async () => {
    const job = { jobId: "j1", spec: { kind: "forward", ports: [22] } } as never;
    const closing = { accepted: true, redeem: async () => Promise.reject(new LinkClosedError()) };
    const answering = { accepted: true, redeem: async () => job };
    const links = [closing, answering];
    let polls = 0;
    const link = () => links[Math.min(polls++, links.length - 1)] as unknown as Connection | null;
    const request = { passId: "p", nonce: "n", proof: { signature: "s", jwk: {} } };
    expect(await redeemOverLink(link, request, 5000)).toBe(job);
    await expect(redeemOverLink(() => null, request, 10)).rejects.toThrow("no connection to kitshn");
    const broken = { accepted: true, redeem: async () => Promise.reject(new Error("bad proof")) };
    await expect(redeemOverLink(() => broken as unknown as Connection, request, 5000)).rejects.toThrow(
      "bad proof",
    );
  });
});

describe("/connect metrics and health", () => {
  const oom = { state: "oom-killed", since: 1000, service: "web", restarts: 0, exitCode: 137 } as const;
  const metrics = (calls: unknown[]) => ({
    stats: (target: unknown, windowMs: number, maxPoints: number) => {
      calls.push({ target, windowMs, maxPoints });
      return { intervalMs: 30_000, cpuCores: 4, memTotalBytes: 8, samples: [] };
    },
    health: () => ({ [C("shop")]: oom }),
  });

  it("answers stats with the window of the metrics, and syncs the cards with a problem after accepted", async () => {
    const calls: unknown[] = [];
    const { worker, connection } = await setup({ extra: { metrics: metrics(calls) } });
    await handshake(worker);
    expect(await worker.next("card-health-sync")).toEqual({ type: "card-health-sync", cards: { shop: oom } });
    worker.send({ type: "stats", id: "s1", target: { kind: "place" }, windowMs: 3_600_000, maxPoints: 120 });
    const result = await worker.next("result");
    expect(result).toMatchObject({ id: "s1", ok: true, data: { cpuCores: 4 } });
    expect(calls).toEqual([{ target: { kind: "place" }, windowMs: 3_600_000, maxPoints: 120 }]);
    connection().cardHealth(C("shop"), null);
    expect(await worker.next("card-health")).toEqual({ type: "card-health", cardId: "shop", health: null });
  });
});

describe("/connect copies of kitshn (protocol 4.11)", () => {
  it("looks for copies on each copies.ready and never by itself, and says what it found with the session health", async () => {
    let looks = 0;
    const current = await setup({ extra: { copies: { ready: () => void (looks += 1) } } });
    await handshake(current.worker);
    expect(looks).toBe(0);
    current.worker.send({ type: "copies.ready" });
    await until(() => looks === 1, "a look on copies.ready");
    const newest = "2026-12-22T03-00-00-000Z-daily.json";
    for (const copies of [
      { newest, folder: "~/copies", problem: null },
      { newest: null, folder: "~/copies", problem: "disk-full" },
      { problem: "folder" },
    ]) {
      const message = { type: "session-health", sample: { state: "ready", observedAt: 1 }, copies };
      expect(decodeDaemonMessage(message)).toEqual(message);
    }
    for (const copies of [
      { newest: "../x", problem: null },
      { newest, problem: "Full disk!" },
    ])
      expect(() =>
        decodeDaemonMessage({ type: "session-health", sample: { state: "ready", observedAt: 1 }, copies }),
      ).toThrow();
  });
});

describe("/connect offline drops", () => {
  it("pulls on accepted and on each drops.ready", async () => {
    let pulls = 0;
    const drops = { ready: () => void (pulls += 1) };
    const current = await setup({ extra: { drops } });
    await handshake(current.worker);
    expect(pulls).toBe(1);
    current.worker.send({ type: "drops.ready" });
    await until(() => pulls === 2, "a pull on drops.ready");
  });
});

describe("connectLoop retry delays", () => {
  it("paces failed upgrades until the reset without revoking the machine", async () => {
    const { deps, connection, closed } = await setup();
    connection().close();
    await closed;
    const stop = new AbortController();
    const refused = vi.fn();
    const log = vi.fn();
    const reset = Date.parse("2027-01-01T00:00:00Z");
    let attempts = 0;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(reset - 16 * 60_000);
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(null, {
            status: 503,
            headers: { "x-kitshn-plan-reset": new Date(reset).toISOString() },
          }),
      );
      vi.stubGlobal(
        "WebSocket",
        class extends EventTarget {
          constructor() {
            super();
            if (++attempts === 3) {
              stop.abort();
              throw new Error("test complete");
            }
            queueMicrotask(() => {
              if (attempts === 1) this.dispatchEvent(new CloseEvent("close", { code: 1006 }));
              else {
                this.dispatchEvent(new Event("open"));
                this.dispatchEvent(
                  new CloseEvent("close", { code: 4429, reason: new Date(reset).toISOString() }),
                );
              }
            });
          }
        },
      );
      const loop = connectLoop({ ...deps, refused, log }, stop.signal, () => {});
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await loop;
      expect(attempts).toBe(3);
      expect(refused).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("daily free-plan limit"));
    } finally {
      stop.abort();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("aborts a refused-upgrade probe on shutdown and always finishes after a failing callback", async () => {
    const { deps, connection, closed } = await setup();
    connection().close();
    await closed;
    const stop = new AbortController();
    const refused = vi.fn(() => {
      throw Error("callback failed");
    });
    try {
      vi.stubGlobal(
        "WebSocket",
        class extends EventTarget {
          constructor() {
            super();
            queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code: 1006 })));
          }
        },
      );
      vi.stubGlobal("fetch", async () => new Response(null, { status: 403 }));
      expect(await connect({ ...deps, refused })).toBe(1006);
      expect(refused).toHaveBeenCalledTimes(1);
      let aborted = false;
      vi.stubGlobal("fetch", async (_: URL, init: RequestInit) => {
        stop.abort();
        aborted = init.signal?.aborted === true;
        return new Response(null, { status: 403 });
      });
      await connectLoop({ ...deps, refused }, stop.signal, () => {});
      expect(aborted).toBe(true);
      expect(refused).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries when the WebSocket constructor fails synchronously", async () => {
    const { deps, connection, closed } = await setup();
    connection().close();
    await closed;
    const stop = new AbortController();
    let attempts = 0;
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "WebSocket",
        class {
          constructor() {
            if (++attempts === 2) stop.abort();
            throw new Error("network unavailable");
          }
        },
      );
      const loop = connectLoop(deps, stop.signal, () => {});
      await vi.advanceTimersByTimeAsync(2000);
      expect(attempts).toBe(2);
      await loop;
    } finally {
      stop.abort();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("keeps trying through a short outage, then backs off when no connection was accepted", () => {
    const delays = (remainingMs: number) => {
      const out: number[] = [];
      let delay = 1000;
      for (let tries = 0; tries < 8; tries++) {
        delay = nextConnectDelay(delay, 0, remainingMs);
        remainingMs -= delay;
        out.push(delay);
      }
      return out;
    };
    expect(delays(FAST_RETRY_WINDOW_MS)).toEqual([2000, 3000, 3000, 3000, 3000, 3000, 3000, 3000]);
    expect(delays(5000)).toEqual([2000, 3000, 6000, 12000, 24000, 48000, 60000, 60000]);
    expect(delays(0)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    // A connection that held for a minute was healthy: the next try starts fast again.
    expect(nextConnectDelay(60_000, 61_000, FAST_RETRY_WINDOW_MS)).toBe(1000);
    expect(FAST_RETRY_MS).toBe(3000);
  });
});

it("reports both the Site origin and the gate that fronts it", async () => {
  const origin = {
    kind: "tunnel" as const,
    cardId: C("app"),
    hostname: "app.example.com",
    service: { kind: "unix" as const, path: "/app/site.sock" },
  };
  const host = new PluginHost([
    { ...demo, name: "site", capability: { workload: ["site"] }, ops: {}, exposures: () => [origin] },
  ]);
  const { worker } = await setup({ host, extra: { tunnelPort: 4000 } });
  await handshake(worker);
  expect((await worker.next("exposures")).exposures).toEqual([
    { ...origin, service: { kind: "port", port: 4000 }, siteSocket: origin.service.path },
  ]);
});

it("points managed tunnel traffic at the lease gate and keeps Sessions at their proof endpoint", async () => {
  const route = {
    kind: "tunnel" as const,
    cardId: C("app"),
    hostname: "app.example.com",
    service: { kind: "port" as const, port: 3000 },
  };
  const session = {
    ...route,
    cardId: C("m1"),
    hostname: "kitshn-s-m1.example.com",
    service: { kind: "port" as const, port: 3131 },
  };
  const host = new PluginHost([
    { ...demo, exposures: () => [{ ...route, httpHostHeader: "localhost" }] },
    { name: "exec", version: "1", capability: { targets: ["place"] }, ops: {}, exposures: () => [session] },
  ]);
  const { worker } = await setup({ host, extra: { tunnelPort: 4000 } });
  await handshake(worker);
  const first = await worker.next("exposures");
  expect(first.exposures).toEqual([{ ...route, service: { kind: "port", port: 4000 } }]);
  expect((await worker.next("exposures", worker.texts.indexOf(first) + 1)).exposures).toEqual([session]);
});

it("reports application only once the whole lease lands, and ignores a stale one", async () => {
  const wait = Promise.withResolvers<void>();
  let failed = false;
  const grants = new GrantTable(),
    access = new AccessTable(),
    reach = new ReachTable(() => true);
  const policy = new MachinePolicy({
    grants,
    access,
    reach,
    close: () => {},
    log: () => {},
    sync: async () => {
      if (failed) throw new Error("LAN port busy");
      await wait.promise;
    },
  });
  onTestFinished(() => policy.clear());
  const { worker } = await setup({ extra: { access, policy } });
  await handshake(worker);
  const issuedAt = Date.now();
  const snapshot = {
    type: "grants",
    tables: [{ cardId: "app", public: true, rows: [] }],
    hash: "first",
    places: [],
    policy: {
      revision: 7,
      issuedAt,
      expiresAt: issuedAt + 120000,
      teamDomain: "team.example",
      cards: [
        {
          cardId: "app",
          audiences: [
            {
              aud: "app",
              passkey: false,
              passkeyAfter: Math.floor(issuedAt / 1000) - 20,
              passkeyBefore: Math.floor(issuedAt / 1000),
            },
          ],
        },
      ],
      peers: [{ cardId: "peer", address: "peer.example", machineId: "m" }],
      transitions: [],
      revoked: [],
    },
  };
  worker.send(snapshot);
  await until(() => grants.hash === "7", "the local policy");
  expect(worker.texts.filter((m) => m.type === "policy-applied")).toEqual([]);
  access.requestCheck?.();
  expect(await worker.next("policy-refresh")).toEqual({ type: "policy-refresh", checkAccess: true });
  wait.resolve();
  expect(await worker.next("policy-applied")).toEqual({
    type: "policy-applied",
    revision: 7,
    supportsLeaseExtend: true,
  });
  const expiresAt = Date.now() + 120000;
  worker.send({ type: "policy-lease", revision: 7, expiresAt });
  await until(() => grants.validUntil === expiresAt, "lease extended");
  worker.send({ ...snapshot, tables: [], policy: { ...snapshot.policy, revision: 6 } });
  worker.send({ type: "op", id: "done", op: "demo.fail", cardId: null, caller: owner, input: null });
  await worker.next("result");
  expect(grants.size).toBe(1);
  expect(reach.list()).toEqual(snapshot.policy.peers);
  expect(access.audiences(C("app"))).toEqual(snapshot.policy.cards[0]!.audiences);
  expect(worker.texts.filter((m) => m.type === "policy-applied")).toHaveLength(1);
  failed = true;
  const from = worker.texts.length;
  worker.send({ ...snapshot, policy: { ...snapshot.policy, revision: 8 } });
  await until(() => grants.hash === "8", "the failed application");
  failed = false;
  worker.send({ ...snapshot, policy: { ...snapshot.policy, revision: 9 } });
  expect(await worker.next("policy-applied", from)).toEqual({
    type: "policy-applied",
    revision: 9,
    supportsLeaseExtend: true,
  });
});

it("asks for the next lease one keepalive and an answer before a short one ends", async () => {
  // Any keepalive can come just too early, and the next one is 30 s later.
  expect(ASK_BEFORE_MS).toBeGreaterThan(KEEPALIVE_MS + 10_000);
  // A whole lease is still renewed after a minute.
  expect(LEASE_MS - ASK_BEFORE_MS).toBeGreaterThan(POLICY_REFRESH_MS + 5000);
  const targets = { grants: new GrantTable(), access: new AccessTable(), reach: new ReachTable(() => true) };
  const policy = new MachinePolicy({ ...targets, close: () => {}, log: () => {}, sync: async () => {} });
  onTestFinished(() => policy.clear());
  const { worker } = await setup({ extra: { access: targets.access, policy, keepaliveMs: 20 } });
  await handshake(worker);
  const issuedAt = Date.now();
  const lists = { cards: [], peers: [], transitions: [], revoked: [] };
  const expiresAt = issuedAt + ASK_BEFORE_MS + 400;
  worker.send({
    type: "grants",
    tables: [],
    hash: "short",
    places: [],
    policy: { revision: 7, issuedAt, expiresAt, teamDomain: "team.example", ...lists },
  });
  await worker.next("policy-applied");
  await Bun.sleep(100);
  expect(worker.texts.filter(({ type }) => type === "policy-refresh")).toEqual([]);
  expect(await worker.next("policy-refresh")).toEqual({ type: "policy-refresh", revision: 7 });
});

it("names the state folder of a card, and starts its revisions again for a join", async () => {
  const data = tempFolder();
  const identity = { server: "https://kit.example", machineId: "m1" };
  // A join on a computer that never had this card leaves no folder: the first daemon names it.
  restartRevisions(data, identity);
  expect(readdirSync(data)).toEqual([]);
  const first = recoveryFiles(data, identity);
  expect(first.installation).not.toBe(FIRST_INSTALLATION);
  first.cursor.write(9);
  restartRevisions(data, identity);
  const again = recoveryFiles(data, identity);
  expect([again.installation, again.cursor.read()]).toEqual([first.installation, 0]);
  // Another card or a deleted folder is another installation.
  expect(recoveryFiles(data, { ...identity, machineId: "m2" }).installation).not.toBe(first.installation);
  rmSync(first.folder, { recursive: true });
  expect(recoveryFiles(data, identity).installation).not.toBe(first.installation);
  // A machine that worked before its daemon knew names.
  rmSync(join(first.folder, "installation"));
  first.cursor.write(9);
  expect(recoveryFiles(data, identity).installation).toBe(FIRST_INSTALLATION);

  const { worker } = await setup({ extra: { installation: "here" } });
  await handshake(worker);
  expect(await worker.next("status")).toMatchObject({ installation: "here" });
});
it("isolates policy revisions and results across joins and recovers the original identity", async () => {
  const data = tempFolder();
  const identity = { server: "https://kit.example", machineId: "m1" };
  const files = recoveryFiles(data, identity);
  files.cursor.write(3000000);
  const first = await setup({ extra: { jobHub: new JobHub(files) } });
  await handshake(first.worker);
  first.worker.send({
    type: "job",
    id: 2,
    command: {
      kind: "restore",
      cardId: "app",
      runId: "r1",
      beforeRunId: "r2",
      password: "not-persisted",
      paths: ["data"],
    },
  });
  const result = await first.worker.next("jobResult");
  first.connection().close();
  expect(readFileSync(files.results, "utf8")).not.toContain("not-persisted");
  for (const other of [
    { ...identity, machineId: "m2" },
    { ...identity, server: "https://other.example" },
  ]) {
    const foreign = recoveryFiles(data, other);
    expect(foreign.cursor.read()).toBe(0);
    foreign.cursor.write(1);
    const joined = await setup({ extra: { jobHub: new JobHub(foreign) } });
    await handshake(joined.worker);
    expect(joined.worker.texts.filter((message) => message.type === "jobResult")).toEqual([]);
    joined.connection().close();
  }
  const recovered = recoveryFiles(data, { ...identity, server: "https://KIT.example:443/" });
  expect(recovered.cursor.read()).toBe(3000000);
  const next = await setup({ extra: { jobHub: new JobHub(recovered) } });
  await handshake(next.worker);
  expect(await next.worker.next("jobResult")).toEqual(result);
  next.worker.send({ type: "result-ack", id: 2 });
  await until(() => readFileSync(files.results, "utf8") === "[]", "the receipt");
});

it("connects without the pending results when their file is broken, and says so", async () => {
  const files = recoveryFiles(tempFolder(), { server: "https://kit.example", machineId: "m1" });
  writeFileSync(files.results, '[{"type":"jobRes');
  const lines: string[] = [];
  const { worker } = await setup({ extra: { jobHub: new JobHub(files, (line) => lines.push(line)) } });
  await handshake(worker);
  expect(lines).toEqual([expect.stringContaining("Cannot read the pending Job results")]);
});

it("names the jobs that did not end in each status, also after a reconnect, and none after a restart", async () => {
  const files = recoveryFiles(tempFolder(), { server: "https://kit.example", machineId: "m1" });
  const jobHub = new JobHub(files);
  const go = Promise.withResolvers<{ ok: boolean; output: string }>();
  const jobs: JobRunner = { run: () => go.promise };
  const first = await setup({ jobs, extra: { jobHub } });
  await handshake(first.worker);
  expect(await first.worker.next("status")).toMatchObject({ jobs: [] });
  const command = {
    kind: "backup",
    cardId: "app",
    runId: "r1",
    password: "secret",
    bucketBytes: 0,
    prune: false,
  };
  for (const id of [2, 3]) first.worker.send({ type: "job", id, command });
  await until(() => jobHub.unfinished().length === 2, "the jobs");
  first.connection().close();
  const again = await setup({ jobs, extra: { jobHub } });
  await handshake(again.worker);
  expect(await again.worker.next("status")).toMatchObject({ jobs: [2, 3] });
  go.resolve({ ok: true, output: "done" });
  await until(
    () => again.worker.texts.filter(({ type }) => type === "jobResult").length === 2,
    "the results",
  );
  again.worker.send({ type: "result-ack", id: 2 });
  await until(() => jobHub.unfinished().length === 1, "the receipt");
  again.connection().close();
  // The result that nobody confirmed is on the disk. What the daemon still worked on would not be.
  const restarted = await setup({ extra: { jobHub: new JobHub(files) } });
  await handshake(restarted.worker);
  expect(await restarted.worker.next("status")).toMatchObject({ jobs: [3] });
  restarted.connection().close();
});

it("replays an offline update failure before status until acknowledged, but never replays a swap", async () => {
  const files = recoveryFiles(tempFolder(), { server: "https://kit.example", machineId: "m1" });
  const jobHub = new JobHub(files);
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<{ ok: boolean; output: string }>();
  const first = await setup({
    extra: { jobHub },
    jobs: {
      run: async () => {
        started.resolve();
        return done.promise;
      },
    },
  });
  const command = { kind: "update", version: "123456789abc" };
  await handshake(first.worker);
  first.worker.send({ type: "job", id: 42, command });
  await started.promise;
  first.connection().close();
  await first.closed;
  const result = { ok: false, output: "download failed" };
  done.resolve(result);
  await until(() => existsSync(files.results), "the offline failure");
  const failure = { type: "jobResult", id: 42, result, updateVersion: command.version };
  expect(JSON.parse(readFileSync(files.results, "utf8"))).toEqual([failure]);
  const reconnect = await setup({ extra: { jobHub } });
  await handshake(reconnect.worker);
  const messages = reconnect.worker.texts;
  expect(messages.indexOf(await reconnect.worker.next("jobResult"))).toBeLessThan(
    messages.indexOf(await reconnect.worker.next("status")),
  );
  expect(await reconnect.worker.next("jobResult")).toEqual(failure);
  reconnect.connection().close();
  const restarted = await setup({ extra: { jobHub: new JobHub(files) } });
  await handshake(restarted.worker);
  expect(await restarted.worker.next("jobResult")).toEqual(failure);
  restarted.worker.send({ type: "result-ack", id: 42 });
  await until(() => readFileSync(files.results, "utf8") === "[]", "the update receipt");
  const from = restarted.worker.texts.length;
  restarted.worker.send({ type: "job", id: 43, command });
  expect(await restarted.worker.next("jobResult", from)).toEqual({
    type: "jobResult",
    id: 43,
    result: { ok: true, output: "done" },
  });
  expect(readFileSync(files.results, "utf8")).toBe("[]");
});
