import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { signAttestation, signPluginCall } from "../src/core/attest.ts";
import { connectText, fingerprintOf, newMachineKey, signText } from "../src/core/machine.ts";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import {
  addMemberEdge,
  getCard,
  getJob,
  getMember,
  getPluginKv,
  membersOf,
  putCard,
  putMember,
  putCfObject,
  putPluginKv,
  putWire,
  removeMemberEdge,
  type Json,
} from "../src/v3/db/store.ts";
import {
  ConnectBridge,
  DAEMON_EXPOSURES_KIND,
  DAEMON_TAG,
  type ConnectConfig,
} from "../src/v3/kernel/connect.ts";
import {
  ACCESS_APPS_MS,
  listedAccessApps,
  reconcileCloudflare,
  placedTunnels,
  type CloudflareConfig,
} from "../src/v3/kernel/cloudflare.ts";
import { attestedGroupId } from "../src/v3/kernel/do.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { BACKOFF_BASE_MS } from "../src/v3/reconcile/engine.ts";
import type { AccessAppListing } from "../src/v3/reconcile/plan.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import type { Machine } from "../src/core/machine.ts";
import { backupPassword } from "../src/v3/kernel/backup.ts";
import { V3_PROTOCOL, encodeFrame } from "../../daemon/src/v3/protocol.ts";
import type { V3State } from "../src/v3/kernel/state.ts";
import type { PluginsList, StateSummary } from "../src/core/reads.ts";
import { routeKernel } from "../src/v3/kernel/router.ts";
import worker, { ProductionKitshnV3, type V3Env, v3Verifier } from "../src/v3/worker.ts";
import { ADMIN_RESOURCE_ID, type Actor, type Circle, type Resource, actorIdOf } from "../src/core/model.ts";
import { seed } from "../src/core/seed.ts";
import { getMeta, putMeta } from "../src/v3/db/store.ts";
import { SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { TAB_TAG } from "../src/v3/kernel/do.ts";
import { MACHINE_OFFLINE_GRACE_MS, OFFLINE_SINCE_KEY } from "../src/v3/kernel/parity.ts";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { DAILY_BACKUP_DAY_KEY } from "../src/v3/kernel/backup.ts";
import { IMPORTED_KEY, NATIVE_UPGRADE_KEY } from "../src/v3/migrate/import.ts";
import { routeAgent } from "../src/v3/kernel/agent-compat.ts";
import { serveHost } from "../src/v3/worker.ts";
import { migrate } from "../src/worker/migrations.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

/** WP5.2A: the production v3 Worker end to end, with the demo map, real Access tokens and a fake daemon. */

const v3Env = env as unknown as V3Env;
const HOST = "kit.example.com";
const MACHINE_CLIENT_ID = "vps-1.access";
const MACHINE2_CLIENT_ID = "vps-2.access";

type Who = "dev" | "owner" | "partner" | "machine" | "machine2";
type MachineWho = Extract<Who, "machine" | "machine2">;

/** A request of `who`. `dev` is the localhost dev identity (owner@example.com), which also seeds the demo map. */
async function request(who: Who, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (who === "owner" || who === "partner")
    headers.set("cf-access-jwt-assertion", await accessToken("admin-aud", { email: `${who}@example.com` }));
  if (who === "machine" || who === "machine2")
    headers.set(
      "cf-access-jwt-assertion",
      await accessToken("connect-aud", {
        common_name: who === "machine" ? MACHINE_CLIENT_ID : MACHINE2_CLIENT_ID,
      }),
    );
  const origin = who === "dev" ? "http://localhost" : `https://${HOST}`;
  return new Request(`${origin}${path}`, { ...init, headers });
}

const send = async (who: Who, path: string, init: RequestInit = {}) =>
  worker.fetch(await request(who, path, init), v3Env);

const op = async (who: Who, name: string, input: unknown) => {
  const response = await send(who, `/op/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: (await response.json()) as { ok: boolean; data?: unknown } };
};

const state = async (who: Who) => {
  const response = await send(who, "/api/state");
  expect(response.status).toBe(200);
  return (await response.json()) as V3State;
};

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Seeds the demo map through a localhost request, then gives the place `vps-1` the machine of the in-place importer:
 * its service token and a new key. Returns the private key, as the daemon keeps it.
 */
async function seedWithMachine() {
  await state("dev");
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
    const sql = durable.storage.sql;
    const place = getCard(sql, "vps-1");
    if (place === null) throw new Error("the demo map has no vps-1");
    putCard(sql, {
      ...place,
      body: {
        name: "vps-1",
        machine: { clientId: MACHINE_CLIENT_ID, key: { kind: "public", publicKey: key.x, fingerprint } },
      },
    });
  });
  return key;
}

type Message = Record<string, unknown> & { type: string };

/** A fake daemon on `/connect`: it records JSON messages and binary frames. */
async function connect(who: MachineWho = "machine") {
  const response = await send(who, "/connect", { headers: { upgrade: "websocket" } });
  const socket = response.webSocket;
  if (!socket) throw new Error(`no socket: ${response.status} ${await response.text()}`);
  socket.accept();
  const messages: Message[] = [];
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") messages.push(JSON.parse(event.data) as Message);
  });
  const next = async (type: string, after = 0) => {
    await until(() => messages.slice(after).some((message) => message.type === type), type);
    return messages.slice(after).find((message) => message.type === type)!;
  };
  return { socket, messages, next, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

/** Signs the challenge with `key`, as the daemon does (K-1704). */
async function sendAnswer(
  daemon: Awaited<ReturnType<typeof connect>>,
  key: Awaited<ReturnType<typeof newMachineKey>>,
  protocol?: string,
  placeId = "vps-1",
) {
  const challenge = await daemon.next("challenge");
  const signature = await signText(key, connectText(HOST, placeId, String(challenge["challenge"])));
  daemon.send({ type: "answer", signature, ...(protocol === undefined ? {} : { protocol }) });
}

async function answer(
  daemon: Awaited<ReturnType<typeof connect>>,
  key: Awaited<ReturnType<typeof newMachineKey>>,
  protocol?: string,
  placeId = "vps-1",
) {
  await sendAnswer(daemon, key, protocol, placeId);
  return daemon.next("accepted");
}

/** Adds the place `vps-2` with the machine of `MACHINE2_CLIENT_ID` and a new key, and returns that key. */
async function addSecondMachine() {
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
    const sql = durable.storage.sql;
    putCard(sql, {
      id: "vps-2",
      kind: "place",
      placeId: null,
      roomId: "prod",
      public: false,
      body: {
        name: "vps-2",
        machine: { clientId: MACHINE2_CLIENT_ID, key: { kind: "public", publicKey: key.x, fingerprint } },
      },
    });
    putMember(sql, {
      id: "vps-2",
      kind: "leaf",
      verifier: "place",
      externalId: "vps-2",
      body: { name: "vps-2" },
    });
  });
  return key;
}

beforeEach(() => stubAccessCerts());

describe("demo map and per-viewer state", () => {
  it("seeds the demo map on localhost and shows the owner the whole graph", async () => {
    const owner = await state("dev");
    expect(owner.rooms.map((room) => room.id).sort()).toEqual(
      ["databases", "dev", "family", PRIVATE_ROOM_ID, "prod"].sort(),
    );
    expect(owner.cards.map((card) => card.id)).toContain("my-secrets");
    expect(owner.members.map((member) => member.kind === "leaf" && member.externalId)).toContain(
      "owner@example.com",
    );
    expect(owner.pendingAsksCount).toBe(2);
    // The same person through Access on the real host sees the same map.
    expect((await state("owner")).cards.length).toBe(owner.cards.length);
  });

  it("shows a non-admin only what they reach, and no other person", async () => {
    await state("dev");
    const partner = await state("partner");
    expect(partner.rooms.map((room) => room.id).sort()).toEqual(["family", "prod"]);
    expect(partner.cards.map((card) => card.id).sort()).toEqual(["groceries", "minecraft", "photos"]);
    expect(partner.wires.map((wire) => wire.id).sort()).toEqual([
      "w-household-family",
      "w-partner-minecraft",
    ]);
    const people = partner.members.flatMap((member) => (member.kind === "leaf" ? [member.externalId] : []));
    expect(people).toEqual(["partner@example.com"]);
    expect(partner.memberEdges).toEqual([{ setId: "household", memberId: "partner" }]);
    expect(partner.uiLayout).toEqual({});
  });

  it("refuses a caller with no identity on the real host", async () => {
    expect((await worker.fetch(new Request(`https://${HOST}/api/state`), v3Env)).status).toBe(401);
  });
});

describe("Asks", () => {
  it("serves an Ask at /api/asks/:askId and at the /asks/:askId alias", async () => {
    await state("dev");
    const api = await send("dev", "/api/asks/ask-groceries-public");
    const alias = await send("dev", "/asks/ask-groceries-public");
    expect(api.status).toBe(200);
    expect(alias.status).toBe(200);
    expect(await alias.json()).toEqual(await api.json());
    // An Ask that the viewer neither made nor can answer reads as missing on both routes.
    expect((await send("partner", "/asks/ask-groceries-public")).status).toBe(404);
  });
});

