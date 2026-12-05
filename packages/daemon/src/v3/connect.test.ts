import {
  connectText,
  fingerprintOf,
  newMachineKey,
  verifyText,
  type MachinePrivateKey,
} from "@kitshn/edge/machine";
import type { ServerWebSocket } from "bun";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  type ConnectionDeps,
  type JobRunner,
  type MachineIdentity,
  ExposureOutcomes,
  PluginStates,
  PROTOCOL_ERROR,
  connect,
} from "./connect.ts";
import { readIdentity } from "./daemon.ts";
import { AccessTable, GrantTable } from "./grants.ts";
import { ReachTable } from "./link.ts";
import { type MachinePlugin, PluginHost } from "./plugin.ts";
import {
  V3_PROTOCOL,
  decodeDaemonMessage,
  decodeFrame,
  type DaemonV3Message,
  type JobCommand,
} from "./protocol.ts";
import { C, owner, tempFolder, until } from "./testkit.ts";

/** A Worker that records what the daemon sends and lets the test send to it. */
function fakeWorker() {
  const texts: DaemonV3Message[] = [];
  const frames: Array<{ stream: number; text: string }> = [];
  const seen: { headers: Headers | null; closed: number | null } = { headers: null, closed: null };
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
      message(_ws, message) {
        if (typeof message === "string") texts.push(decodeDaemonMessage(JSON.parse(message)));
        else {
          const { stream, bytes } = decodeFrame(new Uint8Array(message));
          frames.push({ stream, text: new TextDecoder().decode(bytes) });
        }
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
    frames,
    seen,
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
    "demo.tail": {
      mode: "stream",
      level: "use",
      async run(context, sink) {
        sink.write(new TextEncoder().encode("one\n"));
        sink.write(new TextEncoder().encode("two\n"));
        if ((context.input as { follow: boolean }).follow)
          await new Promise((resolve) => sink.signal.addEventListener("abort", resolve));
      },
    },
  },
};

async function setup(
  options: {
    key?: MachinePrivateKey | null;
    jobs?: JobRunner;
    identity?: (server: string) => MachineIdentity;
    onAccepted?: ConnectionDeps["onAccepted"];
    host?: PluginHost;
    exposures?: ExposureOutcomes;
  } = {},
) {
  const worker = fakeWorker();
  const key = options.key === undefined ? await newMachineKey() : options.key;
  const grants = new GrantTable();
  const states = new PluginStates();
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
    os: "test",
    host: options.host ?? new PluginHost([demo]),
    grants,
    access: new AccessTable(),
    reach: new ReachTable(),
    states,
    jobs: options.jobs ?? { run: async () => ({ ok: true, output: "done" }) },
    log: () => {},
    ...(options.onAccepted === undefined ? {} : { onAccepted: options.onAccepted }),
    ...(options.exposures === undefined ? {} : { exposures: options.exposures }),
  };
  let connection: Parameters<NonNullable<Parameters<typeof connect>[1]>>[0] | null = null;
  const closed = connect(deps, (opened) => (connection = opened));
  await until(worker.open, "the WebSocket");
  return { worker, key, grants, states, closed, connection: () => connection! };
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
  it("opens with the Access token, signs the challenge for this host and names protocol 3", async () => {
    const { worker, key } = await setup();
    const answer = await handshake(worker);
    expect(worker.seen.headers?.get("cf-access-client-id")).toBe("cid");
    expect(worker.seen.headers?.get("cf-access-client-secret")).toBe("secret");
    expect(answer.protocol).toBe(V3_PROTOCOL);
    expect(await verifyText(key!.x, connectText(worker.server, "m1", "c-123"), answer.signature)).toBe(true);
    const status = await worker.next("status");
    expect(status.plugins).toEqual([
      {
        plugin: "demo",
        version: "1.0.0",
        external: false,
        ops: [
          { name: "demo.echo", mode: "call", level: "use" },
          { name: "demo.wait", mode: "call", level: "use" },
          { name: "demo.fail", mode: "call", level: "use" },
          { name: "demo.tail", mode: "stream", level: "use" },
        ],
      },
    ]);
    expect((await worker.next("exposures")).exposures).toHaveLength(1);
  });

  it("gives status only without a key, and closes on a message before accepted", async () => {
    const { worker, closed } = await setup({ key: null });
    worker.send({ type: "challenge", challenge: "c", fingerprint: null });
    worker.send({ type: "grants", tables: [], hash: "h" });
    expect(await closed).toBe(PROTOCOL_ERROR);
    expect(worker.texts.some((message) => message.type === "answer")).toBe(false);
  });

  it("signs with a key from kitshn join or rekey once the challenge names it, and makes it machine.key", async () => {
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
    writeFileSync(`${keyFile}.next`, JSON.stringify(await newMachineKey()));
    const { worker } = await setup({ identity: (server) => readIdentity({ machineFile, keyFile, server }) });
    worker.send({ type: "challenge", challenge: "c-2", fingerprint: await fingerprintOf(current.x) });
    const answer = await worker.next("answer");
    expect(await verifyText(current.x, connectText(worker.server, "m1", "c-2"), answer.signature)).toBe(true);
    expect(JSON.parse(readFileSync(`${keyFile}.rekey`, "utf8"))).toEqual(refused);
    // A kitshn 2 rotation that kitshn never took goes (K-1705).
    expect(existsSync(`${keyFile}.next`)).toBe(false);
  });

  it("closes on a message that does not decode", async () => {
    const { worker, closed } = await setup();
    await handshake(worker);
    worker.send({ type: "op", id: "1", op: "not an op" });
    expect(await closed).toBe(PROTOCOL_ERROR);
  });
});