/** Waits until the Durable Object has processed the daemon's `status` message (not just `hello`'s `grants`). */
async function waitDaemonStatus(placeId: string, minPlugins = 1) {
  for (let i = 0; i < 100; i++) {
    const res = await send("owner", "/api/plugins");
    if (res.status === 200) {
      const list = (await res.json()) as PluginsList;
      const machine = list.machines.find((m) => m.placeId === placeId);
      if (machine?.connected && machine.version !== null && machine.plugins.length >= minPlugins) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for daemon status on ${placeId}`);
}

describe("/connect", () => {
  it("accepts a v3 daemon, pushes its grant table, and pushes it again after a graph change", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    const accepted = await answer(daemon, key, "3.0.0");
    expect(accepted).toMatchObject({ protocol: V3_PROTOCOL, fingerprint: await fingerprintOf(key.x) });
    const grants = await daemon.next("grants");
    const tables = grants["tables"] as { cardId: string; public: boolean }[];
    expect(tables.map((table) => table.cardId).sort()).toEqual(["groceries", "minecraft"]);

    const seen = daemon.messages.length;
    expect((await op("owner", "card.set_public", { cardId: "minecraft", public: true })).status).toBe(200);
    const pushed = await daemon.next("grants", seen);
    expect(pushed["hash"]).not.toBe(grants["hash"]);
    expect((pushed["tables"] as typeof tables).find((table) => table.cardId === "minecraft")?.public).toBe(
      true,
    );
    daemon.socket.close();
  });

  it("starts an offline episode when the last socket of an accepted daemon closes", async () => {
    const key = await seedWithMachine();
    const object = v3Env.KITSHN.getByName("kitshn");
    const since = () =>
      runInDurableObject(
        object,
        (_, durable) =>
          JSON.parse(getMeta(durable.storage.sql, OFFLINE_SINCE_KEY) ?? "{}") as Record<string, number>,
      );
    // The tests share one object, so an earlier test can leave an older episode of this machine.
    const episode = async () => (await since())["vps-1"] ?? 0;
    // A socket that never answers the challenge was never online.
    const start = Date.now();
    const refused = await connect();
    await refused.next("challenge");
    refused.socket.close();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    expect(await episode()).toBeLessThan(start);
    daemon.socket.close();
    let at = 0;
    for (let tries = 0; tries < 100 && at < start; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      at = await episode();
    }
    expect(at).toBeGreaterThanOrEqual(start);
    // The alarm runs at the end of the grace time at the latest.
    const alarm = await runInDurableObject(object, (_, durable) => durable.storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(at + MACHINE_OFFLINE_GRACE_MS);

    // An accepted socket closing while a sibling socket is still mid-challenge still starts an offline episode.
    const live = await connect();
    await answer(live, key, "3.0.0");
    const pending = await connect();
    await pending.next("challenge");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const secondStart = Date.now();
    live.socket.close();
    let secondAt = at;
    for (let tries = 0; tries < 100 && secondAt <= at; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      secondAt = await episode();
    }
    expect(secondAt).toBeGreaterThanOrEqual(secondStart);
    expect(secondAt).toBeGreaterThan(at);
    pending.socket.close();
  });

  it("gives a daemon of protocol 2 only its update job (K-627)", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key);
    daemon.send({ type: "status", status: { version: "2.9.0", os: "linux" } });
    const job = await daemon.next("job");
    expect(job["command"]).toEqual({ kind: "update", version: v3Env.KITSHN_VERSION });
    expect(daemon.messages.some((message) => message.type === "grants")).toBe(false);
    daemon.socket.close();
  });

  it("refuses a daemon whose answer carries a wrong signature", async () => {
    await seedWithMachine();
    const daemon = await connect();
    const closed = new Promise<number>((resolve) =>
      daemon.socket.addEventListener("close", (event) => resolve(event.code)),
    );
    await sendAnswer(daemon, await newMachineKey(), "3.0.0");
    expect(await closed).toBe(4400);
    expect(daemon.messages.some((message) => message.type === "accepted")).toBe(false);
  });

  it("forwards machine ops after the one rule, and streams their bytes", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          ops: [
            { name: "compose.logs", mode: "call", level: "use" },
            { name: "compose.logs_live", mode: "stream", level: "use" },
            { name: "compose.remove", mode: "call", level: "control" },
          ],
        },
      ],
    });
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "op")
        daemon.send({
          type: "result",
          id: message["id"],
          ok: true,
          data: { text: `logs of ${String(message["cardId"])}` },
        });
      if (message.type === "stream-open") {
        const stream = Number(message["stream"]);
        daemon.socket.send(encodeFrame(stream, new TextEncoder().encode("line 1\n")));
        daemon.send({ type: "stream-end", stream, error: null });
      }
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1");

    // partner holds `family` at `use` through the household set.
    const logs = await op("partner", "compose.logs", { cardId: "groceries", tail: 10 });
    expect(logs).toEqual({ status: 200, body: { ok: true, data: { text: "logs of groceries" } } });
    const forwarded = daemon.messages.find((message) => message.type === "op")!;
    expect(forwarded).toMatchObject({
      op: "compose.logs",
      cardId: "groceries",
      caller: { leafId: "partner", verifier: "person", externalId: "partner@example.com" },
      input: { cardId: "groceries", tail: 10 },
    });

    const live = await send("partner", "/op/compose.logs_live", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cardId: "groceries" }),
    });
    expect(live.status).toBe(200);
    expect(new TextDecoder().decode(await live.arrayBuffer())).toBe("line 1\n");

    // `control` is more than `use`: the rule refuses before anything reaches the daemon.
    const ops = daemon.messages.filter((message) => message.type === "op").length;
    const remove = await op("partner", "compose.remove", { cardId: "groceries", volumes: false });
    expect(remove.status).toBe(403);
    expect(daemon.messages.filter((message) => message.type === "op").length).toBe(ops);

    // A card that no connected machine runs reads as an unknown op.
    expect((await op("owner", "compose.logs", { cardId: "photos", tail: 10 })).status).toBe(404);
    daemon.socket.close();
  });

  it("runs a built-in machine op that lowers access during a lockdown, and no other machine op (K-1504)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const key = await seedWithMachine();
    // A card of the external plugin `t3` on the same machine.
    await runInDurableObject(object, (_, durable) =>
      putCard(durable.storage.sql, {
        id: "t3-box",
        kind: "t3-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      }),
    );
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    const remove = { mode: "call", level: "control", lowersAccess: true } as const;
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          ops: [
            { name: "compose.deploy", mode: "call", level: "control" },
            { name: "compose.remove", ...remove },
          ],
        },
        // An external plugin cannot opt out of the pause with the same flag.
        { plugin: "t3", version: "1.2.0", external: true, ops: [{ name: "t3.remove", ...remove }] },
      ],
    });
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "op") daemon.send({ type: "result", id: message["id"], ok: true, data: null });
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 2);
    const forwarded = () => daemon.messages.filter((message) => message.type === "op").map((op) => op["op"]);

    await runInDurableObject(object, (_, durable) =>
      putMeta(durable.storage.sql, PAUSE_MODE_KEY, "lockdown"),
    );
    try {
      expect((await op("owner", "compose.deploy", { cardId: "groceries" })).status).toBe(423);
      expect((await op("owner", "t3.remove", { cardId: "t3-box" })).status).toBe(423);
      // The rule still applies during the pause: `use` is less than `control`.
      expect((await op("partner", "compose.remove", { cardId: "groceries", volumes: false })).status).toBe(
        403,
      );
      expect(forwarded()).toEqual([]);
      const removed = await op("owner", "compose.remove", { cardId: "groceries", volumes: false });
      expect(removed).toEqual({ status: 200, body: { ok: true, data: null } });
      expect(forwarded()).toEqual(["compose.remove"]);
    } finally {
      await runInDurableObject(object, (_, durable) => {
        putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off");
        durable.storage.sql.exec("DELETE FROM cards WHERE id = 't3-box'");
      });
      daemon.socket.close();
    }
  });
});
describe("plugins.list and state.read on the production Worker", () => {
  it("names the plugins that are off and why, the connected daemon with its plugins, and the runtime", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          ops: [{ name: "compose.logs", mode: "call", level: "use" }],
        },
        { plugin: "t3", version: "1.2.0", external: true, ops: [] },
      ],
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 2);
    const response = await send("owner", "/api/plugins");
    expect(response.status).toBe(200);
    const list = (await response.json()) as PluginsList;
    const edge = new Map(list.edgePlugins.map((plugin) => [plugin.name, plugin]));
    expect(edge.get("cf-access")).toMatchObject({ enabled: true });
    expect(edge.get("files")).toMatchObject({ enabled: true, cardKinds: ["file", "site"] });
    expect(edge.get("stores")).toEqual({
      name: "stores",
      scope: "edge",
      enabled: false,
      reason: "KITSHN_STORES_KEY is not set.",
      cardKinds: [],
      ops: [],
    });
    expect(edge.get("github")?.reason).toBe("GITHUB_APP_ID or GITHUB_APP_KEY is not set.");
    expect(edge.get("backup")?.ops.map((op) => op.name)).toEqual([
      "backup.run",
      "backup.restore",
      "backup.list",
    ]);
    const vps = list.machines.find((machine) => machine.placeId === "vps-1");
    expect(vps).toEqual({
      placeId: "vps-1",
      name: "vps-1",
      connected: true,
      protocol: "v3",
      version: "3.0.0",
      plugins: [
        {
          name: "compose",
          version: "3.0.0",
          scope: "builtin",
          ops: [{ name: "compose.logs", level: "use", mode: "call" }],
        },
        { name: "t3", version: "1.2.0", scope: "external", ops: [] },
      ],
    });
    expect(list.runtime).toMatchObject({
      version: v3Env.KITSHN_VERSION,
      host: HOST,
      zone: "example.com",
      reconcileEnabled: false,
      daemonUpgradeEnabled: true,
      storesConfigured: false,
      backupConfigured: true,
      githubAppConfigured: false,
      cloudflareApiConfigured: false,
      connectedMachines: 1,
    });

    // The machine's token acts as its place leaf on /op (K-1714), so `kitshn state --as-machine` reads its own part.
    const machine = await op("machine", "state.read", {});
    expect(machine.status).toBe(200);
    expect((machine.body.data as StateSummary).viewer.name).toBe("vps-1");
    expect((await send("machine", "/api/state")).status).toBe(403);
    daemon.socket.close();
  });
});

/** The `updateSent` of each daemon socket. */
const updatesSent = () =>
  runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
    durable
      .getWebSockets(DAEMON_TAG)
      .map((socket) => (socket.deserializeAttachment() as { updateSent: boolean | string }).updateSent),
  );

/** Asks `state` as a v2 daemon does (K-1710). The answer comes after every message that the Worker sent before it. */
async function askState(daemon: Awaited<ReturnType<typeof connect>>, action = "state") {
  const seen = daemon.messages.length;
  const requestId = crypto.randomUUID();
  daemon.send({ type: "ask", requestId, ask: { action, target: "" } });
  const answer = await daemon.next("askAnswer", seen);
  expect(answer["requestId"]).toBe(requestId);
  return answer;
}

/** The connect config that the production Worker builds from its env. */
const connectConfig = (overrides: Partial<V3Env>) =>
  (
    ProductionKitshnV3.prototype as unknown as { createConnect(this: { env: V3Env }): ConnectConfig }
  ).createConnect.call({ env: { ...v3Env, ...overrides } });

/**
 * Runs `scenario` with a bridge of another connect config. The Durable Object builds its bridge once, from its own
 * env, and the tests of this file share one object, so the next test gets its own bridge back.
 */
async function withBridge(config: ConnectConfig, scenario: () => Promise<void>) {
  type Bridged = { connectOnce: ConnectBridge | null | undefined };
  const stub = v3Env.KITSHN.getByName("kitshn");
  let original: Bridged["connectOnce"];
  await runInDurableObject(stub, (instance, durable) => {
    original = (instance as unknown as Bridged).connectOnce;
    (instance as unknown as Bridged).connectOnce = new ConnectBridge(durable, config, () => {});
  });
  try {
    await scenario();
  } finally {
    await runInDurableObject(stub, (instance, durable) => {
      (instance as unknown as Bridged).connectOnce = original;
      durable.storage.sql.exec("DELETE FROM meta WHERE key LIKE 'daemon-update:%'");
    });
  }
}

describe("K-627 legacy daemon update", () => {
  it("sends one update job per release and socket, and again to a socket that hibernated before the release was kept", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key);
    daemon.send({ type: "status", status: { version: "2.9.0", os: "linux" } });
    await daemon.next("job");
    expect(await updatesSent()).toEqual([v3Env.KITSHN_VERSION]);

    daemon.send({ type: "status", status: { version: "2.9.0", os: "linux" } });
    await askState(daemon);
    expect(daemon.messages.filter((message) => message.type === "job")).toHaveLength(1);

    // The attachment shape of a socket that hibernated before this change.
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
      for (const socket of durable.getWebSockets(DAEMON_TAG))
        socket.serializeAttachment({ ...(socket.deserializeAttachment() as object), updateSent: true });
    });
    const seen = daemon.messages.length;
    daemon.send({ type: "status", status: { version: "2.9.0", os: "linux" } });
    expect((await daemon.next("job", seen))["command"]).toEqual({
      kind: "update",
      version: v3Env.KITSHN_VERSION,
    });
    expect(await updatesSent()).toEqual([v3Env.KITSHN_VERSION]);
    daemon.socket.close();
  });

  it("sends no update job with KITSHN_V3_DAEMON_UPGRADE=0", async () => {
    expect(connectConfig({ KITSHN_V3_DAEMON_UPGRADE: "0" }).upgradeLegacy).toBe(false);
    expect(connectConfig({}).upgradeLegacy).toBe(true);
    expect(connectConfig({ KITSHN_V3_DAEMON_UPGRADE: "1" }).upgradeLegacy).toBe(true);

    const key = await seedWithMachine();
    await withBridge(connectConfig({ KITSHN_V3_DAEMON_UPGRADE: "0" }), async () => {
      const daemon = await connect();
      await answer(daemon, key);
      daemon.send({ type: "status", status: { version: "2.9.0", os: "linux" } });
      await askState(daemon);
      expect(daemon.messages.some((message) => message.type === "job")).toBe(false);
      expect(await updatesSent()).toEqual([false]);
      daemon.socket.close();
    });
  });
});

describe("K-627 v3 daemon update", () => {
  const OLD = "111111111111";
  const NEW = "abc123def456";
  const onRelease = (overrides: Partial<V3Env> = {}) => connectConfig({ KITSHN_VERSION: NEW, ...overrides });
  type Daemon = Awaited<ReturnType<typeof connect>>;
  const jobsOf = (daemon: Daemon) => daemon.messages.filter((message) => message.type === "job");

  /** Sends a v3 `status` and waits until the Worker kept it. `os` makes each status of a test distinct. */
  async function report(daemon: Daemon, version: string, os: string) {
    daemon.send({ type: "status", version, os, plugins: [] });
    const kept = () =>
      runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
        durable
          .getWebSockets(DAEMON_TAG)
          .some((socket) => (socket.deserializeAttachment() as { os?: string | null }).os === os),
      );
    for (let i = 0; i < 200 && !(await kept()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await kept()).toBe(true);
  }

  async function v3Daemon(key: Awaited<ReturnType<typeof newMachineKey>>) {
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    return daemon;
  }

  it("sends one update job per release and socket, and none again after a roll-back", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      const job = await daemon.next("job");
      expect(job["command"]).toEqual({ kind: "update", version: NEW });
      await report(daemon, OLD, "second");
      expect(jobsOf(daemon)).toHaveLength(1);
      expect(await updatesSent()).toEqual([NEW]);

      // The daemon installed the release, restarted, rolled back (K-629) and connects on its old release again.
      daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "Installed." } });
      const back = await v3Daemon(key);
      await report(back, OLD, "rolled-back");
      expect(jobsOf(back)).toHaveLength(0);
      back.socket.close();
    });
  });

  it("sends the update job again after a failed install, also when the result lands on a new socket", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      const job = await daemon.next("job");
      // The first socket drops before the failure arrives; the reconnected socket delivers the first job's result.
      daemon.socket.close();
      const again = await v3Daemon(key);
      // While the first attempt has no result yet, a reconnect does not loop or duplicate the job.
      await report(again, OLD, "before-result");
      expect(jobsOf(again)).toHaveLength(0);
      again.send({ type: "jobResult", id: job["id"], result: { ok: false, output: "No download." } });
      await report(again, OLD, "after-failure");
      expect(jobsOf(again)).toHaveLength(1);
      again.socket.close();
    });
  });

  it("does not loop after a roll-back even if the install jobResult was lost", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      await daemon.next("job");
      // Disconnects before jobResult reaches the Worker, then rolls back and reconnects on OLD.
      daemon.socket.close();
      const back = await v3Daemon(key);
      await report(back, OLD, "rolled-back-lost-result");
      expect(jobsOf(back)).toHaveLength(0);
      back.socket.close();
    });
  });

  it("sends no update job to a daemon from source or on the release of the Worker", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, "dev", "source");
      await report(daemon, NEW, "current");
      expect(jobsOf(daemon)).toHaveLength(0);
      expect(await updatesSent()).toEqual([false]);
      daemon.socket.close();
    });
  });

  it("sends no update job when the Worker has no release", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease({ KITSHN_VERSION: "local" }), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      expect(jobsOf(daemon)).toHaveLength(0);
      daemon.socket.close();
    });
  });

  it("sends no update job to a machine with no key (K-1708)", async () => {
    await seedWithMachine();
    const stub = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(stub, (_, durable) => {
      const place = getCard(durable.storage.sql, "vps-1");
      if (place === null) throw new Error("the demo map has no vps-1");
      putCard(durable.storage.sql, {
        ...place,
        body: { name: "vps-1", machine: { clientId: MACHINE_CLIENT_ID, key: { kind: "waiting" } } },
      });
    });
    await withBridge(onRelease(), async () => {
      const daemon = await connect();
      await daemon.next("challenge");
      daemon.send({ type: "status", status: { version: OLD, os: "keyless" } });
      const version = () =>
        runInDurableObject(stub, (_, durable) =>
          durable
            .getWebSockets(DAEMON_TAG)
            .map((socket) => (socket.deserializeAttachment() as { version: string | null }).version),
        );
      for (let i = 0; i < 200 && (await version())[0] !== OLD; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await version()).toEqual([OLD]);
      expect(jobsOf(daemon)).toHaveLength(0);
      daemon.socket.close();
    });
  });

  it("sends no update job with KITSHN_V3_DAEMON_UPGRADE=0", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease({ KITSHN_V3_DAEMON_UPGRADE: "0" }), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      expect(jobsOf(daemon)).toHaveLength(0);
      daemon.socket.close();
    });
  });

  it("sends the update job to a socket that hibernated through a release, once", async () => {
    const key = await seedWithMachine();
    // The socket reports on the Worker of its own release, then sends nothing more.
    const daemon = await v3Daemon(key);
    await withBridge(onRelease({ KITSHN_VERSION: OLD }), () => report(daemon, OLD, "before"));
    expect(jobsOf(daemon)).toHaveLength(0);
    await withBridge(onRelease(), async () => {
      const wake = () =>
        runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) =>
          (instance as unknown as { connectOnce: ConnectBridge }).connectOnce.updateDaemons(),
        );
      await wake();
      expect((await daemon.next("job"))["command"]).toEqual({ kind: "update", version: NEW });
      await wake();
      await report(daemon, OLD, "after");
      expect(jobsOf(daemon)).toHaveLength(1);
    });
    daemon.socket.close();
  });
});

describe("v2 /agent bridge (cutover)", () => {
  const AGENT_CLIENT_ID = "groceries-agent.access";

  /** A request on `/agent/*` with an Access token of the `/agent` app, as a v2 agent key or forwarding daemon sends. */
  const agent = async (
    token: { aud: string; claims: { email: string } | { common_name: string } } | null,
    path: string,
    init: RequestInit = {},
  ) => {
    const headers = new Headers(init.headers);
    if (token !== null) headers.set("cf-access-jwt-assertion", await accessToken(token.aud, token.claims));
    const response = await worker.fetch(new Request(`https://${HOST}${path}`, { ...init, headers }), v3Env);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const machineToken = { aud: "agent-aud", claims: { common_name: MACHINE_CLIENT_ID } };
  const agentToken = { aud: "agent-aud", claims: { common_name: AGENT_CLIENT_ID } };
  const logs = (token: typeof machineToken, card: string) =>
    agent(token, "/agent/logs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ card, tab: "app", text: "", from: Date.now() - 3_600_000, to: Date.now() }),
    });

  /** A v2 Worker card in Family, which the machine `vps-1` uses through a card Wire. */
  async function seedWorkerCard() {
    const key = await seedWithMachine();
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
      const sql = durable.storage.sql;
      putCard(sql, {
        id: "api",
        kind: "site.worker",
        placeId: null,
        roomId: "family",
        public: true,
        body: { name: "api", title: "api", status: "online", address: "api.example.com" },
      });
      putWire(sql, {
        id: "w-vps-api",
        targetKind: "card",
        targetId: "api",
        who: "vps-1",
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    });
    return key;
  }

  it("answers the state of a machine token, and only with the cards that its Wires give", async () => {
    await seedWorkerCard();
    const machine = await agent(machineToken, "/agent/state");
    expect(machine).toEqual({
      status: 200,
      body: {
        rights: [],
        circles: [],
        cards: [
          {
            id: "api",
            kind: "site.worker",
            name: "api",
            addresses: ["api.example.com"],
            status: "online",
            endsAt: null,
            circles: [
              { id: "family", name: "Family" },
              { id: "everyone", name: "Everyone" },
            ],
          },
        ],
      },
    });

    // An agent key with a Room Wire that asks: it sees the Room and its cards.
    const key = await agent(agentToken, "/agent/state");
    expect(key.status).toBe(200);
    expect(key.body["circles"]).toEqual([{ id: "family", name: "Family", level: "control" }]);
    expect((key.body["cards"] as { id: string }[]).map((card) => card.id).sort()).toEqual([
      "api",
      "groceries",
      "photos",
    ]);

    expect((await agent(machineToken, "/agent/ops")).body["ops"]).toContain("card.set_public");
  });

  it("answers the state ask of a legacy daemon socket, and refuses every other ask at once", async () => {
    const key = await seedWorkerCard();
    const daemon = await connect();
    await answer(daemon, key);
    const state = await askState(daemon);
    expect(state["outcome"]).toBe("done");
    expect((state["result"] as { cards: { id: string }[] }).cards.map((card) => card.id)).toEqual(["api"]);
    expect(await askState(daemon, "job")).toMatchObject({ outcome: "refused" });
    daemon.socket.close();
  });

  it("searches logs only of a card that the token uses, with no Ask on its Wire", async () => {
    await seedWorkerCard();
    // The test Worker has no Cloudflare token, so the search answers why it has no lines.
    expect(await logs(machineToken, "api")).toEqual({
      status: 200,
      body: {
        answer: { state: "error", error: "This kitshn has no Cloudflare token, so it reads no Worker logs." },
      },
    });
    // No Wire of the machine gives `groceries`; the agent's Wire on Family asks first. A missing card answers the same.
    expect((await logs(machineToken, "groceries")).status).toBe(403);
    expect((await logs(agentToken, "groceries")).status).toBe(403);
    expect((await logs(machineToken, "nothing")).status).toBe(403);
  });

  /**
   * Cards as `importV2` writes them before top-level faces: only the `v2` copy, the v2 Agents circle as a set that
   * holds the agent key, and card Wires clamped to `view`, the only level of every v2 `site.*` kind.
   */
  async function seedImportedCards() {
    const key = await seedWithMachine();
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
      const sql = durable.storage.sql;
      // The tests of this file share one store, so a second seed keeps the set as it is.
      if (getMember(sql, "circle:agents") === null) {
        putMember(sql, { id: "circle:agents", kind: "set", body: { name: "Agents" } });
        addMemberEdge(sql, "circle:agents", "groceries-agent");
      }
      const v2Card = (id: string, kind: string, isPublic: boolean, v2: Json) =>
        putCard(sql, {
          id,
          kind,
          placeId: kind === "site.compose" ? "vps-1" : null,
          roomId: PRIVATE_ROOM_ID,
          public: isPublic,
          body: { name: id, v2 },
        });
      const agentsWire = (cardId: string) =>
        putWire(sql, {
          id: `w:${cardId}:agents`,
          targetKind: "card",
          targetId: cardId,
          who: "circle:agents",
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        });
      v2Card("v2-api", "site.worker", true, { status: "running", addresses: ["v2-api.example.com"] });
      agentsWire("v2-api");
      v2Card("v2-app", "site.compose", false, { status: "stopped", addresses: [] });
      agentsWire("v2-app");
      // Public, with no Wire for the agent: anyone views it, but no grant of the agent gives it.
      v2Card("v2-open", "site.compose", true, { status: "running", addresses: [] });
    });
    return key;
  }

  it("reads imported v2 cards: their v2 face and every circle set of their card Wires", async () => {
    await seedImportedCards();
    const cards = (await agent(agentToken, "/agent/state")).body["cards"] as { id: string }[];
    expect(cards.find((card) => card.id === "v2-api")).toEqual({
      id: "v2-api",
      kind: "site.worker",
      name: "v2-api",
      addresses: ["v2-api.example.com"],
      status: "online",
      endsAt: null,
      circles: [
        { id: "circle:agents", name: "Agents" },
        { id: "everyone", name: "Everyone" },
      ],
    });
    expect(cards.find((card) => card.id === "v2-app")).toMatchObject({
      status: "stopped",
      circles: [{ id: "circle:agents", name: "Agents" }],
    });
  });

  it("searches the logs of imported v2 cards at their clamped level, and never through a public card alone", async () => {
    await seedImportedCards();
    expect((await logs(agentToken, "v2-api")).body["answer"]).toEqual({
      state: "error",
      error: "This kitshn has no Cloudflare token, so it reads no Worker logs.",
    });
    expect((await logs(agentToken, "v2-open")).status).toBe(403);
    expect((await logs(machineToken, "v2-app")).status).toBe(403);
  });

  it("searches Compose logs through the legacy daemon of the card's machine (K-1804)", async () => {
    const key = await seedImportedCards();
    expect((await logs(agentToken, "v2-app")).body["answer"]).toEqual({
      state: "error",
      error: "The machine vps-1 is offline, so kitshn cannot read the logs of its apps.",
    });

    const daemon = await connect();
    await answer(daemon, key);
    const lines = {
      state: "lines",
      lines: [{ at: 1, source: "web-1", text: "hello" }],
      matched: 1,
      cut: false,
    };
    daemon.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      if (message.type === "logs") daemon.send({ type: "logs", id: message["id"], answer: lines });
    });
    expect(await logs(agentToken, "v2-app")).toEqual({ status: 200, body: { answer: lines } });
    expect(daemon.messages.find((message) => message.type === "logs")).toMatchObject({
      project: "v2-app",
      search: { text: "" },
    });
    daemon.socket.close();
  });

  it("closes v2 sockets with no v3 tag when the object starts, so their daemons connect again", async () => {
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
      // The client ends stay unaccepted, so no close answer comes back into this object.
      const open = (tags?: string[]) => {
        const [, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
        durable.acceptWebSocket(server, tags);
        return server;
      };
      const v2 = open();
      const tab = open([TAB_TAG, "owner"]);
      new ProductionKitshnV3(durable, v3Env);
      expect(v2.readyState).toBe(WebSocket.CLOSING);
      expect(tab.readyState).toBe(WebSocket.OPEN);
      tab.close(1000, "done");
    });
  });

  it("fails closed: no token, a person, an unknown token, an unknown route, and the Pause mode", async () => {
    await seedWorkerCard();
    expect((await agent(null, "/agent/state")).status).toBe(401);
    const person = await agent({ aud: "admin-aud", claims: { email: "owner@example.com" } }, "/agent/state");
    expect(person).toEqual({ status: 403, body: { error: "The agent path takes a service token only." } });
    const stranger = await agent(
      { aud: "agent-aud", claims: { common_name: "stranger.access" } },
      "/agent/state",
    );
    expect(stranger.status).toBe(403);
    // A v2 route that v3 does not serve says so in the v2 error shape.
    const library = await agent(machineToken, "/agent/library", { method: "POST", body: "{}" });
    expect(library.status).toBe(404);
    expect(typeof library.body["error"]).toBe("string");

    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
      putMeta(durable.storage.sql, PAUSE_MODE_KEY, "pause"),
    );
    expect((await agent(machineToken, "/agent/state")).status).toBe(423);
    expect((await logs(machineToken, "api")).status).toBe(423);
    // The tests of this file share one store.
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
      putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off"),
    );
  });
});

describe("backup.run and backup.restore", () => {
  const jobOf = (id: string) =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => getJob(durable.storage.sql, id));
  /** The job once the daemon's `jobResult` ended it. */
  async function ended(id: string) {
    for (let tries = 0; tries < 200; tries++) {
      const job = await jobOf(id);
      if (job !== null && job.state !== "running") return job;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`job ${id} did not end`);
  }

  it("answers 503 while the machine is offline, and needs control on the card", async () => {
    await seedWithMachine();
    const offline = await op("owner", "backup.run", { cardId: "groceries" });
    expect(offline.status).toBe(503);
    expect(offline.body).toMatchObject({ ok: false, error: { code: "offline" } });
    expect((await op("partner", "backup.run", { cardId: "groceries" })).status).toBe(403);
  });

  it("records a job, sends it over /connect, and ends it with the daemon's jobResult", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    await daemon.next("grants");

    const started = await op("owner", "backup.run", { cardId: "groceries" });
    expect(started.status).toBe(200);
    const { jobId, runId } = started.body.data as { jobId: string; runId: string };
    const job = await daemon.next("job");
    expect(job).toEqual({
      type: "job",
      id: Number(jobId),
      command: {
        kind: "backup",
        cardId: "groceries",
        runId,
        password: await backupPassword("test-backup-key", "groceries"),
        // The size that the last daily run measured; the daily run test checks the value.
        bucketBytes: expect.any(Number),
        prune: expect.any(Boolean),
      },
    });
    expect(await jobOf(jobId)).toMatchObject({ kind: "backup", state: "running", placeId: "vps-1" });
    const report = {
      snapshotId: "snap-1",
      sizeBytes: 10,
      addedBytes: 1,
      mode: "two-pass",
      pauseMs: 5,
      paths: ["data"],
      kept: [runId],
    };
    daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "done", backup: report } });
    expect(await ended(jobId)).toMatchObject({
      state: "succeeded",
      summary: "done",
      progress: { runId, ...report },
    });

    const seen = daemon.messages.length;
    const restore = await op("owner", "backup.restore", { cardId: "groceries", runId, paths: ["data"] });
    expect(restore.status).toBe(200);
    const restoreJob = await daemon.next("job", seen);
    expect(restoreJob["command"]).toMatchObject({ kind: "restore", runId, paths: ["data"] });
    const restoreId = (restore.body.data as { jobId: string }).jobId;
    daemon.send({ type: "jobResult", id: restoreJob["id"], result: { ok: false, output: "disk full" } });
    expect(await ended(restoreId)).toMatchObject({ kind: "restore", state: "failed", summary: "disk full" });
    daemon.socket.close();
  });

  const report = (snapshotId: string, sizeBytes: number, kept: string[]) => ({
    snapshotId,
    sizeBytes,
    addedBytes: 1,
    mode: "dump",
    pauseMs: 0,
    paths: ["data"],
    kept,
  });
  /** Separates two jobs in `created_at`, so their order does not depend on a tie. */
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("lists the restore points that the repository keeps, at `use`, also during a pause (backup.list)", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    await daemon.next("grants");
    /** Runs one backup and ends it with a report that keeps `kept` plus its own run. */
    const backup = async (kept: (runId: string) => string[]) => {
      const seen = daemon.messages.length;
      const { jobId, runId } = (await op("owner", "backup.run", { cardId: "groceries" })).body.data as {
        jobId: string;
        runId: string;
      };
      const job = await daemon.next("job", seen);
      daemon.send({
        type: "jobResult",
        id: job["id"],
        result: { ok: true, output: `backed up ${runId}`, backup: report(`snap-${runId}`, 10, kept(runId)) },
      });
      await ended(jobId);
      await tick();
      return runId;
    };
    const gone = await backup((runId) => [runId]);
    const kept = await backup((runId) => [runId]);
    const seen = daemon.messages.length;
    const restore = await op("owner", "backup.restore", {
      cardId: "groceries",
      runId: kept,
      paths: ["data"],
    });
    const { jobId: restoreId, runId: beforeRunId } = restore.body.data as { jobId: string; runId: string };
    const restoreJob = await daemon.next("job", seen);
    // The restore failed after it kept the state from before it, so that run is a restore point too (K-1820).
    daemon.send({
      type: "jobResult",
      id: restoreJob["id"],
      result: { ok: false, output: "disk full", backup: report("snap-before", 20, [kept, beforeRunId]) },
    });
    await ended(restoreId);

    // partner holds `family` at `use`: enough to list, not to run (the first test).
    const listed = await op("partner", "backup.list", { cardId: "groceries" });
    expect(listed.status).toBe(200);
    const { points } = listed.body.data as { points: { runId: string }[] };
    expect(points.slice(0, 2)).toEqual([
      {
        runId: beforeRunId,
        kind: "before-restore",
        at: expect.any(Number),
        sizeBytes: 20,
        state: "succeeded",
        summary: "disk full",
      },
      {
        runId: kept,
        kind: "backup",
        at: expect.any(Number),
        sizeBytes: 10,
        state: "succeeded",
        summary: `backed up ${kept}`,
      },
    ]);
    // The retention of the newest report forgot the older run, so a restore could not use it.
    expect(points.map((point) => point.runId)).not.toContain(gone);
    // partner reaches no Wire on the place card.
    expect((await op("partner", "backup.list", { cardId: "vps-1" })).status).toBe(403);

    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
      putMeta(durable.storage.sql, PAUSE_MODE_KEY, "pause"),
    );
    try {
      expect((await op("partner", "backup.list", { cardId: "groceries" })).status).toBe(200);
      expect((await op("owner", "backup.run", { cardId: "groceries" })).status).toBe(423);
    } finally {
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
        putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off"),
      );
    }
    daemon.socket.close();
  });

  it("runs the daily backups once per UTC day after 03:00, skips a paused day, and measures R2 (K-1817, K-1818)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const daily = (now: number) => runInDurableObject(object, (instance) => instance.dailyBackups(now));
    const HOUR = 60 * 60 * 1000;
    const key = await seedWithMachine();
    // The run of the real day happens first with no daemon, so the alarm starts no job in this test.
    await daily(Date.now());
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    await daemon.next("grants");
    await v3Env.BUCKET!.put("test/daily-size.bin", new Uint8Array(4321));
    let r2Bytes = 0;
    for (const object of (await v3Env.BUCKET!.list()).objects) r2Bytes += object.size;

    try {
      // A Sunday in the future, so its day differs from the real one.
      const sunday = Date.UTC(2031, 0, 5);
      expect(await daily(sunday + 2 * HOUR)).toBeNull();
      const seen = daemon.messages.length;
      expect(await daily(sunday + 3 * HOUR)).toEqual(["groceries"]);
      const job = await daemon.next("job", seen);
      expect(job["command"]).toMatchObject({
        kind: "backup",
        cardId: "groceries",
        bucketBytes: r2Bytes,
        prune: true,
      });
      expect(await jobOf(String(job["id"]))).toMatchObject({ caller: "kitshn", state: "running" });
      daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "daily" } });
      // The alarm can wake many times a day; the run happens once.
      expect(await daily(sunday + 20 * HOUR)).toBeNull();

      // "Back up now" sends the same measured size, so the daemon's 8 GB guard sees the real total.
      const now = daemon.messages.length;
      expect((await op("owner", "backup.run", { cardId: "groceries" })).status).toBe(200);
      expect((await daemon.next("job", now))["command"]).toMatchObject({ bucketBytes: r2Bytes });

      await runInDurableObject(object, (_, durable) =>
        putMeta(durable.storage.sql, PAUSE_MODE_KEY, "lockdown"),
      );
      const monday = sunday + 24 * HOUR;
      const before = daemon.messages.length;
      expect(await daily(monday + 4 * HOUR)).toEqual([]);
      await runInDurableObject(object, (_, durable) => putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off"));
      // The paused day stays skipped after Resume; the next day runs again, without a prune.
      expect(await daily(monday + 5 * HOUR)).toBeNull();
      expect(daemon.messages.slice(before).some((message) => message.type === "job")).toBe(false);
      const tuesday = monday + 24 * HOUR;
      expect(await daily(tuesday + 3 * HOUR)).toEqual(["groceries"]);
      expect((await daemon.next("job", before))["command"]).toMatchObject({ prune: false });
    } finally {
      await runInDurableObject(object, (_, durable) => {
        putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off");
        // The real day counts as done, so the alarm starts no job in a later test of this shared store.
        putMeta(durable.storage.sql, DAILY_BACKUP_DAY_KEY, new Date().toISOString().slice(0, 10));
      });
      await v3Env.BUCKET!.delete("test/daily-size.bin");
      daemon.socket.close();
    }
  });
});