describe("/connect after accepted", () => {
  it("syncs the grant table and the plugin state", async () => {
    const { worker, grants, states } = await setup();
    await handshake(worker);
    worker.send({
      type: "grants",
      tables: [
        {
          cardId: "app",
          public: false,
          rows: [
            { leafId: "ann", verifier: "person", externalId: "ann@x.io", level: "use", needsPasskey: false },
          ],
        },
      ],
      hash: "h1",
    });
    worker.send({ type: "state", plugin: "demo", blob: { want: 1 }, rev: "r1" });
    worker.send({ type: "state", plugin: "demo", blob: { all: 1 }, rev: "s1", scope: "shared" });
    await until(() => grants.hash === "h1" && states.get("demo", "shared") !== null);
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
    expect(accepted).toEqual([{ machineName: "Kitchen Mac", zone: "example.com" }]);
  });

  it("sends the v2 sites in their own legacy bucket, with the zone of the accept (#348)", async () => {
    let zone: string | null = null;
    const legacy = () =>
      zone === null
        ? []
        : [
            {
              kind: "tunnel" as const,
              cardId: C("live-m1-web"),
              hostname: `web.${zone}`,
              service: { kind: "port" as const, port: 80 },
            },
          ];
    const { worker } = await setup({
      host: new PluginHost([demo], legacy),
      onAccepted: (handshake) => (zone = handshake.zone),
    });
    worker.send({ type: "challenge", challenge: "c-123", fingerprint: "fp" });
    await worker.next("answer");
    worker.send({ type: "accepted", fingerprint: "fp", protocol: V3_PROTOCOL, zone: "example.com" });
    await until(
      () => worker.texts.filter((message) => message.type === "exposures").length >= 2,
      "both exposure buckets",
    );
    const buckets = worker.texts.filter((message) => message.type === "exposures");
    expect(buckets).toEqual([
      {
        type: "exposures",
        plugin: "demo",
        exposures: [
          {
            kind: "tunnel",
            cardId: "app",
            hostname: "app.example.com",
            service: { kind: "port", port: 3000 },
          },
        ],
      },
      {
        type: "exposures",
        plugin: "legacy",
        exposures: [
          {
            kind: "tunnel",
            cardId: "live-m1-web",
            hostname: "web.example.com",
            service: { kind: "port", port: 80 },
          },
        ],
      },
    ]);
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
      stream: async () => {},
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
      stream: async () => {},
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

  it("re-emits an external plugin's exposures if it disconnected while offline and reconnected after accepted", async () => {
    const host = new PluginHost([demo]);
    const external = {
      name: "t3",
      version: "1.0.0",
      ops: [],
      call: async () => null,
      stream: async () => {},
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

  it("reads a reach push with the kind and level of each peer, and one from before them", async () => {
    const { worker, closed } = await setup();
    await handshake(worker);
    const peer = { cardId: "peer", machineId: "m2", address: "peer.example.com" };
    worker.send({ type: "reach", peers: [{ ...peer, kind: "t3-app", level: "use" }], hash: "r1" });
    worker.send({ type: "reach", peers: [peer], hash: "r2" });
    worker.send({ type: "op", id: "after", op: "demo.echo", cardId: null, caller: owner, input: null });
    await worker.next("result");
    expect(await Promise.race([closed, Promise.resolve("open")])).toBe("open");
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
    worker.send({
      type: "grants",
      tables: [
        {
          cardId: "mac-bbec10",
          public: false,
          rows: leaves.map((leaf) => ({ ...leaf, verifier: "person", level: "use", needsPasskey: false })),
        },
      ],
      hash: "imported",
    });
    await until(() => grants.hash === "imported", "the imported grants");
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

  it("multiplexes streams as binary frames, ends them, and stops a stream that the Worker closes", async () => {
    const { worker } = await setup();
    await handshake(worker);
    worker.send({
      type: "stream-open",
      stream: 7,
      op: "demo.tail",
      cardId: "app",
      caller: owner,
      input: { follow: false },
    });
    worker.send({
      type: "stream-open",
      stream: 8,
      op: "demo.tail",
      cardId: "app",
      caller: owner,
      input: { follow: true },
    });
    const end = await worker.next("stream-end");
    expect(end).toEqual({ type: "stream-end", stream: 7, error: null });
    await until(() => worker.frames.filter((frame) => frame.stream === 8).length === 2);
    expect(worker.frames.filter((frame) => frame.stream === 7).map((frame) => frame.text)).toEqual([
      "one\n",
      "two\n",
    ]);
    worker.send({ type: "stream-close", stream: 8 });
    worker.send({ type: "op", id: "after", op: "demo.echo", cardId: null, caller: owner, input: null });
    await until(() => worker.texts.some((message) => message.type === "result"));
    // A stream that the Worker closed gets no end.
    expect(worker.texts.filter((message) => message.type === "stream-end")).toHaveLength(1);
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