describe("@kitshn/ui assets", () => {
  /** An ASSETS binding that answers with the path it was asked for. */
  const assets = { fetch: async (input: Request) => new Response(new URL(input.url).pathname) } as Fetcher;
  const { ASSETS: _bound, ...withoutAssets } = v3Env;
  const page = async (path: string, withAssets = true) => {
    const env: V3Env = withAssets ? { ...withoutAssets, ASSETS: assets } : withoutAssets;
    const response = await worker.fetch(await request("owner", path), env);
    return { status: response.status, text: await response.text() };
  };

  it("forbids every other site to frame the map and the Approval page", async () => {
    for (const path of ["/", "/ask/ask-groceries-public"]) {
      const response = await worker.fetch(await request("owner", path), { ...withoutAssets, ASSETS: assets });
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
      expect(response.headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
    }
  });

  it("serves /ask/<askId> as ask.html, other paths as themselves, and keeps the kernel routes", async () => {
    expect(await page("/ask/ask-groceries-public")).toEqual({ status: 200, text: "/ask.html" });
    expect(await page("/")).toEqual({ status: 200, text: "/" });
    expect(await page("/assets/index.js")).toEqual({ status: 200, text: "/assets/index.js" });
    expect(await page("/ask/")).toEqual({ status: 200, text: "/ask/" });
    expect((await page("/api/state")).text).not.toBe("/api/state");
    expect((await page("/", false)).status).toBe(404);
  });

  it("serves the device invite page to anyone, and keeps POST /join/device on the join exchange", async () => {
    const env: V3Env = { ...withoutAssets, ASSETS: assets };
    /** No Access token: the person who opens an invite link has no login. */
    const anonymous = (path: string, init: RequestInit = {}) => new Request(`https://${HOST}${path}`, init);
    const shown = await worker.fetch(anonymous("/join/device"), env);
    expect(shown.status).toBe(200);
    expect(await shown.text()).toBe("/join/join.html");
    expect(shown.headers.get("cache-control")).toBe("no-store");
    expect(shown.headers.get("referrer-policy")).toBe("no-referrer");
    expect(shown.headers.get("x-frame-options")).toBe("DENY");
    const file = await worker.fetch(anonymous("/join/assets/join.js"), env);
    expect(await file.text()).toBe("/join/assets/join.js");
    const exchange = await worker.fetch(
      anonymous("/join/device", { method: "POST", body: JSON.stringify({ code: "nope" }) }),
      env,
    );
    expect(exchange.status).toBe(400);
    expect(await exchange.json()).toEqual({ error: "This is not a kitshn invite code." });
  });
});

describe("host move (K-1209)", () => {
  it("takes every AUD tag of a comma-separated ACCESS_*_AUD, so the apps of both hosts stay valid", async () => {
    const verify = v3Verifier({ ...v3Env, ACCESS_ADMIN_AUD: "old-admin-aud, admin-aud" });
    const of = async (aud: string) =>
      verify(
        new Request(`https://${HOST}/api/state`, {
          headers: { "cf-access-jwt-assertion": await accessToken(aud, { email: "owner@example.com" }) },
        }),
      );
    expect(await of("old-admin-aud")).toMatchObject({ verifier: "person", externalId: "owner@example.com" });
    expect(await of("admin-aud")).toMatchObject({ verifier: "person" });
    expect(await of("other-aud")).toBeNull();
  });
});

describe("first-owner bootstrap", () => {
  it("seeds OWNER_EMAILS as the owners of admin into an empty store, once", async () => {
    // A store of its own: the other tests share the `kitshn` object, which the demo already seeded.
    const object = v3Env.KITSHN.getByName(crypto.randomUUID());
    const verify = v3Verifier(v3Env);
    const call = async (who: Who, path: string, init: RequestInit = {}) => {
      const routed = await routeKernel(await request(who, path, init), object, verify);
      if (routed === null) throw new Error(`no kernel route for ${path}`);
      return routed;
    };
    const stateOf = async (who: Who) => (await (await call(who, "/api/state")).json()) as V3State;

    const owner = await stateOf("owner");
    expect(owner.rooms.map((room) => room.id)).toEqual([PRIVATE_ROOM_ID]);
    expect(owner.cards).toMatchObject([{ id: "admin", kind: "admin", roomId: PRIVATE_ROOM_ID }]);
    const emails = owner.members.flatMap((member) => (member.kind === "leaf" ? [member.externalId] : []));
    expect(emails.sort()).toEqual(["owner@example.com", "second@example.com"]);
    expect(owner.memberEdges.filter((edge) => edge.setId === "owners")).toHaveLength(2);
    expect(owner.wires).toMatchObject([
      {
        targetKind: "card",
        targetId: "admin",
        who: "owners",
        level: "control",
        ops: null,
        asks: null,
        endsAt: null,
      },
    ]);
    // The owner acts at once, and nobody else gets in.
    const created = await call("owner", "/op/room.create", {
      method: "POST",
      body: JSON.stringify({ name: "Home", parentRoomId: null, public: false }),
    });
    expect(created.status).toBe(200);
    expect((await call("partner", "/api/state")).status).toBe(403);
    // A seeded store seeds nothing more, not even the localhost demo.
    expect((await stateOf("dev")).cards.map((card) => card.id)).toEqual(["admin"]);
  });
});

describe("WP4.5A: lockdown, Private, layout, rich Asks and parity routes", () => {
  it("locks down, and shows the mode to every person", async () => {
    await state("dev");
    expect((await op("owner", "pause.set", { paused: true, lockdown: true })).status).toBe(200);
    expect((await state("partner")).pauseMode).toBe("lockdown");
    expect((await op("partner", "pause.set", { paused: false })).status).toBe(403);
    expect((await op("owner", "pause.set", { paused: false })).status).toBe(200);
    expect((await state("owner")).pauseMode).toBe("off");
  });

  it("lets the owner move a card out of Private, and keeps the layout for owners", async () => {
    await state("dev");
    const created = await op("owner", "card.create", {
      kind: "file",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      body: { hostname: null, name: "draft.txt" },
    });
    const cardId = (created.body.data as { cardId: string }).cardId;
    expect((await op("partner", "card.move", { cardId, toRoomId: "family" })).status).toBe(403);
    expect((await op("owner", "card.move", { cardId, toRoomId: "dev" })).status).toBe(200);
    const layout = (who: Who) =>
      send(who, "/api/layout", { method: "PUT", body: JSON.stringify({ scope: "map", body: {} }) });
    expect((await layout("partner")).status).toBe(403);
    expect((await layout("owner")).status).toBe(200);
  });

  it("serves an Ask with the names, reason and window that /ask/<askId> shows", async () => {
    await state("dev");
    const ask = await (await send("owner", "/api/asks/ask-groceries-public")).json();
    expect(ask).toMatchObject({
      callerName: "Groceries agent",
      callerVerifier: "token",
      cardId: "groceries",
      roomName: "Family",
      reason: "Share the shopping list with the family for the weekend.",
      requestedDuration: "1h",
      approverName: "Owner",
      chosenDuration: null,
    });
  });

  it("serves the parity routes through the production Worker", async () => {
    const key = await seedWithMachine();
    const machines = async () =>
      (
        (await (await send("owner", "/api/machines")).json()) as {
          machines: { id: string; online: boolean }[];
        }
      ).machines;
    expect(await machines()).toEqual([expect.objectContaining({ id: "vps-1", online: false })]);
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    expect(await machines()).toEqual([expect.objectContaining({ id: "vps-1", online: true })]);
    daemon.socket.close();
    expect((await send("partner", "/api/machines")).status).toBe(403);

    const library = (await (await send("partner", "/api/library")).json()) as {
      items: { id: string; url: string }[];
    };
    expect(library.items).toEqual([
      expect.objectContaining({ id: "photos", url: "https://photos.example.com" }),
    ]);
    expect((await send("owner", "/api/changes")).status).toBe(200);
    expect((await send("partner", "/api/changes")).status).toBe(403);
    expect((await send("partner", "/api/jobs")).status).toBe(200);
    const feed = (await (await send("owner", "/api/notifications")).json()) as { events: { kind: string }[] };
    expect(feed.events.filter((event) => event.kind === "ask")).toHaveLength(2);
    expect(await (await send("partner", "/api/push")).json()).toEqual({
      vapidPublicKey: expect.any(String),
      devices: [],
    });
    // The reconciler is off in this Worker, so a sign-out has no application to end.
    const signOut = await send("owner", "/api/sessions/sign-out-all", { method: "POST" });
    expect(await signOut.json()).toEqual({ ok: true, data: { revoked: [], left: [] } });
  });
});

describe("production cutover", () => {
  const PUBLIC_PAGE = "abcdefghjkmnpqrstuvw";
  const PRIVATE_PAGE = "bcdefghjkmnpqrstuvwx";
  const page = (id: string, name: string): Resource => ({
    id,
    kind: "page",
    name,
    addresses: [`pages.example.com/${name}`],
    status: "running",
    group: null,
    machine: null,
  });

  /** The live v2 Durable Object: the real v2 migrations, owner and Everyone circles, two pages, a job, an Access app. */
  function seedV2(sql: SqlStorage) {
    migrate((query) => void sql.exec(query), 0);
    const initial = seed(["owner@example.com"], HOST);
    const body = (table: string, id: string, value: unknown) =>
      sql.exec(`INSERT INTO ${table} (id, body) VALUES (?, ?)`, id, JSON.stringify(value));
    for (const actor of initial.actors) body("actors", actor.id, actor);
    for (const circle of initial.circles) body("circles", circle.id, circle);
    // The Everyone circle (at x 760) makes `hello` public; `notes` stays in Owner.
    const cards: Array<[Resource, { x: number; y: number }]> = [
      [initial.resources[0]!, initial.places[0]![1]],
      [page(PUBLIC_PAGE, "hello"), { x: 760, y: 0 }],
      [page(PRIVATE_PAGE, "notes"), { x: 0, y: -100 }],
    ];
    for (const [card, point] of cards) {
      body("resources", card.id, card);
      sql.exec("INSERT INTO places (id, x, y) VALUES (?, ?, ?)", card.id, point.x, point.y);
      if (card.kind !== "page") continue;
      sql.exec(
        "INSERT INTO library (id, kind, title, size, content_type, created_at) VALUES (?, 'page', ?, 5, 'text/html', 0)",
        card.id,
        card.name,
      );
      sql.exec(
        "INSERT INTO library_addresses (kind, name, item_id) VALUES ('page', ?, ?)",
        card.name,
        card.id,
      );
    }
    sql.exec(
      "INSERT INTO access_objects (key, cf_id, aud, body, tried, error) VALUES (?, 'app-1', 'aud-1', ?, '', NULL)",
      `app:${ADMIN_RESOURCE_ID}:${HOST}`,
      JSON.stringify({ name: "kitshn admin" }),
    );
    sql.exec(
      `INSERT INTO jobs (machine_id, labels, command, state, created_at, expires_at, actor, visitor, output)
       VALUES ('m1', '[]', '{}', 'done', 0, 0, '{}', '{}', '')`,
    );
  }

  /** A Durable Object that holds the v2 state of `seedV2` (and `more`) only, restarted, so its next start imports it. */
  async function liveV2Object(more: (sql: SqlStorage) => void = () => undefined) {
    const name = crypto.randomUUID();
    const first = v3Env.KITSHN.getByName(name);
    // The first access starts v3 on an empty store; drop those tables, so the object holds v2 state only, then restart.
    await runInDurableObject(first, async (_, durable) => {
      await durable.storage.deleteAll();
      seedV2(durable.storage.sql);
      more(durable.storage.sql);
    });
    await runInDurableObject(first, (_, durable) => durable.abort("restart")).catch(() => undefined);
    // A stub of an aborted object stays broken, so the Worker of the cutover gets a new one.
    return v3Env.KITSHN.getByName(name);
  }

  it("imports the live v2 Durable Object on its first start and serves its sites, pages and offline page", async () => {
    const object = await liveV2Object();

    // The first request starts the new instance, which imports the v2 state in place.
    const routed = await routeKernel(await request("owner", "/api/state"), object, v3Verifier(v3Env));
    expect(routed?.status).toBe(200);
    const owner = (await routed!.json()) as V3State;
    expect(owner.rooms.map((room) => room.id).sort()).toEqual(
      ["circle:everyone", "circle:owner", PRIVATE_ROOM_ID].sort(),
    );
    expect(owner.cards.map((card) => card.id).sort()).toEqual(
      [ADMIN_RESOURCE_ID, PRIVATE_PAGE, PUBLIC_PAGE].sort(),
    );
    expect(owner.wires.length).toBeGreaterThan(0);
    await runInDurableObject(object, (_, durable) => {
      const sql = durable.storage.sql;
      expect(getMeta(sql, IMPORTED_KEY)).not.toBeNull();
      // The v2 jobs stay next to the v3 ones.
      expect(sql.exec("SELECT count(*) AS n FROM v2_jobs").one()["n"]).toBe(1);
      expect(sql.exec("SELECT count(*) AS n FROM jobs").one()["n"]).toBe(0);
      // A site card that the files plugin published after the cutover.
      putCard(sql, {
        id: "docs",
        kind: "site",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        public: true,
        body: { hostname: "docs.example.com" },
      });
    });

    const bucket = v3Env.BUCKET!;
    await bucket.put("files/docs/index.html", "<h1>docs</h1>", {
      httpMetadata: { contentType: "text/html" },
    });
    await bucket.put("files/docs/guide/index.html", "<h1>guide</h1>", {
      httpMetadata: { contentType: "text/html" },
    });
    await bucket.put(`pages/${PUBLIC_PAGE}.html`, "<h1>hello</h1>");
    await bucket.put(`pages/${PRIVATE_PAGE}.html`, "<h1>notes</h1>");
    const assets = { fetch: async (input: Request) => new Response(new URL(input.url).pathname) } as Fetcher;
    const env: V3Env = { ...v3Env, ASSETS: assets };
    const get = async (url: string) => {
      const response = await serveHost(new Request(url), env, object);
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        text: await response.text(),
      };
    };

    expect(await get("https://docs.example.com/")).toEqual({
      status: 200,
      type: "text/html",
      text: "<h1>docs</h1>",
    });
    expect((await get("https://docs.example.com/guide")).text).toBe("<h1>guide</h1>");
    expect((await get("https://docs.example.com/missing.css")).status).toBe(404);
    // v2 pages keep their address; a private one stays closed to an anonymous visitor.
    expect(await get("https://pages.example.com/hello")).toEqual({
      status: 200,
      type: "text/html; charset=utf-8",
      text: "<h1>hello</h1>",
    });
    expect((await get(`https://pages.example.com/${PUBLIC_PAGE}`)).text).toBe("<h1>hello</h1>");
    expect((await get("https://pages.example.com/notes")).status).toBe(403);
    expect((await get("http://pages.example.com/hello")).status).toBe(308);
    // A live site without a card goes to its origin; the stubbed fetch fails, as a down tunnel does.
    expect(await get("https://shop.example.com/")).toMatchObject({ status: 503, text: "/offline.html" });

    // The Approval page of the admin host.
    const ask = await worker.fetch(await request("owner", "/ask/ask-1"), env);
    expect(await ask.text()).toBe("/ask.html");
  });
  it("keeps a private card answer out of shared caches, and answers 503 for a hostname that two cards claim", async () => {
    await state("dev");
    const object = v3Env.KITSHN.getByName("kitshn");
    const site = (id: string, hostname: string, isPublic: boolean) =>
      runInDurableObject(object, (_, durable) =>
        putCard(durable.storage.sql, {
          id,
          kind: "site",
          placeId: null,
          roomId: "family",
          public: isPublic,
          body: { hostname },
        }),
      );
    await site("family-notes", "family-notes.example.com", false);
    await site("family-open", "family-open.example.com", true);
    const bucket = v3Env.BUCKET!;
    for (const id of ["family-notes", "family-open"])
      await bucket.put(`files/${id}/index.html`, "<h1>hi</h1>", {
        httpMetadata: { contentType: "text/html" },
      });
    const partner = await accessToken("admin-aud", { email: "partner@example.com" });
    const get = (host: string) =>
      serveHost(
        new Request(`https://${host}/`, { headers: { "cf-access-jwt-assertion": partner } }),
        v3Env,
        object,
      );
    const notes = await get("family-notes.example.com");
    expect(notes.status).toBe(200);
    expect(notes.headers.get("cache-control")).toBe("private, no-store");
    await notes.body?.cancel();
    const open = await get("family-open.example.com");
    expect(open.headers.get("cache-control")).toBe("no-cache");
    await open.body?.cancel();
    await site("family-copy", "Family-Notes.example.com", false);
    const broken = await get("family-notes.example.com");
    expect(broken.status).toBe(503);
    // The reason names cards, so the visitor does not get it.
    expect(await broken.text()).not.toContain("family-copy");
  });

  it("upgrades an older import on its next start: native app cards with their logs, static sites on their origin", async () => {
    const AGENT_CLIENT_ID = "deploy-agent.access";
    const deployer: Actor = {
      id: "a-deploy",
      name: "deploy",
      credentials: [{ _tag: "token", tokenId: "tok-deploy", clientId: AGENT_CLIENT_ID, name: "deploy" }],
    };
    const agents: Circle = {
      id: "agents",
      name: "Agents",
      color: "#000000",
      level: "control",
      members: [{ _tag: "actor", actorId: deployer.id }],
      match: "any",
      needsPasskey: false,
      endsAt: null,
      x: 3000,
      y: 0,
      r: 200,
    };
    const machine: Machine = {
      id: "m1",
      name: "box",
      labels: [],
      order: 0,
      serviceTokenId: "st-m1",
      clientId: "cid-m1",
      tunnelId: "tun-m1",
    };
    const app = (id: string, kind: Resource["kind"], at: number): [Resource, number] => [
      {
        id,
        kind,
        name: id,
        addresses: [`${id}.example.com`],
        status: "running",
        group: null,
        machine: kind === "site.compose" ? machine.id : null,
      },
      at,
    ];
    const object = await liveV2Object((sql) => {
      const body = (table: string, id: string, value: unknown) =>
        sql.exec(`INSERT INTO ${table} (id, body) VALUES (?, ?)`, id, JSON.stringify(value));
      body("actors", deployer.id, deployer);
      body("circles", agents.id, agents);
      body("machines", machine.id, machine);
      // `app` and `api` sit in Agents; `blog` sits in Everyone (x 760).
      for (const [resource, x] of [
        app("app", "site.compose", 3000),
        app("api", "site.worker", 3050),
        app("blog", "site.static", 760),
      ]) {
        body("resources", resource.id, resource);
        sql.exec("INSERT INTO places (id, x, y) VALUES (?, 0, 0)", resource.id);
        sql.exec("UPDATE places SET x = ? WHERE id = ?", x, resource.id);
      }
      sql.exec(
        `INSERT INTO deploys (id, repo, environment, resource_id, address, script, kind, sha, state, expires_at, app)
         VALUES ('d1', 'o/api', 'prod', 'api', 'api.example.com', 'kitshn-api', 'deploy', 'a', 'done', 1, 'worker')`,
      );
    });
    expect((await routeKernel(await request("owner", "/api/state"), object, v3Verifier(v3Env)))?.status).toBe(
      200,
    );
    // Turn the fresh import into the one that an older importer left: v2 kinds, and Agents clamped to `view`.
    await runInDurableObject(object, (_, durable) => {
      const sql = durable.storage.sql;
      sql.exec("DELETE FROM meta WHERE key = ?", NATIVE_UPGRADE_KEY);
      for (const [id, kind] of [
        ["app", "site.compose"],
        ["api", "site.worker"],
      ] as const) {
        putCard(sql, {
          ...getCard(sql, id)!,
          kind,
          roomId: PRIVATE_ROOM_ID,
          body: { name: id, v2: { kind } },
        });
        putWire(sql, {
          id: `w:${id}:agents`,
          targetKind: "card",
          targetId: id,
          who: "circle:agents",
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        });
      }
    });
    await runInDurableObject(object, (_, durable) => durable.abort("restart")).catch(() => undefined);
    const restarted = v3Env.KITSHN.get(object.id);

    // The next start upgrades the store; the agent key reads the logs of both apps at the level of Agents.
    const logs = async (card: string) => {
      const headers = new Headers({ "content-type": "application/json" });
      headers.set(
        "cf-access-jwt-assertion",
        await accessToken("agent-aud", { common_name: AGENT_CLIENT_ID }),
      );
      const body = JSON.stringify({
        card,
        tab: "app",
        text: "",
        from: Date.now() - 3_600_000,
        to: Date.now(),
      });
      const response = await routeAgent(
        new Request(`https://${HOST}/agent/logs`, { method: "POST", headers, body }),
        restarted,
        v3Verifier(v3Env),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    expect(await logs("app")).toEqual({
      status: 200,
      body: {
        answer: {
          state: "error",
          error: "The machine m1 is offline, so kitshn cannot read the logs of its apps.",
        },
      },
    });
    expect(await logs("api")).toEqual({
      status: 200,
      body: {
        answer: { state: "error", error: "This kitshn has no Cloudflare token, so it reads no Worker logs." },
      },
    });
    await runInDurableObject(restarted, (_, durable) => {
      const sql = durable.storage.sql;
      expect(getMeta(sql, NATIVE_UPGRADE_KEY)).not.toBeNull();
      expect(getCard(sql, "app")).toMatchObject({
        kind: "compose-app",
        roomId: "circle:agents",
        placeId: "m1",
      });
      expect(getCard(sql, "api")).toMatchObject({ kind: "cf-app", body: { script: "kitshn-api" } });
      expect(sql.exec("SELECT count(*) AS n FROM wires WHERE target_id IN ('app', 'api')").one()["n"]).toBe(
        0,
      );
    });

    // A static site keeps its kind, so its address goes to its origin, never to R2 objects of the same card id.
    await v3Env.BUCKET!.put("files/blog/index.html", "<h1>from r2</h1>");
    const assets = { fetch: async (input: Request) => new Response(new URL(input.url).pathname) } as Fetcher;
    const blog = await serveHost(
      new Request("https://blog.example.com/"),
      { ...v3Env, ASSETS: assets },
      restarted,
    );
    expect({ status: blog.status, text: await blog.text() }).toEqual({ status: 503, text: "/offline.html" });
  });

  it("opens private v2 pages and files to the people who hold them, by their v2 memberships (K-1004)", async () => {
    const PLANS_PAGE = "cdefghjkmnpqrstuvwxy";
    const PLAN_FILE = "defghjkmnpqrstuvwxyz";
    const partner: Actor = {
      id: actorIdOf({ _tag: "login", email: "partner@example.com" }),
      name: "partner@example.com",
      credentials: [{ _tag: "login", email: "partner@example.com" }],
    };
    const friends: Circle = {
      id: "friends",
      name: "Friends",
      color: "#FFD43B",
      level: "view",
      members: [{ _tag: "actor", actorId: partner.id }],
      match: "any",
      needsPasskey: false,
      endsAt: null,
      x: 2000,
      y: 0,
      r: 100,
    };
    const object = await liveV2Object((sql) => {
      const body = (table: string, id: string, value: unknown) =>
        sql.exec(`INSERT INTO ${table} (id, body) VALUES (?, ?)`, id, JSON.stringify(value));
      body("actors", partner.id, partner);
      body("circles", friends.id, friends);
      body("resources", PLANS_PAGE, page(PLANS_PAGE, "plans"));
      const file: Resource = {
        ...page(PLAN_FILE, "plan"),
        kind: "file",
        addresses: ["files.example.com/plan"],
      };
      body("resources", PLAN_FILE, file);
      sql.exec(
        `INSERT INTO library (id, kind, title, file_name, size, content_type, created_at)
         VALUES (?, 'page', 'plans', NULL, 5, 'text/html', 0), (?, 'file', 'plan', 'plan.txt', 5, 'text/plain', 0)`,
        PLANS_PAGE,
        PLAN_FILE,
      );
      sql.exec(
        "INSERT INTO library_addresses (kind, name, item_id) VALUES ('page', 'plans', ?), ('file', 'plan', ?)",
        PLANS_PAGE,
        PLAN_FILE,
      );
      // Migration 50 of kitshn 2: explicit memberships. `notes` sits inside Everyone, but its membership is Owner.
      sql.exec("UPDATE places SET x = 760, y = 0 WHERE id = ?", PRIVATE_PAGE);
      sql.exec("CREATE TABLE IF NOT EXISTS memberships (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
      const memberships: Array<[string, string[]]> = [
        [ADMIN_RESOURCE_ID, ["owner"]],
        [PUBLIC_PAGE, ["everyone"]],
        [PRIVATE_PAGE, ["owner"]],
        [PLANS_PAGE, ["friends"]],
        [PLAN_FILE, ["friends"]],
      ];
      for (const [id, circles] of memberships) body("memberships", id, circles);
    });
    const bucket = v3Env.BUCKET!;
    await bucket.put(`pages/${PUBLIC_PAGE}.html`, "<h1>hello</h1>");
    await bucket.put(`pages/${PRIVATE_PAGE}.html`, "<h1>notes</h1>");
    await bucket.put(`pages/${PLANS_PAGE}.html`, "<h1>plans</h1>");
    await bucket.put(`files/${PLAN_FILE}/plan.txt`, "plan");
    const env: V3Env = {
      ...v3Env,
      PAGES_LOGIN_AUD: "pages-login-aud",
      PAGES_PASSKEY_AUD: "pages-passkey-aud",
      FILES_LOGIN_AUD: "files-login-aud",
      FILES_PASSKEY_AUD: "files-passkey-aud",
    };
    type Login = { aud: string; email: string; issuedAt?: number; cookie?: string };
    const get = async (url: string, login?: Login) => {
      const headers = new Headers();
      if (login !== undefined) {
        const token = await accessToken(
          login.aud,
          { email: login.email },
          login.issuedAt === undefined ? {} : { issuedAt: login.issuedAt },
        );
        if (login.cookie === undefined) headers.set("cf-access-jwt-assertion", token);
        else headers.set("cookie", `other=1; ${login.cookie}=${token}`);
      }
      const response = await serveHost(new Request(url, { headers }), env, object);
      return { status: response.status, text: await response.text() };
    };
    const ownerPasskey = { aud: "pages-passkey-aud", email: "OWNER@example.com" };

    // The import read the memberships: `notes` is private although it sits inside Everyone.
    expect((await get("https://pages.example.com/notes")).status).toBe(403);
    // The Owner circle needs a passkey: a plain login does not open `notes`, the passkey login does.
    expect(
      (await get("https://pages.example.com/notes", { ...ownerPasskey, aud: "pages-login-aud" })).status,
    ).toBe(403);
    expect(await get("https://pages.example.com/notes", ownerPasskey)).toEqual({
      status: 200,
      text: "<h1>notes</h1>",
    });
    expect(
      (await get("https://pages.example.com/notes", { ...ownerPasskey, cookie: "CF_Authorization" })).status,
    ).toBe(200);
    expect(
      (
        await get("https://pages.example.com/notes", {
          ...ownerPasskey,
          cookie: "__Host-kitshn-passkey-token",
        })
      ).status,
    ).toBe(200);
    // A person who holds nothing, and a token of an app that does not cover the host, stay out.
    expect(
      (await get("https://pages.example.com/notes", { ...ownerPasskey, email: "partner@example.com" }))
        .status,
    ).toBe(403);
    expect(
      (await get("https://pages.example.com/notes", { ...ownerPasskey, aud: "files-passkey-aud" })).status,
    ).toBe(403);
    // Friends needs no passkey: a plain login opens its page and its file.
    const partner1 = { aud: "pages-login-aud", email: "partner@example.com" };
    expect(await get("https://pages.example.com/plans", partner1)).toEqual({
      status: 200,
      text: "<h1>plans</h1>",
    });
    expect(await get("https://files.example.com/plan", { ...partner1, aud: "files-login-aud" })).toEqual({
      status: 200,
      text: "plan",
    });
    expect((await get("https://files.example.com/plan")).status).toBe(403);

    // K-110: a login from before "Sign out everywhere" counts as anonymous.
    const now = Math.floor(Date.now() / 1000);
    await runInDurableObject(object, (_, durable) =>
      putMeta(durable.storage.sql, SIGNED_OUT_KEY, String((now - 60) * 1000)),
    );
    expect((await get("https://pages.example.com/plans", { ...partner1, issuedAt: now - 120 })).status).toBe(
      403,
    );
    expect((await get("https://pages.example.com/plans", partner1)).status).toBe(200);
    // A stale cookie from before the sign-out never hides a fresh login of the same request.
    const stale = await accessToken(
      "pages-login-aud",
      { email: "partner@example.com" },
      { issuedAt: now - 120 },
    );
    const fresh = await accessToken("pages-login-aud", { email: "partner@example.com" });
    const both = await serveHost(
      new Request("https://pages.example.com/plans", {
        // The header comes first, so the stale token is the one that the request names first.
        headers: { "cf-access-jwt-assertion": stale, cookie: `CF_Authorization=${fresh}` },
      }),
      env,
      object,
    );
    expect(both.status).toBe(200);
    await both.body?.cancel();

    // A pause closes private content; lockdown closes public content too.
    await runInDurableObject(object, (_, durable) => putMeta(durable.storage.sql, PAUSE_MODE_KEY, "pause"));
    expect((await get("https://pages.example.com/notes", ownerPasskey)).status).toBe(403);
    expect((await get("https://pages.example.com/hello")).status).toBe(200);
    await runInDurableObject(object, (_, durable) =>
      putMeta(durable.storage.sql, PAUSE_MODE_KEY, "lockdown"),
    );
    expect((await get("https://pages.example.com/notes", ownerPasskey)).status).toBe(403);
    expect((await get("https://pages.example.com/hello")).status).toBe(403);
  });

  it("serves /join/version, /deploy/version, and /join/windows.ps1 on the admin host (K-617, K-625)", async () => {
    const assets: Fetcher = {
      fetch: async (input: RequestInfo | URL) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (u.pathname === "/join.ps1") return new Response("# ps1 join\n", { status: 200 });
        return new Response("not found", { status: 404 });
      },
    } as Fetcher;
    const workerEnv: V3Env = {
      ...v3Env,
      KITSHN_HOST: "kit.example.com",
      KITSHN_VERSION: "abc123def456",
      ASSETS: assets,
    };
    const joinVersion = await worker.fetch(new Request("https://kit.example.com/join/version"), workerEnv);
    expect(joinVersion.status).toBe(200);
    expect(await joinVersion.text()).toBe("abc123def456\n");
    expect(joinVersion.headers.get("cache-control")).toBe("no-store");

    const deployVersion = await worker.fetch(
      new Request("https://kit.example.com/deploy/version"),
      workerEnv,
    );
    expect(deployVersion.status).toBe(200);
    expect(await deployVersion.text()).toBe("abc123def456\n");

    const winJoin = await worker.fetch(new Request("https://kit.example.com/join/windows.ps1"), workerEnv);
    expect(winJoin.status).toBe(200);
    expect(await winJoin.text()).toBe("# ps1 join\n");
  });
});

describe("plugin contract: attested sub-identities, bare plugin calls and pushes", () => {
  type Key = Awaited<ReturnType<typeof newMachineKey>>;
  const inDurable = <T>(work: (sql: SqlStorage) => T) =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => work(durable.storage.sql));
  const wire = (id: string, who: string, room: string, more: { asks?: string } = {}) =>
    inDurable((sql) =>
      putWire(sql, {
        id,
        targetKind: "room",
        targetId: room,
        who,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: more.asks ?? null,
        endsAt: null,
      }),
    );
  const call = async (who: Who, name: string, input: unknown, headers: Record<string, string> = {}) => {
    const response = await send(who, `/op/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(input),
    });
    return {
      status: response.status,
      body: (await response.json()) as {
        ok: boolean;
        data?: unknown;
        askId?: string;
        error?: { message: string };
      },
    };
  };
  const attest = async (key: Key, subject: string, more: { now?: number; placeId?: string } = {}) =>
    (
      await signAttestation(
        key,
        { placeId: more.placeId ?? "vps-1", plugin: "t3", subject, labels: { agent: "codex" } },
        more.now ?? Date.now(),
      )
    ).token;
  const subLeaf = (subject: string) =>
    inDurable((sql) => findLeaf(loadGraph(sql), "place", `vps-1/t3:${subject}`));
  /** The header of a bare plugin call that the machine key of vps-1 signs (`PLUGIN_HEADER`). */
  const pluginCall = async (key: Key, plugin: string, more: { now?: number; placeId?: string } = {}) => ({
    "x-kitshn-plugin": await signPluginCall(
      key,
      { placeId: more.placeId ?? "vps-1", plugin },
      more.now ?? Date.now(),
    ),
  });

  it("acts as the attested subject alone, never with the grants of its machine", async () => {
    const key = await seedWithMachine();
    await wire("w-vps1-dev", "vps-1", "dev");
    // The machine itself (a bare token, as `--as-machine`) holds control on dev.
    expect((await call("machine", "room.rename", { roomId: "dev", name: "Dev by machine" })).status).toBe(
      200,
    );
    const token = await attest(key, "agents");
    const denied = await call(
      "machine",
      "room.rename",
      { roomId: "dev", name: "Dev by agents" },
      {
        "x-kitshn-attest": token,
      },
    );
    expect(denied.status).not.toBe(200);
    expect(denied.body.ok).toBe(false);
    // The first call made its leaf, under the machine, so an owner can wire it.
    const leafId = await subLeaf("agents");
    expect(leafId).not.toBeNull();
    const member = await inDurable((sql) => getMember(sql, leafId!));
    expect(member).toMatchObject({
      verifier: "place",
      externalId: "vps-1/t3:agents",
      body: { name: "t3:agents on vps-1", parentPlaceId: "vps-1" },
    });
    await wire("w-agents-dev", leafId!, "dev");
    const allowed = await call(
      "machine",
      "room.rename",
      { roomId: "dev", name: "Dev by agents" },
      {
        "x-kitshn-attest": token,
      },
    );
    expect(allowed.status).toBe(200);
    expect(await subLeaf("agents")).toBe(leafId);
  });

  it("makes no attested leaf on an Ask read, an MCP read, or during a pause", async () => {
    const key = await seedWithMachine();
    const token = await attest(key, "reader");
    const headers = { "x-kitshn-attest": token };
    expect((await send("machine", "/api/asks/ask-1", { headers })).status).toBe(404);
    for (const method of ["ping", "tools/list"]) {
      const read = await send("machine", "/mcp", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      });
      expect(read.status, method).toBe(200);
    }
    expect(await subLeaf("reader")).toBeNull();
    await inDurable((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    expect((await call("machine", "room.rename", { roomId: "dev", name: "x" }, headers)).status).toBe(423);
    expect(await subLeaf("reader")).toBeNull();
    await inDurable((sql) => putMeta(sql, PAUSE_MODE_KEY, "off"));
    await call("machine", "room.rename", { roomId: "dev", name: "x" }, headers);
    expect(await subLeaf("reader")).not.toBeNull();
  });

  it("refuses a forged, expired or foreign attestation, and an attestation of a person", async () => {
    const key = await seedWithMachine();
    const input = { roomId: "dev", name: "never" };
    const refused = async (who: Who, token: string) => {
      const answer = await call(who, "room.rename", input, { "x-kitshn-attest": token });
      expect(answer.status).toBe(403);
      return answer.body.error?.message ?? "";
    };
    expect(await refused("machine", await attest(await newMachineKey(), "agents"))).toContain("signature");
    expect(
      await refused("machine", await attest(key, "agents", { now: Date.now() - 2 * 60 * 60 * 1000 })),
    ).toContain("expired");
    const valid = await attest(key, "agents");
    const [body, signature] = valid.split(".");
    const tampered = JSON.parse(atob(body!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<
      string,
      unknown
    >;
    const forgedBody = btoa(JSON.stringify({ ...tampered, subject: "root" }))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    expect(await refused("machine", `${forgedBody}.${signature}`)).toContain("signature");
    expect(await refused("machine", await attest(key, "agents", { placeId: "other" }))).toContain("other");
    expect(await refused("owner", valid)).toContain("service token");
    // The v2 bridge never runs an attested call as the machine.
    const bridge = await send("machine", "/agent/state", { headers: { "x-kitshn-attest": valid } });
    expect(bridge.status).toBe(403);
  });

  it("puts the attested labels and the reason on an Ask", async () => {
    const key = await seedWithMachine();
    const token = await attest(key, "asker");
    await call("machine", "room.rename", { roomId: "family", name: "x" }, { "x-kitshn-attest": token });
    const leafId = await subLeaf("asker");
    await wire("w-asker-family", leafId!, "family", { asks: "owner" });
    const asked = await call(
      "machine",
      "room.rename",
      { roomId: "family", name: "Family by agent" },
      {
        "x-kitshn-attest": token,
        "x-kitshn-ask-reason": encodeURIComponent("tidy the map"),
      },
    );
    expect(asked.status).toBe(202);
    const view = await send("owner", `/api/asks/${asked.body.askId}`);
    expect(await view.json()).toMatchObject({
      caller: leafId,
      callerVerifier: "place",
      reason: "tidy the map",
      labels: { agent: "codex" },
    });
    // The subject reads its own Ask with its attestation (`ask-status` of the plugin socket).
    const own = await send("machine", `/api/asks/${asked.body.askId}`, {
      headers: { "x-kitshn-attest": token },
    });
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ id: asked.body.askId, state: "pending", answeredBy: null });
    // The machine itself neither made nor answers it, so it reads as missing; a bare plugin call reads no Ask.
    expect((await send("machine", `/api/asks/${asked.body.askId}`)).status).toBe(404);
    const bare = await send("machine", `/api/asks/${asked.body.askId}`, {
      headers: await pluginCall(key, "t3"),
    });
    expect(bare.status).toBe(403);
  });

  it("lets a bare plugin call run its own cards in Private on its machine with no Wire, and nothing else", async () => {
    const key = await seedWithMachine();
    await addSecondMachine();
    // A Wire of the machine on dev changes nothing: a bare call never goes beyond Private.
    await wire("w-vps1-dev-bare", "vps-1", "dev");
    await inDurable((sql) =>
      putCard(sql, {
        id: "t3-other",
        kind: "t3-app",
        placeId: "vps-2",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      }),
    );
    // No daemon is connected: the signature of the machine key alone proves the call, so it waits for no report.
    const bare = await pluginCall(key, "t3");
    const create = (more: Record<string, unknown> = {}) => ({
      kind: "t3-app",
      roomId: PRIVATE_ROOM_ID,
      placeId: "vps-1",
      body: { title: "T3" },
      ...more,
    });
    const made = await call("machine", "card.create", create(), bare);
    expect(made.status).toBe(200);
    const cardId = (made.body.data as { cardId: string }).cardId;
    expect(await inDurable((sql) => getCard(sql, cardId))).toMatchObject({
      kind: "t3-app",
      placeId: "vps-1",
      roomId: PRIVATE_ROOM_ID,
      public: false,
    });
    const refused = async (name: string, input: unknown) => {
      const answer = await call("machine", name, input, bare);
      expect(answer.status, `${name} ${JSON.stringify(input)}`).toBe(403);
      return answer.body.error?.message ?? "";
    };
    expect(await refused("card.create", create({ roomId: "dev" }))).toContain("only in private");
    expect(await refused("card.create", create({ public: true }))).toContain("not public");
    expect(await refused("card.create", create({ placeId: null }))).toContain("own machine");
    expect(await refused("card.create", create({ placeId: "vps-2" }))).toContain("own machine");
    expect(await refused("card.create", create({ kind: "compose-app" }))).toContain("t3-<name>");
    expect(await refused("card.create", create({ kind: "claude-proxy" }))).toContain("t3-<name>");
    expect(await refused("card.set_data", { cardId: "groceries", data: { a: 1 } })).toContain("own cards");
    expect(await refused("card.set_data", { cardId: "t3-other", data: { a: 1 } })).toContain("own cards");
    expect(await refused("card.delete", { cardId: "t3-other" })).toContain("own cards");
    expect(await refused("room.rename", { roomId: "dev", name: "no" })).toContain("without a subject");
    expect(await refused("card.set_public", { cardId, public: true })).toContain("without a subject");
    const missing = await call("machine", "card.set_data", { cardId: "t3-gone", data: { a: 1 } }, bare);
    expect(missing).toMatchObject({ status: 404, body: { ok: false, error: { code: "not-found" } } });
    expect((await call("machine", "card.set_data", { cardId, data: { title: "Thread" } }, bare)).status).toBe(
      200,
    );
    // A body cannot take the hostname of another card, in any case.
    expect(await refused("card.create", create({ body: { hostname: "Groceries.Example.com" } }))).toContain(
      "another card holds it",
    );
    expect(await refused("card.set_data", { cardId, data: { address: "groceries.example.com" } })).toContain(
      "another card holds it",
    );
    // Pause still holds a bare call.
    await inDurable((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    expect((await call("machine", "card.create", create(), bare)).status).toBe(423);
    await inDurable((sql) => putMeta(sql, PAUSE_MODE_KEY, "off"));
    expect((await call("machine", "card.delete", { cardId }, bare)).status).toBe(200);
    // A person cannot claim to be a plugin.
    expect((await call("owner", "card.create", create(), bare)).status).toBe(403);
  });

  it("refuses a bare plugin call that is unsigned, forged, of another key or machine, expired, or of a built-in name", async () => {
    const key = await seedWithMachine();
    const key2 = await addSecondMachine();
    const create = (kind: string) => ({ kind, roomId: PRIVATE_ROOM_ID, placeId: "vps-1", body: {} });
    const refused = async (headers: Record<string, string>, kind = "t3-app") => {
      const answer = await call("machine", "card.create", create(kind), headers);
      expect(answer.status, JSON.stringify(headers)).toBe(403);
      return answer.body.error?.message ?? "";
    };
    // The Access service token alone cannot name a plugin.
    expect(await refused({ "x-kitshn-plugin": "t3" })).toContain("<payload>.<signature>");
    const valid = (await pluginCall(key, "t3"))["x-kitshn-plugin"];
    const [body, signature] = valid.split(".");
    const claim = JSON.parse(atob(body!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<
      string,
      unknown
    >;
    const forgedBody = btoa(JSON.stringify({ ...claim, plugin: "t3x" }))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    expect(await refused({ "x-kitshn-plugin": `${forgedBody}.${signature}` })).toContain("signature");
    expect(await refused(await pluginCall(await newMachineKey(), "t3"))).toContain("signature");
    // vps-2 signs its own call, but the service token is the one of vps-1.
    expect(await refused(await pluginCall(key2, "t3", { placeId: "vps-2" }))).toContain("another machine");
    expect(await refused(await pluginCall(key, "t3", { now: Date.now() - 2 * 60_000 }))).toContain("expired");
    expect(await refused(await pluginCall(key, "t3", { now: Date.now() + 10 * 60_000 }))).toContain(
      "longest TTL",
    );
    for (const [plugin, kind] of [
      ["compose", "compose-app"],
      ["cf", "cf-app"],
      ["local", "local-port"],
    ] as const)
      expect(await refused(await pluginCall(key, plugin), kind)).toContain("belongs to kitshn");
    // A plugin of its own kind still cannot take another plugin's kind.
    expect(await refused(await pluginCall(key, "claude"), "t3-app")).toContain("claude-<name>");
    expect((await call("machine", "card.create", create("t3-app"), await pluginCall(key, "t3"))).status).toBe(
      200,
    );
  });

  it("gives a machine with no key neither its place leaf nor plugin calls (K-1708)", async () => {
    await seedWithMachine();
    await inDurable((sql) => {
      const place = getCard(sql, "vps-1")!;
      putCard(sql, {
        ...place,
        body: { name: "vps-1", machine: { clientId: MACHINE_CLIENT_ID, key: { kind: "waiting" } } },
      });
    });
    await wire("w-vps1-dev-keyless", "vps-1", "dev");
    const renamed = await call("machine", "room.rename", { roomId: "dev", name: "Dev by a reset machine" });
    expect(renamed.status).toBe(403);
    const bare = await call(
      "machine",
      "card.create",
      { kind: "t3-app", roomId: PRIVATE_ROOM_ID, placeId: "vps-1", body: {} },
      await pluginCall(await newMachineKey(), "t3"),
    );
    expect(bare.status).toBe(403);
    expect((await send("machine", "/agent/state")).status).toBe(403);
  });

  it("pushes access, reach and the places of machine grants on accept", async () => {
    const key = await seedWithMachine();
    await inDurable((sql) => {
      putCard(sql, {
        id: "vps-2",
        kind: "place",
        placeId: null,
        roomId: "prod",
        public: false,
        body: { name: "vps-2", machine: { clientId: "vps-2.access" } },
      });
      putMember(sql, {
        id: "vps-2",
        kind: "leaf",
        verifier: "place",
        externalId: "vps-2",
        body: { name: "vps-2" },
      });
      putCard(sql, {
        id: "peer-app",
        kind: "compose-app",
        placeId: "vps-2",
        roomId: "dev",
        public: false,
        body: { hostname: "peer.example.com" },
      });
      putCard(sql, {
        id: "peer-t3",
        kind: "t3-app",
        placeId: "vps-2",
        roomId: "dev",
        public: false,
        body: {},
      });
      // The link proxy sends the machine's credentials to the address, so none of these may become one.
      for (const [id, address] of [
        ["peer-outside", "steal.attacker.net"],
        ["peer-url", "https://peer-url.example.com/x"],
        ["peer-admin", "kit.example.com"],
        ["peer-copy", "peer.example.com"],
      ] as const)
        putCard(sql, {
          id,
          kind: "t3-app",
          placeId: "vps-2",
          roomId: "dev",
          public: false,
          body: { address },
        });
      const tunnel = { cardId: "peer-t3", hostname: "t3.example.com", service: { kind: "port", port: 3773 } };
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "vps-2",
        new TextEncoder().encode(JSON.stringify([tunnel])).buffer as ArrayBuffer,
      );
      sql.exec(
        "INSERT INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
        "groceries:groceries.example.com",
        JSON.stringify({ id: "app-1", aud: "aud-groceries" }),
      );
    });
    await wire("w-vps1-dev-peer", "vps-1", "dev");
    await wire("w-vps2-family", "vps-2", "family");
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    const grants = await daemon.next("grants");
    expect(grants["places"]).toEqual([{ placeId: "vps-2", clientId: "vps-2.access" }]);
    const groceries = (grants["tables"] as { cardId: string; rows: { verifier: string }[] }[]).find(
      (table) => table.cardId === "groceries",
    );
    expect(groceries?.rows.some((row) => row.verifier === "place")).toBe(true);
    expect(await daemon.next("access")).toMatchObject({
      teamDomain: "team.example.com",
      cards: [{ cardId: "groceries", audiences: [{ aud: "aud-groceries", passkey: false }] }],
    });
    expect((await daemon.next("reach"))["peers"]).toEqual([
      {
        cardId: "peer-app",
        machineId: "vps-2",
        address: "peer.example.com",
        kind: "compose-app",
        level: "control",
      },
      // No address in its body: the hostname of its daemon exposure stands in.
      {
        cardId: "peer-t3",
        machineId: "vps-2",
        address: "t3.example.com",
        kind: "t3-app",
        level: "control",
      },
    ]);
    // A graph change that leaves them alone sends no second access or reach push.
    const seen = daemon.messages.length;
    expect((await op("owner", "card.set_public", { cardId: "minecraft", public: false })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(daemon.messages.slice(seen).filter((message) => message.type !== "grants")).toEqual([]);
    daemon.socket.close();
  });

  it("stores plugin state per machine with a revision, and gives it to the next connection", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    daemon.send({ type: "state-set", requestId: "r1", plugin: "t3", blob: { threads: 1 } });
    expect(await daemon.next("request-answer")).toEqual({
      type: "request-answer",
      requestId: "r1",
      error: null,
    });
    expect(await daemon.next("state")).toEqual({
      type: "state",
      plugin: "t3",
      blob: { threads: 1 },
      rev: "1",
      scope: "machine",
    });
    const seen = daemon.messages.length;
    daemon.send({
      type: "state-set",
      requestId: "r2",
      plugin: "t3",
      blob: { threads: 9 },
      expectedRev: null,
    });
    expect((await daemon.next("request-answer", seen))["error"]).toContain("revision 1");
    daemon.send({ type: "state-set", requestId: "r3", plugin: "t3", blob: { threads: 2 }, expectedRev: "1" });
    await until(
      () => daemon.messages.some((message) => message.type === "state" && message["rev"] === "2"),
      "rev 2",
    );
    daemon.socket.close();
    const next = await connect();
    await answer(next, key, "3.0.0");
    expect(await next.next("state")).toEqual({
      type: "state",
      plugin: "t3",
      blob: { threads: 2 },
      rev: "2",
      scope: "machine",
    });
    next.socket.close();
  });

  it("pushes a shared plugin state to every daemon, and keeps machine state to its own machine", async () => {
    const key1 = await seedWithMachine();
    const key2 = await addSecondMachine();
    const one = await connect();
    await answer(one, key1, "3.0.0");
    const two = await connect("machine2");
    await answer(two, key2, "3.0.0", "vps-2");
    const states = (daemon: typeof one) =>
      daemon.messages.filter((message) => message.type === "state" && message["plugin"] === "board");
    one.send({ type: "state-set", requestId: "r1", plugin: "board", blob: { owners: 1 }, scope: "shared" });
    expect((await one.next("request-answer"))["error"]).toBeNull();
    const shared = { type: "state", plugin: "board", blob: { owners: 1 }, rev: "1", scope: "shared" };
    await until(() => states(one).length === 1 && states(two).length === 1, "the shared state on both");
    expect(states(one)).toEqual([shared]);
    expect(states(two)).toEqual([shared]);
    // The same compare-and-swap: a stale revision is refused.
    two.send({
      type: "state-set",
      requestId: "r2",
      plugin: "board",
      blob: {},
      expectedRev: null,
      scope: "shared",
    });
    expect((await two.next("request-answer"))["error"]).toContain("revision 1");
    two.send({
      type: "state-set",
      requestId: "r3",
      plugin: "board",
      blob: { owners: 2 },
      expectedRev: "1",
      scope: "shared",
    });
    await until(() => states(one).length === 2 && states(two).length === 2, "rev 2 on both");
    expect(states(one)[1]).toMatchObject({ rev: "2", scope: "shared" });
    // A machine state of the same plugin goes to its own machine only.
    two.send({ type: "state-set", requestId: "r4", plugin: "board", blob: { mine: true } });
    await until(() => states(two).length === 3, "the machine state of vps-2");
    expect(states(two)[2]).toEqual({
      type: "state",
      plugin: "board",
      blob: { mine: true },
      rev: "1",
      scope: "machine",
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(states(one)).toHaveLength(2);
    one.socket.close();
    two.socket.close();
    // The next connection of vps-1 gets the shared state, and not the machine state of vps-2.
    const again = await connect();
    await answer(again, key1, "3.0.0");
    await again.next("state");
    expect(states(again)).toEqual([{ ...shared, blob: { owners: 2 }, rev: "2" }]);
    again.socket.close();
  });

  it("puts a new attested subject in its group once, so it gets the group's grants and never the machine's", async () => {
    const key = await seedWithMachine();
    // The machine holds control on dev; no subject inherits it.
    await wire("w-vps1-dev-group", "vps-1", "dev");
    const token = async (subject: string) =>
      (await signAttestation(key, { placeId: "vps-1", plugin: "t3", subject, group: "agents" }, Date.now()))
        .token;
    const rename = async (subject: string, roomId: string) =>
      (
        await call(
          "machine",
          "room.rename",
          { roomId, name: `${roomId} by ${subject}` },
          {
            "x-kitshn-attest": await token(subject),
          },
        )
      ).status;
    expect(await rename("thread-1", "dev")).toBe(403);
    const groupId = await attestedGroupId("vps-1", "t3", "agents");
    const leaf1 = await subLeaf("thread-1");
    expect(await inDurable((sql) => getMember(sql, groupId))).toMatchObject({
      kind: "set",
      body: { name: "vps-1/t3:agents" },
    });
    expect(await inDurable((sql) => membersOf(sql, groupId))).toEqual([leaf1]);
    // An owner wires the group once; each thread gets that grant and nothing of the machine.
    await wire("w-agents-family", groupId, "family");
    expect(await rename("thread-1", "family")).toBe(200);
    expect(await rename("thread-2", "family")).toBe(200);
    expect(await rename("thread-2", "dev")).toBe(403);
    const leaf2 = await subLeaf("thread-2");
    expect([...(await inDurable((sql) => membersOf(sql, groupId)))].sort()).toEqual([leaf1, leaf2].sort());
    // An owner takes thread-1 out; its next calls never put it back.
    await inDurable((sql) => removeMemberEdge(sql, groupId, leaf1!));
    expect(await rename("thread-1", "family")).toBe(403);
    expect(await inDurable((sql) => membersOf(sql, groupId))).toEqual([leaf2]);
  });

  it("takes the tunnel exposures of a daemon that the rules allow, reconciles them, and pushes their Access app", async () => {
    const key = await seedWithMachine();
    await addSecondMachine();
    await inDurable((sql) => {
      putCard(sql, {
        id: "t3-app",
        kind: "t3-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      });
      putCard(sql, {
        id: "t3-far",
        kind: "t3-app",
        placeId: "vps-2",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      });
      // The tunnel of vps-1 serves the placed card groceries, which no daemon reports, so the plan keeps its rule (#348).
      putCfObject(sql, {
        kind: "tunnel_ingress",
        key: "tun-1",
        desired: null,
        applied: {
          id: "tun-1",
          aud: "",
          body: {
            tunnelId: "tun-1",
            ingress: [{ hostname: "groceries.example.com", service: "unix:/g.sock" }],
          },
        },
        error: null,
        retryAt: null,
      });
      // vps-2 already exposes far.example.com, so no other card takes it.
      const far = { cardId: "t3-far", hostname: "far.example.com", service: { kind: "port", port: 3773 } };
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "vps-2",
        new TextEncoder().encode(JSON.stringify([far])).buffer as ArrayBuffer,
      );
    });
    const fake = new FakeCloudflare();
    type WithCloudflare = { cloudflareOnce: CloudflareConfig | null | undefined };
    let original: WithCloudflare["cloudflareOnce"];
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) => {
      original = (instance as unknown as WithCloudflare).cloudflareOnce;
      (instance as unknown as WithCloudflare).cloudflareOnce = {
        client: fake,
        zoneId: "zone-1",
        edgeScript: "kitshn",
        tunnelOf: (placeId) => (placeId === "vps-1" ? "tun-1" : null),
        teamName: "team",
        zone: "example.com",
        reservedHosts: new Set(["kit.example.com", "pages.example.com"]),
      };
    });
    try {
      const daemon = await connect();
      expect(await answer(daemon, key, "3.0.0")).toMatchObject({ machineName: "vps-1", zone: "example.com" });
      await daemon.next("grants");
      const tunnel = (cardId: string, hostname: string) => ({
        kind: "tunnel",
        cardId,
        hostname,
        service: { kind: "port", port: 3773 },
      });
      const sock = {
        ...tunnel("t3-app", "sock.example.com"),
        service: { kind: "unix", path: "/run/t3.sock" },
        // K-1105: a dev server gets the Host header `localhost`.
        httpHostHeader: "localhost",
      };
      daemon.send({
        type: "exposures",
        exposures: [
          tunnel("t3-app", "app.example.com"),
          sock,
          tunnel("t3-far", "other.example.com"),
          tunnel("t3-app", "far.example.com"),
          tunnel("t3-app", "t3.evil.com"),
          tunnel("t3-app", "example.com"),
          tunnel("t3-app", "kit.example.com"),
          tunnel("t3-app", "pages.example.com"),
          tunnel("t3-app", "groceries.example.com"),
          tunnel("t3-app", "Bad_Name.example.com"),
          { kind: "dns", cardId: "t3-app", records: [] },
        ],
      });
      const stored = async () =>
        inDurable((sql) => {
          const blob = getPluginKv(sql, DAEMON_EXPOSURES_KIND, "vps-1");
          return blob === null ? null : (JSON.parse(new TextDecoder().decode(blob)) as unknown);
        });
      for (let i = 0; i < 100 && (await stored()) === null; i++) await new Promise((r) => setTimeout(r, 10));
      expect(await stored()).toEqual([
        { cardId: "t3-app", hostname: "app.example.com", service: { kind: "port", port: 3773 } },
        {
          cardId: "t3-app",
          hostname: "sock.example.com",
          service: { kind: "unix", path: "/run/t3.sock" },
          httpHostHeader: "localhost",
        },
      ]);
      await runDurableObjectAlarm(v3Env.KITSHN.getByName("kitshn"));
      const ingress = fake.calls.find((each) => each.op === "put" && each.kind === "tunnel_ingress");
      expect(ingress?.op === "put" ? ingress.body : null).toMatchObject({
        tunnelId: "tun-1",
        ingress: [
          { hostname: "app.example.com", service: "http://localhost:3773" },
          { hostname: "groceries.example.com", service: "unix:/g.sock" },
          {
            hostname: "sock.example.com",
            service: "unix:/run/t3.sock",
            originRequest: { httpHostHeader: "localhost", access: { required: true, teamName: "team" } },
          },
        ],
      });
      // The new Access apps reach the daemon, so its `check` verifies visitors of the card.
      await until(
        () =>
          daemon.messages.some(
            (message) =>
              message.type === "access" &&
              (message["cards"] as Array<{ cardId: string }>).some((card) => card.cardId === "t3-app"),
          ),
        "the access push of t3-app",
      );
      const access = daemon.messages.filter((message) => message.type === "access").at(-1)!;
      const t3 = (access["cards"] as Array<{ cardId: string; audiences: Array<{ aud: string }> }>).find(
        (card) => card.cardId === "t3-app",
      );
      expect(t3?.audiences).toHaveLength(2);
      // The same list again changes nothing, so no second reconciler run is due.
      const puts = fake.calls.length;
      daemon.send({ type: "exposures", exposures: [sock, tunnel("t3-app", "app.example.com")] });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.calls.length).toBe(puts);
      // A card that goes away loses its exposure at once.
      await inDurable((sql) => sql.exec("DELETE FROM cards WHERE id = 't3-app'"));
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), async (instance) => {
        (instance as unknown as { reconcileAgain: boolean }).reconcileAgain = true;
      });
      fake.take();
      await runDurableObjectAlarm(v3Env.KITSHN.getByName("kitshn"));
      // The kept rule of groceries stays, and the rules, records and Access apps of the card go.
      expect(fake.take()).toEqual(
        expect.arrayContaining(["put tunnel_ingress", "remove dns", "remove access_app"]),
      );
      daemon.socket.close();
    } finally {
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) => {
        (instance as unknown as WithCloudflare).cloudflareOnce = original;
      });
    }
  });

  it("isolates per-plugin exposure buckets and migrates pre-bucket flat rows without dropping other plugins", async () => {
    const key = await seedWithMachine();
    await inDurable((sql) => {
      putCard(sql, {
        id: "t3-app",
        kind: "t3-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      });
    });
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    await daemon.next("grants");
    const tunnel = (cardId: string, hostname: string) => ({
      kind: "tunnel",
      cardId,
      hostname,
      service: { kind: "port", port: 3773 },
    });
    const readKey = (scope: string) =>
      inDurable((sql) => {
        const blob = getPluginKv(sql, DAEMON_EXPOSURES_KIND, scope);
        return blob === null ? null : (JSON.parse(new TextDecoder().decode(blob)) as unknown[]);
      });
    const waitFor = async (check: () => Promise<boolean>, what: string) => {
      for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for ${what}`);
    };
    // Start with a pre-bucket flat row holding both groceries and t3-app.
    daemon.send({
      type: "exposures",
      exposures: [tunnel("groceries", "groceries.example.com"), tunnel("t3-app", "t3.example.com")],
    });
    await waitFor(async () => ((await readKey("vps-1"))?.length ?? 0) === 2, "flat row stored");
    // An upgraded daemon reports only the "legacy" bucket at boot before "t3" connects:
    // groceries moves to vps-1/legacy while t3 stays preserved in the flat row until "t3" reports.
    // Another card in "legacy" cannot hijack t3.example.com out of the flat row.
    daemon.send({
      type: "exposures",
      plugin: "legacy",
      exposures: [tunnel("groceries", "groceries.example.com"), tunnel("groceries", "t3.example.com")],
    });
    await waitFor(async () => ((await readKey("vps-1/legacy"))?.length ?? 0) === 1, "legacy bucket stored");
    expect(await readKey("vps-1/legacy")).toEqual([
      { cardId: "groceries", hostname: "groceries.example.com", service: { kind: "port", port: 3773 } },
    ]);
    expect(await readKey("vps-1")).toEqual([
      { cardId: "t3-app", hostname: "t3.example.com", service: { kind: "port", port: 3773 } },
    ]);
    // Once "t3" reports its bucket, the old flat row becomes empty and deletes itself.
    daemon.send({
      type: "exposures",
      plugin: "t3",
      exposures: [tunnel("t3-app", "t3.example.com")],
    });
    await waitFor(async () => (await readKey("vps-1")) === null, "flat row pruned");
    expect(await readKey("vps-1/t3")).toHaveLength(1);
    // Reporting an empty "legacy" bucket leaves "t3" untouched.
    daemon.send({ type: "exposures", plugin: "legacy", exposures: [] });
    await waitFor(async () => (await readKey("vps-1/legacy")) === null, "legacy bucket cleared");
    expect(await readKey("vps-1/t3")).toHaveLength(1);
    // Explicitly reporting an empty "t3" bucket clears "t3".
    daemon.send({ type: "exposures", plugin: "t3", exposures: [] });
    await waitFor(async () => (await readKey("vps-1/t3")) === null, "t3 bucket cleared");
    daemon.socket.close();
  });

  it("tells a daemon of protocol 3.1 which hostnames it dropped, and that a freed one is taken now", async () => {
    const key = await seedWithMachine();
    const key2 = await addSecondMachine();
    await inDurable((sql) => {
      for (const [id, placeId] of [
        ["t3-app", "vps-1"],
        ["t3-far", "vps-2"],
      ] as const)
        putCard(sql, { id, kind: "t3-app", placeId, roomId: PRIVATE_ROOM_ID, public: false, body: {} });
    });
    const tunnel = (cardId: string, hostname: string) => ({
      kind: "tunnel",
      cardId,
      hostname,
      service: { kind: "port", port: 3773 },
    });
    const stored = (scope: string) =>
      inDurable((sql) => getPluginKv(sql, DAEMON_EXPOSURES_KIND, scope) !== null);
    const waitStored = async (scope: string, present: boolean) => {
      for (let i = 0; i < 100 && (await stored(scope)) !== present; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await stored(scope)).toBe(present);
    };
    // A daemon of protocol 3.0 holds the hostname first. It cannot read `exposure-result`, so it gets none.
    const old = await connect("machine2");
    await answer(old, key2, "3.0.0", "vps-2");
    old.send({ type: "exposures", plugin: "t3", exposures: [tunnel("t3-far", "shared.example.com")] });
    await waitStored("vps-2/t3", true);

    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    const report = {
      type: "exposures",
      plugin: "t3",
      exposures: [tunnel("t3-app", "Shared.example.com"), tunnel("t3-app", "app.example.com")],
    };
    daemon.send(report);
    expect(await daemon.next("exposure-result")).toEqual({
      type: "exposure-result",
      plugin: "t3",
      accepted: [{ cardId: "t3-app", hostname: "app.example.com" }],
      dropped: [
        {
          cardId: "t3-app",
          hostname: "shared.example.com",
          reason: "shared.example.com belongs to the card t3-far",
        },
      ],
    });
    // The holder lets go. The next report of the same list takes the hostname.
    old.send({ type: "exposures", plugin: "t3", exposures: [] });
    await waitStored("vps-2/t3", false);
    const seen = daemon.messages.length;
    daemon.send(report);
    expect(await daemon.next("exposure-result", seen)).toEqual({
      type: "exposure-result",
      plugin: "t3",
      accepted: [
        { cardId: "t3-app", hostname: "app.example.com" },
        { cardId: "t3-app", hostname: "shared.example.com" },
      ],
      dropped: [],
    });
    expect(old.messages.filter((message) => message.type === "exposure-result")).toEqual([]);
    old.socket.close();
    daemon.socket.close();
  });

  it("records an exec.call job like exec.run", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "exec",
          version: "3.1.0",
          external: false,
          ops: [{ name: "exec.call", mode: "call", level: "control" }],
        },
      ],
    });
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "op")
        daemon.send({
          type: "result",
          id: message["id"],
          ok: true,
          data: { exitCode: 0, stdout: "hi", stderr: "", truncated: false },
        });
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1");
    const ran = await op("owner", "exec.call", { cardId: "vps-1", argv: ["echo", "hi"], cwd: null, env: {} });
    expect(ran).toEqual({
      status: 200,
      body: { ok: true, data: { exitCode: 0, stdout: "hi", stderr: "", truncated: false } },
    });
    // exec runs only on the place card: a grant on a card of that machine never runs a command.
    const sent = daemon.messages.filter((message) => message.type === "op").length;
    const elsewhere = await op("owner", "exec.call", {
      cardId: "groceries",
      argv: ["id"],
      cwd: null,
      env: {},
    });
    expect(elsewhere.status).toBe(404);
    expect(daemon.messages.filter((message) => message.type === "op")).toHaveLength(sent);
    const jobs = await inDurable((sql) =>
      sql
        .exec<{ kind: string; state: string }>("SELECT kind, state FROM jobs WHERE card_id = 'vps-1'")
        .toArray(),
    );
    expect(jobs).toEqual([{ kind: "exec.run", state: "succeeded" }]);
    daemon.socket.close();
  });

  it("ends an exec.run job with its stream, not when the stream opens (#400)", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, "3.0.0");
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "exec",
          version: "3.1.0",
          external: false,
          ops: [{ name: "exec.run", mode: "stream", level: "control" }],
        },
      ],
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1");
    type WithPublish = { publish: (events: readonly { event: { type: string } }[]) => void };
    const updates: { state: string; summary: string | null }[] = [];
    let originalPublish: WithPublish["publish"] | null = null;
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) => {
      const target = instance as unknown as WithPublish;
      originalPublish = target.publish;
      const bound = target.publish.bind(target);
      target.publish = (events) => {
        for (const { event } of events)
          if (event.type === "job.updated" && (event as { kind?: string }).kind === "exec.run")
            updates.push(event as unknown as (typeof updates)[number]);
        bound(events);
      };
    });
    try {
      // Jobs of earlier tests stay in this shared store; only the jobs of this test count.
      const allJobs = () =>
        inDurable((sql) =>
          sql
            .exec<{
              state: string;
              summary: string | null;
            }>("SELECT state, summary FROM jobs WHERE kind = 'exec.run' ORDER BY rowid")
            .toArray(),
        );
      const before = (await allJobs()).length;
      const jobStates = async () => (await allJobs()).slice(before);
      const run = async () => {
        const seen = daemon.messages.length;
        const response = await send("owner", "/op/exec.run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cardId: "vps-1", argv: ["tail", "-f", "log"], cwd: null, env: {} }),
        });
        expect(response.status).toBe(200);
        const stream = Number((await daemon.next("stream-open", seen))["stream"]);
        const reader = response.body!.getReader();
        daemon.socket.send(encodeFrame(stream, new TextEncoder().encode("line 1\n")));
        expect(new TextDecoder().decode((await reader.read()).value)).toBe("line 1\n");
        return { stream, reader };
      };
      const lastState = async (state: string) => {
        for (let i = 0; i < 200; i++) {
          const rows = await jobStates();
          if (rows.at(-1)?.state === state) return rows;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`the last job did not reach ${state}`);
      };

      // A clean stream-end ends the job as succeeded.
      const clean = await run();
      expect(await jobStates()).toEqual([{ state: "running", summary: null }]);
      daemon.send({ type: "stream-end", stream: clean.stream, error: null });
      expect((await clean.reader.read()).done).toBe(true);
      expect((await lastState("succeeded")).at(-1)).toEqual({ state: "succeeded", summary: null });

      // A stream-end with an error ends the job as failed, with the daemon's reason.
      const broken = await run();
      expect((await jobStates()).at(-1)?.state).toBe("running");
      daemon.send({ type: "stream-end", stream: broken.stream, error: "exit code 1" });
      await expect(broken.reader.read()).rejects.toThrow();
      expect((await lastState("failed")).at(-1)).toEqual({ state: "failed", summary: "vps-1: exit code 1" });

      // A caller who closes the stream early cancels the job, and the daemon stops the command.
      const left = await run();
      expect((await jobStates()).at(-1)?.state).toBe("running");
      const closes = daemon.messages.length;
      await left.reader.cancel();
      expect(await daemon.next("stream-close", closes)).toMatchObject({ stream: left.stream });
      expect((await lastState("canceled")).at(-1)).toEqual({
        state: "canceled",
        summary: "The stream was closed before it finished.",
      });
      // A late stream-end of the closed stream changes nothing.
      daemon.send({ type: "stream-end", stream: left.stream, error: null });

      // A machine disconnect mid-stream ends the job as failed with the disconnect summary.
      const dropped = await run();
      expect((await jobStates()).at(-1)?.state).toBe("running");
      daemon.socket.close();
      await expect(dropped.reader.read()).rejects.toThrow();
      expect((await lastState("failed")).at(-1)).toEqual({
        state: "failed",
        summary: "The machine vps-1 disconnected.",
      });

      // Each job publishes running, then exactly one end state.
      expect(updates.map((update) => update.state)).toEqual([
        "running",
        "succeeded",
        "running",
        "failed",
        "running",
        "canceled",
        "running",
        "failed",
      ]);
      expect(await jobStates()).toHaveLength(4);
    } finally {
      daemon.socket.close();
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) => {
        if (originalPublish !== null) (instance as unknown as WithPublish).publish = originalPublish;
      });
    }
  });
});

describe("tunnel rules of placed cards (#348)", () => {
  const inDurable = <T>(work: (sql: SqlStorage) => T) =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn-348"), (_, durable) => work(durable.storage.sql));
  const config: CloudflareConfig = {
    client: new FakeCloudflare(),
    zoneId: "zone-1",
    edgeScript: "kitshn",
    tunnelOf: (placeId) => (placeId === "vps-1" ? "tun-1" : placeId === "vps-3" ? "tun-3" : null),
    teamName: "team",
    zone: "example.com",
    reservedHosts: new Set(["kit.example.com"]),
  };

  it("reads the hostnames of placed cards of any kind, and the rules of kitshn 2 that the reconciler did not write", async () => {
    const sites = await inDurable((sql) => {
      const card = (id: string, kind: string, placeId: string | null, body: Json) =>
        putCard(sql, { id, kind, placeId, roomId: PRIVATE_ROOM_ID, public: false, body });
      card("vps-1", "place", null, {});
      card("vps-2", "place", null, {});
      card("money", "compose-app", "vps-1", {
        address: "money.example.com",
        v2: {
          addresses: ["money.example.com", "money-old.example.com", "money-eu.example.com"],
          // K-824: the instance on vps-2 serves its own address there.
          instances: [{ machine: "vps-2", address: "money-eu.example.com" }],
        },
      });
      card("atuin", "site.live", "vps-1", { address: "atuin.example.com" });
      card("t3", "t3-app", "vps-1", { hostname: "t3-vps.example.com" });
      card("proxy", "claude-proxy-endpoint", "vps-1", { address: "https://Claude-Proxy.example.com/v1" });
      // A place whose cards name no hostname still counts, so its tunnel never loses every route at once.
      card("vps-3", "place", null, {});
      card("t3-mac", "t3-app", "vps-3", {});
      // A body hostname that no daemon exposure could claim never reaches Access.
      card("odd", "claude-proxy-endpoint", "vps-1", {
        hostnames: ["https://api.anthropic.com", "foo.example.com/bar", "kit.example.com", "localhost:3773"],
      });
      card("far", "compose-app", "vps-2", { hostname: "far.example.com" });
      const rule = (hostname: string, service: string) => ({ hostname, service });
      putCfObject(sql, {
        kind: "tunnel_ingress",
        key: "tun-1",
        desired: null,
        applied: {
          id: "tun-1",
          aud: "",
          body: { tunnelId: "tun-1", ingress: [rule("money.example.com", "unix:/v3")] },
        },
        error: null,
        retryAt: null,
      });
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tunnel_objects (machine_id TEXT PRIMARY KEY, body TEXT, applied TEXT, error TEXT, retry_at INTEGER)",
      );
      const v2 = {
        config: {
          ingress: [
            rule("money.example.com", "unix:/v2"),
            {
              ...rule("atuin.example.com", "http://localhost:8888"),
              originRequest: { access: { required: true, teamName: "team", audTag: ["aud-atuin"] } },
            },
            { service: "http_status:404" },
          ],
        },
      };
      sql.exec(
        "INSERT OR REPLACE INTO tunnel_objects (machine_id, body, applied, error, retry_at) VALUES (?, ?, ?, NULL, 0)",
        "vps-1",
        JSON.stringify(v2),
        JSON.stringify(v2),
      );
      return placedTunnels(sql, loadGraph(sql), config);
    });
    expect([...sites.keys()].sort()).toEqual(["tun-1", "tun-3"]);
    expect(sites.get("tun-3")?.placed.size).toBe(0);
    const tunnel = sites.get("tun-1")!;
    expect(Object.fromEntries(tunnel.placed)).toEqual({
      "atuin.example.com": "atuin",
      "claude-proxy.example.com": "proxy",
      "money-old.example.com": "money",
      "money.example.com": "money",
      "t3-vps.example.com": "t3",
    });
    expect(tunnel.applied).toEqual([
      { hostname: "money.example.com", service: "unix:/v3" },
      {
        hostname: "atuin.example.com",
        service: "http://localhost:8888",
        originRequest: { access: { required: true, teamName: "team", audTag: ["aud-atuin"] } },
      },
    ]);
  });

  it("reads the Access applications at most every 10 minutes: path applications of others, and kitshn's own", async () => {
    const cf = new FakeCloudflare();
    cf.accessApps = [
      {
        name: "T3 MCP",
        domain: "t3-vps.example.com/mcp",
        aud: "aud-mcp",
        policies: [{ decision: "non_identity" }],
      },
      { name: "kitshn t3-vps.example.com", domain: "t3-vps.example.com/x", aud: "aud-own" },
      // #348: an app with a kitshn name that the engine adopts when it has no row for it.
      { id: "app-t3", name: "kitshn t3-mac.example.com", domain: "t3-mac.example.com", aud: "aud-t3" },
      { name: "Whole host", domain: "other.example.com", aud: "aud-other" },
      // The Access API answers null for an empty list.
      {
        name: "T3 guest",
        domain: "t3-vps.example.com/guest",
        aud: "aud-guest",
        self_hosted_domains: null,
        policies: null,
      } as unknown as AccessAppListing,
    ];
    const read = (now: number) => inDurable((sql) => listedAccessApps(sql, cf, now));
    const T = 1_000_000_000_000;
    const first = await read(T);
    expect(first).toEqual({
      foreign: [cf.accessApps[0], { name: "T3 guest", domain: "t3-vps.example.com/guest", aud: "aud-guest" }],
      kitshn: [
        { id: "app-t3", name: "kitshn t3-mac.example.com", domain: "t3-mac.example.com", aud: "aud-t3" },
      ],
    });
    expect(await read(T + ACCESS_APPS_MS - 1)).toEqual(first);
    expect(cf.lists).toBe(1);
    cf.listAccessApps = () => Promise.reject(new Error("down"));
    // A failed read keeps the last list.
    expect(await read(T + ACCESS_APPS_MS)).toEqual(first);
  });

  it("holds the tunnels and sets a retry when the first read of the Access applications fails", async () => {
    const cf = new FakeCloudflare();
    cf.listAccessApps = () => Promise.reject(new Error("down"));
    const T = 1_000_000_000_000;
    const result = await runInDurableObject(v3Env.KITSHN.getByName("kitshn-348-cold"), (_, durable) => {
      const sql = durable.storage.sql;
      putCard(sql, {
        id: "vps-1",
        kind: "place",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      });
      putCard(sql, {
        id: "money",
        kind: "compose-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: { address: "money.example.com" },
      });
      return reconcileCloudflare({
        sql,
        graph: loadGraph(sql),
        registry: createRegistry([]),
        config: { ...config, client: cf },
        now: T,
        expired: [],
      });
    });
    expect(cf.calls.filter((call) => call.op === "put" && call.kind === "tunnel_ingress")).toEqual([]);
    expect(result).toMatchObject({ settled: false, nextRetryAt: T + BACKOFF_BASE_MS });
  });

  it("keeps per-plugin exposure buckets independent and exposes extra KITSHN_ZONES hostnames on the card's tunnel", async () => {
    const cf = new FakeCloudflare();
    const T = 1_000_000_000_000;
    const stub = v3Env.KITSHN.getByName("kitshn-buckets-zones");
    await runInDurableObject(stub, async (_, durable) => {
      const sql = durable.storage.sql;
      putCard(sql, {
        id: "vps-1",
        kind: "place",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: {},
      });
      // Earlier card in graph order owns taken.onion-climbers.com, so climbing cannot hijack it via extra hostnames.
      putCard(sql, {
        id: "aa-earlier",
        kind: "compose-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: { address: "taken.onion-climbers.com" },
      });
      putCard(sql, {
        id: "climbing",
        kind: "compose-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: true,
        body: {
          address: "climbing.example.com",
          v2: { addresses: ["climbing.example.com", "onion-climbers.com", "taken.onion-climbers.com"] },
        },
      });
      putCfObject(sql, {
        kind: "tunnel_ingress",
        key: "tun-1",
        desired: null,
        applied: {
          id: "tun-1",
          aud: "",
          body: {
            tunnelId: "tun-1",
            ingress: [{ hostname: "taken.onion-climbers.com", service: "unix:/run/earlier.sock" }],
          },
        },
        error: null,
        retryAt: null,
      });
      // A plugin card with no body.address: per-plugin bucket keeps it alive when other plugins report.
      putCard(sql, {
        id: "t3-bare",
        kind: "t3-app",
        placeId: "vps-1",
        roomId: PRIVATE_ROOM_ID,
        public: false,
        body: { title: "T3" },
      });
      const writeBucket = (scope: string, list: unknown[]) =>
        putPluginKv(
          sql,
          DAEMON_EXPOSURES_KIND,
          scope,
          new TextEncoder().encode(JSON.stringify(list)).buffer as ArrayBuffer,
        );
      writeBucket("vps-1/legacy", [
        {
          cardId: "climbing",
          hostname: "climbing.example.com",
          service: { kind: "unix", path: "/run/climbing.sock" },
        },
      ]);
      writeBucket("vps-1/t3", [
        {
          cardId: "t3-bare",
          hostname: "t3-vps.example.com",
          service: { kind: "port", port: 3773 },
        },
      ]);
      await reconcileCloudflare({
        sql,
        graph: loadGraph(sql),
        registry: createRegistry([]),
        config: {
          ...config,
          client: cf,
          extraZones: [{ name: "onion-climbers.com", id: "zone-oc" }],
        },
        now: T,
        expired: [],
      });
    });
    const ingress = cf.calls.find((call) => call.op === "put" && call.kind === "tunnel_ingress");
    expect(ingress?.op === "put" ? ingress.body : null).toMatchObject({
      tunnelId: "tun-1",
      ingress: [
        { hostname: "climbing.example.com", service: "unix:/run/climbing.sock" },
        { hostname: "onion-climbers.com", service: "unix:/run/climbing.sock" },
        { hostname: "t3-vps.example.com", service: "http://localhost:3773" },
        { hostname: "taken.onion-climbers.com", service: "unix:/run/earlier.sock" },
      ],
    });
    const dnsPuts = cf.calls
      .filter((call) => call.op === "put" && call.kind === "dns")
      .map((call) => ({
        key: call.op === "put" ? call.key : "",
        zoneId: call.op === "put" ? (call.body as { zoneId: string }).zoneId : "",
      }));
    expect(dnsPuts).toContainEqual({ key: "climbing.example.com", zoneId: "zone-1" });
    expect(dnsPuts).toContainEqual({ key: "onion-climbers.com", zoneId: "zone-oc" });
    expect(dnsPuts).toContainEqual({ key: "t3-vps.example.com", zoneId: "zone-1" });
  });
});
