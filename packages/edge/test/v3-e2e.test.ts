import { createHash } from "node:crypto";
import { copiedRows } from "./copy.ts";
import { beginStart, endOldStarts, startHandle, startOf } from "../src/v3/kernel/starts.ts";
import { wire as testWire, world as testWorld } from "../src/v3/reconcile/testkit.ts";
import { cardHostnames, cardTarget, machinePolicy } from "@kitshn/core";
import { SiteAction } from "../src/v3/kernel/site-actions.ts";
import { claimedHostnames } from "../src/v3/kernel/hosts.ts";
import { gatePasses } from "../src/v3/kernel/passes.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { GITHUB_ISSUER } from "../src/v3/plugins/github.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signAttestation, signPluginCall } from "@kitshn/core/attest";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { type CardId, KITSHN_ROOM_ID, PLACE_EDGE_ID, PRIVATE_ROOM_ID, cardLook } from "@kitshn/core/client";
import {
  deleteCard,
  deleteMember,
  deleteWire,
  markCapabilityDesired,
  capabilitySyncOf,
  getCard,
  getJob,
  getMember,
  holdsMembers,
  getPluginKv,
  membersOf,
  putCard,
  putMember,
  putCfObject,
  putPluginKv,
  deletePluginKv,
  putRoom,
  putWire,
  addMemberEdge,
  removeMemberEdge,
  type Json,
  type Card,
  type Wire,
  patchCapabilityConfig,
  getAsk,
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
import { backupPassword } from "../src/v3/kernel/backup.ts";
import { secretsKey, writeSecret } from "../src/v3/kernel/secrets.ts";
import { redeemPass } from "../src/v3/kernel/passes.ts";
import { CONNECT_PING, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import {
  exportSessionJwk,
  jwkThumbprint,
  newSessionKey,
  passHash,
  proveSession,
  type MemberId,
} from "@kitshn/core";
import { subscriberCaller } from "../src/v3/kernel/event-ops.ts";
import type { V3State } from "../src/v3/kernel/state.ts";
import type { PluginsList, StateSummary } from "../src/v3/shared/reads.ts";
import { routeKernel, type Verify } from "../src/v3/kernel/router.ts";
import type { VerifiedIdentity } from "../src/v3/plugins/contract.ts";
import worker, { ProductionKitshnV3, type V3Env, relaySession, v3Verifier } from "../src/v3/worker.ts";
import { BUCKET_MEASURED_KEY, LAST_REPORTS_KEY, getMeta, putMeta } from "../src/v3/db/store.ts";
import { SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { INPUT_HEADER } from "../src/v3/kernel/do.ts";
import { MACHINE_OFFLINE_GRACE_MS, OFFLINE_SINCE_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import {
  BACKUP_ACCESS_MS,
  BUCKET_BYTES_KEY,
  BUCKET_PARTS_KEY,
  backupAccess,
} from "../src/v3/kernel/backup.ts";
import { adminHosts, createSiteCache, serveHost } from "../src/v3/worker.ts";
import { accessToken, devEnv, publishedKeys, strangerKeys, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { received, watchBackground } from "./background.ts";
import { card as storeCard, withCapability } from "../src/v3/db/testkit.ts";
import type { JsonObject } from "@kitshn/core";

/** WP5.2A: the production v3 Worker end to end, with the demo map, real Access tokens and a fake daemon. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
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
  worker.fetch(await request(who, path, init), who === "dev" ? DEV_ENV : v3Env);

const op = async (who: Who, name: string, input: unknown, requestId?: string) => {
  const response = await send(who, `/op/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(requestId ? { "x-kitshn-request-id": requestId } : {}),
    },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: (await response.json()) as { ok: boolean; data?: unknown } };
};

/** The full-level `view` Wire of `everyone` on a card: what made it public before. */
const shareWire = (cardId: string) => ({
  id: `everyone:card:${cardId}`,
  targetKind: "card" as const,
  targetId: cardId,
  who: "everyone",
  level: "view" as const,
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
});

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
 * Seeds the demo map through a localhost request, then gives the place `vps-1` a machine: its service token and a new
 * key. Returns the private key, as the daemon keeps it.
 */
async function seedWithMachine() {
  await state("dev");
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
    const sql = durable.storage.sql;
    const place = getCard(sql, "vps-1");
    if (place === null) throw new Error("the demo map has no vps-1");
    putCard(
      sql,
      withCapability(place, "place", {
        machine: { clientId: MACHINE_CLIENT_ID, key: { kind: "public", publicKey: key.x, fingerprint } },
      }),
    );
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
    putCard(
      sql,
      storeCard("vps-2", {
        roomId: "prod",
        capabilities: {
          place: {
            machine: { clientId: MACHINE2_CLIENT_ID, key: { kind: "public", publicKey: key.x, fingerprint } },
          },
        },
      }),
    );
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
/** All tests share one kitshn. Each starts an hour after the ones before, or together they pass the limit of an hour. */
beforeEach(() =>
  runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, { storage: { sql } }) => {
    const has = (table: string) =>
      sql.exec("SELECT 1 FROM sqlite_master WHERE name=?", table).toArray().length > 0;
    if (has("asks")) sql.exec("UPDATE asks SET created_at=created_at-3600000 WHERE created_at>3600000");
    if (has("request_parents"))
      sql.exec("UPDATE request_parents SET expires_at=expires_at-3600000, closed_at=closed_at-3600000");
  }),
);

describe("demo map and per-viewer state", () => {
  it("serves the chosen JPEG icon only to signed-in card viewers", async () => {
    await state("dev");
    const cardId = "my-secrets";
    const pixel =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==";
    // Pad the JPEG with two comment segments to test the exact byte boundary.
    const jpeg = atob(pixel);
    const comment = (size: number) =>
      "\xff\xfe" +
      String.fromCharCode((size - 2) >> 8, (size - 2) & 255) +
      "\xff\xc0\x00\x00\x00\x00\x00\x00\xff\xda" +
      "a".repeat(size - 14);
    const padded = (size: number) =>
      btoa(jpeg.slice(0, 2) + comment(50000) + comment(size - 50000 - jpeg.length) + jpeg.slice(2));
    const stage = (base64: string) =>
      op("owner", "card.stage_icon", { cardId, contentType: "image/jpeg", base64 });
    expect((await stage(btoa("\xff\xd8" + comment(50) + "\xff\xd9"))).status).toBe(400);
    const emptyScan = jpeg.slice(0, jpeg.indexOf("\xff\xda") + 14) + "\xff\xd9";
    expect((await stage(btoa(emptyScan))).status).toBe(400);
    expect((await stage(padded(100001))).status).toBe(400);
    const base64 = padded(100000);
    const staged = await stage(base64);
    expect(staged.status).toBe(200);
    const { icon } = staged.body.data as { icon: string };
    expect((await op("owner", "card.set_data", { cardId, icon })).status).toBe(200);
    const path = "/api/cards/my-secrets/icon?v=" + encodeURIComponent(icon);
    expect((await worker.fetch(new Request("https://" + HOST + path), v3Env)).status).toBe(401);
    expect((await send("partner", path)).status).toBe(404);
    const image = await send("owner", path);
    expect(image.headers.get("content-type")).toBe("image/jpeg");
    expect((await image.arrayBuffer()).byteLength).toBe(100000);
  });

  it("seeds the demo map on localhost and shows the owner the whole graph", async () => {
    const owner = await state("dev");
    expect(owner.rooms.map((room) => room.id).sort()).toEqual(
      ["databases", "dev", "family", KITSHN_ROOM_ID, PRIVATE_ROOM_ID, "prod"].sort(),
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
  it("settles only the dispatched machine generation after acknowledgement", async () => {
    const key = await seedWithMachine();
    const object = v3Env.KITSHN.getByName("kitshn");
    const change = () =>
      runInDurableObject(object, (_, durable) =>
        markCapabilityDesired(durable.storage.sql, "vps-1", "place", 1),
      );
    const applied = () =>
      runInDurableObject(
        object,
        (_, durable) =>
          capabilitySyncOf(durable.storage.sql, "vps-1").find((row) => row.capability === "place")
            ?.appliedVersion,
      );
    await change();
    const daemon = await connect();
    try {
      await answer(daemon, key, V3_PROTOCOL);
      const first = (await daemon.next("grants"))["policy"] as {
        revision: number;
        issuedAt: number;
        expiresAt: number;
      };
      expect(first.expiresAt - first.issuedAt).toBe(120000);
      expect(await applied()).toBeNull();
      await change();
      daemon.send({ type: "policy-applied", revision: first.revision });
      const seen = daemon.messages.length;
      daemon.send({ type: "policy-refresh" });
      const fresh = (await daemon.next("grants", seen))["policy"] as { revision: number };
      expect(fresh.revision).toBeGreaterThan(first.revision);
      expect(await applied()).toBeNull();
      daemon.send({ type: "policy-applied", revision: first.revision });
      daemon.send({ type: "ping", barrier: true });
      await daemon.next("pong");
      expect(await applied()).toBeNull();
      daemon.send({ type: "policy-applied", revision: fresh.revision });
      for (let i = 0; i < 40 && (await applied()) === null; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await applied()).toBe(1);
    } finally {
      daemon.socket.close();
    }
  });

  it("drops the tunnel host of a LAN workload on a shared tunnel machine and keeps its neighbours", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    type Table = { cardId: string; tunnelHosts?: string[] };
    const hostsOf = (message: Record<string, unknown>) =>
      Object.fromEntries(
        (message["tables"] as Table[]).map((table) => [table.cardId, table.tunnelHosts ?? []]),
      );
    try {
      await answer(daemon, key, V3_PROTOCOL);
      expect(hostsOf(await daemon.next("grants"))["groceries"]).toEqual(["groceries.example.com"]);
      // A second app of the same machine opts in to LAN; groceries keeps its tunnel host.
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
        const sql = durable.storage.sql;
        const groceries = getCard(sql, "groceries")!;
        putCard(sql, {
          ...withCapability(groceries, "workload", {
            ...groceries.capabilities.workload!.config,
            hostname: "nas.example.com",
            ingress: "lan",
          }),
          id: "nas" as CardId,
          name: "nas",
        });
      });
      const seen = daemon.messages.length;
      daemon.send({ type: "policy-refresh" });
      const hosts = hostsOf(await daemon.next("grants", seen));
      expect(hosts["nas"]).toEqual([]);
      expect(hosts["groceries"]).toEqual(["groceries.example.com"]);
    } finally {
      daemon.socket.close();
      // This file shares storage between tests: leave the demo map as it was.
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
        durable.storage.sql.exec("DELETE FROM cards WHERE id='nas'"),
      );
    }
  });

  it("checks the destination zone before moving from a LAN machine to an edge Site", async () => {
    await seedWithMachine();
    const object = v3Env.KITSHN.getByName("kitshn");
    const cardId = "lan-to-edge";
    await runInDurableObject(object, (_, state) => {
      const sql = state.storage.sql;
      putCard(sql, storeCard("lan-source", { capabilities: { place: { ingress: "lan" } } }));
      putCard(sql, {
        ...storeCard(cardId, { placeId: "lan-source", capabilities: { workload: { driver: "site" } } }),
        capabilities: { workload: { version: 1, config: { driver: "compose" }, grantedBy: null } },
      });
    });
    try {
      const result = await op("owner", "release.deploy", {
        cardId,
        requestId: "lan-destination",
        manifest: {
          key: "app",
          move: true,
          hostnames: ["external.corp.internal"],
          files: [{ path: "index.html", contentType: "text/html", sha256: "a".repeat(64) }],
        },
      });
      expect(JSON.stringify(result.body)).toContain(
        "kitshn does not have the domain of external.corp.internal yet.",
      );
      await runInDurableObject(object, (_, state) => {
        expect(getCard(state.storage.sql, cardId)?.placeId).toBe("lan-source");
        expect(
          state.storage.sql.exec("SELECT 1 FROM site_releases WHERE card_id=?", cardId).toArray(),
        ).toEqual([]);
      });
    } finally {
      await runInDurableObject(object, (_, state) => {
        deleteCard(state.storage.sql, cardId);
        deleteCard(state.storage.sql, "lan-source");
      });
    }
  });

  it("allows external hostnames only for a LAN Site and still reserves the control host", async () => {
    await seedWithMachine();
    const object = v3Env.KITSHN.getByName("kitshn");
    const cardId = "lan-host-edit";
    const set = (hostname: string, lan: boolean) =>
      op("owner", "card.set_capability", {
        cardId,
        capability: "workload",
        config: { driver: "site", hostnames: [hostname], ...(lan ? { ingress: "lan" } : {}) },
      });
    try {
      await runInDurableObject(object, (_, state) => {
        putCard(state.storage.sql, {
          ...storeCard(cardId, { placeId: "vps-1", capabilities: { workload: { driver: "site" } } }),
          capabilities: { workload: { version: 1, config: { driver: "site" }, grantedBy: null } },
        });
      });
      expect((await set("app.corp.internal", false)).body.ok).toBe(false);
      expect(
        (
          await op("owner", "deploy.ensure_card", {
            cardId,
            key: "local",
            driver: "site",
            ingress: "lan",
            hostnames: [],
          })
        ).body.ok,
      ).toBe(true);
      expect((await set("app.corp.internal", true)).body.ok).toBe(true);
      expect((await set(HOST, true)).body.ok).toBe(false);
    } finally {
      await runInDurableObject(object, (_, state) => deleteCard(state.storage.sql, cardId));
    }
  });

  it("sends LAN routes only on the gateway's own leased table and withdraws them on removal", async () => {
    await seedWithMachine();
    const key = await addSecondMachine();
    for (const placeId of ["vps-1", "vps-2"])
      expect((await op("owner", "place.set_ingress", { placeId, ingress: "lan" })).status).toBe(200);
    const { id: _, ...share } = shareWire("minecraft");
    expect((await op("owner", "wire.set", { ...share, wireId: null })).status).toBe(200);
    const routes = [{ kind: "tcp", port: 25565 }];
    const input = { cardId: "minecraft", gatewayId: "vps-2", routes };
    const daemon = await connect("machine2");
    try {
      await answer(daemon, key, V3_PROTOCOL, "vps-2");
      await daemon.next("grants");
      const seen = daemon.messages.length;
      expect((await op("owner", "routes.configure", input)).status).toBe(200);
      expect((await daemon.next("grants", seen))["tables"]).toMatchObject([
        { cardId: "vps-2", gatewayRoutes: [{ cardId: "minecraft", placeId: "vps-1", routes }] },
      ]);
      const after = daemon.messages.length;
      expect((await op("owner", "routes.configure", { ...input, routes: [] })).status).toBe(200);
      expect((await daemon.next("grants", after))["tables"]).not.toContainEqual(
        expect.objectContaining({ gatewayRoutes: expect.anything() }),
      );
    } finally {
      daemon.socket.close();
    }
  });

  it("accepts a v3 daemon, pushes its grant table, and pushes it again after a graph change", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    const accepted = await answer(daemon, key, V3_PROTOCOL);
    expect(accepted).toMatchObject({ protocol: V3_PROTOCOL, fingerprint: await fingerprintOf(key.x) });
    const grants = await daemon.next("grants");
    const tables = grants["tables"] as { cardId: string; public: boolean }[];
    expect(tables.map((table) => table.cardId).sort()).toEqual(["groceries", "minecraft", "vps-1"]);

    const seen = daemon.messages.length;
    const { id: _, ...share } = shareWire("minecraft");
    expect((await op("owner", "wire.set", { ...share, wireId: null })).status).toBe(200);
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
    await answer(daemon, key, V3_PROTOCOL);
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
    await answer(live, key, V3_PROTOCOL);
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

  it("forwards machine ops after the one rule", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [
            { name: "compose.logs", mode: "call", level: "use" },
            { name: "compose.remove", mode: "call", level: "control" },
          ],
        },
      ],
    });
    let removedRelease: string | null = null;
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "op")
        daemon.send({
          type: "result",
          id: message["id"],
          ok: true,
          data:
            message["op"] === "compose.remove"
              ? { removedRelease }
              : { text: `logs of ${String(message["cardId"])}` },
        });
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

    // `control` is more than `use`: the rule refuses before anything reaches the daemon.
    const ops = daemon.messages.filter((message) => message.type === "op").length;
    const remove = await op("partner", "compose.remove", { cardId: "groceries", volumes: false });
    expect(remove.status).toBe(403);
    expect(daemon.messages.filter((message) => message.type === "op").length).toBe(ops);

    // A previous pointer edit left the release on vps-2. A successful no-op
    // from vps-1 would otherwise erase the only way back to it.
    const object = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(object, (_, durable) =>
      putPluginKv(durable.storage.sql, "deploy-place", "groceries", new TextEncoder().encode("vps-2").buffer),
    );
    try {
      expect((await op("owner", "compose.remove", { cardId: "groceries", volumes: false })).status).toBe(403);
      expect(daemon.messages.filter((message) => message.type === "op").length).toBe(ops);
    } finally {
      await runInDurableObject(object, (_, durable) =>
        deletePluginKv(durable.storage.sql, "deploy-place", "groceries"),
      );
    }

    await runInDurableObject(object, (_, durable) => {
      putCard(
        durable.storage.sql,
        storeCard("legacy-app", {
          placeId: "vps-1",
          capabilities: { workload: { driver: "compose", deploy: { activeRelease: "v1" } } },
        }),
      );
    });
    const cleanup = () => op("owner", "compose.remove", { cardId: "legacy-app", volumes: false });
    const unresolved = await cleanup();
    expect(unresolved.status).toBe(403);
    expect(JSON.stringify(unresolved.body)).toContain("deployment record remains");
    removedRelease = "v1";
    expect(await cleanup()).toEqual({ status: 200, body: { ok: true, data: null } });
    await runInDurableObject(object, (_, durable) => {
      expect(
        getCard(durable.storage.sql, "legacy-app")?.capabilities.workload?.config["deploy"],
      ).toBeUndefined();
    });

    // The machine does not offer it, or it is offline. Only who sees the card learns which one.
    await runInDurableObject(object, (_, durable) =>
      putCard(
        durable.storage.sql,
        storeCard("far-app", { placeId: "vps-2", capabilities: { workload: { driver: "compose" } } }),
      ),
    );
    const error = async (who: Who, name: string, cardId: string) =>
      ((await op(who, name, { cardId, tail: 10 })).body as { error?: unknown }).error;
    expect(await error("owner", "compose.rollback", "groceries")).toEqual({
      code: "not-found",
      message: expect.stringMatching(/ is online, but it does not offer compose\.rollback\./),
    });
    expect(await error("owner", "compose.logs", "far-app")).toEqual({
      code: "offline",
      message: expect.stringMatching(/ is offline, so kitshn cannot read the logs of .+ now\.$/),
    });
    const unknown = { code: "not-found", message: "No op compose.logs." };
    for (const [who, cardId] of [
      ["partner", "far-app"],
      // A Site has no such logs.
      ["owner", "photos"],
      ["owner", "no-such-card"],
      ["owner", "vps-1"],
    ] as const)
      expect(await error(who, "compose.logs", cardId)).toEqual(unknown);
    await runInDurableObject(object, (_, durable) => deleteCard(durable.storage.sql, "far-app"));
    daemon.socket.close();
    await vi.waitFor(async () =>
      expect(await error("partner", "compose.logs", "groceries")).toMatchObject({ code: "offline" }),
    );
  });

  it("needs exec.run on the machine for service.apply, which runs a command of the caller's choice (A1)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const key = await seedWithMachine();
    await runInDurableObject(object, (_, durable) => {
      putCard(durable.storage.sql, {
        ...storeCard("bot", { placeId: "vps-1", capabilities: { workload: { driver: "site" } } }),
        capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
      });
      // Partner controls the service card only, not the machine.
      putWire(durable.storage.sql, {
        id: "w-partner-bot",
        targetKind: "card",
        targetId: "bot",
        who: "partner",
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    });
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "service",
          version: "3.0.0",
          external: false,
          capability: { workload: ["service"] },
          ops: [
            { name: "service.apply", mode: "call", level: "control" },
            { name: "service.publish", mode: "session", level: "control" },
            { name: "service.stop", mode: "call", level: "control", lowersAccess: true },
          ],
        },
      ],
    });
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "op") daemon.send({ type: "result", id: message["id"], ok: true, data: null });
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 1);
    const forwarded = () => daemon.messages.filter((message) => message.type === "op").map((op) => op["op"]);
    try {
      const apply = { cardId: "bot", command: ["sh", "-c", "id"] };
      expect((await op("partner", "service.apply", apply)).status).toBe(403);
      const publish = { ...apply, key: "a".repeat(43) };
      expect((await op("partner", "service.publish", publish)).status).toBe(403);
      expect(
        (await op("owner", "service.publish", { ...publish, env: { TOKEN: "private" } })).status,
      ).not.toBe(200);
      // A repeat after a lost answer opens another Session. The machine hears of neither before somebody uses it.
      for (const _ of [1, 2])
        expect((await op("owner", "service.publish", publish, "publish-once")).status).toBe(200);
      // Control on the card still stops it.
      expect((await op("partner", "service.stop", { cardId: "bot" })).status).toBe(200);
      expect(forwarded()).toEqual(["service.stop"]);
      expect((await op("owner", "service.apply", apply)).status).toBe(200);
      expect(forwarded()).toEqual(["service.stop", "service.apply"]);
      // A deploy that lost the answer sends the same call again. The machine gets it once, and the receipt says so.
      expect((await op("owner", "service.apply", apply, "apply-once")).status).toBe(200);
      const again = await op("owner", "service.apply", apply, "apply-once");
      expect(JSON.stringify(again.body)).toContain("The command committed.");
      expect(forwarded()).toHaveLength(3);
      expect((await op("owner", "command.status", { requestId: "apply-once" })).body.data).toMatchObject({
        op: "service.apply",
        outcome: "committed",
      });
    } finally {
      await runInDurableObject(object, (_, durable) => {
        durable.storage.sql.exec("DELETE FROM wires WHERE id = 'w-partner-bot'");
        durable.storage.sql.exec("DELETE FROM cards WHERE id = 'bot'");
      });
      daemon.socket.close();
    }
  });

  it("asks for the right on the machine for a command, a folder and a new port of a port card (K-2006)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const key = await seedWithMachine();
    const write = (work: (sql: SqlStorage) => unknown) =>
      runInDurableObject(object, (_, { storage }) => void work(storage.sql));
    const config = { driver: "port", port: 25565, protocol: "udp" };
    const share = (id: string, targetId: string, level: "use" | "control", ops: string[] | null) =>
      write((sql) =>
        putWire(sql, {
          id,
          targetKind: "card",
          targetId,
          who: "partner",
          level,
          ops,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        }),
      );
    await write((sql) => {
      const card = storeCard("mc", { placeId: "vps-1", capabilities: { workload: config } });
      putCard(sql, card);
      putCard(sql, {
        ...card,
        id: "dev",
        capabilities: { workload: { ...card.capabilities.workload!, config: { driver: "local-port" } } },
      });
    });
    await share("w-mc", "mc", "control", null);
    await share("w-dev", "dev", "control", null);
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    const plugin = (name: string, workload: string, op: string) => ({
      plugin: name,
      version: "3.0.0",
      external: false,
      capability: { workload: [workload] },
      ops: [{ name: op, mode: "call", level: "control" }],
    });
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [plugin("ports", "port", "ports.set"), plugin("localhost", "local-port", "localhost.share")],
    });
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "op") daemon.send({ type: "result", id: message["id"], ok: true, data: null });
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 2);
    const none = { dump: null, quiesce: null, resume: null, stop: null, start: null };
    const set = async (more: object = {}) =>
      (
        await op("partner", "ports.set", {
          cardId: "mc",
          hostname: "mc.example.com",
          port: 25565,
          protocol: "udp",
          srv: null,
          backup: null,
          ...more,
        })
      ).status;
    const local = async () =>
      (await op("partner", "localhost.share", { cardId: "dev", hostname: "dev.example.com", port: 5173 }))
        .status;
    const configure = async (port: number) =>
      (
        await op("partner", "card.set_capability", {
          cardId: "mc",
          capability: "workload",
          config: { ...config, port },
        })
      ).status;
    const sent = () => daemon.messages.filter(({ type }) => type === "op").length;
    try {
      // The port that it has needs nothing more.
      expect([await set(), await configure(25565)]).toEqual([200, 200]);
      expect(sent()).toBe(1);
      const world = { folder: "/srv/world", ...none };
      expect([
        await set({ backup: world }),
        await set({ backup: { ...world, dump: ["save"] } }),
        await set({ port: 25566 }),
        await set({ protocol: "tcp" }),
        // What the machine would not read.
        await set({ backup: undefined }),
        await configure(25566),
        await local(),
      ]).toEqual(Array.from({ length: 7 }, () => 403));
      expect(sent()).toBe(1);

      await share("w-forward", "vps-1", "control", ["exec.forward"]);
      expect([await local(), await configure(25566), await set({ port: 25567 })]).toEqual([200, 200, 200]);
      expect(await set({ port: 25567, backup: world })).toBe(403);
      await share("w-run", "vps-1", "control", ["exec.run"]);
      expect(await set({ port: 25567, backup: { ...world, dump: ["save"] } })).toBe(200);
    } finally {
      await write((sql) => {
        sql.exec("DELETE FROM wires WHERE id IN ('w-mc','w-dev','w-forward','w-run')");
        sql.exec("DELETE FROM cards WHERE id IN ('mc','dev')");
      });
      daemon.socket.close();
    }
  });

  it("brings no port back to a machine through Undo without the right there (K-2006)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    await seedWithMachine();
    const wire =
      (id: string, targetKind: "room" | "card", targetId: string, ops: string[] | null) =>
      (sql: SqlStorage) =>
        putWire(sql, {
          id,
          targetKind,
          targetId,
          who: "partner",
          level: "control",
          ops,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        });
    const write = (work: (sql: SqlStorage) => unknown) =>
      runInDurableObject(object, (_, { storage }) => void work(storage.sql));
    let roomId = "";
    await write((sql) => {
      const card = storeCard("mc", {
        placeId: "vps-1",
        capabilities: { workload: { driver: "port", port: 22, protocol: "tcp" } },
      });
      roomId = "undo-room";
      putRoom(sql, { id: "undo-room", parentRoomId: null, name: "Undo" });
      putCard(sql, { ...card, roomId });
    });
    await write(wire("w-room", "room", roomId, null));
    // The owner takes the port away with its card.
    const gone = await op("owner", "card.delete", { cardId: "mc" });
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    const create = await op("partner", "card.create", {
      name: "x",
      roomId,
      placeId: "vps-1",
      capabilities: { workload: { driver: "port", port: 22, protocol: "tcp" } },
    });
    const undo = await op("partner", "change.undo", {
      changeId: (gone.body.data as { changeId: string }).changeId,
    });
    // Undo of a move back to a machine where the caller may only place cards.
    await write((sql) => {
      const vps = getCard(sql, "vps-1")!;
      putCard(sql, {
        ...vps,
        id: "vps-r",
        capabilities: { place: { version: 1, config: {}, grantedBy: null } },
      });
      const card = storeCard("mv", {
        placeId: "vps-1",
        capabilities: { workload: { driver: "port", port: 25565, protocol: "tcp" } },
      });
      putCard(sql, { ...card, roomId });
    });
    await write(wire("w-place", "card", "vps-1", ["card.set_place", "change.undo"]));
    await write(wire("w-there", "card", "vps-r", null));
    const moved = await op("owner", "card.set_place", { cardId: "mv", placeId: "vps-r" });
    const port = await op("partner", "card.set_capability", {
      cardId: "mv",
      capability: "workload",
      config: { driver: "port", port: 22, protocol: "tcp" },
    });
    const back = await op("partner", "card.set_place", { cardId: "mv", placeId: "vps-1" });
    const undone = await op("partner", "change.undo", {
      changeId: (moved.body.data as { changeId: string }).changeId,
    });
    expect(create.status).toBe(403);
    expect(undo.status).toBe(403);
    expect(undone.status).toBe(403);
    expect([port.status, back.status]).toEqual([200, 403]);
    // With the right to open a port there it comes back.
    await write(wire("w-place", "card", "vps-1", ["card.set_place", "change.undo", "exec.forward"]));
    const again = await op("partner", "change.undo", {
      changeId: (moved.body.data as { changeId: string }).changeId,
    });
    expect(again.status).toBe(200);
    await write((sql) => {
      sql.exec("DELETE FROM wires WHERE id IN ('w-room','w-place','w-there')");
      sql.exec("DELETE FROM cards WHERE id IN ('mc','mv')");
      sql.exec("DELETE FROM cards WHERE id='vps-r'");
      sql.exec("DELETE FROM rooms WHERE id='undo-room'");
      sql.exec("DELETE FROM changes");
    });
  });

  it("deploys a service from one scoped production ref without a GitHub App or owner grant", async () => {
    const key = await seedWithMachine();
    const object = v3Env.KITSHN.getByName("kitshn");
    const ref = "refs/heads/production";
    const trust = { ownerId: "7", repoId: "42", repository: "acme/scoped", ref, environment: "prod" };
    const scoped = { ...v3Env, DEPLOY_REPOSITORIES: JSON.stringify([trust]) };
    expect(scoped.GITHUB_APP_ID).toBeFalsy();
    expect(scoped.GITHUB_APP_KEY).toBeFalsy();
    expect(scoped.DEPLOY_OWNER_IDS).toBeFalsy();
    const cardId = "scoped-service";
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "service",
          version: "3.0.0",
          external: false,
          capability: { workload: ["service"] },
          ops: [{ name: "service.apply", mode: "call", level: "control" }],
        },
      ],
    });
    const received: string[] = [];
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type !== "op") return;
      received.push(String(message["op"]));
      daemon.send({ type: "result", id: message["id"], ok: true, data: {} });
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 1);
    const keys = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-github", alg: "RS256" };
    const fetchKeys = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === GITHUB_ISSUER + "/.well-known/jwks") return Response.json({ keys: [jwk] });
      throw Error("Unexpected request outside the signing key fixture");
    });
    const call = async (name: string, input: object, environment = "prod") => {
      const token = await new SignJWT({
        repository: trust.repository,
        repository_id: trust.repoId,
        repository_owner: "acme",
        repository_owner_id: trust.ownerId,
        ref,
        environment,
        event_name: "push",
        actor: "alice",
        run_id: "1234",
        run_attempt: "1",
      })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .setIssuer(GITHUB_ISSUER)
        .setAudience("https://" + HOST)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey);
      return worker.fetch(
        new Request("https://" + HOST + "/deploy/op/" + name, {
          method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
        scoped,
      );
    };
    try {
      await runInDurableObject(object, (_, durable) => {
        putCard(durable.storage.sql, {
          ...storeCard(cardId, { placeId: "vps-1", capabilities: { workload: { driver: "site" } } }),
          capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
        });
      });
      const input = { cardId, command: ["sleep", "10"] };
      expect((await call("service.apply", input, "wrong")).status).toBe(401);
      expect((await call("service.apply", input)).status).toBe(403);
      expect(received).toEqual([]);
      await runInDurableObject(object, (_, durable) => {
        const sql = durable.storage.sql;
        expect(getMember(sql, "repo:acme/scoped")?.body).toMatchObject({ repoId: "42" });
        for (const id of [cardId, "vps-1"])
          putWire(sql, { ...shareWire(id), id: "scoped-" + id, who: "repo:acme/scoped", level: "control" });
      });
      const resolve = await call("deploy.ensure_card", {
        cardId,
        key: "scoped",
        driver: "service",
        hostnames: [],
      });
      expect(await resolve.json()).toMatchObject({
        ok: true,
        data: { cardId, created: false, placeId: "vps-1" },
      });
      const result = await call("service.apply", input);
      expect(await result.json()).toMatchObject({ ok: true });
      expect(received).toEqual(["service.apply"]);
      await runInDurableObject(object, (_, durable) =>
        expect(new TextDecoder().decode(getPluginKv(durable.storage.sql, "service-place", cardId)!)).toBe(
          "vps-1",
        ),
      );
    } finally {
      fetchKeys.mockRestore();
      daemon.socket.close();
    }
  });

  it("records a verified service on its machine and refuses moves, deploys and removals elsewhere", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const key = await seedWithMachine();
    await runInDurableObject(object, (_, durable) => {
      const sql = durable.storage.sql;
      putCard(sql, storeCard("vps-2", { capabilities: { place: {} } }));
      // A background service: no port, no hostnames and so no tunnel report.
      putCard(sql, {
        ...storeCard("worker", { placeId: "vps-1", capabilities: { workload: { driver: "site" } } }),
        capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
      });
    });
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "service",
          version: "3.0.0",
          external: false,
          capability: { workload: ["service"] },
          ops: [
            { name: "service.apply", mode: "call", level: "control" },
            { name: "service.publish", mode: "session", level: "control" },
            { name: "service.remove", mode: "call", level: "control", lowersAccess: true },
          ],
        },
      ],
    });
    let fail = false;
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type !== "op") return;
      daemon.send(
        fail
          ? { type: "result", id: message["id"], ok: false, error: "start failed" }
          : { type: "result", id: message["id"], ok: true, data: {} },
      );
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 1);
    const forwarded = () => daemon.messages.filter((message) => message.type === "op").length;
    const record = () =>
      runInDurableObject(object, (_, durable) => {
        const saved = getPluginKv(durable.storage.sql, "service-place", "worker");
        return saved === null ? null : new TextDecoder().decode(saved);
      });
    const jobs = () =>
      runInDurableObject(object, (_, durable) =>
        durable.storage.sql
          .exec<{ kind: string; state: string; place_id: string }>(
            "SELECT kind,state,place_id FROM jobs WHERE card_id='worker' ORDER BY created_at,rowid",
          )
          .toArray()
          .map((row) => ({ ...row })),
      );
    const apply = { cardId: "worker", command: ["sh", "-c", "sleep 1000"] };
    const move = (placeId: string) => op("owner", "card.set_place", { cardId: "worker", placeId });
    try {
      // A failed first apply proves nothing, so the initial placement can still change.
      fail = true;
      expect((await op("owner", "service.apply", apply)).status).not.toBe(200);
      fail = false;
      expect(await record()).toBeNull();
      expect(await jobs()).toEqual([{ kind: "deploy", state: "failed", place_id: "vps-1" }]);

      expect((await op("owner", "service.apply", apply)).status).toBe(200);
      expect(await record()).toBe("vps-1");
      const moved = await move("vps-2");
      expect(JSON.stringify(moved.body)).toContain("cannot transfer");
      await runInDurableObject(object, (_, durable) =>
        expect(getCard(durable.storage.sql, "worker")?.placeId).toBe("vps-1"),
      );
      // A failed replacement keeps the record of the service that still runs.
      fail = true;
      expect((await op("owner", "service.apply", apply)).status).not.toBe(200);
      fail = false;
      expect(await record()).toBe("vps-1");

      // A record on another machine: deploying or removing here would hide or skip the original.
      await runInDurableObject(object, (_, durable) =>
        putPluginKv(durable.storage.sql, "service-place", "worker", new TextEncoder().encode("vps-2").buffer),
      );
      const before = forwarded();
      for (const [name, input] of [
        ["service.apply", apply],
        ["service.remove", { cardId: "worker" }],
        ["service.publish", { ...apply, key: "a".repeat(43) }],
      ] as const) {
        const refused = await op("owner", name, input);
        expect(refused.status, name).toBe(403);
        expect(JSON.stringify(refused.body), name).toContain("Restore the recorded place");
      }
      expect(forwarded()).toBe(before);
      expect(await record()).toBe("vps-2");

      // The Pass yields before its Job pins the machine; a place change in between refuses the Session.
      await runInDurableObject(object, async (instance, durable) => {
        const sql = durable.storage.sql;
        putPluginKv(sql, "service-place", "worker", new TextEncoder().encode("vps-1").buffer);
        putCard(sql, { ...getCard(sql, "worker")!, placeId: "vps-2" });
        const bridge = (instance as unknown as { connectOnce: ConnectBridge }).connectOnce;
        await expect(
          bridge.sessionOp(
            "vps-1" as CardId,
            "worker" as CardId,
            "service.publish",
            { ...apply, key: "b".repeat(43) },
            {
              opener: {},
              machineClient: undefined,
              memberId: "owner" as never,
              preview: false,
              passkey: false,
              requirements: [],
              spec: {
                kind: "op",
                op: "service.publish",
                cardId: "worker",
                caller: null,
                input: apply,
              } as never,
            },
          ),
        ).rejects.toThrow("configured place changed");
        putCard(sql, { ...getCard(sql, "worker")!, placeId: "vps-1" });
      });

      // A verified publish Session records its machine; the removal there clears it and frees the card.
      const published = await op("owner", "service.publish", { ...apply, key: "c".repeat(43) });
      expect(published.status).toBe(200);
      const { jobId } = published.body.data as { jobId: string };
      await runInDurableObject(object, (_, durable) => {
        const sql = durable.storage.sql;
        // Start from no record, so only this Session can supply the evidence.
        deletePluginKv(sql, "service-place", "worker");
        expect(getJob(sql, jobId)).toMatchObject({ kind: "session", state: "queued", placeId: "vps-1" });
      });
      // The queued Session holds the place until its outcome is known.
      expect(JSON.stringify((await move("vps-2")).body)).toContain("Wait");
      daemon.send({ type: "job-report", jobId, event: { kind: "start" } });
      daemon.send({ type: "job-report", jobId, event: { kind: "exit", code: 0, signal: null } });
      await vi.waitFor(async () => expect(await record()).toBe("vps-1"));

      expect((await op("owner", "service.remove", { cardId: "worker" })).status).toBe(200);
      expect(await record()).toBeNull();
      expect((await move("vps-2")).body.ok).toBe(true);
    } finally {
      await runInDurableObject(object, (_, durable) => {
        const sql = durable.storage.sql;
        sql.exec("DELETE FROM jobs WHERE card_id = 'worker'");
        deletePluginKv(sql, "service-place", "worker");
        sql.exec("DELETE FROM cards WHERE id = 'worker'");
        sql.exec("DELETE FROM cards WHERE id = 'vps-2'");
      });
      daemon.socket.close();
    }
  });

  it("runs a built-in machine op that lowers access during a lockdown, and no other machine op (K-1504)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const key = await seedWithMachine();
    // A card of the external plugin `t3` on the same machine.
    await runInDurableObject(object, (_, durable) =>
      putCard(
        durable.storage.sql,
        storeCard("t3-box", { placeId: "vps-1", capabilities: { "external:t3": { type: "t3-app" } } }),
      ),
    );
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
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
          capability: { workload: ["compose"] },
          ops: [
            { name: "compose.rollback", mode: "call", level: "control" },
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
      expect((await op("owner", "compose.rollback", { cardId: "groceries" })).status).toBe(423);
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
  /** A drop accept of an external plugin, which `/api/plugins` forwards for the map. */
  const T3_ACCEPTS = [{ label: "Open in t3", extensions: [".t3"], op: "t3.open" }];
  /** An accept that names an op of another plugin: the Worker keeps it out of `/api/plugins`. */
  const FORGED_ACCEPT = { label: "Stop the app", extensions: [".t3"], op: "compose.down" };

  it("names the plugins that are off and why, the connected daemon with its plugins, and the runtime", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.logs", mode: "call", level: "use" }],
        },
        {
          plugin: "t3",
          version: "1.2.0",
          external: true,
          ops: [{ name: "t3.open", mode: "call", level: "use" }],
          accepts: [...T3_ACCEPTS, FORGED_ACCEPT],
        },
      ],
    });
    await daemon.next("grants");
    await waitDaemonStatus("vps-1", 2);
    const response = await send("owner", "/api/plugins");
    expect(response.status).toBe(200);
    const list = (await response.json()) as PluginsList;
    const edge = new Map(list.edgePlugins.map((plugin) => [plugin.name, plugin]));
    expect(edge.get("cf-access")).toMatchObject({ enabled: true });
    expect(edge.get("files")).toMatchObject({ enabled: true, looks: ["file", "site"] });
    expect(edge.get("secrets")).toMatchObject({ enabled: true, looks: ["vault"] });
    expect(edge.get("github")?.reason).toBe("GITHUB_APP_ID or GITHUB_APP_KEY is not set.");
    expect(edge.get("backup")?.ops.map((op) => op.name)).toEqual([
      "backup.run",
      "backup.restore",
      "backup.list",
    ]);
    const vps = list.machines.find((machine) => machine.placeId === "vps-1");
    expect(vps).toEqual({
      connection: { agent: "connected", generation: null, tunnel: null, lastSeen: expect.any(Number) },
      placeId: "vps-1",
      name: "vps-1",
      connected: true,
      protocol: "v3",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          name: "compose",
          version: "3.0.0",
          scope: "builtin",
          ops: [{ name: "compose.logs", level: "use", mode: "call" }],
        },
        {
          name: "t3",
          version: "1.2.0",
          scope: "external",
          ops: [{ name: "t3.open", level: "use", mode: "call" }],
          accepts: T3_ACCEPTS,
        },
      ],
    });
    expect(list.runtime).toMatchObject({
      version: v3Env.KITSHN_VERSION,
      host: HOST,
      zone: "example.com",
      reconcileEnabled: false,
      daemonUpgradeEnabled: true,
      storesConfigured: true,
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

describe("K-627 daemon update", () => {
  const OLD = "111111111111";
  const NEW = "abc123def456";
  const onRelease = (overrides: Partial<V3Env> = {}) => connectConfig({ KITSHN_VERSION: NEW, ...overrides });
  type Daemon = Awaited<ReturnType<typeof connect>>;
  const jobsOf = (daemon: Daemon) => daemon.messages.filter((message) => message.type === "job");

  /**
   * Sends a `status` and waits until the Worker kept it. `os` makes each status of a test distinct. From a daemon before
   * protocol 4.8 the Worker keeps only the version.
   */
  async function report(daemon: Daemon, version: string, os: string) {
    daemon.send({ type: "status", version, os, plugins: [] });
    const kept = () =>
      runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
        durable
          .getWebSockets(DAEMON_TAG)
          .map((socket) => socket.deserializeAttachment() as { phase: string; version: string; os?: string })
          .some((kept) => (kept.phase === "legacy" ? kept.version === version : kept.os === os)),
      );
    for (let i = 0; i < 200 && !(await kept()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await kept()).toBe(true);
  }

  async function v3Daemon(key: Awaited<ReturnType<typeof newMachineKey>>, protocol: string = V3_PROTOCOL) {
    const daemon = await connect();
    await answer(daemon, key, protocol);
    return daemon;
  }

  /** The daemon says that it has the update, and the Worker keeps that. */
  async function receive(daemon: Daemon, job: Message, version = NEW) {
    daemon.send({ type: "jobProgress", id: job["id"], chunk: "", updateVersion: version });
    await vi.waitFor(async () => expect((await attempt())?.id).toBe(job["id"]));
  }
  const attempt = () =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
      const kept = getMeta(durable.storage.sql, "daemon-update:vps-1");
      return kept === null ? null : (JSON.parse(kept) as { release: string; id: number });
    });

  /** The first use of the Durable Object after a wake. */
  const wake = () =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) =>
      (instance as unknown as { connectOnce: ConnectBridge }).connectOnce.updateDaemons(),
    );

  it.each(["2.0.0", "3.1.0", "4.0.0", "4.7.0", "5.0.0"])(
    "gives a daemon of protocol %s no rights until it has its update, and the update as often as any other",
    async (protocol) => {
      const key = await seedWithMachine();
      const only = ["challenge", "accepted", "job"];
      await withBridge(onRelease(), async () => {
        // The first try fails, for example because the network is not there yet after months in a drawer.
        for (const ok of [false, true]) {
          const daemon = await v3Daemon(key, protocol);
          // What a daemon of 4.7 says after `accepted`. An older one says less, and protocol 2 says it in `status`.
          const generation = crypto.randomUUID();
          const status = { version: OLD, os: "linux x64" };
          daemon.send({
            type: "status",
            ...(protocol === "2.0.0" ? { status } : { ...status, plugins: [], generation }),
          });
          daemon.send({ type: "exposures", plugin: "compose", exposures: [] });
          daemon.send({ type: "card-health-sync", cards: {} });
          daemon.send({ type: "card-issue-sync", cards: {} });
          daemon.send({ type: "policy-refresh", checkAccess: true });
          daemon.send({ type: "session-health", sample: { state: "ready", observedAt: 1 } });
          const job = await daemon.next("job");
          expect(job["command"]).toEqual({ kind: "update", version: NEW });
          expect(await attempt()).toEqual({ release: NEW, id: job["id"] });
          daemon.send({
            type: "jobResult",
            id: job["id"],
            result: { ok, output: ok ? "Installed" : "No network" },
            ...(ok ? {} : { updateVersion: NEW }),
          });
          if (!ok) await vi.waitFor(async () => expect(await attempt()).toBeNull());
          // Every other machine gets a change of the map.
          expect((await op("owner", "room.create", { name: "Attic", parentRoomId: null })).status).toBe(200);
          expect(daemon.messages.map(({ type }) => type)).toEqual(only);
          expect(daemon.socket.readyState).toBe(WebSocket.OPEN);
          daemon.socket.close();
        }
        // The release did not run there, so the machine went back to its old one. It does not come again.
        const back = await v3Daemon(key, protocol);
        await report(back, OLD, "went back");
        await wake();
        expect(jobsOf(back)).toHaveLength(0);
        // The connection stays open while kitshn gets its next release.
        const next = "222222222222";
        await withBridge(onRelease({ KITSHN_VERSION: next }), async () => {
          await wake();
          expect((await back.next("job"))["command"]).toEqual({ kind: "update", version: next });
          await wake();
          expect(back.messages.map(({ type }) => type)).toEqual(only);
        });
        back.socket.close();
        const updated = await v3Daemon(key);
        expect(await updated.next("grants")).toHaveProperty("policy");
        updated.socket.close();
      });
    },
  );

  it("sends the update again when it went into a dead connection, until the machine says that it has it", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      for (const os of ["asleep", "asleep again"]) {
        const dead = await v3Daemon(key);
        await report(dead, OLD, os);
        await dead.next("job");
        // The machine never read it.
        await report(dead, OLD, `${os}, with another status`);
        expect(jobsOf(dead)).toHaveLength(1);
        expect(await attempt()).toBeNull();
        dead.socket.close();
      }
      const awake = await v3Daemon(key);
      await report(awake, OLD, "awake");
      const job = await awake.next("job");
      expect(job["command"]).toEqual({ kind: "update", version: NEW });
      await receive(awake, job);
      awake.socket.close();
      const back = await v3Daemon(key);
      // The machine says it on each new connection, before its status. A release that is over counts for nothing.
      await receive(back, job);
      back.send({ type: "jobProgress", id: 5, chunk: "", updateVersion: "000000000000" });
      await report(back, OLD, "still downloads");
      expect(jobsOf(back)).toHaveLength(0);
      expect(await attempt()).toEqual({ release: NEW, id: job["id"] });
      back.socket.close();
    });
  });

  it("sends the update of the next release after one that went back", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      await receive(daemon, await daemon.next("job"));
      daemon.socket.close();
    });
    // `withBridge` forgets the attempts, so this one is what the machine had.
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
      putMeta(durable.storage.sql, "daemon-update:vps-1", JSON.stringify({ release: NEW, id: 7 })),
    );
    const next = "222222222222";
    await withBridge({ ...onRelease(), release: next }, async () => {
      const back = await v3Daemon(key);
      await report(back, OLD, "rolled-back");
      expect((await back.next("job"))["command"]).toEqual({ kind: "update", version: next });
      back.socket.close();
    });
  });

  it("sends an older daemon one update per release, because it cannot say that it has it", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key, "4.9.0");
      await report(daemon, OLD, "older");
      const job = await daemon.next("job");
      expect(await attempt()).toEqual({ release: NEW, id: job["id"] });
      daemon.socket.close();
      const back = await v3Daemon(key, "4.9.0");
      await report(back, OLD, "older, back");
      expect(jobsOf(back)).toHaveLength(0);
      back.socket.close();
    });
  });

  it("keeps a current daemon through a Worker-only release and updates an older one", async () => {
    const key = await seedWithMachine();
    await withBridge({ ...onRelease(), release: OLD }, async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "current");
      expect(jobsOf(daemon)).toHaveLength(0);
      await report(daemon, "000000000000", "outdated");
      expect((await daemon.next("job"))["command"]).toEqual({ kind: "update", version: OLD });
      daemon.socket.close();
    });
  });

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
      await receive(daemon, job);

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
      await receive(daemon, job);
      // The first socket drops before the failure arrives; the reconnected socket delivers the first job's result.
      daemon.socket.close();
      const again = await v3Daemon(key);
      // While the first attempt has no result yet, a reconnect does not loop or duplicate the job.
      await report(again, OLD, "before-result");
      expect(jobsOf(again)).toHaveLength(0);
      const fail = (id: unknown) =>
        again.send({ type: "jobResult", id, result: { ok: false, output: "No download." } });
      fail(job["id"]);
      // This connection has not tried yet, so it does at once. After that it waits for the next one.
      const retry = await again.next("job");
      await receive(again, retry);
      fail(retry["id"]);
      await vi.waitFor(async () => expect(await attempt()).toBeNull());
      await report(again, OLD, "after-failure");
      expect(jobsOf(again)).toHaveLength(1);
      again.socket.close();
    });
  });

  it("acknowledges failed updates before status and preserves a newer retry on duplicates", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const first = await v3Daemon(key);
      await report(first, OLD, "failed");
      const job = await first.next("job");
      const { id } = job;
      await receive(first, job);
      first.socket.close();
      const back = await v3Daemon(key);
      const failure = {
        type: "jobResult",
        id,
        updateVersion: NEW,
        result: { ok: false, output: "Interrupted." },
      };
      back.send(failure);
      expect((await back.next("result-ack"))["id"]).toBe(id);
      await report(back, OLD, "retry");
      const second = await back.next("job");
      const retry = second["id"];
      expect(retry).not.toBe(id);
      await receive(back, second);
      back.send(failure);
      await back.next("result-ack");
      back.send({ ...failure, id: retry, updateVersion: OLD });
      await back.next("result-ack");
      back.socket.close();
      const final = await v3Daemon(key);
      await report(final, OLD, "in-progress");
      expect(jobsOf(final)).toHaveLength(0);
      final.socket.close();
    });
  });

  it("does not loop after a roll-back even if the install jobResult was lost", async () => {
    const key = await seedWithMachine();
    await withBridge(onRelease(), async () => {
      const daemon = await v3Daemon(key);
      await report(daemon, OLD, "first");
      await receive(daemon, await daemon.next("job"));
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
      putCard(
        durable.storage.sql,
        withCapability(place, "place", {
          machine: { clientId: MACHINE_CLIENT_ID, key: { kind: "waiting" } },
        }),
      );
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

  it.each([V3_PROTOCOL, "4.7.0"])(
    "sends protocol %s no update job with KITSHN_V3_DAEMON_UPGRADE=0",
    async (protocol) => {
      expect(connectConfig({}).upgradeLegacy).toBe(true);
      expect(connectConfig({ KITSHN_V3_DAEMON_UPGRADE: "1" }).upgradeLegacy).toBe(true);
      const key = await seedWithMachine();
      await withBridge(onRelease({ KITSHN_V3_DAEMON_UPGRADE: "0" }), async () => {
        const daemon = await v3Daemon(key, protocol);
        await report(daemon, OLD, "first");
        expect(jobsOf(daemon)).toHaveLength(0);
        daemon.socket.close();
      });
    },
  );

  it("sends the update job to a socket that hibernated through a release, once", async () => {
    const key = await seedWithMachine();
    // The socket reports on the Worker of its own release, then sends nothing more.
    const daemon = await v3Daemon(key);
    await withBridge(onRelease({ KITSHN_VERSION: OLD }), () => report(daemon, OLD, "before"));
    expect(jobsOf(daemon)).toHaveLength(0);
    await withBridge(onRelease(), async () => {
      await wake();
      expect((await daemon.next("job"))["command"]).toEqual({ kind: "update", version: NEW });
      await wake();
      await report(daemon, OLD, "after");
      expect(jobsOf(daemon)).toHaveLength(1);
    });
    daemon.socket.close();
  });
});

describe("backup.run and backup.restore", () => {
  it("turns backups on only with KITSHN_V3_BACKUP=1 and KITSHN_BACKUP_KEY (K-1815)", () => {
    const backupKey = (env: V3Env) =>
      (
        ProductionKitshnV3.prototype as unknown as { backupKey(this: { env: V3Env }): string | null }
      ).backupKey.call({ env });
    const { KITSHN_V3_BACKUP: _on, ...keyOnly } = v3Env;
    expect(backupKey(v3Env)).toBe("test-backup-key");
    // The key alone, as on a Worker that keeps it to read old backups, leaves the ops and the daily run off.
    expect(backupKey(keyOnly)).toBeNull();
    expect(backupKey({ ...v3Env, KITSHN_V3_BACKUP: "0" })).toBeNull();
    expect(backupKey({ ...v3Env, KITSHN_BACKUP_KEY: "" })).toBeNull();
  });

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
    await answer(daemon, key, V3_PROTOCOL);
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

    // The machine card itself has no placeId of its own: its backup Job still names the machine that runs it.
    const own = await op("owner", "backup.run", { cardId: "vps-1" });
    expect(own.status).toBe(200);
    const ownId = (own.body.data as { jobId: string }).jobId;
    const ownJob = await jobOf(ownId);
    expect(ownJob).toMatchObject({ kind: "backup", cardId: "vps-1", placeId: "vps-1" });
    // K-2106: a backup that a delivery starts records its cause, so the loop guard sees the chain.
    const cause = { deliveryId: "d-backup", depth: 2 };
    const chained = await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), async (instance, durable) => {
      const outcome = await instance.op(subscriberCaller(ownJob!.caller as MemberId, cause), "backup.run", {
        cardId: "groceries",
      });
      const data = outcome.result.ok ? (outcome.result.data as { jobId: string }) : null;
      return data === null
        ? null
        : durable.storage.sql
            .exec("SELECT delivery_id, depth FROM job_causes WHERE job_id = ?", data.jobId)
            .toArray();
    });
    expect(chained).toEqual([{ delivery_id: "d-backup", depth: 2 }]);
    daemon.socket.close();
  });

  it("ends a backup and a restore that the machine does not know any more, and tells people", async () => {
    const key = await seedWithMachine();
    const pushed: string[] = [];
    const kitshn = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(kitshn, (instance) => {
      const pushes = instance as unknown as { pushFailedJob(id: string): Promise<void> };
      vi.spyOn(pushes, "pushFailedJob").mockImplementation(async (id) => void pushed.push(id));
    });
    const link = async () => {
      const daemon = await connect();
      await answer(daemon, key, V3_PROTOCOL);
      await daemon.next("grants");
      return daemon;
    };
    const status = (daemon: Awaited<ReturnType<typeof link>>, jobs?: number[]) =>
      daemon.send({
        type: "status",
        version: "3.0.0",
        os: "linux",
        plugins: [],
        bootId: "b1",
        ...(jobs && { jobs }),
      });
    const start = async (name: string, input: object = {}) => {
      const { body } = await op("owner", name, { cardId: "groceries", ...input });
      return body.data as { jobId: string; runId: string };
    };
    const state = async (id: string) => (await jobOf(id))!.state;
    const first = await link();
    status(first, []);
    const done = await start("backup.run");
    first.send({
      type: "jobResult",
      id: Number(done.jobId),
      result: {
        ok: true,
        output: "done",
        backup: { ...report("snap-1", 10, [done.runId]), mode: "two-pass" },
      },
    });
    await ended(done.jobId);
    const backup = (await start("backup.run")).jobId;
    const restore = (await start("backup.restore", { runId: done.runId, paths: ["data"] })).jobId;

    // An older daemon says nothing about them, so nothing ends.
    const older = await link();
    status(older);
    // The machine has the backup. The restore went into the dead connection.
    const next = await link();
    // Kitshn sends one more here before the first status comes, which cannot know it.
    const fresh = (await start("backup.run")).jobId;
    status(next, [Number(backup)]);
    expect(await ended(restore)).toMatchObject({
      state: "lost",
      summary:
        "The machine does not know this restore any more. It never got it, or it restarted in the middle. Look at the data of the app before you restore it again.",
    });
    expect([await state(backup), await state(fresh)]).toEqual(["running", "running"]);
    // A restart in the middle: the new daemon knows none.
    const last = await link();
    status(last, []);
    expect((await ended(backup)).state).toBe("lost");
    expect((await ended(fresh)).summary).toContain("Start a new backup if you need one now.");
    const mine = [restore, backup, fresh];
    expect(pushed.filter((id) => mine.includes(id)).toSorted()).toEqual(mine.toSorted());
    expect(pushed).not.toContain(done.jobId);
    expect(await state(done.jobId)).toBe("succeeded");
    vi.restoreAllMocks();
    last.socket.close();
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
    await answer(daemon, key, V3_PROTOCOL);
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

  it("runs the daily backups from their row of action_schedules at 03:00 UTC, skips a paused day, and measures R2 (K-1817, K-1818)", async () => {
    const object = v3Env.KITSHN.getByName("kitshn");
    const HOUR = 60 * 60 * 1000;
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    await daemon.next("grants");
    // Any op sets the alarm, which writes the row of the daily backup: backups are on, and groceries has data.
    expect((await op("owner", "card.set_data", { cardId: "groceries", notes: "daily" })).status).toBe(200);
    const row = () =>
      runInDurableObject(
        object,
        (_, durable) =>
          durable.storage.sql
            .exec<{ schedule: string; next_run_at: number; last_outcome: string | null }>(
              "SELECT schedule, next_run_at, last_outcome FROM action_schedules WHERE card_id = 'place-edge' AND action_name = 'backup'",
            )
            .toArray()[0],
      );
    expect((await row())?.schedule).toBe("0 3 * * *");
    const due = (at: number) =>
      runInDurableObject(object, (_, durable) =>
        durable.storage.sql.exec(
          "UPDATE action_schedules SET next_run_at = ? WHERE card_id = 'place-edge' AND action_name = 'backup'",
          at,
        ),
      );
    const tick = (now: number) => runInDurableObject(object, (instance) => instance.runActionSchedules(now));
    await v3Env.BUCKET!.put("test/daily-size.bin", new Uint8Array(4321));
    await v3Env.BUCKET!.put("site-releases/docs/r1/index.html", new Uint8Array(900));
    await v3Env.BUCKET!.put("backups/docs/data/1", new Uint8Array(100));
    await v3Env.BUCKET!.put("files/docs/_uploads/1/a.jpg", new Uint8Array(700));
    let r2Bytes = 0;
    let uploads = 0;
    for (const { key, size } of (await v3Env.BUCKET!.list()).objects) {
      r2Bytes += size;
      if (key.includes("/_uploads/")) uploads += size;
    }

    try {
      // A Sunday in the future, so its day differs from the real one.
      const sunday = Date.UTC(2031, 0, 5);
      await due(sunday + 3 * HOUR);
      const quiet = daemon.messages.length;
      await tick(sunday + 2 * HOUR);
      expect(daemon.messages.slice(quiet).some((message) => message.type === "job")).toBe(false);
      const seen = daemon.messages.length;
      await tick(sunday + 3 * HOUR);
      const job = await daemon.next("job", seen);
      expect(job["command"]).toMatchObject({
        kind: "backup",
        cardId: "groceries",
        // The files of visitors never stop a backup.
        bucketBytes: r2Bytes - uploads,
        prune: true,
      });
      const usage = await runInDurableObject(object, (instance) => instance.usageRead(sunday + 3 * HOUR));
      expect(usage.storage?.cards).toContainEqual({ id: "docs", bytes: 1700 });
      expect(usage.storage?.kinds.sites).toBeGreaterThanOrEqual(900);
      expect(Object.values(usage.storage!.kinds).reduce((a, b) => a + b, 0)).toBe(r2Bytes);
      expect(await jobOf(String(job["id"]))).toMatchObject({ caller: "kitshn", state: "running" });
      daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "daily" } });
      // The row moved to the next day, so the alarm runs it once a day.
      const monday = sunday + 24 * HOUR;
      expect(await row()).toMatchObject({ next_run_at: monday + 3 * HOUR, last_outcome: "started" });

      // "Back up now" sends the same measured size, so the daemon's 8 GB guard sees the same.
      const now = daemon.messages.length;
      expect((await op("owner", "backup.run", { cardId: "groceries" })).status).toBe(200);
      expect((await daemon.next("job", now))["command"]).toMatchObject({ bucketBytes: r2Bytes - uploads });

      await runInDurableObject(object, (_, durable) =>
        putMeta(durable.storage.sql, PAUSE_MODE_KEY, "lockdown"),
      );
      const before = daemon.messages.length;
      await tick(monday + 4 * HOUR);
      expect((await row())?.last_outcome).toBe("skipped:paused");
      await runInDurableObject(object, (_, durable) => putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off"));
      // The paused day stays skipped after Resume; the next day runs again, without a prune.
      await tick(monday + 5 * HOUR);
      expect(daemon.messages.slice(before).some((message) => message.type === "job")).toBe(false);
      const tuesday = monday + 24 * HOUR;
      await tick(tuesday + 3 * HOUR);
      expect((await daemon.next("job", before))["command"]).toMatchObject({ prune: false });
    } finally {
      await runInDurableObject(object, (_, durable) => putMeta(durable.storage.sql, PAUSE_MODE_KEY, "off"));
      // The row waits far ahead, so the alarm starts no job in a later test of this shared store.
      await due(Date.UTC(2099, 0, 1));
      await v3Env.BUCKET!.delete(["test/daily-size.bin", "files/docs/_uploads/1/a.jpg"]);
      daemon.socket.close();
    }
  });
});

describe("storage without backups (K-1818)", () => {
  /** An installation whose backups are off, with a bucket that a test chooses. */
  const without = async (list: () => Promise<unknown>) => {
    const object = v3Env.KITSHN.getByName(crypto.randomUUID());
    const alarm = () =>
      runInDurableObject(object, async (instance, durable) => {
        Object.assign(instance, { backupKey: () => null, backupBucket: () => ({ list }) });
        await instance.alarm();
        return {
          bytes: getMeta(durable.storage.sql, BUCKET_BYTES_KEY),
          next: await durable.storage.getAlarm(),
        };
      });
    const measuredAt = (at: number) =>
      runInDurableObject(object, (_, durable) =>
        putMeta(durable.storage.sql, BUCKET_MEASURED_KEY, String(at)),
      );
    const parts = () =>
      runInDurableObject(object, (_, durable) => getMeta(durable.storage.sql, BUCKET_PARTS_KEY));
    /** The second write of a measure fails. */
    const block = () =>
      runInDurableObject(object, (_, durable) => {
        durable.storage.sql.exec(
          `CREATE TRIGGER no_parts BEFORE INSERT ON meta WHEN NEW.key = '${BUCKET_PARTS_KEY}'
            BEGIN SELECT RAISE(ABORT, 'full'); END`,
        );
      });
    return { alarm, measuredAt, parts, block };
  };
  const DAY = 24 * 60 * 60 * 1000;

  it("measures the bucket once a day, so a cleaned bucket ends its notice", async () => {
    let size = 9_800_000_000;
    const list = vi.fn(async () => ({ objects: [{ key: "site-releases/a/1", size }], truncated: false }));
    const { alarm, measuredAt } = await without(list);
    expect(await alarm()).toMatchObject({ bytes: "9800000000" });
    size = 1000;
    // The same day keeps its measure.
    const { bytes, next } = await alarm();
    expect(bytes).toBe("9800000000");
    expect(list).toHaveBeenCalledTimes(1);
    expect(next).toBeLessThanOrEqual(Date.now() + DAY);
    await measuredAt(Date.now() - DAY);
    expect(await alarm()).toMatchObject({ bytes: "1000" });
  });

  it("keeps both parts of the last measure when one of them cannot be written", async () => {
    let size = 5;
    const list = async () => ({ objects: [{ key: "files/a/_uploads/1/x", size }], truncated: false });
    const { alarm, measuredAt, parts, block } = await without(list);
    await alarm();
    await measuredAt(Date.now() - DAY);
    size = 9;
    await block();
    expect(await alarm()).toMatchObject({ bytes: "5" });
    expect(JSON.parse((await parts())!)).toMatchObject({ uploads: 5 });
  });

  it("waits for the next day when the bucket does not answer, and keeps the last size", async () => {
    const list = vi.fn(async () => ({ objects: [{ key: "files/a/1", size: 5 }], truncated: false }));
    const { alarm, measuredAt } = await without(list);
    await alarm();
    await measuredAt(Date.now() - DAY);
    list.mockRejectedValue(new Error("R2 is down"));
    expect(await alarm()).toMatchObject({ bytes: "5" });
    await alarm();
    expect(list).toHaveBeenCalledTimes(2);
  });
});

it("forgets the last report of a deleted machine, and exports none", async () => {
  const object = v3Env.KITSHN.getByName(crypto.randomUUID());
  await runInDurableObject(object, (_, durable) => {
    const { sql } = durable.storage;
    const nas = { at: 1, version: "4.8.0" };
    putMeta(sql, LAST_REPORTS_KEY, JSON.stringify({ nas, "old-pi": { at: 2, version: null } }));
    deleteCard(sql, "old-pi");
    expect(JSON.parse(getMeta(sql, LAST_REPORTS_KEY)!)).toEqual({ nas });
    expect(JSON.stringify(copiedRows(sql))).not.toContain(LAST_REPORTS_KEY);
  });
});

describe("/connect/backups: restic REST over R2 (K-1813, K-1814)", () => {
  const nameOf = (body: string) => createHash("sha256").update(body).digest("hex");
  /** The names of the files here, each the SHA-256 of its content as with restic. Another one names no file. */
  const NAMES: Readonly<Record<string, string>> = {
    "0": nameOf(""),
    a: nameOf("keys!"),
    b: nameOf("data!"),
    c: nameOf("index!"),
    d: nameOf("snapshots!"),
    e: nameOf("locks!"),
  };
  const ID = (char: string) => NAMES[char] ?? char.repeat(64);
  const repo = (path: string) => `/connect/backups/groceries${path}`;
  const restic = (who: Who, method: string, path: string, init: RequestInit = {}) =>
    send(who, repo(path), { method, ...init });
  const upload = (who: Who, path: string, body: string) =>
    restic(who, "POST", path, {
      body,
      headers: { "content-type": "application/octet-stream", "content-length": String(body.length) },
    });
  /** The body as text; `.text()` warns on the restic content types. */
  const bodyOf = async (response: Response) => new TextDecoder().decode(await response.arrayBuffer());
  const clearRepository = async () => {
    const listed = await v3Env.BUCKET!.list({ prefix: "backups/groceries/" });
    await Promise.all(listed.objects.map((object) => v3Env.BUCKET!.delete(object.key)));
  };

  /** The store is shared across tests, so jobs that earlier tests left running end first. */
  const endRunningJobs = () =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
      durable.storage.sql.exec("UPDATE jobs SET state = 'failed' WHERE state = 'running'");
    });

  /** A connected daemon of `vps-1` with one running `backup.run` job of `groceries`. */
  async function runningBackup() {
    const key = await seedWithMachine();
    await endRunningJobs();
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    await daemon.next("grants");
    const seen = daemon.messages.length;
    expect((await op("owner", "backup.run", { cardId: "groceries" })).status).toBe(200);
    const job = await daemon.next("job", seen);
    return { daemon, job };
  }

  it("serves a restic repository to the machine that runs a backup of the card, and only while it runs", async () => {
    await seedWithMachine();
    await endRunningJobs();
    // No job runs yet.
    expect((await restic("machine", "HEAD", "/config")).status).toBe(403);
    const { daemon, job } = await runningBackup();
    try {
      // restic init: the config does not exist, then the repository and its config are made.
      expect((await restic("machine", "HEAD", "/config")).status).toBe(404);
      expect((await restic("machine", "POST", "/?create=true")).status).toBe(200);
      expect((await upload("machine", "/config", "config-bytes")).status).toBe(200);
      const head = await restic("machine", "HEAD", "/config");
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("12");

      // restic reads with a range: `bytes=0-` for a whole file, `bytes=<start>-<end>` for a part of a pack.
      const whole = await restic("machine", "GET", "/config", { headers: { range: "bytes=0-" } });
      expect(whole.status).toBe(206);
      expect(whole.headers.get("content-length")).toBe("12");
      expect(await bodyOf(whole)).toBe("config-bytes");
      const part = await restic("machine", "GET", "/config", { headers: { range: "bytes=7-11" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 7-11/12");
      expect(await bodyOf(part)).toBe("bytes");
      expect((await restic("machine", "GET", "/config", { headers: { range: "bytes=12-" } })).status).toBe(
        416,
      );
      expect(await bodyOf(await restic("machine", "GET", "/config"))).toBe("config-bytes");
      // Like Go's http.ServeContent (restic rest-server), an empty file with a Range header answers 200 (never 206 bytes 0-0/0).
      expect((await upload("machine", `/locks/${ID("0")}`, "")).status).toBe(200);
      const empty = await restic("machine", "GET", `/locks/${ID("0")}`, { headers: { range: "bytes=0-" } });
      expect([empty.status, empty.headers.get("content-length"), empty.headers.get("content-range")]).toEqual(
        [200, "0", null],
      );
      expect(await bodyOf(empty)).toBe("");
      expect(await bodyOf(await restic("machine", "GET", `/locks/${ID("0")}`))).toBe("");
      expect((await restic("machine", "DELETE", `/locks/${ID("0")}`)).status).toBe(200);

      for (const [type, char] of [
        ["keys", "a"],
        ["data", "b"],
        ["index", "c"],
        ["snapshots", "d"],
        ["locks", "e"],
      ] as const)
        expect((await upload("machine", `/${type}/${ID(char)}`, `${type}!`)).status, type).toBe(200);
      const v2 = await restic("machine", "GET", "/data/", {
        headers: { accept: "application/vnd.x.restic.rest.v2" },
      });
      expect(v2.headers.get("content-type")).toBe("application/vnd.x.restic.rest.v2");
      expect(JSON.parse(await bodyOf(v2))).toEqual([{ name: ID("b"), size: 5 }]);
      expect(JSON.parse(await bodyOf(await restic("machine", "GET", "/snapshots/")))).toEqual([ID("d")]);
      expect(await bodyOf(await restic("machine", "GET", `/keys/${ID("a")}`))).toBe("keys!");
      expect((await restic("machine", "DELETE", `/locks/${ID("e")}`)).status).toBe(200);
      expect(JSON.parse(await bodyOf(await restic("machine", "GET", "/locks")))).toEqual([]);
      expect((await restic("machine", "GET", `/index/${ID("f")}`)).status).toBe(404);
      // The files land below the repository's own prefix, in the key layout of kitshn 2.
      expect((await v3Env.BUCKET!.head(`backups/groceries/index/${ID("c")}`))?.size).toBe(6);

      // No upload changes a file that is there. The same one again is fine, as after a lost answer.
      expect((await upload("machine", `/data/${ID("b")}`, "other")).status).toBe(400);
      expect((await upload("machine", `/data/${ID("f")}`, "other")).status).toBe(400);
      expect((await upload("machine", `/data/${ID("b")}`, "data!")).status).toBe(200);
      expect((await upload("machine", "/config", "other")).status).toBe(403);
      expect(await bodyOf(await restic("machine", "GET", `/data/${ID("b")}`))).toBe("data!");
      expect(await bodyOf(await restic("machine", "GET", "/config"))).toBe("config-bytes");
      expect((await restic("machine", "GET", `/data/${ID("f")}`)).status).toBe(404);

      // Paths outside the protocol.
      for (const path of ["/data/not-hex", `/data/${ID("b")}/more`, "/config/x", "/other", "//config"])
        expect((await restic("machine", "GET", path)).status, path).toBe(404);
      expect((await restic("machine", "PUT", "/config", { body: "x" })).status).toBe(405);

      // The job ends: the repository closes at once.
      daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "done" } });
      for (let tries = 0; tries < 100; tries++) {
        if ((await restic("machine", "HEAD", "/config")).status === 403) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await restic("machine", "HEAD", "/config")).status).toBe(403);
    } finally {
      daemon.socket.close();
      await clearRepository();
    }
  });

  it("refuses a caller with no token, a person, another machine, and a path that leaves the repository", async () => {
    await addSecondMachine();
    const { daemon, job } = await runningBackup();
    try {
      expect((await worker.fetch(new Request(`https://${HOST}${repo("/config")}`), v3Env)).status).toBe(401);
      expect((await restic("owner", "GET", "/config")).status).toBe(403);
      // vps-2 runs no job of groceries, which runs on vps-1, so it neither reads nor wipes its repository.
      expect((await restic("machine2", "GET", "/keys/")).status).toBe(403);
      expect((await restic("machine2", "DELETE", "/config")).status).toBe(403);
      // vps-1 reaches only the repository of the card whose job it runs.
      expect((await send("machine", "/connect/backups/photos/config")).status).toBe(403);
      for (const path of [
        "/connect/backups/groceries%2F..%2Fphotos/config",
        "/connect/backups/..%2Fdeploys/config",
        "/connect/backups/grocer.ies/config",
        "/connect/backups/",
      ])
        expect((await send("machine", path)).status, path).toBe(400);
    } finally {
      daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "done" } });
      daemon.socket.close();
      await clearRepository();
      // Later tests of the shared store expect vps-1 as the only machine.
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
        deleteMember(durable.storage.sql, "vps-2");
        deleteCard(durable.storage.sql, "vps-2");
      });
    }
  });

  it("answers 503 while backups are off, even to the machine of a running job (K-1815)", async () => {
    const { daemon, job } = await runningBackup();
    try {
      const access = await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
        const sql = durable.storage.sql;
        return backupAccess(sql, loadGraph(sql), false, MACHINE_CLIENT_ID, "groceries", Date.now());
      });
      expect(access).toMatchObject({ ok: false, status: 503 });
      // The same check with backups on lets the machine in; a job older than its window does not.
      const later = await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => {
        const sql = durable.storage.sql;
        const graph = loadGraph(sql);
        return [
          backupAccess(sql, graph, true, MACHINE_CLIENT_ID, "groceries", Date.now()).ok,
          backupAccess(sql, graph, true, MACHINE_CLIENT_ID, "groceries", Date.now() + BACKUP_ACCESS_MS).ok,
        ];
      });
      expect(later).toEqual([true, false]);
    } finally {
      daemon.send({ type: "jobResult", id: job["id"], result: { ok: true, output: "done" } });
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

describe("the dev identity", () => {
  it("acts only on localhost and only while no Access team is set", async () => {
    const local = () => new Request("http://localhost/api/state");
    expect(await v3Verifier(DEV_ENV)(local())).toMatchObject({
      verifier: "person",
      externalId: "owner@example.com",
    });
    expect(await v3Verifier(DEV_ENV)(new Request(`https://${HOST}/api/state`))).toBeNull();
    // A kitshn behind Access never takes it, even when a request names localhost.
    expect(await v3Verifier(v3Env)(local())).toBeNull();
    // And never on the GitHub-only deploy paths.
    expect(await v3Verifier(DEV_ENV)(new Request("http://localhost/deploy/op/x"), "deploy")).toBeNull();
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
  it("does not seed owners or the demo during passive discovery or tools/list", async () => {
    const object = v3Env.KITSHN.getByName(crypto.randomUUID());
    for (const who of ["owner", "dev"] as const) {
      for (const [path, body] of [
        ["/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
        ["/op/state.read", { _passive: true }],
        ["/op/state.readiness", {}],
        ["/op/state.readiness", { _passive: true, call: { op: "exec.run", input: { cardId: "box" } } }],
        ["/op/secrets.names", { cardId: "vault", _passive: true }],
      ] as const) {
        const reply = await routeKernel(
          await request(who, path, { method: "POST", body: JSON.stringify(body) }),
          object,
          v3Verifier(who === "dev" ? DEV_ENV : v3Env),
        );
        expect(reply?.status).toBe(403);
      }
    }
    await runInDurableObject(object, (_, state) => {
      expect(holdsMembers(state.storage.sql)).toBe(false);
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM asks").one().n).toBe(0);
    });
    expect((await routeKernel(await request("owner", "/api/state"), object, v3Verifier(v3Env)))?.status).toBe(
      200,
    );
  });

  it("seeds OWNER_EMAILS as the owners of the top Room into an empty store, once", async () => {
    // A store of its own: the other tests share the `kitshn` object, which the demo already seeded.
    const object = v3Env.KITSHN.getByName(crypto.randomUUID());
    const verify = v3Verifier(v3Env);
    const devVerify = v3Verifier(DEV_ENV);
    const call = async (who: Who, path: string, init: RequestInit = {}) => {
      const routed = await routeKernel(
        await request(who, path, init),
        object,
        who === "dev" ? devVerify : verify,
      );
      if (routed === null) throw new Error(`no kernel route for ${path}`);
      return routed;
    };
    const stateOf = async (who: Who) => (await (await call(who, "/api/state")).json()) as V3State;

    const owner = await stateOf("owner");
    expect(owner.rooms.map((room) => room.id)).toEqual([KITSHN_ROOM_ID, PRIVATE_ROOM_ID]);
    // A fresh install has no admin card, only the built-in place-edge, the Screen and the zone card of KITSHN_ZONE, in Private.
    expect(owner.cards).toMatchObject([
      { id: "place-edge", capabilities: { place: { config: { kind: "edge", ingress: "tunnel" } } } },
      { name: "Screen", capabilities: { screen: {} }, roomId: PRIVATE_ROOM_ID },
      { id: "zone-example_com", capabilities: { zone: {} }, roomId: PRIVATE_ROOM_ID },
    ]);
    const emails = owner.members.flatMap((member) => (member.kind === "leaf" ? [member.externalId] : []));
    expect(emails.sort()).toEqual([
      "everyone",
      "kitshn:list",
      "kitshn:map",
      "owner@example.com",
      "second@example.com",
    ]);
    expect(owner.memberEdges.filter((edge) => edge.setId === "owners")).toHaveLength(2);
    expect(owner.wires.filter(({ who }) => !who.startsWith("view:"))).toMatchObject([
      {
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        who: "owners",
        level: "control",
        ops: null,
        asks: null,
        endsAt: null,
      },
      // Whoever joins later can ask the owners for a domain.
      {
        targetKind: "card",
        targetId: "place-edge",
        who: "all:members",
        level: "control",
        ops: ["domains.add", "domains.list", "storage.check", "storage.create_bucket", "storage.test"],
        asks: "owners",
        endsAt: null,
      },
    ]);
    // The owner acts at once, and nobody else gets in.
    const created = await call("owner", "/op/room.create", {
      method: "POST",
      body: JSON.stringify({ name: "Home", parentRoomId: null }),
    });
    expect(created.status).toBe(200);
    expect((await call("partner", "/api/state")).status).toBe(403);
    // A seeded store seeds nothing more, not even the localhost demo.
    expect((await stateOf("dev")).cards.map((card) => cardLook(card))).toEqual(["place", "screen", "zone"]);
  });
});

describe("CLI passkey login", () => {
  const PASSKEY_AUD = "passkey-aud";
  /** A store of its own, whose owners are the two people of OWNER_EMAILS. */
  async function setup() {
    const object = v3Env.KITSHN.getByName(crypto.randomUUID());
    const verify = v3Verifier({ ...v3Env, ACCESS_PASSKEY_AUD: PASSKEY_AUD });
    /** A call with an Access token of `email` from the app of `aud`, as Access sends it. */
    const call = async (aud: string, email: string, path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("cf-access-jwt-assertion", await accessToken(aud, { email }));
      const routed = await routeKernel(
        new Request(`https://${HOST}${path}`, { ...init, headers }),
        object,
        verify,
      );
      if (routed === null) throw new Error(`no kernel route for ${path}`);
      return routed;
    };
    const start = async (email = "owner@example.com") => {
      const response = await call("admin-aud", email, "/api/passkey/cli", { method: "POST" });
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = (await response.json()) as {
        data: { id: string; pollToken: string; userCode: string; url: string; expiresAt: number };
      };
      return body.data;
    };
    const poll = async (id: string, pollToken: string, email = "owner@example.com") =>
      call("admin-aud", email, "/api/passkey/cli/poll", {
        method: "POST",
        body: JSON.stringify({ id, pollToken }),
      });
    const view = (code: string, email = "owner@example.com") =>
      call(PASSKEY_AUD, email, `/op/passkey/cli?code=${encodeURIComponent(code)}`);
    const approve = (code: string, csrf: string, email = "owner@example.com") =>
      call(PASSKEY_AUD, email, `/op/passkey/cli?code=${encodeURIComponent(code)}`, {
        method: "POST",
        headers: {
          origin: `https://${HOST}`,
          "sec-fetch-site": "same-origin",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code, csrf }).toString(),
      });
    const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const rows = () =>
      runInDurableObject(object, (_, durable) =>
        durable.storage.sql
          .exec<{ name: string }>("SELECT name FROM secrets WHERE name LIKE 'passkey-cli:%'")
          .toArray(),
      );
    return { object, call, start, poll, view, approve, csrfOf, rows };
  }

  it("hands the passkey token of a browser approval to the CLI once", async () => {
    const { start, poll, view, approve, csrfOf, rows } = await setup();
    const handoff = await start();
    expect(handoff.userCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(handoff.url).toBe(`https://${HOST}/op/passkey/cli?code=${encodeURIComponent(handoff.id)}`);
    expect(await (await poll(handoff.id, handoff.pollToken)).json()).toEqual({
      ok: true,
      data: { status: "pending", expiresAt: handoff.expiresAt },
    });

    const shown = await view(handoff.id);
    expect(shown.status).toBe(200);
    expect(shown.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(shown.headers.get("content-security-policy")).toContain("base-uri 'none'");
    expect(shown.headers.get("x-content-type-options")).toBe("nosniff");
    expect(shown.headers.get("x-frame-options")).toBe("DENY");
    expect(shown.headers.get("referrer-policy")).toBe("strict-origin");
    const html = await shown.text();
    expect(html).toContain(handoff.userCode);
    expect(html).toContain("owner@example.com");
    expect(html).toContain("Approve only if you ran");
    // Whoever asked: the approval gives the same, so the page says all of it.
    expect(html).toContain("export this kitshn and read the recovery key");
    expect(html).toContain(`action="/op/passkey/cli?code=${encodeURIComponent(handoff.id)}"`);

    const approved = await approve(handoff.id, csrfOf(html));
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain("Passkey confirmed");
    // A view or second approval of the same handoff finds it already approved.
    expect((await view(handoff.id)).status).toBe(410);
    expect((await approve(handoff.id, csrfOf(html))).status).toBe(410);

    const taken = (await (await poll(handoff.id, handoff.pollToken)).json()) as {
      data: { status: string; token: string };
    };
    expect(taken.data.status).toBe("approved");
    const claims = JSON.parse(
      atob(taken.data.token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")),
    );
    expect(claims).toMatchObject({ aud: PASSKEY_AUD, email: "owner@example.com" });
    expect(await rows()).toEqual([]);
    expect((await poll(handoff.id, handoff.pollToken)).status).toBe(404);
  });

  it("refuses the wrong app, person, form token, poll token, caller kind, and an expired handoff", async () => {
    const { object, call, start, poll, view, approve, csrfOf, rows } = await setup();
    const handoff = await start();
    // The page needs the passkey app; the plain login does not open it.
    const plain = await call("admin-aud", "owner@example.com", `/op/passkey/cli?code=${handoff.id}`);
    expect(plain.status).toBe(403);
    // An approval before any page view has no form token yet (`csrfHash: null`).
    expect((await approve(handoff.id, "anything")).status).toBe(403);
    // Another person sees neither the page nor the poll, and cannot approve.
    const otherView = await view(handoff.id, "second@example.com");
    expect(otherView.status).toBe(403);
    expect(await otherView.text()).toContain("/cdn-cgi/access/logout");
    expect((await poll(handoff.id, handoff.pollToken, "second@example.com")).status).toBe(404);
    const csrf = csrfOf(await (await view(handoff.id)).text());
    expect((await approve(handoff.id, csrf, "second@example.com")).status).toBe(403);
    expect((await approve(handoff.id, "wrong")).status).toBe(403);
    expect((await poll(handoff.id, "wrong")).status).toBe(404);
    // A newer view replaces the form token of the older one.
    const newer = csrfOf(await (await view(handoff.id)).text());
    expect((await approve(handoff.id, csrf)).status).toBe(403);
    expect((await view("unknown")).status).toBe(404);
    // Only a person starts or polls a handoff.
    const machine = await routeKernel(
      new Request(`https://${HOST}/api/passkey/cli`, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": await accessToken("connect-aud", { common_name: MACHINE_CLIENT_ID }),
        },
      }),
      object,
      v3Verifier(v3Env),
    );
    expect(machine?.status).toBe(403);

    // The handoff stays out of the state export.
    const exported = await runInDurableObject(object, (_, durable) => copiedRows(durable.storage.sql));
    expect(Object.keys(exported)).not.toContain("secrets");
    expect(JSON.stringify(exported)).not.toContain("passkey-cli:");

    await runInDurableObject(object, (_, durable) =>
      durable.storage.sql.exec(
        "UPDATE secrets SET value = json_set(value, '$.expiresAt', 0) WHERE name LIKE 'passkey-cli:%'",
      ),
    );
    expect((await approve(handoff.id, newer)).status).toBe(404);
    expect((await poll(handoff.id, handoff.pollToken)).status).toBe(404);
    expect(await rows()).toEqual([]);
  });

  it("keeps at most 10 open handoffs per person and sweeps expired handoffs on alarm", async () => {
    const { object, start, poll, rows } = await setup();
    const first = await start();
    for (let i = 0; i < 10; i++) await start();
    expect(await rows()).toHaveLength(10);
    expect((await poll(first.id, first.pollToken)).status).toBe(404);
    await runInDurableObject(object, async (instance, durable) => {
      durable.storage.sql.exec(
        "UPDATE secrets SET value = json_set(value, '$.expiresAt', 0) WHERE name LIKE 'passkey-cli:%'",
      );
      await instance.alarm();
    });
    expect(await rows()).toEqual([]);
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
      name: "draft.txt",
      roomId: PRIVATE_ROOM_ID,
      placeId: null,
      capabilities: { workload: { driver: "site", file: "draft.txt", hostname: null } },
    });
    const cardId = (created.body.data as { cardId: string }).cardId;
    expect((await op("partner", "card.move", { cardId, toRoomId: "family" })).status).toBe(403);
    expect((await op("owner", "card.move", { cardId, toRoomId: "dev" })).status).toBe(200);
    const { screens } = (await (await send("owner", "/api/state")).json()) as V3State;
    const layout = (who: Who) =>
      send(who, "/api/layout", {
        method: "PUT",
        body: JSON.stringify({ screen: screens[0]!.id, tiles: {} }),
      });
    expect((await layout("partner")).status).toBe(403);
    expect((await layout("owner")).status).toBe(200);
  });

  it("serves an Ask with the names, intent and window that /ask/<askId> shows", async () => {
    await state("dev");
    const ask = await (await send("owner", "/api/asks/ask-groceries-public")).json();
    expect(ask).toMatchObject({
      callerName: "Groceries agent",
      callerVerifier: "token",
      cardId: "groceries",
      roomName: "Family",
      intent: "Share the shopping list with the family for the weekend.",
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
    await answer(daemon, key, V3_PROTOCOL);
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
    // The lockdown of the tests before ended their open Asks.
    expect(feed.events.filter((event) => event.kind === "ask")).toEqual([]);
    expect(await (await send("partner", "/api/push")).json()).toEqual({
      vapidPublicKey: expect.any(String),
      devices: [],
    });
    // The reconciler is off in this Worker, so a sign-out has no application to end.
    const signOut = await send("owner", "/api/sessions/sign-out-all", { method: "POST" });
    expect(await signOut.json()).toEqual({ ok: true, data: { revoked: [], left: [] } });
  });
});

describe("the CSRF guard of kernel writes (C1)", () => {
  /** A write of the owner as a browser sends it: the Access cookie, and the token that Access adds from it. */
  async function browserWrite(path: string, headers: Record<string, string>, body = "{}") {
    const token = await accessToken("admin-aud", { email: "owner@example.com" });
    return worker.fetch(
      new Request(`https://${HOST}${path}`, {
        method: "POST",
        headers: { cookie: `CF_Authorization=${token}`, "cf-access-jwt-assertion": token, ...headers },
        body,
      }),
      v3Env,
    );
  }
  const room = JSON.stringify({ name: "CSRF", parentRoomId: null });
  const tools = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

  it("refuses a logged-in write from a sibling host or another site on /op, /op/passkey, /mcp and the parity routes", async () => {
    await state("dev");
    const json = { "content-type": "application/json" };
    for (const path of ["/op/room.create", "/op/passkey/room.create", "/mcp", "/api/sessions/sign-out-all"])
      for (const headers of [
        { ...json, origin: "https://app.example.com", "sec-fetch-site": "same-site" },
        { ...json, "sec-fetch-site": "same-site" },
        { ...json, "sec-fetch-site": "cross-site" },
        { ...json, origin: "https://evil.test" },
      ]) {
        const response = await browserWrite(path, headers, path === "/mcp" ? tools : room);
        expect(response.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
        expect(await response.text()).toContain("another site");
      }
  });

  it("takes a same-origin browser write only as JSON, and any write of a client that is no browser", async () => {
    const same = { origin: `https://${HOST}`, "sec-fetch-site": "same-origin" };
    for (const [path, body] of [
      ["/op/room.create", room],
      ["/mcp", tools],
    ] as const) {
      expect((await browserWrite(path, { ...same, "content-type": "text/plain" }, body)).status, path).toBe(
        415,
      );
      expect(
        (await browserWrite(path, { ...same, "content-type": "application/json" }, body)).status,
        path,
      ).toBe(200);
      // A CLI, a daemon or an agent sends neither header.
      const response = await worker.fetch(await request("owner", path, { method: "POST", body }), v3Env);
      expect(response.status, path).toBe(200);
    }
  });
});

describe("the Access tokens of a person (K-110, H2)", () => {
  it("refuses on /op and /mcp a person token from before the last sign-out everywhere", async () => {
    // A store of its own, so the sign-out reaches no other test.
    const object = v3Env.KITSHN.getByName(crypto.randomUUID());
    const verify = v3Verifier(v3Env);
    const now = Math.floor(Date.now() / 1000);
    const call = async (path: string, body: unknown, issuedAt?: number) =>
      (await routeKernel(
        new Request(`https://${HOST}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": await accessToken(
              "admin-aud",
              { email: "owner@example.com" },
              issuedAt === undefined ? {} : { issuedAt },
            ),
          },
          body: JSON.stringify(body),
        }),
        object,
        verify,
      ))!;
    const room = { name: "Home", parentRoomId: null };
    const tools = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await call("/op/room.create", room, now - 120)).status).toBe(200);
    expect((await call("/mcp", tools, now - 120)).status).toBe(200);
    await runInDurableObject(object, (_, durable) =>
      putMeta(durable.storage.sql, SIGNED_OUT_KEY, String((now - 60) * 1000)),
    );
    expect(
      await object.checkRelay(
        {
          verifier: "person",
          externalId: "owner@example.com",
          passkey: false,
          preview: false,
          issuedAt: now - 120,
        },
        "vps-1" as never,
        "owner" as never,
        "old",
      ),
    ).toEqual({ outcome: "login", http: 401 });
    for (const [path, body] of [
      ["/op/room.create", room],
      ["/mcp", tools],
    ] as const) {
      const old = await call(path, body, now - 120);
      expect(old.status, path).toBe(401);
      expect(await old.text()).toContain("sign-out");
      expect((await call(path, body)).status, path).toBe(200);
    }
  });

  it("takes no person token on /deploy/op, where Access bypasses", async () => {
    // With a trusted GitHub owner, so the deploy verifier runs and still finds no GitHub token.
    const githubEnv = { ...v3Env, DEPLOY_OWNER_IDS: "7" };
    for (const path of ["/deploy/op/room.create"]) {
      const response = await worker.fetch(
        await request("owner", path, {
          method: "POST",
          headers: { "content-type": "application/json", [INPUT_HEADER]: JSON.stringify({ cardId: "x" }) },
          body: JSON.stringify({ name: "Home", parentRoomId: null }),
        }),
        githubEnv,
      );
      expect(response.status, path).toBe(401);
    }
    expect((await op("owner", "room.create", { name: "Deploy check", parentRoomId: null })).status).toBe(200);
  });
});

describe("hosts of the production Worker", () => {
  it("serves only the selected shell for document misses and revalidates public revisions", async () => {
    await state("dev");
    const object = v3Env.KITSHN.getByName("kitshn");
    const id = "mixed",
      hostname = "mixed.example.com";
    await runInDurableObject(object, (_, durable) => {
      const sql = durable.storage.sql;
      putCard(
        sql,
        storeCard(id, {
          roomId: "family",
          capabilities: { workload: { driver: "site", hostname } },
        }),
      );
      putWire(sql, shareWire(id));
      sql.exec("INSERT INTO site_heads VALUES(?,?)", id, "rev1");
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES('rev1',?,'owner','test','digest','confirmed',1,?)",
        id,
        JSON.stringify({ fallback: "shell.html", _redirects: "/moved /new 302" }),
      );
    });
    for (const path of ["index.html", "docs/index.html", "shell.html"])
      await v3Env.BUCKET!.put("site-releases/mixed/rev1/" + path, path, {
        httpMetadata: { contentType: "text/html" },
      });
    let now = 0;
    const cache = createSiteCache(() => now);
    const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
      serveHost(
        new Request("https://" + hostname + path, { method, headers: { accept: "text/html", ...headers } }),
        v3Env,
        object,
        undefined,
        cache,
      );
    expect(await (await get("/")).text()).toBe("index.html");
    expect(await (await get("/docs")).text()).toBe("docs/index.html");
    expect((await get("/moved")).status).toBe(302);
    expect((await get("/tasks/1", {}, "POST")).status).toBe(405);
    for (const path of ["/app.js", "/assets/chunk", "/api/items", "/_uploads/a", "/_kitshn/missing"])
      expect((await get(path)).status, path).toBe(404);
    const miss = await get("/foo", { "sec-fetch-mode": "cors" });
    expect(miss.status).toBe(404);
    expect(miss.headers.get("vary")).toContain("Sec-Fetch-Mode");
    expect(miss.headers.get("cache-control")).toBe("no-store");
    expect(miss.headers.get("x-kitshn-release")).toBe("rev1");
    expect(await (await get("/foo")).text()).toBe("shell.html");
    const passedOn = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "empty" };
    expect(await (await get("/foo", passedOn)).text(), "through a service worker").toBe("shell.html");
    for (const path of ["//", "/%2f"]) expect((await get(path)).status).toBe(404);
    const shell = await get("/tasks/1.2?a=b");
    expect(await shell.text()).toBe("shell.html");
    expect(shell.headers.get("x-kitshn-release")).toBe("rev1");
    expect(shell.headers.get("server-timing")).toContain('kitshn;desc="rev1"');
    const tag = shell.headers.get("etag")!;
    for (const method of ["GET", "HEAD"]) {
      const warm = await get("/tasks/1.2", { "if-none-match": tag }, method);
      expect(warm.status).toBe(304);
      expect(await warm.text()).toBe("");
      expect(warm.headers.get("etag")).toBe(tag);
    }
    expect(await (await get("/docs", { "if-none-match": tag })).text()).toBe("docs/index.html");
    await runInDurableObject(object, (_, durable) => {
      durable.storage.sql.exec("DELETE FROM wires WHERE target_id=?", id);
    });
    now += 5_000;
    expect((await get("/tasks/1.2", { "if-none-match": tag })).status).toBe(403);
  });

  it("keeps a private card answer out of shared caches, and answers 503 for a hostname that two cards claim", async () => {
    await state("dev");
    const object = v3Env.KITSHN.getByName("kitshn");
    const site = (id: string, hostname: string, isPublic: boolean) =>
      runInDurableObject(object, (_, durable) => {
        putCard(
          durable.storage.sql,
          storeCard(id, {
            roomId: "family",
            capabilities: { workload: { driver: "site", hostname } },
          }),
        );
        if (isPublic) putWire(durable.storage.sql, shareWire(id));
      });
    await site("family-notes", "family-notes.example.com", false);
    await site("family-open", "family-open.example.com", true);
    // H1: each host has its own Access app; a host takes the tokens of its own apps only.
    await runInDurableObject(object, (_, durable) => {
      for (const id of ["family-notes", "family-open"])
        putCfObject(durable.storage.sql, {
          kind: "access_app",
          key: `${id}:${id}.example.com`,
          desired: null,
          applied: { id: `app-${id}`, aud: `aud-${id}` },
          error: null,
          retryAt: null,
        });
    });
    const bucket = v3Env.BUCKET!;
    for (const id of ["family-notes", "family-open"])
      await bucket.put(`files/${id}/index.html`, "<h1>hi</h1>", {
        httpMetadata: { contentType: "text/html" },
      });
    const partner = await accessToken("aud-family-notes", { email: "partner@example.com" });
    const get = (host: string, token = partner) =>
      serveHost(
        new Request(`https://${host}/`, { headers: { "cf-access-jwt-assertion": token } }),
        v3Env,
        object,
      );
    // H1: a valid token of the admin app or of another host's app does not replay on this host.
    for (const aud of ["admin-aud", "aud-family-open"]) {
      const replayed = await get(
        "family-notes.example.com",
        await accessToken(aud, { email: "partner@example.com" }),
      );
      expect(replayed.status, aud).toBe(403);
      await replayed.body?.cancel();
    }
    const notes = await get("family-notes.example.com");
    expect(notes.status).toBe(200);
    expect(notes.headers.get("cache-control")).toBe("private, no-cache");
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

  it("serves edge sites deployed with hostnames arrays and leaves machine-hosted sites to their origin", async () => {
    const object = v3Env.KITSHN.getByName(`v3-hostnames-${crypto.randomUUID()}`);
    await object.fetch("https://kitshn.internal/state");
    await runInDurableObject(object, (_, durable) => {
      const sql = durable.storage.sql;
      putRoom(sql, { id: "family", parentRoomId: null, name: "Family" });
      putCard(sql, {
        id: "ensured-site",
        placeId: PLACE_EDGE_ID,
        roomId: "family",
        name: "Ensured site",
        icon: null,
        notes: "",
        links: [],
        tags: [],
        capabilities: {
          workload: {
            version: 1,
            config: {
              driver: "site",
              status: "online",
              appKey: "demo",
              hostname: "stale.example.com",
              hostnames: ["ensured-a.example.com", "ensured-b.example.com"],
              address: "ensured-a.example.com",
            },
            grantedBy: null,
          },
          data: { version: 2, config: { kv: true }, grantedBy: null },
        },
      });
      putWire(sql, shareWire("ensured-site"));
      putCard(sql, {
        id: "machine-site-place",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        name: "Machine",
        icon: null,
        notes: "",
        links: [],
        tags: [],
        capabilities: { place: { version: 1, config: {}, grantedBy: null } },
      });
      putCard(sql, {
        id: "machine-site",
        placeId: "machine-site-place",
        roomId: "family",
        name: "Machine site",
        icon: null,
        notes: "",
        links: [],
        tags: [],
        capabilities: {
          workload: {
            version: 1,
            config: { driver: "site", status: "online", hostnames: ["on-machine.example.com"] },
            grantedBy: null,
          },
          data: { version: 2, config: { kv: true }, grantedBy: null },
        },
      });
      putWire(sql, shareWire("machine-site"));
    });
    await v3Env.BUCKET!.put("files/ensured-site/index.html", "<h1>demo ok</h1>", {
      httpMetadata: { contentType: "text/html" },
    });
    await v3Env.BUCKET!.put("files/machine-site/index.html", "<h1>wrong place</h1>", {
      httpMetadata: { contentType: "text/html" },
    });
    for (const host of ["ensured-a.example.com", "Ensured-B.example.com"]) {
      const page = await serveHost(new Request(`https://${host}/`), v3Env, object);
      expect(page.status, host).toBe(200);
      expect(await page.text()).toBe("<h1>demo ok</h1>");
      const me = await serveHost(new Request(`https://${host}/_kitshn/me`), v3Env, object);
      expect(me.status, host).toBe(200);
      expect(await me.json()).toMatchObject({ signedIn: false, level: "view" });
    }
    // `hostnames` takes precedence over a stale singular `hostname`, matching `siteHostnames` in files.ts.
    expect(
      await object.content({ kind: "host", hostname: "stale.example.com", pathname: "/" }, null),
    ).toEqual({ kind: "none" });
    // A site placed on a machine serves from its daemon over the tunnel, never from R2 or edge SiteDO.
    expect(
      await object.content({ kind: "host", hostname: "on-machine.example.com", pathname: "/" }, null),
    ).toEqual({ kind: "none" });
    expect(await object.activeSite("on-machine.example.com", null, null)).toEqual({ kind: "none" });
  });

  it("serves migrated v2 library pages and files with Access, sign-out, pause, HTTP redirect and offline page (K-1004, K-110, K-1108)", async ({
    onTestFinished,
  }) => {
    const match = vi.spyOn(Cache.prototype, "match");
    const store = vi.spyOn(Cache.prototype, "put");
    onTestFinished(() => {
      match.mockRestore();
      store.mockRestore();
    });
    const PUBLIC_PAGE = "abcdefghjkmnpqrstuvw";
    const PRIVATE_PAGE = "bcdefghjkmnpqrstuvwx";
    const PLANS_PAGE = "cdefghjkmnpqrstuvwxy";
    const PLAN_FILE = "defghjkmnpqrstuvwxyz";
    const object = v3Env.KITSHN.getByName(`v3-library-${crypto.randomUUID()}`);
    await object.fetch("https://kitshn.internal/state");
    await runInDurableObject(object, (_, durable) => {
      const sql = durable.storage.sql;
      sql.exec(
        `CREATE TABLE IF NOT EXISTS library (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
          file_name TEXT, thread TEXT, machine TEXT, size INTEGER NOT NULL, content_type TEXT NOT NULL,
          created_at INTEGER NOT NULL, current_slot INTEGER NOT NULL DEFAULT 0, source TEXT UNIQUE)`,
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS library_addresses (kind TEXT NOT NULL, name TEXT NOT NULL,
          item_id TEXT NOT NULL, PRIMARY KEY (kind, name))`,
      );
      putMember(sql, {
        id: "lib-owner",
        kind: "leaf",
        verifier: "person",
        externalId: "lib-owner@example.com",
        body: { name: "lib-owner@example.com" },
      });
      putMember(sql, {
        id: "lib-partner",
        kind: "leaf",
        verifier: "person",
        externalId: "lib-partner@example.com",
        body: { name: "lib-partner@example.com" },
      });
      putRoom(sql, { id: "public", parentRoomId: null, name: "Public" });
      putRoom(sql, { id: "owner-room", parentRoomId: null, name: "Owner" });
      putRoom(sql, { id: "friends", parentRoomId: null, name: "Friends" });
      putWire(sql, {
        id: "w-public",
        targetKind: "room",
        targetId: "public",
        who: "everyone",
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      putWire(sql, {
        id: "w-owner",
        targetKind: "room",
        targetId: "owner-room",
        who: "lib-owner",
        level: "control",
        ops: null,
        needsPasskey: true,
        asks: null,
        endsAt: null,
      });
      putWire(sql, {
        id: "w-friends",
        targetKind: "room",
        targetId: "friends",
        who: "lib-partner",
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      const addCard = (id: string, roomId: string, name: string) =>
        putCard(sql, {
          id,
          roomId,
          placeId: null,
          name,
          icon: null,
          notes: "",
          links: [],
          tags: [],
          capabilities: { "external:kitshn2": { version: 1, config: { kind: "page" }, grantedBy: null } },
        });
      addCard(PUBLIC_PAGE, "public", "hello");
      addCard(PRIVATE_PAGE, "owner-room", "notes");
      addCard(PLANS_PAGE, "friends", "plans");
      addCard(PLAN_FILE, "friends", "plan");
      sql.exec(
        `INSERT INTO library (id, kind, title, file_name, size, content_type, created_at)
         VALUES (?, 'page', 'hello', NULL, 14, 'text/html', 0),
                (?, 'page', 'notes', NULL, 14, 'text/html', 0),
                (?, 'page', 'plans', NULL, 14, 'text/html', 0),
                (?, 'file', 'plan', 'plan.txt', 4, 'text/plain', 0)`,
        PUBLIC_PAGE,
        PRIVATE_PAGE,
        PLANS_PAGE,
        PLAN_FILE,
      );
      sql.exec(
        `INSERT INTO library_addresses (kind, name, item_id)
         VALUES ('page', 'hello', ?), ('page', 'notes', ?), ('page', 'plans', ?), ('file', 'plan', ?)`,
        PUBLIC_PAGE,
        PRIVATE_PAGE,
        PLANS_PAGE,
        PLAN_FILE,
      );
    });
    const bucket = v3Env.BUCKET!;
    await bucket.put(`pages/${PUBLIC_PAGE}.html`, "<h1>hello</h1>");
    await bucket.put(`pages/${PRIVATE_PAGE}.html`, "<h1>notes</h1>");
    await bucket.put(`pages/${PLANS_PAGE}.html`, "<h1>plans</h1>");
    await bucket.put(`files/${PLAN_FILE}/plan.txt`, "plan");
    const assets = { fetch: async (input: Request) => new Response(new URL(input.url).pathname) } as Fetcher;
    const env: V3Env = {
      ...v3Env,
      ASSETS: assets,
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
      const response = await serveHost(new Request(url, { headers }), env, object, { waitUntil: () => {} });
      if (response.ok) {
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("content-security-policy")).toContain("sandbox");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      }
      return { status: response.status, text: await response.text() };
    };
    const ownerPasskey = { aud: "pages-passkey-aud", email: "LIB-OWNER@example.com" };

    // HTTP redirects to HTTPS with 308.
    const redirected = await serveHost(new Request("http://pages.example.com/hello"), env, object);
    expect(redirected.status).toBe(308);
    expect(redirected.headers.get("location")).toBe("https://pages.example.com/hello");

    // Public page opens by name and by id; unknown host shows the offline page (K-1108).
    expect(await get("https://pages.example.com/hello")).toEqual({ status: 200, text: "<h1>hello</h1>" });
    expect(await get(`https://pages.example.com/${PUBLIC_PAGE}`)).toEqual({
      status: 200,
      text: "<h1>hello</h1>",
    });
    expect(await get("https://missing.example.com/")).toEqual({
      status: 503,
      text: "missing.example.com does not answer.",
    });

    // Private passkey page refuses anonymous, plain login, wrong user, and files-app token.
    expect((await get("https://pages.example.com/notes")).status).toBe(403);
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
    expect(
      (await get("https://pages.example.com/notes", { ...ownerPasskey, email: "lib-partner@example.com" }))
        .status,
    ).toBe(403);
    expect(
      (await get("https://pages.example.com/notes", { ...ownerPasskey, aud: "files-passkey-aud" })).status,
    ).toBe(403);

    // Friends plain login opens its page and file; anonymous is refused on the file.
    const partner1 = { aud: "pages-login-aud", email: "lib-partner@example.com" };
    expect(await get("https://pages.example.com/plans", partner1)).toEqual({
      status: 200,
      text: "<h1>plans</h1>",
    });
    expect(await get("https://files.example.com/plan", { ...partner1, aud: "files-login-aud" })).toEqual({
      status: 200,
      text: "plan",
    });
    expect((await get("https://files.example.com/plan")).status).toBe(403);

    // K-110: a login from before "Sign out everywhere" counts as anonymous; a fresh cookie still wins.
    const now = Math.floor(Date.now() / 1000);
    await runInDurableObject(object, (_, durable) =>
      putMeta(durable.storage.sql, SIGNED_OUT_KEY, String((now - 60) * 1000)),
    );
    expect((await get("https://pages.example.com/plans", { ...partner1, issuedAt: now - 120 })).status).toBe(
      403,
    );
    expect((await get("https://pages.example.com/plans", partner1)).status).toBe(200);
    const stale = await accessToken(
      "pages-login-aud",
      { email: "lib-partner@example.com" },
      { issuedAt: now - 120 },
    );
    const fresh = await accessToken("pages-login-aud", { email: "lib-partner@example.com" });
    const both = await serveHost(
      new Request("https://pages.example.com/plans", {
        headers: { "cf-access-jwt-assertion": stale, cookie: `CF_Authorization=${fresh}` },
      }),
      env,
      object,
    );
    expect(both.status).toBe(200);
    await both.body?.cancel();

    // Pause closes private content; lockdown closes public content too.
    await runInDurableObject(object, (_, durable) => putMeta(durable.storage.sql, PAUSE_MODE_KEY, "pause"));
    expect((await get("https://pages.example.com/notes", ownerPasskey)).status).toBe(403);
    expect((await get("https://pages.example.com/hello")).status).toBe(200);
    await runInDurableObject(object, (_, durable) =>
      putMeta(durable.storage.sql, PAUSE_MODE_KEY, "lockdown"),
    );
    expect((await get("https://pages.example.com/notes", ownerPasskey)).status).toBe(403);
    expect((await get("https://pages.example.com/hello")).status).toBe(403);
    expect(match).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  it("serves only public guide assets without credentials or the SPA fallback (K-618)", async () => {
    const paths: string[] = [];
    const env: V3Env = {
      ...v3Env,
      KITSHN_HOST: "kit.example.com",
      KITSHN_VERSION: "abc123def456",
      ASSETS: {
        fetch: async (req: Request) => {
          paths.push(req.url);
          expect(req.headers.has("cookie")).toBe(false);
          return new URL(req.url).pathname === "/skill/machines.md"
            ? new Response("# Machines", { headers: { "content-type": "text/markdown; charset=utf-8" } })
            : new Response("<html>", { headers: { "content-type": "text/html" } });
        },
      } as Fetcher,
    };
    const get = (name: string) =>
      worker.fetch(new Request("https://kit.example.com/join/skill/" + name), env);
    const guide = await get("machines.md?ignored");
    expect(await guide.text()).toBe("# Machines");
    expect(guide.headers.get("x-kitshn-version")).toBe("abc123def456");
    expect(guide.headers.get("cache-control")).toBe("no-store");
    expect((await get("missing.md")).status).toBe(404);
    expect((await get("nested/secret.md")).status).toBe(404);
    expect((await get("join.ps1")).status).toBe(404);
    expect(paths).toEqual([
      "https://kit.example.com/skill/machines.md",
      "https://kit.example.com/skill/missing.md",
    ]);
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
    expect(deployVersion.headers.get("x-kitshn-passive-state")).toBe("1");
    expect(deployVersion.headers.get("x-kitshn-passive-ops")).toBe("state.access,state.readiness");
    expect(await deployVersion.text()).toBe("abc123def456\n");

    const winJoin = await worker.fetch(new Request("https://kit.example.com/join/windows.ps1"), workerEnv);
    expect(winJoin.status).toBe(200);
    expect(await winJoin.text()).toBe("# ps1 join\n");
  });
});

describe("keys of Cloudflare Access that do not load", () => {
  const TEAM = "outage.example.com";
  const outage = () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
  };
  // A team of its own, because an isolate keeps the keys that it loaded.
  const outageEnv = (more: Partial<V3Env> = {}): V3Env => ({ ...v3Env, ACCESS_TEAM_DOMAIN: TEAM, ...more });
  const signed = (audience: string, claims: Parameters<typeof accessToken>[1]) =>
    accessToken(audience, claims, { issuer: `https://${TEAM}` });
  const owner = { email: "owner@example.com" };
  const unchecked = "could not check your login with Cloudflare. Signing in again does not help.";

  it("signs nobody out: each route that needs a login says that it could not check it", async () => {
    outage();
    const cookies = { "cf-access-jwt-assertion": await signed("admin-aud", owner) };
    const machine = {
      "cf-access-jwt-assertion": await signed("connect-aud", { common_name: MACHINE_CLIENT_ID }),
    };
    const post = { method: "POST", body: "{}" };
    for (const [path, headers, init] of [
      ["/api/state", cookies, {}],
      ["/op/room.create", cookies, post],
      ["/op/passkey/room.create", cookies, post],
      ["/mcp", cookies, post],
      ["/proxy/keys/v1", cookies, {}],
      ["/stop", cookies, {}],
      ["/connect", machine, {}],
      ["/connect/backups/vps-1/config", machine, {}],
      ["/connect/drops", machine, {}],
    ] as const) {
      const request = new Request(`https://${HOST}${path}`, {
        ...init,
        headers: { ...headers, "content-type": "application/json" },
      });
      const response = await worker.fetch(request, outageEnv());
      expect(response.status, path).toBe(503);
      expect(response.headers.get("retry-after"), path).toBe("10");
      expect(await response.json(), path).toMatchObject({
        ok: false,
        error: { code: "login-unchecked", message: expect.stringContaining(unchecked) },
      });
    }
  });

  it("still refuses a wrong token once the keys load, and no token at all during the outage", async () => {
    outage();
    const env = outageEnv();
    const state = (token?: string) =>
      worker.fetch(
        new Request(`https://${HOST}/api/state`, {
          headers: token === undefined ? {} : { "cf-access-jwt-assertion": token },
        }),
        env,
      );
    expect((await state()).status).toBe(401);
    expect((await state(await signed("admin-aud", owner))).status).toBe(503);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(publishedKeys()));
    expect((await state(await signed("admin-aud", owner))).status).toBe(200);
    for (const wrong of [
      await signed("other-aud", owner),
      await accessToken("admin-aud", owner, { issuer: `https://${TEAM}`, expiresAt: 1 }),
      await accessToken("admin-aud", owner, { issuer: `https://${TEAM}`, key: strangerKeys.privateKey }),
      // It names an algorithm that no key set has.
      "eyJhbGciOiJub3BlIn0.e30.AA",
      "a.b.c",
    ])
      expect((await state(wrong)).status).toBe(401);
  });

  it("keeps public files open, and never calls a visitor of a private address or an app nobody", async () => {
    outage();
    await v3Env.BUCKET!.put("outage/hello.txt", "hello");
    const site = (answer: object) => {
      const activeSite = vi.fn();
      const stub = {
        importStatus: async () => ({ state: "none" }),
        publicHost: async () => ({ kind: "private" }),
        contentAuth: async () => ({ audiences: { login: ["site-aud"], passkey: [] }, signedOutAt: 0 }),
        content: async () => answer,
        activeSite,
      };
      const env = outageEnv({ KITSHN: { getByName: () => stub } as unknown as V3Env["KITSHN"] });
      const open = async (path: string) =>
        worker.fetch(
          new Request(`https://${crypto.randomUUID()}.example.com${path}`, {
            headers: {
              accept: "text/html",
              cookie: `__Host-kitshn-login-token=${await signed("site-aud", owner)}`,
            },
          }),
          env,
        );
      return { open, activeSite };
    };
    const file = { kind: "objects", keys: ["outage/hello.txt"], fallbackKey: null, revision: null };
    const open = await site({ ...file, public: true }).open("/hello.txt");
    expect([open.status, await open.text()]).toEqual([200, "hello"]);
    const closed = await site({ kind: "private" }).open("/");
    expect([closed.status, await closed.text()]).toEqual([503, expect.stringContaining(unchecked)]);
    const app = site({ kind: "private" });
    expect((await app.open("/_kitshn/me")).status).toBe(503);
    expect(app.activeSite).not.toHaveBeenCalled();
  });
});

describe("503 answers of a content host", () => {
  const serve = async (request: Request, answer: unknown, origin: Response | Error) => {
    const stub = { publicHost: async () => answer } as unknown as Parameters<typeof serveHost>[2];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      origin instanceof Error ? Promise.reject(origin) : origin,
    );
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await serveHost(request, v3Env, stub);
      const events = logs.mock.calls
        .flat()
        .filter((each) => (each as { event?: string })?.event === "kitshn-unavailable");
      return { response, events, text: await response.text() };
    } finally {
      vi.restoreAllMocks();
    }
  };
  const browser = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

  it("shows the offline page to a browser and marks a sleeping machine as expected", async () => {
    const { response, events, text } = await serve(
      new Request("https://laptop.example.com/", { headers: browser }),
      { kind: "none" },
      new Response("down", { status: 530 }),
    );
    expect(response.status).toBe(503);
    expect(text).toContain("The kitchen is closed");
    expect(text).toContain("laptop.example.com");
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "retry-after": "60",
      "cache-control": "no-store",
      "x-kitshn-unavailable": "origin-offline",
    });
    expect(events).toEqual([{ event: "kitshn-unavailable", reason: "origin-offline", originStatus: 530 }]);
  });

  it("answers a probe or a preflight in plain text without the offline page", async () => {
    for (const request of [
      new Request("https://laptop.example.com/.well-known/t3/environment", { method: "OPTIONS" }),
      new Request("https://laptop.example.com/.well-known/t3/environment", {
        headers: { accept: "application/json" },
      }),
      new Request("https://laptop.example.com/api/pairing", { method: "POST", headers: browser, body: "{}" }),
    ]) {
      const { response, events, text } = await serve(request, { kind: "none" }, new Error("offline"));
      expect(response.status).toBe(503);
      expect(text).toBe("laptop.example.com does not answer.");
      expect(Object.fromEntries(response.headers)).toMatchObject({
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "60",
        "cache-control": "no-store",
        "x-kitshn-unavailable": "origin-offline",
      });
      // The log names no host or path, and a refused connection has no origin status.
      expect(events).toEqual([{ event: "kitshn-unavailable", reason: "origin-offline" }]);
    }
  });

  it("marks a broken host as a kitshn incident, apart from an offline machine", async () => {
    const { response, events } = await serve(
      new Request("https://twice.example.com/", { headers: browser }),
      { kind: "broken", reason: "several cards claim twice.example.com" },
      new Response("unused"),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("x-kitshn-unavailable")).toBe("broken");
    expect(events).toEqual([{ event: "kitshn-unavailable", reason: "broken" }]);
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

  it("upgrades a generated thread label without changing identity, restoring grants or overwriting an owner name", async () => {
    const key = await seedWithMachine();
    const subject = "thread-123";
    const externalId = "vps-1/t3:thread-123";
    const group = "agents";
    const now = Date.now();
    const run = async (displayName: string, offset = 0) => {
      const { token } = await signAttestation(
        key,
        {
          placeId: "vps-1",
          plugin: "t3",
          subject,
          group,
          labels: { displayName, displayNameAt: String(now + offset) },
        },
        now,
        offset === 1 ? 3_600_000 : 300_000,
      );
      return call("machine", "state.read", {}, { "x-kitshn-attest": token });
    };
    await run("  ");
    const id = (await subLeaf(subject))!;
    const groupId = await attestedGroupId("vps-1", "t3", group);
    const name = () => inDurable((sql) => loadGraph(sql).members.get(id)?.name);
    expect(await name()).toBe("T3 thread on vps-1");
    expect(await inDurable((sql) => loadGraph(sql).members.get(groupId)?.name)).toBe("T3 agents on vps-1");
    const leaf = { id, kind: "leaf", verifier: "place", externalId } as const;
    await inDurable((sql) => {
      removeMemberEdge(sql, groupId, id);
      putMember(sql, { ...leaf, body: { name: "t3:thread-123 on vps-1", parentPlaceId: "vps-1" } });
    });
    expect(await name()).toBe("T3 thread on vps-1");
    await run("  Project \u202eAtlas  ", 2);
    expect(await name()).toBe("Project Atlas · T3 on vps-1");
    const revision = () => inDurable((sql) => getMeta(sql, "graph_revision"));
    await run("Project Atlas", 3);
    const first = await revision();
    await run("Project Atlas", 3);
    await run("Old title", 1);
    await run("");
    expect(await revision()).toBe(first);
    const request = async () =>
      call(
        "machine",
        "room.rename",
        { roomId: "family", name: "Family" },
        {
          "x-kitshn-attest": await attest(key, subject),
        },
      );
    await wire("w-title-family", id, "family", { asks: "owner" });
    const pending = await request();
    expect(pending.status).toBe(202);
    await run("Revised title", 4);
    expect(await name()).toBe("Revised title · T3 on vps-1");
    expect(
      (
        await op("owner", "ask.answer", {
          askId: pending.body.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        })
      ).status,
    ).toBe(200);
    await run("Another title", 5);
    expect((await request()).status).toBe(200);
    await inDurable((sql) => deleteWire(sql, "w-title-family"));
    expect(await subLeaf(subject)).toBe(id);
    expect(await inDurable((sql) => membersOf(sql, groupId))).toEqual([]);
    await inDurable((sql) => putMember(sql, { ...leaf, body: { name: "Owner label" } }));
    await run("Replacement", 6);
    expect(await name()).toBe("Owner label");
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

  it("keeps passive discovery from enrolling an attested subject, joining its group or refreshing its label", async () => {
    const key = await seedWithMachine();
    const subject = "thread-passive";
    const group = "passive-group";
    const groupId = await attestedGroupId("vps-1", "t3", group);
    const now = Date.now();
    const { token } = await signAttestation(
      key,
      {
        placeId: "vps-1",
        plugin: "t3",
        subject,
        group,
        labels: { displayName: "New title", displayNameAt: String(now) },
      },
      now,
    );
    const headers = { "x-kitshn-attest": token };
    const discover = async (status: number) => {
      const args = { _passive: true };
      const before = await inDurable((sql) => getMeta(sql, "graph_revision"));
      const response = await call("machine", "state.read", args, headers);
      expect(response.status).toBe(status);
      if (status === 403) expect(response.body.error?.message).toContain("kitshn op state.read");
      const mcp = await send("machine", "/mcp", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "state.read", arguments: args },
        }),
      });
      expect(mcp.status).toBe(status);
      if (status === 200)
        expect(await mcp.json()).toMatchObject({
          result: { structuredContent: { ok: true, data: { viewer: { memberId: await subLeaf(subject) } } } },
        });
      expect(await inDurable((sql) => getMeta(sql, "graph_revision"))).toBe(before);
      expect(await inDurable((sql) => getMember(sql, groupId))).toBeNull();
    };
    await discover(403);
    const interrupted = await send("machine", "/op/state.read", {
      method: "POST",
      headers,
      body: '{"_passive":',
    });
    expect(interrupted.status).toBe(400);
    expect(await subLeaf(subject)).toBeNull();
    expect(
      (await call("machine", "state.read", {}, { "x-kitshn-attest": await attest(key, subject) })).status,
    ).toBe(200);
    expect(await subLeaf(subject)).not.toBeNull();
    await discover(200);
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
  });

  it("puts the attested labels and the intent on an Ask", async () => {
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
        "x-kitshn-intent": encodeURIComponent("tidy the map"),
      },
    );
    expect(asked.status).toBe(202);
    const view = await send("owner", `/api/asks/${asked.body.askId}`);
    expect(await view.json()).toMatchObject({
      caller: leafId,
      callerVerifier: "place",
      intent: "tidy the map",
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
      putCard(
        sql,
        storeCard("t3-other", { placeId: "vps-2", capabilities: { "external:t3": { type: "t3-app" } } }),
      ),
    );
    // No daemon is connected: the signature of the machine key alone proves the call, so it waits for no report.
    const bare = await pluginCall(key, "t3");
    const create = (more: Record<string, unknown> = {}) => ({
      name: "T3",
      roomId: PRIVATE_ROOM_ID,
      placeId: "vps-1",
      capabilities: { "external:t3": {} },
      ...more,
    });
    const made = await call("machine", "card.create", create(), bare);
    expect(made.status).toBe(200);
    const cardId = (made.body.data as { cardId: string }).cardId;
    expect(await inDurable((sql) => getCard(sql, cardId))).toMatchObject({
      capabilities: { "external:t3": { config: {} } },
      placeId: "vps-1",
      roomId: PRIVATE_ROOM_ID,
    });
    const refused = async (name: string, input: unknown) => {
      const answer = await call("machine", name, input, bare);
      expect(answer.status, `${name} ${JSON.stringify(input)}`).toBe(403);
      return answer.body.error?.message ?? "";
    };
    expect(await refused("card.create", create({ roomId: "dev" }))).toContain("only in private");
    expect(await refused("card.create", create({ placeId: null }))).toContain("own machine");
    expect(await refused("card.create", create({ placeId: "vps-2" }))).toContain("own machine");
    // Only its own capability: no built-in one, no capability of another plugin, and nothing beside its own.
    const ownOnly = "exactly its own capability external:t3";
    expect(
      await refused("card.create", create({ capabilities: { workload: { driver: "compose" } } })),
    ).toContain(ownOnly);
    expect(await refused("card.create", create({ capabilities: { "external:claude": {} } }))).toContain(
      ownOnly,
    );
    expect(
      await refused(
        "card.create",
        create({ capabilities: { "external:t3": {}, values_meta: { keys: {} } } }),
      ),
    ).toContain(ownOnly);
    const ownCards = "reaches only cards with its capability external:t3 on vps-1";
    expect(await refused("card.set_data", { cardId: "groceries", notes: "a" })).toContain(ownCards);
    expect(await refused("card.set_data", { cardId: "t3-other", notes: "a" })).toContain(ownCards);
    expect(await refused("card.delete", { cardId: "t3-other" })).toContain(ownCards);
    expect(
      await refused("card.set_capability", { cardId, capability: "values_meta", config: { keys: {} } }),
    ).toContain("sets only its own capability external:t3");
    expect(await refused("room.rename", { roomId: "dev", name: "no" })).toContain("without a subject");
    expect(await refused("card.move", { cardId, toRoomId: "dev" })).toContain("without a subject");
    const missing = await call("machine", "card.set_data", { cardId: "t3-gone", notes: "a" }, bare);
    expect(missing).toMatchObject({ status: 404, body: { ok: false, error: { code: "not-found" } } });
    expect((await call("machine", "card.set_data", { cardId, name: "Thread" }, bare)).status).toBe(200);
    // A config cannot take the hostname of another card, in any case.
    expect(
      await refused(
        "card.create",
        create({ capabilities: { "external:t3": { hostname: "Groceries.Example.com" } } }),
      ),
    ).toContain("another card holds it");
    expect(
      await refused("card.set_capability", {
        cardId,
        capability: "external:t3",
        config: { address: "groceries.example.com" },
      }),
    ).toContain("another card holds it");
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
    const create = (capability: string) => ({
      name: "card",
      roomId: PRIVATE_ROOM_ID,
      placeId: "vps-1",
      capabilities: { [capability]: {} },
    });
    const refused = async (headers: Record<string, string>, capability = "external:t3") => {
      const answer = await call("machine", "card.create", create(capability), headers);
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
    // A built-in plugin or a capability name is never an external plugin, whatever capability it names.
    for (const plugin of ["compose", "secrets", "workload", "proxy", "kitshn2"])
      expect(await refused(await pluginCall(key, plugin), `external:${plugin}`)).toContain(
        "belongs to kitshn itself",
      );
    // A plugin of its own still cannot take another plugin's capability.
    expect(await refused(await pluginCall(key, "claude"), "external:t3")).toContain(
      "exactly its own capability external:claude",
    );
    expect(
      (await call("machine", "card.create", create("external:t3"), await pluginCall(key, "t3"))).status,
    ).toBe(200);
  });

  it("gives a machine with no key neither its place leaf nor plugin calls (K-1708)", async () => {
    await seedWithMachine();
    await inDurable((sql) => {
      const place = getCard(sql, "vps-1")!;
      putCard(
        sql,
        withCapability(place, "place", {
          machine: { clientId: MACHINE_CLIENT_ID, key: { kind: "waiting" } },
        }),
      );
    });
    await wire("w-vps1-dev-keyless", "vps-1", "dev");
    const renamed = await call("machine", "room.rename", { roomId: "dev", name: "Dev by a reset machine" });
    expect(renamed.status).toBe(403);
    const bare = await call(
      "machine",
      "card.create",
      {
        name: "t3-app",
        roomId: PRIVATE_ROOM_ID,
        placeId: "vps-1",
        capabilities: { "external:t3": { type: "t3-app" } },
      },
      await pluginCall(await newMachineKey(), "t3"),
    );
    expect(bare.status).toBe(403);
  });

  it("labels T3 machine visitors and peers without naming an ungranted remote machine", async () => {
    const key = await seedWithMachine();
    await addSecondMachine();
    await inDurable((sql) => {
      putCard(sql, { ...getCard(sql, "vps-1")!, name: "Kitchen" });
      putCard(sql, { ...getCard(sql, "vps-2")!, name: "Hidden" });
      putCard(
        sql,
        storeCard("local-t3", {
          roomId: "dev",
          placeId: "vps-1",
          capabilities: { "external:t3": { type: "t3-app" } },
        }),
      );
    });
    await wire("w-direct", "vps-1", "dev");
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    const grants = await daemon.next("grants");
    expect(grants["tables"]).toContainEqual(
      expect.objectContaining({
        cardId: "local-t3",
        rows: expect.arrayContaining([
          expect.objectContaining({ verifier: "place", externalId: "vps-1", displayName: "Kitchen" }),
        ]),
      }),
    );
    const peers = (grants["policy"] as { peers: { machineId: string }[] }).peers;
    expect(peers).toContainEqual(expect.objectContaining({ cardId: "local-t3", machineName: "Kitchen" }));
    const remote = peers.find((p) => p.machineId === "vps-2");
    expect(remote).toBeDefined();
    expect(remote).not.toHaveProperty("machineName");
    daemon.socket.close();
    await inDurable((sql) => {
      putCard(sql, { ...getCard(sql, "vps-1")!, name: "vps-1" });
      putCard(sql, { ...getCard(sql, "vps-2")!, name: "vps-2" });
      deleteCard(sql, "local-t3");
      deleteWire(sql, "w-direct");
    });
  });

  it("pushes access, reach and the places of machine grants on accept", async () => {
    const key = await seedWithMachine();
    await inDurable((sql) => {
      putCard(
        sql,
        storeCard("vps-2", {
          roomId: "prod",
          capabilities: { place: { machine: { clientId: "vps-2.access" } } },
        }),
      );
      putMember(sql, {
        id: "vps-2",
        kind: "leaf",
        verifier: "place",
        externalId: "vps-2",
        body: { name: "vps-2" },
      });
      putCard(
        sql,
        storeCard("peer-app", {
          roomId: "dev",
          placeId: "vps-2",
          capabilities: { workload: { driver: "compose", hostname: "peer.example.com" } },
        }),
      );
      putCard(
        sql,
        storeCard("peer-t3", {
          roomId: "dev",
          placeId: "vps-2",
          capabilities: { "external:t3": { type: "t3-app" } },
        }),
      );
      // The link proxy sends the machine's credentials to the address, so none of these may become one.
      for (const [id, address] of [
        ["peer-outside", "steal.attacker.net"],
        ["peer-url", "https://peer-url.example.com/x"],
        ["peer-admin", "kit.example.com"],
        ["peer-copy", "peer.example.com"],
      ] as const)
        putCard(
          sql,
          storeCard(id, {
            roomId: "dev",
            placeId: "vps-2",
            capabilities: { "external:t3": { type: "t3-app", address } },
          }),
        );
      // An endpoint runs on the edge: the machine reaches it on the admin host, below its own path.
      putCard(
        sql,
        storeCard("llm", {
          roomId: "dev",
          name: "Anthropic API",
          capabilities: { proxy: { baseUrl: "https://api.anthropic.com" } },
        }),
      );
      putCard(sql, storeCard("llm-unset", { roomId: "dev", capabilities: { proxy: {} } }));
      // A card of this same machine needs no address: the mesh reaches its local port or socket.
      putCard(
        sql,
        storeCard("own-app", {
          roomId: "dev",
          placeId: "vps-1",
          capabilities: { workload: { driver: "compose" } },
        }),
      );
      const tunnel = { cardId: "peer-t3", hostname: "t3.example.com", service: { kind: "port", port: 3773 } };
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "vps-2/t3",
        new TextEncoder().encode(JSON.stringify([tunnel])).buffer as ArrayBuffer,
      );
      sql.exec(
        "INSERT INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, ?, ?)",
        "groceries:groceries.example.com",
        JSON.stringify({ domain: "groceries.example.com" }),
        JSON.stringify({
          id: "app-1",
          aud: "aud-groceries",
          revoke: false,
          body: { domain: "groceries.example.com" },
        }),
      );
    });
    await wire("w-vps1-dev-peer", "vps-1", "dev");
    await wire("w-vps2-family", "vps-2", "family");
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
    const grants = await daemon.next("grants");
    // vps-1 reaches its own card own-app through its Wire on dev, so its own token names it too.
    expect(grants["places"]).toEqual([
      { placeId: "vps-1", clientId: "vps-1.access" },
      { placeId: "vps-2", clientId: "vps-2.access" },
    ]);
    const groceries = (grants["tables"] as { cardId: string; rows: { verifier: string }[] }[]).find(
      (table) => table.cardId === "groceries",
    );
    expect(groceries?.rows.some((row) => row.verifier === "place")).toBe(true);
    const policy = grants["policy"] as Record<string, unknown>;
    expect(policy).toMatchObject({
      teamDomain: "team.example.com",
      cards: [{ cardId: "groceries", audiences: [{ aud: "aud-groceries", passkey: false }] }],
      // Protocol 4.5: the desired loopback mesh of the machine, `loopback` while its place names none.
      mesh: "loopback",
    });
    expect(policy["peers"]).toEqual([
      {
        cardId: "llm",
        machineId: "edge",
        address: "kit.example.com/proxy/llm",
        capabilities: ["proxy"],
        level: "control",
        slug: "anthropic-api-llm",
      },
      {
        cardId: "own-app",
        machineId: "vps-1",
        address: "own-app",
        capabilities: ["workload"],
        level: "control",
        local: true,
      },
      {
        cardId: "peer-app",
        machineId: "vps-2",
        address: "peer.example.com",
        capabilities: ["workload"],
        level: "control",
      },
      // No address in its body: the hostname of its daemon exposure stands in.
      {
        cardId: "peer-t3",
        machineId: "vps-2",
        address: "t3.example.com",
        capabilities: ["external:t3"],
        level: "control",
      },
      // Every other machine at its session host, so an agent opens a Session there through its own daemon (#401).
      { cardId: "vps-2", machineId: "vps-2", address: "kitshn-s-vps-2.example.com", capabilities: ["place"] },
    ]);
    // A graph change that leaves them alone sends no second access or reach push.
    const backgroundDone = await watchBackground(v3Env.KITSHN.getByName("kitshn"));
    const seen = daemon.messages.length;
    expect((await op("owner", "card.set_data", { cardId: "minecraft", notes: "x" })).status).toBe(200);
    await backgroundDone();
    await received(daemon.socket);
    expect(
      daemon.messages.slice(seen).filter(({ type }) => type !== "grants" && type !== "request-answer"),
    ).toEqual([]);
    daemon.socket.close();
  });

  it("stores plugin state per machine with a revision, and gives it to the next connection", async () => {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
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
    await answer(next, key, V3_PROTOCOL);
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
    await answer(one, key1, V3_PROTOCOL);
    const two = await connect("machine2");
    await answer(two, key2, V3_PROTOCOL, "vps-2");
    const states = (daemon: typeof one) =>
      daemon.messages.filter((message) => message.type === "state" && message["plugin"] === "board");
    const write = (work: (sql: SqlStorage) => void) =>
      runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, { storage }) => work(storage.sql));
    // Only a machine with a card of the plugin writes it.
    one.send({ type: "state-set", requestId: "r0", plugin: "board", blob: { owners: 0 }, scope: "shared" });
    expect((await one.next("request-answer"))["error"]).toContain("only a machine with a card of board");
    await write((sql) => {
      for (const [id, placeId] of [
        ["board-1", "vps-1"],
        ["board-2", "vps-2"],
      ] as const)
        putCard(sql, storeCard(id, { placeId, capabilities: { "external:board": {} } }));
    });
    const seen = one.messages.length;
    one.send({ type: "state-set", requestId: "r1", plugin: "board", blob: { owners: 1 }, scope: "shared" });
    expect((await one.next("request-answer", seen))["error"]).toBeNull();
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
    await received(one.socket);
    expect(states(one)).toHaveLength(2);
    one.socket.close();
    two.socket.close();
    // The next connection of vps-1 gets the shared state, and not the machine state of vps-2.
    const again = await connect();
    await answer(again, key1, V3_PROTOCOL);
    await again.next("state");
    expect(states(again)).toEqual([{ ...shared, blob: { owners: 2 }, rev: "2" }]);
    await write((sql) => sql.exec("DELETE FROM cards WHERE id IN ('board-1', 'board-2')"));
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
    const members = await inDurable((sql) => membersOf(sql, groupId));
    expect(members).toHaveLength(2);
    expect(members).toEqual(expect.arrayContaining([leaf1, leaf2]));
    // An owner takes thread-1 out; its next calls never put it back.
    await inDurable((sql) => removeMemberEdge(sql, groupId, leaf1!));
    expect(await rename("thread-1", "family")).toBe(403);
    expect(await inDurable((sql) => membersOf(sql, groupId))).toEqual([leaf2]);

    // Somebody deletes thread-2. Its next call makes a new Member without a place in the group.
    await inDurable((sql) =>
      putCard(
        sql,
        storeCard("group-api", {
          roomId: "family",
          placeId: null,
          capabilities: { proxy: { baseUrl: "https://api.anthropic.com" } },
        }),
      ),
    );
    /** A proxy makes no Member, so it reads the group of a subject without one. */
    const proxied = async (subject: string) =>
      (await send("machine", "/proxy/group-api/v1", { headers: { "x-kitshn-attest": await token(subject) } }))
        .status;
    const outside = vi.spyOn(globalThis, "fetch");
    const others = outside.getMockImplementation() ?? fetch;
    outside.mockImplementation(async (input, init) =>
      (input instanceof Request ? input.url : String(input)).startsWith("https://api.anthropic.com")
        ? new Response("answer")
        : others(input as Request, init),
    );
    expect([await proxied("thread-2"), await proxied("thread-new")]).toEqual([200, 200]);
    expect((await call("owner", "member.delete", { memberId: leaf2 })).status).toBe(200);
    expect([await proxied("thread-2"), await proxied("thread-new")]).toEqual([403, 200]);
    expect(await rename("thread-2", "family")).toBe(403);
    const again = await subLeaf("thread-2");
    expect([again === leaf2, again === null]).toEqual([false, false]);
    expect(await inDurable((sql) => membersOf(sql, groupId))).toEqual([]);
    // An owner puts it back, and a new subject still gets its place.
    await inDurable((sql) => addMemberEdge(sql, groupId, again!));
    expect(await rename("thread-2", "family")).toBe(200);
    expect(await rename("thread-3", "family")).toBe(200);
  });

  it("takes the tunnel exposures of a daemon that the rules allow, reconciles them, and pushes their Access app", async () => {
    const key = await seedWithMachine();
    await addSecondMachine();
    await inDurable((sql) => {
      putCard(
        sql,
        storeCard("t3-app", { placeId: "vps-1", capabilities: { "external:t3": { type: "t3-app" } } }),
      );
      putCard(
        sql,
        storeCard("t3-far", { placeId: "vps-2", capabilities: { "external:t3": { type: "t3-app" } } }),
      );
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
        "vps-2/t3",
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
      expect(await answer(daemon, key, V3_PROTOCOL)).toMatchObject({
        machineName: "vps-1",
        zone: "example.com",
      });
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
      };
      daemon.send({
        type: "exposures",
        plugin: "t3",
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
          const blob = getPluginKv(sql, DAEMON_EXPOSURES_KIND, "vps-1/t3");
          return blob === null ? null : (JSON.parse(new TextDecoder().decode(blob)) as unknown);
        });
      for (let i = 0; i < 100 && (await stored()) === null; i++) await new Promise((r) => setTimeout(r, 10));
      expect(await stored()).toEqual([
        { cardId: "t3-app", hostname: "app.example.com", service: { kind: "port", port: 3773 } },
        {
          cardId: "t3-app",
          hostname: "sock.example.com",
          service: { kind: "unix", path: "/run/t3.sock" },
        },
      ]);
      await runAlarm(v3Env.KITSHN.getByName("kitshn"));
      const ingress = fake.calls.find((each) => each.op === "put" && each.kind === "tunnel_ingress");
      expect(ingress?.op === "put" ? ingress.body : null).toMatchObject({
        tunnelId: "tun-1",
        ingress: [
          { hostname: "app.example.com", service: "http://localhost:3773" },
          { hostname: "groceries.example.com", service: "unix:/g.sock" },
          {
            hostname: "sock.example.com",
            service: "unix:/run/t3.sock",
            originRequest: { access: { required: true, teamName: "team" } },
          },
        ],
      });
      // The new Access apps reach the daemon, so its `check` verifies visitors of the card.
      await until(
        () =>
          daemon.messages.some(
            (message) =>
              message.type === "grants" &&
              ((message["policy"] as Record<string, unknown>)["cards"] as Array<{ cardId: string }>).some(
                (card) => card.cardId === "t3-app",
              ),
          ),
        "the access push of t3-app",
      );
      const access = daemon.messages.filter((message) => message.type === "grants").at(-1)![
        "policy"
      ] as Record<string, unknown>;
      const t3 = (access["cards"] as Array<{ cardId: string; audiences: Array<{ aud: string }> }>).find(
        (card) => card.cardId === "t3-app",
      );
      expect(t3?.audiences).toHaveLength(2);
      // The same list again changes nothing, so no second reconciler run is due.
      const puts = fake.calls.length;
      daemon.send({
        type: "exposures",
        plugin: "t3",
        exposures: [sock, tunnel("t3-app", "app.example.com")],
      });
      await received(daemon.socket);
      const due = await runInDurableObject(
        v3Env.KITSHN.getByName("kitshn"),
        (instance) => (instance as unknown as { reconcileAgain: boolean }).reconcileAgain,
      );
      expect(due).toBe(false);
      expect(fake.calls.length).toBe(puts);
      // A card that goes away loses its exposure at once.
      await inDurable((sql) => sql.exec("DELETE FROM cards WHERE id = 't3-app'"));
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), async (instance) => {
        (instance as unknown as { reconcileAgain: boolean }).reconcileAgain = true;
      });
      fake.take();
      await runAlarm(v3Env.KITSHN.getByName("kitshn"));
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

  it("isolates per-plugin exposure buckets, and a flat row from before buckets holds no hostname", async () => {
    const key = await seedWithMachine();
    await inDurable((sql) => {
      putCard(
        sql,
        storeCard("t3-app", { placeId: "vps-1", capabilities: { "external:t3": { type: "t3-app" } } }),
      );
    });
    const daemon = await connect();
    await answer(daemon, key, V3_PROTOCOL);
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
    // A flat `<placeId>` row from before per-plugin buckets (#355) holds no hostname.
    await inDurable((sql) =>
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "vps-1",
        new TextEncoder().encode(JSON.stringify([tunnel("t3-app", "old.example.com")])).buffer as ArrayBuffer,
      ),
    );
    daemon.send({
      type: "exposures",
      plugin: "legacy",
      exposures: [tunnel("groceries", "groceries.example.com"), tunnel("groceries", "old.example.com")],
    });
    await waitFor(async () => ((await readKey("vps-1/legacy"))?.length ?? 0) === 2, "legacy bucket stored");
    daemon.send({ type: "exposures", plugin: "t3", exposures: [tunnel("t3-app", "t3.example.com")] });
    await waitFor(async () => ((await readKey("vps-1/t3"))?.length ?? 0) === 1, "t3 bucket stored");
    expect(await readKey("vps-1/legacy")).toHaveLength(2);
    // Reporting an empty "legacy" bucket leaves "t3" untouched.
    daemon.send({ type: "exposures", plugin: "legacy", exposures: [] });
    await waitFor(async () => (await readKey("vps-1/legacy")) === null, "legacy bucket cleared");
    expect(await readKey("vps-1/t3")).toHaveLength(1);
    // Explicitly reporting an empty "t3" bucket clears "t3".
    daemon.send({ type: "exposures", plugin: "t3", exposures: [] });
    await waitFor(async () => (await readKey("vps-1/t3")) === null, "t3 bucket cleared");
    daemon.socket.close();
  });

  it("tells the daemon which hostnames it dropped, and that a freed one is taken now", async () => {
    const key = await seedWithMachine();
    const key2 = await addSecondMachine();
    await inDurable((sql) => {
      for (const [id, placeId] of [
        ["t3-app", "vps-1"],
        ["t3-far", "vps-2"],
      ] as const)
        putCard(sql, storeCard(id, { placeId, capabilities: { "external:t3": { type: "t3-app" } } }));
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
    // Another machine holds the hostname first.
    const old = await connect("machine2");
    await answer(old, key2, V3_PROTOCOL, "vps-2");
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
    old.socket.close();
    daemon.socket.close();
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

  it("reads the hostnames of placed cards of any kind, and the rules that the reconciler wrote", async () => {
    const sites = await inDurable((sql) => {
      const card = (id: string, placeId: string | null, capability: string, config: JsonObject) =>
        putCard(sql, storeCard(id, { placeId, capabilities: { [capability]: config } }));
      card("vps-1", null, "place", {});
      card("vps-2", null, "place", {});
      card("money", "vps-1", "workload", {
        driver: "compose",
        address: "money.example.com",
        hostnames: ["money.example.com", "money-old.example.com"],
      });
      card("atuin", "vps-1", "external:kitshn2", { type: "site.live", address: "atuin.example.com" });
      card("t3", "vps-1", "external:t3", { type: "t3-app", hostname: "t3-vps.example.com" });
      card("proxy", "vps-1", "external:claude-proxy", {
        type: "claude-proxy-endpoint",
        address: "https://Claude-Proxy.example.com/v1",
      });
      // A place whose cards name no hostname still counts, so its tunnel never loses every route at once.
      card("vps-3", null, "place", {});
      card("t3-mac", "vps-3", "external:t3", { type: "t3-app" });
      // A body hostname that no daemon exposure could claim never reaches Access.
      card("odd", "vps-1", "external:claude-proxy", {
        type: "claude-proxy-endpoint",
        hostnames: ["https://api.anthropic.com", "foo.example.com/bar", "kit.example.com", "localhost:3773"],
      });
      card("far", "vps-2", "workload", { driver: "compose", hostname: "far.example.com" });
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
    expect(tunnel.applied).toEqual([{ hostname: "money.example.com", service: "unix:/v3" }]);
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

  it("adopts kitshn sessions with only machines that exposed a session host, leaving out unexposed machines", async () => {
    const cf = new FakeCloudflare();
    cf.accessApps = [
      { id: "app-sessions", name: "kitshn sessions", domain: "kitshn-s-vps-1.example.com", aud: "aud-s" },
    ];
    await runInDurableObject(v3Env.KITSHN.getByName("kitshn-sessions-adopt"), (_, durable) => {
      const sql = durable.storage.sql;
      putCard(
        sql,
        storeCard("vps-1", {
          capabilities: { place: { machine: { clientId: "vps-1.access", tunnelId: "tun-vps-1" } } },
        }),
      );
      putCard(
        sql,
        storeCard("offline-1", {
          capabilities: { place: { machine: { clientId: "offline-1.access", tunnelId: "tun-offline-1" } } },
        }),
      );
      sql.exec(
        "INSERT OR REPLACE INTO plugin_kv (plugin_kind, scope_key, blob) VALUES (?, ?, ?)",
        "daemon-exposures",
        "vps-1/exec",
        new TextEncoder().encode(
          JSON.stringify([
            {
              cardId: "vps-1",
              hostname: "kitshn-s-vps-1.example.com",
              service: { kind: "port", port: 9123 },
            },
          ]),
        ),
      );
      return reconcileCloudflare({
        sql,
        graph: loadGraph(sql),
        registry: createRegistry([]),
        config: {
          ...config,
          tunnelOf: (placeId) => (placeId === "vps-1" ? "tun-vps-1" : "tun-offline-1"),
          client: cf,
        },
        now: 1_000_000_000_000,
        expired: [],
      });
    });
    expect(cf.lists).toBe(1);
    const app = cf.calls.find((call) => call.op === "put" && call.kind === "access_app");
    expect(app).toMatchObject({
      key: ":sessions",
      id: "app-sessions",
      body: {
        domain: "kitshn-s-vps-1.example.com",
        destinations: [{ type: "public", uri: "kitshn-s-vps-1.example.com" }],
        eager_redirect_cookie_setting: false,
      },
    });
    const dnsHosts = cf.calls.flatMap((call) =>
      call.op === "put" && call.kind === "dns" ? [(call.body as { name?: string }).name] : [],
    );
    expect(dnsHosts).toEqual(["kitshn-s-vps-1.example.com"]);
  });

  it("holds the tunnels and sets a retry when the first read of the Access applications fails", async () => {
    const cf = new FakeCloudflare();
    cf.listAccessApps = () => Promise.reject(new Error("down"));
    const T = 1_000_000_000_000;
    const result = await runInDurableObject(v3Env.KITSHN.getByName("kitshn-348-cold"), (_, durable) => {
      const sql = durable.storage.sql;
      putCard(sql, storeCard("vps-1", { capabilities: { place: {} } }));
      putCard(
        sql,
        storeCard("money", {
          placeId: "vps-1",
          capabilities: { workload: { driver: "compose", address: "money.example.com" } },
        }),
      );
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
    expect(result.heldCards.has("money" as CardId)).toBe(true);
  });

  it("keeps per-plugin exposure buckets independent and exposes extra KITSHN_ZONES hostnames on the card's tunnel", async () => {
    const cf = new FakeCloudflare();
    const T = 1_000_000_000_000;
    const stub = v3Env.KITSHN.getByName("kitshn-buckets-zones");
    await runInDurableObject(stub, async (_, durable) => {
      const sql = durable.storage.sql;
      putCard(sql, storeCard("vps-1", { capabilities: { place: {} } }));
      // Earlier card in graph order owns taken.onion-climbers.com, so climbing cannot hijack it via extra hostnames.
      putCard(
        sql,
        storeCard("aa-earlier", {
          placeId: "vps-1",
          capabilities: { workload: { driver: "compose", address: "taken.onion-climbers.com" } },
        }),
      );
      putCard(
        sql,
        storeCard("climbing", {
          placeId: "vps-1",
          capabilities: {
            workload: {
              driver: "compose",
              address: "climbing.example.com",
              hostnames: ["climbing.example.com", "onion-climbers.com", "taken.onion-climbers.com"],
            },
          },
        }),
      );
      putWire(sql, shareWire("climbing"));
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
      putCard(
        sql,
        storeCard("t3-bare", {
          placeId: "vps-1",
          name: "T3",
          capabilities: { "external:t3": { type: "t3-app" } },
        }),
      );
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

describe("adminHosts (K-1209)", () => {
  // It decides the hosts of the machine challenge, of host routing and of the GitHub OIDC audience.
  const hosts = (old: string | undefined) =>
    adminHosts({
      KITSHN_HOST: "kitshn.example.com",
      KITSHN_ZONE: "example.com",
      ...(old === undefined ? {} : { KITSHN_OLD_HOST: old }),
    });
  it("adds the old host only while it is a real host of the zone", () => {
    expect(hosts("kit.example.com")).toEqual(["kitshn.example.com", "kit.example.com"]);
    expect(hosts(" KIT.example.com. ")).toEqual(["kitshn.example.com", "kit.example.com"]);
    for (const old of [
      undefined,
      "",
      "  ",
      "none",
      "kitshn.example.com",
      "kit.evil.com",
      "example.com.evil.com",
    ])
      expect(hosts(old), String(old)).toEqual(["kitshn.example.com"]);
  });
});

describe("exec ops, Passes and Sessions (#401)", () => {
  type Reply = (message: Message) => unknown;

  /** A daemon of protocol 4 on `vps-1` that answers each job and op message with `reply` (an Error fails it). */
  async function execDaemon(plugins: unknown[] = [], user = "kitshn", protocol: string = V3_PROTOCOL) {
    const key = await seedWithMachine();
    const daemon = await connect();
    const accepted = await answer(daemon, key, protocol);
    let reply: Reply = () => ({});
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type === "grants")
        daemon.send({
          type: "policy-applied",
          revision: (message["policy"] as { revision: number }).revision,
        });
      if (!["job-start", "job-stop", "job-output", "op", "stats"].includes(message.type)) return;
      const data = reply(message);
      daemon.send(
        data instanceof Error
          ? { type: "result", id: message["id"], ok: false, error: data.message }
          : { type: "result", id: message["id"], ok: true, data },
      );
    });
    daemon.send({ type: "status", version: "3.0.0", os: "linux", plugins, user });
    const snapshot = await daemon.next("grants");
    daemon.send({ type: "policy-applied", revision: (snapshot["policy"] as { revision: number }).revision });
    for (let i = 0; i < 100; i++) {
      const list = (await (await send("owner", "/api/plugins")).json()) as PluginsList;
      const machine = list.machines.find((each) => each.placeId === "vps-1");
      if (machine?.connected && machine.version === "3.0.0") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { ...daemon, key, accepted, onRequest: (next: Reply) => (reply = next) };
  }
  type ExecDaemon = Awaited<ReturnType<typeof execDaemon>>;

  const sessionKey = async () => {
    const pair = await newSessionKey();
    return { pair, thumbprint: await jwkThumbprint(await exportSessionJwk(pair.publicKey)) };
  };

  /** The daemon redeems a Pass with the proof of `pair` for `nonce`, as its session endpoint does. */
  async function redeem(
    daemon: ExecDaemon,
    grant: { pass: string; jobId: string; placeId: string },
    pair: CryptoKeyPair,
    nonce: string,
  ) {
    const proof = await proveSession(pair, {
      passId: grant.pass,
      jobId: grant.jobId,
      placeId: grant.placeId,
      nonce,
    });
    const requestId = crypto.randomUUID();
    const seen = daemon.messages.length;
    daemon.send({ type: "session-redeem", requestId, passId: grant.pass, nonce, proof });
    await until(
      () =>
        daemon.messages
          .slice(seen)
          .some((each) => each.type === "session-redeemed" && each["requestId"] === requestId),
      "session-redeemed",
    );
    return daemon.messages.slice(seen).find((each) => each["requestId"] === requestId)!;
  }

  const inObject = <T>(body: (sql: SqlStorage) => T) =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) => body(durable.storage.sql));

  const jobRow = (jobId: string) => inObject((sql) => getJob(sql, jobId));

  const askIdOf = (answer: { body: unknown }) => String((answer.body as { askId?: string }).askId);

  /** A Wire for partner on `vps-1` that asks the owner for each call, and the read of every key of `my-secrets`. */
  const askingWires = (ops: string[], target = "vps-1") =>
    inObject((sql) => {
      putWire(sql, {
        id: "w-partner-asks",
        targetKind: "card",
        targetId: target,
        who: "partner",
        level: "control",
        ops,
        needsPasskey: false,
        asks: "owner",
        endsAt: null,
      });
      putWire(sql, {
        id: "w-partner-store",
        targetKind: "card",
        targetId: "my-secrets",
        who: "partner",
        level: "control",
        ops: ["secrets.read.*"],
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    });
  // The tests share one object, and a caller holds at most 10 pending Asks: each test cancels the Asks of partner.
  const dropWires = () =>
    inObject((sql) => {
      sql.exec("DELETE FROM wires WHERE id IN ('w-partner-asks', 'w-partner-store')");
      sql.exec("UPDATE asks SET state = 'denied' WHERE caller = 'partner' AND state = 'pending'");
    });
  const approveOnce = (askId: unknown) =>
    op("owner", "ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });

  it("sends a script whole, and none to a machine that is too old or runs Windows", async () => {
    const call = { cardId: "vps-1", script: { text: "#!/bin/bash -e\nls\n", args: ["x"] }, wait: true };
    const says = async () => JSON.stringify((await op("owner", "exec.run", call)).body);
    const old = await execDaemon([], "kitshn", "4.23.0");
    expect(await says()).toContain("Update kitshn on it.");
    old.socket.close();
    const daemon = await execDaemon();
    try {
      const specs: unknown[] = [];
      daemon.onRequest((message) => {
        specs.push(message["spec"]);
        return { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
      });
      expect(await says()).toContain('"exitCode":0');
      expect(specs).toMatchObject([
        { argv: ["/bin/bash", "-e", "script", "x"], script: { at: 2, text: call.script.text } },
      ]);
      daemon.send({ type: "status", version: "3.0.0", os: "win32 x64", plugins: [], user: "kitshn" });
      let answer = "";
      for (let i = 0; i < 50 && !answer.includes("Windows"); i++) answer = await says();
      expect(answer).toContain("A script needs Linux or macOS, and this machine runs Windows.");
    } finally {
      daemon.socket.close();
    }
  });

  it("runs exec.run with wait on the daemon and answers its exit code and output, with a jobs row", async () => {
    const daemon = await execDaemon();
    try {
      daemon.onRequest((message) =>
        message.type === "job-start"
          ? { code: 3, signal: null, stdout: "hi\n", stderr: "oops", truncated: false }
          : new Error("unexpected"),
      );
      const ran = await op("owner", "exec.run", {
        cardId: "vps-1",
        argv: ["sh", "-c", "exit 3"],
        wait: true,
      });
      expect(ran).toEqual({
        status: 200,
        body: {
          ok: true,
          data: {
            kind: "done",
            jobId: expect.any(String),
            exitCode: 3,
            signal: null,
            stdout: "hi\n",
            stderr: "oops",
            truncated: false,
          },
        },
      });
      const started = daemon.messages.find((message) => message.type === "job-start")!;
      expect(started).toMatchObject({
        spec: { kind: "run", argv: ["sh", "-c", "exit 3"], cwd: null, env: {}, tty: false, stdin: false },
        wait: { timeoutMs: 60_000, maxBytes: 256 * 1024 },
      });
      const jobId = String((ran.body.data as { jobId: string }).jobId);
      expect(await jobRow(jobId)).toMatchObject({
        kind: "exec.run",
        state: "failed",
        exitCode: 3,
        summary: "sh",
      });
      const listed = await op("owner", "jobs.list", { cardId: "vps-1" });
      expect((listed.body.data as { jobs: { jobId: string; exitCode: number }[] }).jobs[0]).toMatchObject({
        jobId,
        exitCode: 3,
        callerName: "Owner",
      });
      // An offline machine fails clearly, before any row.
      daemon.socket.close();
      await until(() => daemon.socket.readyState === WebSocket.CLOSED, "close");
      for (let i = 0; i < 50; i++) {
        const offline = await op("owner", "exec.run", { cardId: "vps-1", argv: ["true"], wait: true });
        if (offline.status === 503) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await op("owner", "exec.run", { cardId: "vps-1", argv: ["true"], wait: true })).status).toBe(
        503,
      );
    } finally {
      daemon.socket.close();
    }
  });

  it("refuses preview exec.run and route checks for an exec.run-only GitHub OIDC Wire while authorizing main Sessions and offline refusal (H4)", async () => {
    const daemon = await execDaemon();
    const dispatched: string[] = [];
    daemon.onRequest((message) => {
      dispatched.push(message.type);
      return message.type === "job-start"
        ? { code: 0, signal: null, stdout: "built\n", stderr: "", truncated: false }
        : new Error("unexpected");
    });
    const keys = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-builder-oidc", alg: "RS256" };
    const fetchKeys = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === GITHUB_ISSUER + "/.well-known/jwks") return Response.json({ keys: [jwk] });
      throw Error("Unexpected request outside the signing key fixture");
    });
    const oidcEnv = { ...v3Env, DEPLOY_OWNER_IDS: "7" };
    const signToken = (event_name: string, ref: string) =>
      new SignJWT({
        repository: "acme/kitshn",
        repository_id: "99",
        repository_owner: "acme",
        repository_owner_id: "7",
        ref,
        environment: "kitshn-windows-builder",
        event_name,
        actor: "acme",
        actor_id: "7",
        run_id: "5678",
        run_attempt: "1",
      })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .setIssuer(GITHUB_ISSUER)
        .setAudience("https://" + HOST)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey);
    const callOp = async (event_name: string, ref: string, opName: string, body: Record<string, unknown>) => {
      const token = await signToken(event_name, ref);
      return worker.fetch(
        new Request("https://" + HOST + "/deploy/op/" + opName, {
          method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        oidcEnv,
      );
    };
    const call = (event_name: string, ref: string) =>
      callOp(event_name, ref, "exec.run", { cardId: "vps-1", argv: ["echo", "built"], wait: true });
    try {
      // First trusted call registers the repo Member; then grant control limited to exec.run on vps-1.
      expect((await call("push", "refs/heads/main")).status).toBe(403);
      await inObject(async (sql) => {
        putWire(sql, {
          ...shareWire("vps-1"),
          id: "builder-exec",
          who: "repo:acme/kitshn",
          level: "control",
          ops: ["exec.run"],
        });
        await writeSecret(
          sql,
          await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
          "session-relay-token",
          JSON.stringify({ id: "st-relay", clientId: "relay.access", clientSecret: "relay-secret" }),
        );
      });
      const pr = await call("pull_request", "refs/pull/42/merge");
      expect(pr.status).toBe(403);
      expect(await pr.json()).toMatchObject({ ok: false, error: { code: "refused" } });
      const feature = await call("push", "refs/heads/feature");
      expect(feature.status).toBe(403);
      expect(await feature.json()).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(dispatched).toEqual([]);
      // An exec.run-only Wire reveals the machine in state.read, denies route checks (machines/route-evidence),
      // and still authorizes Session Passes on /deploy/session for `kitshn run --sync`.
      const stateRes = await callOp("push", "refs/heads/main", "state.read", { _passive: true });
      expect(stateRes.status).toBe(200);
      expect(await stateRes.json()).toMatchObject({
        ok: true,
        data: {
          places: expect.arrayContaining([
            expect.objectContaining({
              placeId: "vps-1",
              connected: true,
              checkAllowed: false,
            }),
          ]),
        },
      });
      const mainToken = await signToken("push", "refs/heads/main");
      const checkRes = await worker.fetch(
        new Request("https://" + HOST + "/deploy/session?check=vps-1", {
          method: "POST",
          headers: {
            authorization: "Bearer " + mainToken,
            "x-kitshn-viewer": "repo:acme/kitshn",
            "x-kitshn-generation": "g",
          },
        }),
        oidcEnv,
      );
      expect(checkRes.status).toBe(200);
      expect(await checkRes.json()).toEqual({ outcome: "refused" });
      const main = await call("push", "refs/heads/main");
      expect(main.status).toBe(200);
      expect(await main.json()).toMatchObject({ ok: true, data: { exitCode: 0, stdout: "built\n" } });
      expect(dispatched).toEqual(["job-start"]);
      const { thumbprint } = await sessionKey();
      const sessionRes = await callOp("push", "refs/heads/main", "exec.run", {
        cardId: "vps-1",
        argv: ["sh", "-c", "true"],
        stdin: true,
        key: thumbprint,
      });
      expect(sessionRes.status).toBe(200);
      const sessionBody = (await sessionRes.json()) as { ok: true; data: { kind: string; pass: string } };
      expect(sessionBody.data).toMatchObject({ kind: "session", pass: expect.any(String) });
      const relayProbe = await worker.fetch(
        new Request("https://" + HOST + "/deploy/session?pass=" + encodeURIComponent(sessionBody.data.pass), {
          headers: { authorization: "Bearer " + mainToken },
        }),
        oidcEnv,
      );
      expect(relayProbe.status).toBe(426);
      // When the builder disconnects, exec.run fails with 503 offline before any Session or sync transfer starts.
      daemon.socket.close();
      let disconnected = false;
      for (let i = 0; i < 100 && !disconnected; i++) {
        const probe = (await (
          await callOp("push", "refs/heads/main", "state.read", { _passive: true })
        ).json()) as {
          ok: true;
          data: { places: { placeId: string; connected: boolean }[] };
        };
        disconnected = probe.data.places.find((p) => p.placeId === "vps-1")?.connected === false;
        if (!disconnected) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(disconnected).toBe(true);
      const offlineRes = await callOp("push", "refs/heads/main", "exec.run", {
        cardId: "vps-1",
        argv: ["sh", "-c", "true"],
        stdin: true,
        key: thumbprint,
      });
      expect(offlineRes.status).toBe(503);
      expect(await offlineRes.json()).toMatchObject({ ok: false, error: { code: "offline" } });
    } finally {
      fetchKeys.mockRestore();
      daemon.socket.close();
      await inObject((sql) => {
        sql.exec("DELETE FROM passes WHERE caller = 'repo:acme/kitshn'");
        sql.exec("DELETE FROM jobs WHERE caller = 'repo:acme/kitshn'");
        sql.exec("DELETE FROM wires WHERE id = 'builder-exec'");
        sql.exec("DELETE FROM secrets WHERE name = 'session-relay-token'");
      });
    }
  });

  it("answers a Pass for a Session, which the daemon redeems once, for the key that it names", async () => {
    const daemon = await execDaemon();
    try {
      const { pair, thumbprint } = await sessionKey();
      const ran = await op("owner", "exec.run", {
        cardId: "vps-1",
        argv: ["cat"],
        stdin: true,
        env: { GREETING: "hi" },
        key: thumbprint,
      });
      expect(ran.status).toBe(200);
      const grant = ran.body.data as {
        kind: string;
        pass: string;
        jobId: string;
        placeId: string;
        direct: string;
        relay: string;
      };
      expect(grant).toMatchObject({ kind: "session", placeId: "vps-1" });
      expect(grant.direct).toBe(
        `wss://kitshn-s-vps-1.example.com/session?pass=${encodeURIComponent(grant.pass)}`,
      );
      expect(grant.relay).toBe(`wss://${HOST}/session?pass=${encodeURIComponent(grant.pass)}`);
      // The Worker keeps only the hash of a Pass, and no Pass leaves in the state export.
      expect(
        await inObject((sql) => JSON.stringify(sql.exec("SELECT * FROM passes").toArray())),
      ).not.toContain(grant.pass);

      // Another key cannot open it.
      const other = await sessionKey();
      expect(await redeem(daemon, grant, other.pair, "nonce-0")).toMatchObject({ ok: false });
      const redeemed = await redeem(daemon, grant, pair, "nonce-1");
      expect(redeemed).toMatchObject({
        ok: true,
        job: {
          jobId: grant.jobId,
          spec: { kind: "run", argv: ["cat"], cwd: null, env: { GREETING: "hi" }, tty: false, stdin: true },
        },
      });
      // The same redeem again gets the same answer (a lost answer); another one gets none.
      expect(await redeem(daemon, grant, pair, "nonce-1")).toMatchObject({ ok: true });
      expect(await redeem(daemon, grant, pair, "nonce-2")).toEqual(
        expect.objectContaining({ ok: false, error: "The Pass was used." }),
      );

      daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "start" } });
      await until(() => true, "");
      for (let i = 0; i < 50 && (await jobRow(grant.jobId))?.state !== "running"; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await jobRow(grant.jobId))?.state).toBe("running");
      daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "exit", code: 0, signal: null } });
      expect(await daemon.next("job-ack")).toEqual({ type: "job-ack", jobId: grant.jobId });
      const winner = await jobRow(grant.jobId);
      const seen = daemon.messages.length;
      daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "exit", code: 2, signal: null } });
      expect(await daemon.next("job-ack", seen)).toEqual({ type: "job-ack", jobId: grant.jobId });
      expect(await jobRow(grant.jobId)).toEqual(winner);
      for (let i = 0; i < 50 && (await jobRow(grant.jobId))?.state === "running"; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await jobRow(grant.jobId)).toMatchObject({
        state: "succeeded",
        exitCode: 0,
        endedAt: expect.any(Number),
      });
    } finally {
      daemon.socket.close();
    }
  });

  it("refuses the re-send of an approved exec.run once its argv, cwd, env, stores or stdin change (K-1714)", async () => {
    const daemon = await execDaemon();
    await askingWires(["exec.run"]);
    try {
      const { thumbprint } = await sessionKey();
      const base = {
        cardId: "vps-1",
        argv: ["ls", "-la"],
        cwd: "/srv",
        env: { A: "1" },
        secrets: [],
        stdin: false,
        key: thumbprint,
      };
      const asked = await op("partner", "exec.run", base, "interactive-run");
      expect(asked.body).toHaveProperty("requestRecovery", "unavailable");
      expect(asked.status).toBe(202);
      const approval = async (answer: { body: unknown }) =>
        (await send("owner", `/api/asks/${askIdOf(answer)}`)).json();
      expect(await approval(asked)).toMatchObject({
        text: "run ls -la in /srv on vps-1, with the variables A",
      });
      const shell = await op("partner", "exec.run", { ...base, argv: ["/bin/sh", "-c", "--", "a; b"] });
      expect(shell.status).toBe(202);
      expect(await approval(shell)).toMatchObject({
        text: 'run the shell /bin/sh -c -- "a; b" in /srv on vps-1, with the variables A',
      });
      const { argv: _, ...rest } = base;
      const scripted = await op("partner", "exec.run", {
        ...rest,
        script: { text: 'echo "$1"\nrm x\n', args: ["a b"] },
      });
      expect(await approval(scripted)).toMatchObject({
        text: 'run a script of 2 lines with /bin/sh, with the words "a b" in /srv on vps-1, with the variables A, named script:\necho "$1"↵\nrm x↵\n',
      });
      expect((await approveOnce(askIdOf(asked))).status).toBe(200);
      for (const changed of [
        { argv: ["ls", "-l"] },
        { cwd: "/root" },
        { env: { A: "2" } },
        { secrets: ["my-secrets"] },
        { stdin: true },
      ]) {
        const resent = await op("partner", "exec.run", { ...base, ...changed });
        expect([JSON.stringify(changed), resent.status]).toEqual([JSON.stringify(changed), 202]);
      }
      // Each call sends its own Session key: the Pass binds it, the approval does not.
      const fresh = await sessionKey();
      expect((await op("partner", "exec.run", { ...base, key: fresh.thumbprint })).status).toBe(200);
      expect((await op("partner", "exec.run", base)).status).toBe(202);

      // exec.ssh: neither the Session key nor the SSH key of the re-send is bound.
      await inObject((sql) =>
        sql.exec("UPDATE wires SET ops = '[\"exec.ssh\"]' WHERE id = 'w-partner-asks'"),
      );
      const sshKey = (n: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${n.repeat(43)} me@laptop`;
      // A call with no user: the Ask shows the daemon's user, and the approval binds it.
      const ssh = { cardId: "vps-1", sshPublicKey: sshKey("A"), key: thumbprint };
      const askedSsh = await op("partner", "exec.ssh", ssh);
      expect(askedSsh.status).toBe(202);
      const sshView = (await (
        await send("owner", `/api/asks/${String(askedSsh.body["askId" as "ok"])}`)
      ).json()) as { text: string };
      expect(sshView.text).toBe("open an SSH shell as kitshn on vps-1");
      expect((await approveOnce((askedSsh.body as { askId?: string }).askId)).status).toBe(200);
      const resentSsh = await op("partner", "exec.ssh", {
        ...ssh,
        sshPublicKey: sshKey("B"),
        key: fresh.thumbprint,
      });
      expect([resentSsh.status, resentSsh.body.data]).toEqual([
        200,
        expect.objectContaining({ user: "kitshn" }),
      ]);
    } finally {
      await dropWires();
      daemon.socket.close();
    }
  });

  it("checks the config of an external plugin against its recipe schema, and lists the schema in deploy.context", async () => {
    const schema = {
      type: "object",
      properties: { flake: { type: "string" }, system: { enum: ["x86_64-linux", "aarch64-linux"] } },
      required: ["flake"],
      additionalProperties: false,
    };
    const daemon = await execDaemon([
      {
        plugin: "nix",
        version: "1.0.0",
        external: true,
        ops: [{ name: "nix.deploy", mode: "call", level: "control" }],
        recipe: { schema, env: true, backup: false },
      },
    ]);
    await inObject((sql) =>
      putCard(sql, storeCard("nix-box", { placeId: "vps-1", capabilities: { "external:nix": {} } })),
    );
    daemon.onRequest((message) => (message.type === "op" ? { deployed: true } : new Error("unexpected")));
    try {
      await waitDaemonStatus("vps-1");
      const context = await op("owner", "deploy.context", {});
      expect(context.body.data).toMatchObject({ plugins: { nix: { schema, env: true, backup: false } } });
      const bad = await op("owner", "nix.deploy", { cardId: "nix-box", config: { system: "arm", extra: 1 } });
      expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body)).toContain("flake is required");
      expect(JSON.stringify(bad.body)).toContain("extra is not a known field");
      expect(daemon.messages.some((message) => message.type === "op")).toBe(false);
      const good = await op("owner", "nix.deploy", { cardId: "nix-box", config: { flake: ".#app" } });
      expect(good).toEqual({ status: 200, body: { ok: true, data: { deployed: true } } });
    } finally {
      await inObject((sql) => sql.exec("DELETE FROM cards WHERE id = 'nix-box'"));
      daemon.socket.close();
    }
  });

  it("refuses every deploy of an external plugin whose recipe schema kitshn cannot read", async () => {
    const daemon = await execDaemon([
      {
        plugin: "nix",
        version: "1.0.0",
        external: true,
        ops: [{ name: "nix.deploy", mode: "call", level: "control" }],
        recipe: { schema: { type: "string", pattern: "^a" }, env: false, backup: false },
      },
    ]);
    await inObject((sql) =>
      putCard(sql, storeCard("nix-box", { placeId: "vps-1", capabilities: { "external:nix": {} } })),
    );
    daemon.onRequest((message) => (message.type === "op" ? { deployed: true } : new Error("unexpected")));
    try {
      await waitDaemonStatus("vps-1");
      const refused = await op("owner", "nix.deploy", { cardId: "nix-box", config: "anything" });
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain("kitshn does not read");
      expect(daemon.messages.some((message) => message.type === "op")).toBe(false);
    } finally {
      await inObject((sql) => sql.exec("DELETE FROM cards WHERE id = 'nix-box'"));
      daemon.socket.close();
    }
  });

  it("refuses the re-send of an approved plugin op once its input changes, with its secret field hidden (K-1714)", async () => {
    const ask = { text: "run {argv} in {cwd} on {card}, stores {secrets}, stdin {stdin}", secret: ["env"] };
    const daemon = await execDaemon([
      {
        plugin: "t3",
        version: "1.2.0",
        external: true,
        ops: [{ name: "t3.exec", mode: "call", level: "control", ask }],
      },
    ]);
    await inObject((sql) =>
      putCard(
        sql,
        storeCard("t3-box", { placeId: "vps-1", capabilities: { "external:t3": { type: "t3-app" } } }),
      ),
    );
    await askingWires(["t3.exec"], "t3-box");
    daemon.onRequest((message) => (message.type === "op" ? { ran: true } : new Error("unexpected")));
    try {
      await waitDaemonStatus("vps-1");
      const base = {
        cardId: "t3-box",
        argv: ["ls"],
        cwd: "/srv",
        env: { TOKEN: "s3cret" },
        secrets: [],
        stdin: false,
      };
      const asked = await op("partner", "t3.exec", base);
      expect(asked.status).toBe(202);
      const askId = (asked.body as { askId?: string }).askId;
      const view = (await (await send("owner", `/api/asks/${String(askId)}`)).json()) as { text: string };
      expect(view.text).toBe("run ls in /srv on t3-box, stores (none), stdin false");
      expect((await approveOnce(askId)).status).toBe(200);
      for (const changed of [
        { argv: ["rm", "-rf", "/"] },
        { cwd: "/" },
        { env: { TOKEN: "other" } },
        { secrets: ["my-secrets"] },
        { stdin: true },
      ])
        expect((await op("partner", "t3.exec", { ...base, ...changed })).status).toBe(202);
      expect(await op("partner", "t3.exec", base)).toEqual({
        status: 200,
        body: { ok: true, data: { ran: true } },
      });
      expect(
        await inObject((sql) => JSON.stringify(sql.exec("SELECT spec FROM asks").toArray())),
      ).not.toContain("s3cret");
    } finally {
      await dropWires();
      await inObject((sql) => sql.exec("DELETE FROM cards WHERE id = 't3-box'"));
      daemon.socket.close();
    }
  });

  it("starts a detached Job when its Ask is approved, once, and fails clearly while the machine is offline (K-1780)", async () => {
    let daemon = await execDaemon();
    await askingWires(["exec.run", "secrets.inject"]);
    try {
      const call = { cardId: "vps-1", argv: ["backup.sh"], detach: true, secrets: ["my-secrets"] };
      const asked = await op("partner", "exec.run", call, "backup-request");
      expect(asked.status).toBe(202);
      const askId = (asked.body as { askId?: string }).askId;
      expect((await op("partner", "ask.read", { askId })).body.data).toMatchObject({
        nextAction: { kind: "wait", onApproval: "startJob" },
      });
      expect(daemon.messages.some((message) => message.type === "job-start")).toBe(false);
      expect((await approveOnce(askId)).body).toEqual({
        ok: true,
        data: { job: expect.stringMatching(/^Job .+ started/) },
      });
      const started = await daemon.next("job-start");
      expect(started).toMatchObject({ spec: { kind: "run", argv: ["backup.sh"], env: {} }, wait: null });
      const read = async (who: "partner" | "owner") => (await op(who, "ask.read", { askId })).body.data;
      expect(await read("owner")).toMatchObject({
        nextAction: { kind: "followJob", cardId: "vps-1", jobId: started.jobId },
      });
      // The Wire of partner names no jobs.get, but the caller of a Job always reads its end.
      expect(await read("partner")).toMatchObject({
        nextAction: { kind: "followJob", cardId: "vps-1", jobId: started.jobId },
      });
      await inObject((sql) =>
        sql.exec("UPDATE asks SET spec=json_remove(spec, '$.jobId') WHERE id=?", askId),
      );
      expect(await read("owner")).toMatchObject({ nextAction: { kind: "verify", reason: "jobUnavailable" } });
      expect((await op("partner", "command.status", { requestId: "backup-request" })).body.data).toEqual({
        op: "exec.run",
        outcome: "ask",
        askId,
      });
      expect((await op("partner", "exec.run", call, "backup-request")).status).toBe(403);
      expect(daemon.messages.filter((message) => message.type === "job-start")).toHaveLength(1);
      // A new intention still makes a new Ask.
      expect((await op("partner", "exec.run", call)).status).toBe(202);
      const stored = await inObject((sql) =>
        JSON.parse(sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id = ?", askId).one().spec),
      );
      expect(stored).toMatchObject({ usedAt: expect.any(Number), run: { op: "exec.run", placeId: "vps-1" } });

      // Offline: the answer fails and the Ask stays pending.
      const next = await op("partner", "exec.run", { ...call, argv: ["other.sh"] });
      daemon.socket.close();
      for (let i = 0; i < 50; i++) {
        const offline = await approveOnce((next.body as { askId?: string }).askId);
        if (offline.status === 503) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const refused = await approveOnce((next.body as { askId?: string }).askId);
      expect(refused.status).toBe(503);
      // This fixture rotates the machine key on reconnect. The old approval cannot target the replacement.
      daemon = await execDaemon();
      expect((await approveOnce((next.body as { askId?: string }).askId)).status).toBe(403);
      const fresh = await op("partner", "exec.run", { ...call, argv: ["other.sh"] });
      expect(fresh.status).toBe(202);
      expect((await approveOnce((fresh.body as { askId?: string }).askId)).status).toBe(200);
      expect(await daemon.next("job-start")).toMatchObject({ spec: { argv: ["other.sh"] } });
    } finally {
      await dropWires();
      daemon.socket.close();
    }
  });

  it("preserves the approved decision without claiming a Job start after a lost acknowledgement", async () => {
    const daemon = await execDaemon();
    daemon.onRequest(() => new Error("private machine error"));
    await askingWires(["exec.run"]);
    try {
      const asked = await op("partner", "exec.run", { cardId: "vps-1", argv: ["backup.sh"], detach: true });
      const askId = (asked.body as { askId?: string }).askId;
      const job = "Start unconfirmed. Check Jobs before retrying.";
      const inFlight = new Set<string>();
      const button = (sql: SqlStorage) =>
        new SiteAction(sql, inFlight, "lost-ack", "partner" as MemberId, "board", "backup", null);
      await inObject((sql) => {
        expect(button(sql).claim()).toBeNull();
        button(sql).asked(askId!);
      });
      expect((await approveOnce(askId)).body).toEqual({ ok: true, data: { job } });
      expect((await op("partner", "ask.read", { askId })).body.data).toMatchObject({
        state: "approved",
        used: true,
        job,
        next: job,
        nextAction: { kind: "verify", reason: "unconfirmed" },
      });
      expect((await approveOnce(askId)).status).not.toBe(200);
      expect(daemon.messages.filter((m) => m.type === "job-start")).toHaveLength(1);
      await inObject((sql) => {
        expect(button(sql).progress()).toEqual({ askId, approved: true, status: "failed" });
        expect(button(sql).claim()).toBe(false);
      });
    } finally {
      await dropWires();
      daemon.socket.close();
    }
  });
  it("closes the Sessions of a Job whose Wire goes away, and every Session in a lockdown", async () => {
    const daemon = await execDaemon();
    await inObject((sql) =>
      putWire(sql, {
        id: "w-partner-asks",
        targetKind: "card",
        targetId: "vps-1",
        who: "partner",
        level: "control",
        ops: ["exec.run"],
        needsPasskey: false,
        asks: null,
        endsAt: null,
      }),
    );
    try {
      const { pair, thumbprint } = await sessionKey();
      const ran = await op("partner", "exec.run", { cardId: "vps-1", argv: ["top"], key: thumbprint });
      const grant = ran.body.data as { pass: string; jobId: string; placeId: string };
      expect((await redeem(daemon, grant, pair, "n")).ok).toBe(true);
      daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "start" } });
      for (let i = 0; i < 50 && (await jobRow(grant.jobId))?.state !== "running"; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      const seen = daemon.messages.length;
      expect((await op("owner", "wire.delete", { wireId: "w-partner-asks" })).status).toBe(200);
      expect(await daemon.next("sessions-close", seen)).toEqual({
        type: "sessions-close",
        jobIds: [grant.jobId],
        reason: "revoked",
      });
      // The Wire is gone: the Pass of a new call cannot even be made, and nothing attaches.
      expect(
        (await op("partner", "jobs.attach", { cardId: "vps-1", jobId: grant.jobId, key: thumbprint })).status,
      ).toBe(403);
      const before = daemon.messages.length;
      await op("owner", "pause.set", { paused: true, lockdown: true });
      expect(await daemon.next("sessions-close", before)).toMatchObject({ jobIds: null, reason: "lockdown" });
      expect((await op("owner", "exec.run", { cardId: "vps-1", argv: ["ls"], key: thumbprint })).status).toBe(
        423,
      );
      // A read and a stop still run during the pause.
      expect((await op("owner", "jobs.list", { cardId: "vps-1" })).status).toBe(200);
    } finally {
      await op("owner", "pause.set", { paused: false });
      await dropWires();
      daemon.socket.close();
    }
  });

  it("stops a Job for its caller, who needs no Wire, and records it as canceled", async () => {
    const daemon = await execDaemon();
    daemon.onRequest((message) =>
      message.type === "job-start" || message.type === "job-stop" ? {} : new Error("no"),
    );
    try {
      const started = await op("owner", "exec.run", {
        cardId: "vps-1",
        argv: ["sleep", "100"],
        detach: true,
        notify: true,
      });
      expect(started.body).toEqual({
        ok: true,
        data: { kind: "started", jobId: expect.any(String), notifies: false },
      });
      const jobId = (started.body.data as { jobId: string }).jobId;
      expect(await jobRow(jobId)).toMatchObject({ state: "running", notify: true });
      // partner did not start it and holds no control on vps-1.
      expect((await op("partner", "jobs.stop", { cardId: "vps-1", jobId })).status).toBe(403);
      expect((await op("owner", "jobs.stop", { cardId: "vps-1", jobId })).body).toEqual({
        ok: true,
        data: {},
      });
      expect(daemon.messages.find((message) => message.type === "job-stop")).toMatchObject({
        jobId,
        signal: "TERM",
      });
      daemon.send({ type: "job-report", jobId, event: { kind: "exit", code: null, signal: "TERM" } });
      for (let i = 0; i < 50 && (await jobRow(jobId))?.state === "running"; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await jobRow(jobId)).toMatchObject({ state: "canceled", exitCode: null, signal: "TERM" });
      // A lost Job of another machine stays as it is.
      daemon.send({ type: "job-report", jobId: "not-a-job", event: { kind: "lost" } });
    } finally {
      daemon.socket.close();
    }
  });

  it("lets an agent follow a Job that one approval started, and says whether --notify reaches a device", async () => {
    const daemon = await execDaemon();
    daemon.onRequest((message) =>
      message.type === "job-start" ? {} : { out: "", err: "", next: { out: 0, err: 0 }, done: true },
    );
    const { key } = daemon;
    const token = async (subject: string) =>
      (await signAttestation(key, { placeId: "vps-1", plugin: "t3", subject }, Date.now())).token;
    const as = async (subject: string, name: string, input: object) => {
      const response = await send("machine", `/op/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-kitshn-attest": await token(subject) },
        body: JSON.stringify(input),
      });
      return (await response.json()) as { ok: boolean; askId?: string; data?: Record<string, unknown> };
    };
    const leafOf = (subject: string) =>
      inObject((sql) => findLeaf(loadGraph(sql), "place", `vps-1/t3:${subject}`));
    try {
      const run = { cardId: "vps-1", argv: ["make"], detach: true, notify: true };
      for (const subject of ["builder", "other"]) await as(subject, "exec.run", run);
      const builder = (await leafOf("builder"))!;
      await inObject((sql) => {
        putWire(sql, {
          id: "w-builder",
          targetKind: "card",
          targetId: "vps-1",
          who: builder,
          level: "control",
          ops: ["exec.run"],
          needsPasskey: false,
          asks: "owner",
          endsAt: null,
        });
      });
      const { askId } = await as("builder", "exec.run", run);
      expect((await approveOnce(askId)).status).toBe(200);
      const { nextAction } = (await as("builder", "ask.read", { askId })).data as {
        nextAction: { kind: string; jobId: string };
      };
      expect(nextAction).toMatchObject({ kind: "followJob", cardId: "vps-1" });
      // The Wire of the agent names only exec.run. It still reads the output and the end of its own Job.
      const job = { cardId: "vps-1", jobId: nextAction.jobId };
      expect((await as("builder", "jobs.output", job)).data).toMatchObject({ done: true });
      expect((await as("builder", "jobs.get", job)).data).toMatchObject({ state: "running" });
      expect((await as("other", "jobs.get", job)).ok).toBe(false);
      expect((await as("builder", "jobs.get", { ...job, cardId: "groceries" })).ok).toBe(false);
      expect((await as("builder", "jobs.list", { cardId: "vps-1" })).ok).toBe(false);
      daemon.send({ type: "job-report", jobId: job.jobId, event: { kind: "exit", code: 2, signal: null } });
      for (let i = 0; i < 50 && (await jobRow(job.jobId))?.state === "running"; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await as("builder", "jobs.get", job)).data).toMatchObject({ state: "failed", exitCode: 2 });

      // Nobody recorded joined vps-1, so nobody gets the push, and the answer says so.
      await inObject((sql) => sql.exec("UPDATE wires SET asks = NULL WHERE id = 'w-builder'"));
      const started = { kind: "started", jobId: expect.any(String) };
      expect((await as("builder", "exec.run", run)).data).toEqual({ ...started, notifies: false });
      expect((await as("builder", "exec.run", { ...run, notify: false })).data).toEqual(started);
      const machine = { clientId: MACHINE_CLIENT_ID, joinedBy: "owner" };
      await inObject((sql) => {
        const place = getCard(sql, "vps-1")!;
        const { key } = place.capabilities.place!.config["machine"] as { key: Json };
        putCard(sql, withCapability(place, "place", { machine: { ...machine, key } }));
        const device = { id: "phone", endpoint: "https://push.example.com/phone", label: null, createdAt: 1 };
        writeDevices(sql, "owner", [{ ...device, keys: { p256dh: "p", auth: "a" } }]);
      });
      expect((await as("builder", "exec.run", run)).data).toEqual({ ...started, notifies: true });
    } finally {
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id = 'w-builder'"));
      await inObject((sql) => writeDevices(sql, "owner", []));
      daemon.socket.close();
    }
  });

  it("answers a Pass for a session op of a plugin, whose redeem carries the op", async () => {
    const daemon = await execDaemon([
      {
        plugin: "compose",
        version: "3.0.0",
        external: false,
        capability: { workload: ["compose"] },
        ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
      },
    ]);
    try {
      await waitDaemonStatus("vps-1");
      const { pair, thumbprint } = await sessionKey();
      const opened = await op("partner", "compose.logs_live", { cardId: "groceries", key: thumbprint });
      expect(opened.status).toBe(200);
      const grant = opened.body.data as { pass: string; jobId: string; placeId: string; kind: string };
      expect(grant).toMatchObject({ kind: "session", placeId: "vps-1" });
      expect(daemon.messages.some((message) => message.type === "op")).toBe(false);
      expect(await redeem(daemon, grant, pair, "n")).toMatchObject({
        ok: true,
        job: {
          spec: {
            kind: "op",
            op: "compose.logs_live",
            cardId: "groceries",
            caller: { leafId: "partner", verifier: "person", externalId: "partner@example.com" },
            input: { cardId: "groceries", key: thumbprint },
          },
        },
      });
      expect(await jobRow(grant.jobId)).toMatchObject({
        kind: "session",
        cardId: "groceries",
        caller: "partner",
      });
    } finally {
      daemon.socket.close();
    }
  });

  it("gives the daemon the SSH CA, and signs a short certificate for the daemon's own user only (K-638)", async () => {
    const daemon = await execDaemon([], "deploy");
    try {
      const caLine = String(daemon.accepted["sshCaPublicKey"]);
      expect(caLine).toMatch(/^ssh-ed25519 AAAA[A-Za-z0-9+/=]+ kitshn$/);
      const { thumbprint } = await sessionKey();
      const userKey =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
      const ssh = await op("owner", "exec.ssh", {
        cardId: "vps-1",
        user: "deploy",
        sshPublicKey: userKey,
        key: thumbprint,
      });
      expect(ssh.status).toBe(200);
      expect(ssh.body.data).toMatchObject({
        kind: "session",
        cert: expect.stringMatching(/^ssh-ed25519-cert-v01@openssh.com /),
        user: "deploy",
      });
      // With no user, the call takes the daemon's and answers it, so the client logs in as that user.
      const own = await op("owner", "exec.ssh", { cardId: "vps-1", sshPublicKey: userKey, key: thumbprint });
      expect([own.status, own.body.data]).toEqual([200, expect.objectContaining({ user: "deploy" })]);
      for (const user of ["root", "other"]) {
        const refused = await op("owner", "exec.ssh", {
          cardId: "vps-1",
          user,
          sshPublicKey: userKey,
          key: thumbprint,
        });
        expect([user, refused.status]).toEqual([user, 403]);
      }
      // The same CA on the next connection.
      const again = await execDaemon([], "deploy");
      expect(again.accepted["sshCaPublicKey"]).toBe(caLine);
      // A machine whose SSH server still trusts another key says so, and no request, Job or certificate starts.
      const jobs = () =>
        runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, { storage }) =>
          Number(storage.sql.exec("SELECT count(*) AS n FROM jobs").one()["n"]),
        );
      const before = await jobs();
      again.send({
        type: "status",
        version: "3.0.0",
        os: "linux",
        user: "deploy",
        plugins: [],
        sshProblem:
          "the SSH CA of kitshn changed: run sudo /home/deploy/.local/bin/kitshn ssh install --data /home/deploy/.local/share/kitshn again",
      });
      await vi.waitFor(async () => {
        const waits = await op("owner", "exec.ssh", {
          cardId: "vps-1",
          sshPublicKey: userKey,
          key: thumbprint,
        });
        expect(waits.status).toBe(403);
        expect(JSON.stringify(waits.body)).toContain(
          "kitshn run vps-1 -- sudo -n /home/deploy/.local/bin/kitshn ssh install --data /home/deploy/.local/share/kitshn",
        );
      });
      expect(await jobs()).toBe(before);
      again.socket.close();
    } finally {
      daemon.socket.close();
    }
  });

  describe("the files that a deploy names (#728)", () => {
    const files = { count: 12, digest: "a".repeat(64) };
    const named = { files, envNames: ["TOKEN"] };
    /** One deploy of each kind that sends its files later. The owner approves what partner asks for. */
    async function sender(protocol?: string) {
      const daemon = await execDaemon(
        [
          {
            plugin: "service",
            version: "3.0.0",
            external: false,
            capability: { workload: ["service"] },
            ops: [{ name: "service.publish", mode: "session", level: "control" }],
          },
        ],
        "kitshn",
        protocol,
      );
      await waitDaemonStatus("vps-1");
      await inObject((sql) => {
        putCard(sql, {
          ...storeCard("bot", { placeId: "vps-1", capabilities: { workload: { driver: "site" } } }),
          capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
        });
        for (const targetId of ["groceries", "bot", "vps-1"])
          putWire(sql, {
            ...shareWire(targetId),
            id: `files-${targetId}`,
            who: "partner",
            level: "control",
            asks: "owner",
          });
      });
      const { pair, thumbprint: key } = await sessionKey();
      const bundle = {
        file: "compose.yaml",
        port: null,
        environment: "production",
        recipeKey: "groceries",
        dump: null,
      };
      const hostnames = ["groceries.example.com"];
      return {
        daemon,
        pair,
        send: {
          "deploy.start": (who: Who, named?: object) =>
            op(who, "deploy.start", {
              cardId: "groceries",
              key,
              hostnames,
              bundle: { ...bundle, ...named },
            }),
          "service.publish": (who: Who, named?: object) =>
            op(who, "service.publish", {
              cardId: "bot",
              key,
              command: ["bot"],
              ...named,
            }),
        },
        close: async () => {
          await inObject((sql) => {
            sql.exec("DELETE FROM wires WHERE id LIKE 'files-%'");
            sql.exec("DELETE FROM cards WHERE id='bot'");
          });
          await dropWires();
          daemon.socket.close();
        },
      };
    }
    const asked = () => inObject((sql) => sql.exec("SELECT count(*) AS n FROM asks").one()["n"]);
    const said = (answer: { body: unknown }) =>
      (answer.body as { error?: { message: string } }).error?.message ?? "";

    it.each(["deploy.start", "service.publish"] as const)(
      "are what an approval of %s covers, and another file or variable asks again",
      async (name) => {
        const { send: deploys, close } = await sender();
        try {
          const before = await asked();
          const unnamed = await deploys[name]("partner");
          expect([unnamed.status, said(unnamed)]).toEqual([
            400,
            expect.stringContaining("Update the kitshn CLI"),
          ]);
          expect(await asked()).toBe(before);

          // Files alone are not enough: a variable that nobody read could change the app as well.
          expect(said(await deploys[name]("partner", { files }))).toContain("which files and variables");
          expect(await asked()).toBe(before);

          const first = await deploys[name]("partner", named);
          expect(first.status).toBe(202);
          const { askId } = first.body as unknown as { askId: string };
          const page = (await (await send("owner", `/api/asks/${askId}`)).json()) as { effects: string[] };
          expect(page.effects.join("\n")).toContain("Files that it covers: 12");
          expect(page.effects.join("\n")).toContain("Variables: TOKEN");
          expect(page.effects.join("\n")).not.toContain("does not know");
          expect((await approveOnce(askId)).status).toBe(200);
          expect((await deploys[name]("partner", named)).status).toBe(200);
          for (const change of [
            { files: { ...files, digest: "c".repeat(64) } },
            { envNames: ["MORE", "TOKEN"] },
          ]) {
            const other = await deploys[name]("partner", { ...named, ...change });
            expect(other.status).toBe(202);
            expect((other.body as unknown as { askId: string }).askId).not.toBe(askId);
          }

          // Whoever needs no approval deploys as before.
          expect((await deploys[name]("owner")).status).toBe(200);
        } finally {
          await close();
        }
      },
    );

    it("go with an approval only to a machine that compares them, also when it changed since then", async () => {
      const { send: deploys, daemon, pair, close } = await sender();
      const older = (protocol = "4.12.0") =>
        runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, state) => {
          for (const socket of state.getWebSockets()) {
            const attachment = socket.deserializeAttachment() as { placeId?: string } | null;
            if (attachment?.placeId === "vps-1") socket.serializeAttachment({ ...attachment, protocol });
          }
        });
      try {
        for (const [name, deploy] of Object.entries(deploys)) {
          await approveOnce(askIdOf(await deploy("partner", named)));
          const approved = (await deploy("partner", named)).body.data as {
            jobId: string;
            pass: string;
            placeId: string;
          };
          await older();
          expect(await redeem(daemon, approved, pair, `${name}-1`), name).toMatchObject({
            ok: false,
            error: expect.stringContaining("Update kitshn on it"),
          });
          await older(V3_PROTOCOL);
          expect(await redeem(daemon, approved, pair, `${name}-3`), name).toMatchObject({ ok: true });
          daemon.send({ type: "job-report", jobId: approved.jobId, event: { kind: "lost" } });
          await vi.waitUntil(async () => (await jobRow(approved.jobId))?.state === "lost");
          await older();
          const direct = (await deploy("owner", named)).body.data as {
            jobId: string;
            pass: string;
            placeId: string;
          };
          expect(await redeem(daemon, direct, pair, `${name}-2`), name).toMatchObject({ ok: true });
          daemon.send({ type: "job-report", jobId: direct.jobId, event: { kind: "lost" } });
          await vi.waitUntil(async () => (await jobRow(direct.jobId))?.state === "lost");
          await older(V3_PROTOCOL);
        }
      } finally {
        await close();
      }
    });

    it("ask nobody while the machine cannot compare them", async () => {
      const { send: deploys, close } = await sender("4.12.0");
      try {
        const before = await asked();
        for (const deploy of Object.values(deploys)) {
          const refused = await deploy("partner", named);
          expect([refused.status, said(refused)]).toEqual([
            400,
            expect.stringContaining("Update kitshn on it"),
          ]);
          expect((await deploy("owner", named)).status).toBe(200);
        }
        expect(await asked()).toBe(before);
      } finally {
        await close();
      }
    });
  });

  const NO_RELEASE = {
    previousReleaseTag: null,
    commit: null,
    imageDigest: null,
    strategy: "recreate",
    slot: null,
  };

  describe("a Compose deploy goes on (#728)", () => {
    const plan = {
      hostnames: ["app.example.com", "new.example.com"],
      hostAccess: ["port:0.0.0.0:8080"],
      digest: "a",
    } as { hostnames: string[]; hostAccess: string[]; digest: string; actions?: object };
    const release = (releaseTag: string) => ({
      ...NO_RELEASE,
      releaseTag,
      retainedReleases: [releaseTag],
    });
    type Answered = { jobId: string; pass: string; placeId: string; running?: string; same?: boolean };
    /** partner may ask the owner for the app, its machine and the zone of its addresses. The app runs r-1. */
    async function app() {
      const daemon = await execDaemon([
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [
            { name: "compose.deploy_bundle", mode: "session", level: "control" },
            { name: "compose.release_identity", mode: "call", level: "control" },
          ],
        },
      ]);
      await waitDaemonStatus("vps-1");
      /** `busy`: a deploy holds the app. `asked`: what happens while the machine answers. */
      const machine = { release: "r-1", busy: false, asked: () => {} };
      daemon.onRequest(() => {
        machine.asked();
        return machine.busy
          ? new Error("invalid: an op on app is in progress; try again when it ends.")
          : { project: "app", release: machine.release };
      });
      await inObject((sql) => {
        const config = { driver: "compose", hostname: "app.example.com" };
        const deploy = { activeRelease: "r-1", retainedReleases: ["r-1"], strategy: "recreate" };
        putCard(sql, {
          ...storeCard("app", { placeId: "vps-1", roomId: "private" }),
          capabilities: {
            workload: {
              version: 1,
              config: { ...config, deploy: { ...deploy, commit: null, at: 1 } },
              grantedBy: null,
            },
          },
        });
        for (const targetId of ["app", "vps-1", "zone-example_com"])
          putWire(sql, {
            ...shareWire(targetId),
            id: `goes-${targetId}`,
            who: "partner",
            level: "control",
            asks: "owner",
          });
      });
      const { pair, thumbprint } = await sessionKey();
      const send = (who: Who, { digest, ...more } = plan, cardId = "app") =>
        op(who, "deploy.start", {
          cardId,
          key: thumbprint,
          ...more,
          bundle: {
            file: "compose.yaml",
            port: null,
            environment: "production",
            recipeKey: "app",
            dump: null,
            files: { count: 1, digest: digest.repeat(64) },
            envNames: ["TOKEN"],
          },
        });
      const started = async (who: Who = "partner", input = plan) => {
        const answer = await send(who, input);
        expect(answer).toMatchObject({ status: 200 });
        return answer.body.data as Answered;
      };
      const opens = (grant: Answered) => redeem(daemon, grant, pair, crypto.randomUUID());
      /** Its machine reports what became of the Job. */
      const report = async (jobId: string, event: { kind: string; [more: string]: unknown }) => {
        machine.busy = event.kind === "start";
        daemon.send({ type: "job-report", jobId, event });
        const state =
          event.kind === "start"
            ? "running"
            : event.kind === "lost"
              ? "lost"
              : event["code"]
                ? "failed"
                : "succeeded";
        await vi.waitUntil(async () => (await jobRow(jobId))?.state === state);
      };
      const fails = (jobId: string) => report(jobId, { kind: "exit", code: 1, signal: null });
      const approved = async (input = plan) => {
        const answer = await send("partner", input);
        expect(answer.status).toBe(202);
        expect((await approveOnce(askIdOf(answer))).status).toBe(200);
        return askIdOf(answer);
      };
      const works = async (grant: Answered) => {
        expect(await opens(grant)).toMatchObject({ ok: true });
        await report(grant.jobId, { kind: "start" });
      };
      const asks = () => inObject((sql) => sql.exec("SELECT count(*) AS n FROM asks").one()["n"]);
      const close = async () => {
        await inObject((sql) => {
          sql.exec("DELETE FROM wires WHERE id LIKE 'goes-%'");
          sql.exec("DELETE FROM deploy_starts WHERE card_id='app'");
          sql.exec("DELETE FROM jobs WHERE card_id='app'");
          sql.exec("DELETE FROM cards WHERE id='app'");
        });
        await dropWires();
        daemon.socket.close();
      };
      return { daemon, machine, send, started, opens, report, fails, approved, works, asks, close };
    }
    type App = Awaited<ReturnType<typeof app>>;
    const said = (answer: { body: unknown }) =>
      (answer.body as { error?: { message: string } }).error?.message ?? "";
    const scenario = (name: string, test: (f: App) => Promise<void>) =>
      it(name, async () => {
        const f = await app();
        try {
          await test(f);
        } finally {
          await f.close();
        }
      });

    scenario("says what changes against the version that runs, also after a rollback", async (f) => {
      const effects = async (input: typeof plan) => {
        const answer = await f.send("partner", input);
        expect(answer.status).toBe(202);
        const id = askIdOf(answer);
        const spec = await inObject((sql) => getAsk(sql, id)!.spec as { effects: string[]; kinds: string[] });
        return { id, first: spec.effects.filter((_, at) => spec.kinds[at] === "decides") };
      };
      const goesLive = async (input: typeof plan, tag: string) => {
        await f.approved(input);
        const grant = await f.started("partner", input);
        await f.works(grant);
        await f.report(grant.jobId, { kind: "exit", code: 0, signal: null, deploy: release(tag) });
        await vi.waitUntil(() =>
          inObject((sql) => JSON.stringify(getCard(sql, "app")).includes(`"activeRelease":"${tag}"`)),
        );
      };
      await goesLive(plan, "r-2");
      const next = { ...plan, hostnames: ["app.example.com"], digest: "b" };
      const { first } = await effects(next);
      expect(first).toContain("The code or its files change. kitshn does not show how.");
      expect(first.join("\n")).toContain("Address: gone new.example.com");
      expect(first.join("\n")).not.toContain("Variables");

      await goesLive(next, "r-3");
      expect((await effects(plan)).first.join("\n")).toContain("Address: new new.example.com");
      // Back to r-2: the next deploy compares with that one again.
      await inObject((sql) =>
        patchCapabilityConfig(sql, "app", "workload", (config) => ({
          ...config,
          deploy: { ...(config["deploy"] as object), activeRelease: "r-2" },
        })),
      );
      const back = (await effects({ ...plan, hostAccess: [] })).first.join("\n");
      expect(back).toContain("containers may use of the machine");
      expect(back).not.toMatch(/The code|example\.com/);

      // The same Actions again, and the rights on the machine left out: nothing goes away.
      const backup = { title: "Backup", level: "control", service: "db", run: ["pg_dump"] };
      const acts = { ...plan, actions: { backup } };
      await goesLive(acts, "r-4");
      const { hostAccess: _left, ...rest } = acts;
      for (const input of [acts, rest as typeof acts])
        expect((await effects(input)).first).toEqual([
          "Nothing that kitshn sees changes against the running version.",
          "kitshn does not see the values of its variables, so they can change too.",
        ]);
      // Another machine took the rights away, so the same deploy gives them again.
      await inObject((sql) =>
        patchCapabilityConfig(sql, "app", "workload", ({ hostAccess: _gone, ...config }) => config),
      );
      expect((await effects(acts)).first.join("\n")).toContain("Its containers may use of the machine: ");
    });

    scenario(
      "with one approval for its new address and its host access, also after a failed try",
      async (f) => {
        // The CLI finds the card first, and that asks nobody.
        const card = { cardId: "app", key: "app", hostnames: [], driver: "compose" };
        expect((await op("partner", "deploy.ensure_card", card)).body.data).toMatchObject({ created: false });
        await f.approved();
        const first = await f.started();
        await f.works(first);
        await f.fails(first.jobId);
        const before = await f.asks();
        // The first try already wrote the address and the host access to the card.
        expect(await inObject((sql) => getCard(sql, "app")?.capabilities.workload?.config)).toMatchObject({
          hostnames: plan.hostnames,
        });
        const second = await f.started();
        expect(second.jobId).not.toBe(first.jobId);
        await f.works(second);
        await f.report(second.jobId, { kind: "exit", code: 0, signal: null, deploy: release("r-2") });
        expect(
          await inObject((sql) => sql.exec("SELECT 1 FROM deploy_starts WHERE card_id='app'").toArray()),
        ).toEqual([]);
        expect(await f.asks()).toBe(before);
        expect((await f.send("partner")).status).toBe(202);
      },
    );

    scenario("in a new Session when the first one never opened, and only the new one opens", async (f) => {
      await f.approved();
      const first = await f.started();
      const second = await f.started();
      expect(await f.opens(first)).toMatchObject({ ok: false });
      expect(await f.opens(second)).toMatchObject({ ok: true });
    });

    scenario("in the Job that runs: the same deploy follows it, and another one waits", async (f) => {
      await f.approved();
      const first = await f.started();
      await f.works(first);
      const since = (await jobRow(first.jobId))!.createdAt;
      expect(await f.started()).toEqual({ running: { since, jobId: first.jobId } });
      // Nobody is asked, and nobody reads which Job another person runs.
      const before = await f.asks();
      expect(await f.started("partner", { ...plan, digest: "b" })).toEqual({ running: { since } });
      expect(await f.started("owner")).toEqual({ running: { since } });
      expect(await f.asks()).toBe(before);
      await inObject((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
      const paused = await f.send("partner");
      await inObject((sql) => putMeta(sql, PAUSE_MODE_KEY, "off"));
      expect(paused.status).toBe(423);
      await inObject((sql) => deleteWire(sql, "goes-app"));
      expect((await f.send("partner")).status).toBe(403);
      f.daemon.socket.close();
      await vi.waitUntil(async () => (await f.send("owner")).status === 503);
      expect(said(await f.send("owner"))).toContain("may still go on there");
    });

    scenario("in the Job that its machine works on, whatever kitshn heard of it", async (f) => {
      await f.approved();
      const first = await f.started();
      expect(await f.opens(first)).toMatchObject({ ok: true });
      f.machine.busy = true;
      // The report of the start is late, and the Pass is too old by now.
      await inObject((sql) => sql.exec("UPDATE passes SET expires_at=1 WHERE job_id=?", first.jobId));
      expect(await f.started()).toMatchObject({ running: { jobId: first.jobId } });
      expect((await jobRow(first.jobId))?.state).toBe("queued");
    });

    scenario("without a Job that its machine no longer knows", async (f) => {
      await f.approved();
      const first = await f.started();
      await f.works(first);
      f.machine.busy = false;
      expect((await f.started()).jobId).not.toBe(first.jobId);
      expect((await jobRow(first.jobId))?.state).toBe("lost");
    });

    scenario("to its end, also when that report comes while the next call asks the machine", async (f) => {
      const action = { title: "Demo", level: "use", run: ["echo", "test"], service: "web" };
      const first = await f.started("owner", { ...plan, actions: { demo: action } });
      await f.works(first);
      f.machine.asked = () => {
        f.machine.asked = () => {};
        f.machine.busy = false;
        const event = { kind: "exit", code: 0, signal: null, deploy: release("r-2") };
        f.daemon.send({ type: "job-report", jobId: first.jobId, event });
      };
      expect((await f.started("owner", { ...plan, digest: "b" })).jobId).toEqual(expect.any(String));
      expect((await jobRow(first.jobId))?.state).toBe("succeeded");
      const actions = await inObject((sql) => getCard(sql, "app")?.capabilities.actions?.config);
      expect(actions).toMatchObject({ demo: action });
    });

    scenario("with its record while it runs longer than a day", async (f) => {
      const action = { title: "Demo", level: "use", run: ["echo", "test"], service: "web" };
      const first = await f.started("owner", { ...plan, actions: { demo: action } });
      await f.works(first);
      await inObject((sql) => {
        sql.exec("UPDATE deploy_starts SET at=1 WHERE card_id='app'");
        endOldStarts(sql, Date.now());
      });
      const same = { ...plan, actions: { demo: action } };
      expect(await f.started("owner", same)).toMatchObject({ running: { jobId: first.jobId } });
      await f.report(first.jobId, { kind: "exit", code: 0, signal: null, deploy: release("r-2") });
      const actions = () => inObject((sql) => getCard(sql, "app")?.capabilities.actions?.config);
      expect(await actions()).toMatchObject({ demo: action });
    });

    scenario("alone, also when its Session opens while another call waits", async (f) => {
      const first = await f.started("owner");
      expect(await f.opens(first)).toMatchObject({ ok: true });
      const { row, begin, attempt } = await inObject((sql) => {
        const tried = (run: () => unknown) => {
          try {
            run();
            return "started";
          } catch (error) {
            return String(error);
          }
        };
        const row = startOf(sql, first.jobId)!;
        return {
          begin: tried(() => beginStart(sql, { ...row, plan: "other" }, Date.now())),
          attempt: tried(() =>
            startHandle(sql, row, row.live, undefined).attempt(
              { job: "j", live: null, actions: null, before: {}, ended: [] },
              Date.now(),
            ),
          ),
          row,
        };
      });
      expect([begin, attempt].filter((each) => !each.includes("Something changed"))).toEqual([]);
      expect(await inObject((sql) => startOf(sql, first.jobId))).toEqual(row);
    });

    scenario("after its machine started again, when the release from before still runs", async (f) => {
      await f.approved();
      const first = await f.started();
      await f.works(first);
      await f.report(first.jobId, { kind: "lost" });
      expect((await f.started()).jobId).not.toBe(first.jobId);
    });

    scenario("and is over when its machine started again with another release", async (f) => {
      await f.approved();
      const first = await f.started();
      await f.works(first);
      await f.report(first.jobId, { kind: "lost" });
      f.machine.release = "r-2";
      expect(said(await f.send("partner"))).toContain("Check the app before you deploy again");
      expect((await f.send("partner")).status).toBe(202);
    });

    scenario("until a newer one starts, so the older one never opens after it", async (f) => {
      await f.approved();
      const first = await f.started();
      const newer = await f.started("owner", { ...plan, digest: "b" });
      expect(await f.opens(first)).toMatchObject({ ok: false });
      expect(await f.opens(newer)).toMatchObject({ ok: true });
    });

    scenario("and asks nobody for the address of a preview that its app does not lend", async (f) => {
      await inObject((sql) => {
        putCard(sql, {
          ...storeCard("app-pr-3", { placeId: "vps-1", roomId: "private" }),
          capabilities: {
            workload: {
              version: 1,
              config: { driver: "compose", hostname: "app-pr-3.example.com" },
              grantedBy: null,
            },
          },
          links: [{ relation: "preview_of", toCardId: "app", config: { pr: 3 } }],
        });
        putWire(sql, {
          ...shareWire("app-pr-3"),
          id: "goes-preview",
          who: "partner",
          level: "control",
          asks: "owner",
        });
      });
      const before = await f.asks();
      const answer = await f.send(
        "partner",
        { ...plan, hostAccess: [], hostnames: ["pr-3b.example.com"] },
        "app-pr-3",
      );
      expect([answer.status, said(answer)]).toEqual([
        403,
        expect.stringContaining("You may not use the domain of pr-3b.example.com here yet."),
      ]);
      expect(await f.asks()).toBe(before);
      await inObject((sql) => sql.exec("DELETE FROM cards WHERE id='app-pr-3'"));
    });

    const change = (sql: string) => () => inObject((db) => void db.exec(sql));
    const setting = (query: string) =>
      change(`UPDATE card_capabilities SET config=${query} WHERE card_id='app' AND capability='workload'`);
    const CHANGES = [
      ["the share goes", change("DELETE FROM wires WHERE id='goes-app'")],
      ["its share asks somebody else", change("UPDATE wires SET asks='partner' WHERE id='goes-app'")],
      [
        "another login takes the place of its approver",
        change("UPDATE members SET external_id='new@example.com' WHERE id='owner'"),
      ],
      ["a day passed", change("UPDATE deploy_starts SET at=1 WHERE card_id='app'")],
      ["the app moved to another Room", change("UPDATE cards SET room_id='family' WHERE id='app'")],
      ["another release went live", setting("json_set(config,'$.deploy.activeRelease','r-9')")],
      ["somebody removed its host access", setting("json_remove(config,'$.hostAccess')")],
      ["somebody removed its addresses", setting("json_remove(config,'$.hostnames')")],
      ["the app went to the LAN", setting("json_set(config,'$.ingress','lan')")],
      [
        "its machine went to the LAN",
        change(
          "UPDATE card_capabilities SET config=json_set(config,'$.ingress','lan') WHERE card_id='vps-1' AND capability='place'",
        ),
      ],
    ] as const;
    for (const [name, changed] of CHANGES)
      scenario(`until ${name}, for the next call and for an open Pass`, async (f) => {
        // It had these settings before, so its approval needs only the app.
        await setting(
          `json_set(config,'$.hostnames',json('${JSON.stringify(plan.hostnames)}'),'$.hostAccess',json('${JSON.stringify(plan.hostAccess)}'))`,
        )();
        const login = await inObject(
          (sql) => sql.exec("SELECT external_id FROM members WHERE id='owner'").one()["external_id"],
        );
        await f.approved();
        const first = await f.started();
        await f.works(first);
        await f.fails(first.jobId);
        const second = await f.started();
        try {
          await changed();
          expect(await f.opens(second)).toMatchObject({ ok: false });
          expect((await f.send("partner")).status).not.toBe(200);
        } finally {
          await inObject((sql) => sql.exec("UPDATE members SET external_id=? WHERE id='owner'", login));
        }
      });

    scenario("with no Session once its approval is gone, and keeps the one that is open", async (f) => {
      await f.approved();
      const first = await f.started();
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id='goes-app'"));
      expect(await f.opens(first)).toMatchObject({
        ok: false,
        error: expect.stringContaining("no longer goes on"),
      });
    });
  });

  it("keeps the Actions of a deploy in the card body, and runs one from its params only", async () => {
    const daemon = await execDaemon();
    const before = (await inObject((sql) => getCard(sql, "groceries")))!;
    daemon.onRequest((message) =>
      message.type === "job-start" ? { code: 0, signal: null, stdout: "", stderr: "", truncated: false } : {},
    );
    const { thumbprint } = await sessionKey();
    const deploy = async (who: Who, actions: unknown, requestId?: string) =>
      op(
        who,
        "deploy.start",
        {
          cardId: "groceries",
          key: thumbprint,
          hostnames: ["groceries.example.com"],
          bundle: {
            file: "compose.yaml",
            port: null,
            environment: "production",
            recipeKey: "groceries",
            dump: null,
          },
          actions,
        },
        requestId,
      );
    const restart = {
      title: "Restart",
      level: "use",
      run: ["docker", "compose", "restart", "{service}"],
      service: "web",
      params: { service: { type: "enum", values: ["web", "worker"] } },
    };
    const reboot = { title: "Reboot", level: "control", run: ["sudo", "reboot"] };
    try {
      // partner controls the app but not the machine, so it cannot define an Action that runs on the host.
      await inObject((sql) =>
        putWire(sql, {
          id: "w-partner-asks",
          targetKind: "card",
          targetId: "groceries",
          who: "partner",
          level: "control",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        }),
      );
      const refused = await deploy("partner", { restart, reboot });
      expect([refused.status, JSON.stringify(refused.body)]).toEqual([
        403,
        expect.stringContaining("reboot"),
      ]);
      // A1: a host Action needs exec.run (or full control) on the machine; a Wire for deploys there is not enough.
      const onMachine = (ops: string[]) =>
        inObject((sql) =>
          putWire(sql, {
            id: "w-partner-store",
            targetKind: "card",
            targetId: "vps-1",
            who: "partner",
            level: "control",
            ops,
            needsPasskey: false,
            asks: null,
            endsAt: null,
          }),
        );
      await onMachine(["deploy.start"]);
      expect((await deploy("partner", { restart, reboot })).status).toBe(403);
      await onMachine(["exec.run"]);
      expect((await deploy("partner", { restart, reboot })).status).toBe(200);
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id = 'w-partner-store'"));
      expect((await deploy("partner", { restart })).status).toBe(200);
      const future = Date.now() + 3_600_000;
      await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
        durable.storage.setAlarm(future),
      );
      const lost = await deploy("owner", { restart, reboot }, "start-once");
      // A repeat after a lost answer gets a Session of its own. The one that nobody opened ends.
      const last = await deploy("owner", { restart, reboot }, "start-once");
      const { jobId } = last.body.data as { jobId: string };
      const unopened = (lost.body.data as { jobId: string }).jobId;
      expect([last.status, unopened === jobId]).toEqual([200, false]);
      const stateOf = (id: string) => inObject((sql) => getJob(sql, id)?.state);
      expect([await stateOf(unopened), await stateOf(jobId)]).toEqual(["failed", "queued"]);
      const actionsNow = () =>
        inObject((sql) => getCard(sql, "groceries")?.capabilities.actions?.config ?? null);
      // Only the version that runs has its Actions on the card.
      expect(await actionsNow()).toBeNull();
      daemon.send({ type: "job-report", jobId, event: { kind: "start" } });
      const deployed = { ...NO_RELEASE, releaseTag: "r-7", retainedReleases: ["r-7"] };
      const event = { kind: "exit", code: 0, signal: null, deploy: deployed };
      daemon.send({ type: "job-report", jobId, event });
      await vi.waitUntil(async () => (await actionsNow()) !== null);
      // `deploy.start` writes hostnames directly and must move a future alarm forward to reconcile them.
      const alarmAfterDeploy = await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
        durable.storage.getAlarm(),
      );
      expect(alarmAfterDeploy === null || alarmAfterDeploy < future).toBe(true);
      expect(await inObject((sql) => getCard(sql, "groceries")?.capabilities.actions?.config)).toMatchObject({
        restart,
        reboot,
      });

      // The caller sends params only; the argv comes from the card, and a param fills one element.
      const ran = await op("partner", "action.restart", {
        cardId: "groceries",
        params: { service: "worker" },
        wait: true,
      });
      expect(ran.status).toBe(200);
      expect(daemon.messages.filter((message) => message.type === "job-start").at(-1)).toMatchObject({
        spec: {
          kind: "action",
          cardId: "groceries",
          service: "web",
          argv: ["docker", "compose", "restart", "worker"],
        },
      });
      expect(
        (
          await op("partner", "action.restart", {
            cardId: "groceries",
            params: { service: "web; rm" },
            wait: true,
          })
        ).status,
      ).toBe(400);
      // `action.run` is the same call under the rule of `action.<name>`.
      const viaTool = await op("partner", "action.run", {
        cardId: "groceries",
        action: "restart",
        params: { service: "web" },
        wait: true,
      });
      expect(viaTool.status).toBe(200);
      expect((await op("partner", "action.nope", { cardId: "groceries", wait: true })).status).toBe(404);
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id = 'w-partner-asks'"));
      // `use` through the household runs `restart`; `reboot` needs control.
      expect(
        (
          await op("partner", "action.restart", {
            cardId: "groceries",
            params: { service: "web" },
            wait: true,
          })
        ).status,
      ).toBe(200);
      expect((await op("partner", "action.reboot", { cardId: "groceries", wait: true })).status).toBe(403);
    } finally {
      await inObject((sql) => putCard(sql, before));
      await dropWires();
      daemon.socket.close();
    }
  });

  describe("the addresses that a machine deploy names (#799)", () => {
    const command = ["sleep", "10"];
    const put = (id: string, driver: string, host: string, more: Partial<Card> = {}, config = {}) =>
      inObject((sql) =>
        putCard(sql, {
          ...storeCard(id, { placeId: "vps-1", capabilities: { workload: { driver: "site" } } }),
          capabilities: {
            workload: {
              version: 1,
              config: { driver, hostname: host, address: host, ...config },
              grantedBy: null,
            },
          },
          ...more,
        }),
      );
    const held = async (id: string) => cardHostnames((await inObject((sql) => getCard(sql, id)))!);
    const wireOf = (id: string, targetId: string, more: Partial<Wire> = {}) =>
      inObject((sql) =>
        putWire(sql, {
          ...shareWire(targetId),
          id: `addresses-${id}`,
          who: "partner",
          level: "control",
          ...more,
        }),
      );
    /** A machine with the service `svc` and the app `app`, and how each op names addresses for them. */
    async function deploys() {
      const plugin = (name: string, ops: object[]) => ({
        plugin: name,
        version: "3.0.0",
        external: false,
        capability: { workload: [name] },
        ops,
      });
      const daemon = await execDaemon([
        plugin("compose", [
          { name: "compose.deploy_bundle", mode: "session", level: "control" },
          { name: "compose.release_identity", mode: "call", level: "control" },
        ]),
        plugin("service", [
          { name: "service.apply", mode: "call", level: "control" },
          { name: "service.publish", mode: "session", level: "control" },
        ]),
      ]);
      const machine = { fails: false };
      daemon.onRequest((message) => (message.type === "op" && !machine.fails ? {} : new Error("no")));
      await waitDaemonStatus("vps-1");
      await put("svc", "service", "svc.example.com");
      await put("app", "compose", "app.example.com");
      const { pair, thumbprint } = await sessionKey();
      const deploy = {
        "deploy.start": (who: Who, hostnames?: string[], cardId = "app", requestId?: string) => {
          const named = { files: { count: 1, digest: "a".repeat(64) }, envNames: [] };
          const bundle = {
            file: "compose.yaml",
            port: null,
            environment: "prod",
            recipeKey: "app",
            dump: null,
          };
          const input = { cardId, key: thumbprint, hostnames, bundle: { ...bundle, ...named } };
          return op(who, "deploy.start", input, requestId);
        },
        "service.apply": (who: Who, hostnames?: string[], cardId = "svc", requestId?: string) =>
          op(who, "service.apply", { cardId, command, ...(hostnames && { hostnames }) }, requestId),
        "service.publish": (who: Who, hostnames?: string[], cardId = "svc", requestId?: string) => {
          const files = { count: 1, digest: "a".repeat(64) };
          const input = {
            cardId,
            command,
            files,
            envNames: [],
            key: thumbprint,
            ...(hostnames && { hostnames }),
          };
          return op(who, "service.publish", input, requestId);
        },
      };
      /** What reached the machine, the Passes that it could redeem, and the Jobs that a person sees. */
      const reached = async () => {
        const count = (table: "passes" | "jobs") =>
          inObject((sql) => sql.exec(`SELECT count(*) AS n FROM ${table}`).one()["n"]);
        return {
          ops: daemon.messages.filter((message) => message.type === "op").length,
          passes: await count("passes"),
          jobs: await count("jobs"),
        };
      };
      const close = async () => {
        await inObject((sql) => {
          sql.exec("DELETE FROM wires WHERE id LIKE 'addresses-%'");
          for (const id of ["app-pr-7", "svc", "app"]) sql.exec("DELETE FROM cards WHERE id = ?", id);
        });
        await dropWires();
        daemon.socket.close();
      };
      return { daemon, machine, pair, deploy, reached, close };
    }
    const text = (answer: { body: unknown }) =>
      (answer.body as { error?: { message: string } }).error?.message ?? "";

    it("holds exactly the named addresses once the call goes to the machine, and keeps them without a name", async () => {
      const { machine, deploy, close } = await deploys();
      try {
        expect((await deploy["service.apply"]("owner")).status).toBe(200);
        expect(await held("svc")).toEqual(["svc.example.com"]);
        expect((await deploy["service.apply"]("owner", ["new.example.com"])).status).toBe(200);
        expect(await held("svc")).toEqual(["new.example.com"]);
        expect((await deploy["service.publish"]("owner", ["next.example.com"])).status).toBe(200);
        expect(await held("svc")).toEqual(["next.example.com"]);
        expect((await deploy["service.apply"]("owner", [])).status).toBe(200);
        expect(await held("svc")).toEqual([]);

        // The card takes the address as the call goes out, also when the machine fails.
        machine.fails = true;
        expect((await deploy["service.apply"]("owner", ["failed.example.com"])).status).not.toBe(200);
        expect(await held("svc")).toEqual(["failed.example.com"]);
        machine.fails = false;

        // The address that the service gave up is free.
        const two = ["svc.example.com", "one.example.com"];
        expect((await deploy["deploy.start"]("owner", two)).status).toBe(200);
        expect(await held("app")).toEqual(two);
        // The same deploy again writes nothing.
        const version = () => inObject((sql) => getCard(sql, "app")?.capabilities.workload?.version);
        const before = await version();
        expect((await deploy["deploy.start"]("owner", two)).status).toBe(200);
        expect(await version()).toBe(before);
      } finally {
        await close();
      }
    });

    it.each(["deploy.start", "service.apply", "service.publish"] as const)(
      "refuses %s with an address that the card may not hold before anything reaches the machine",
      async (name) => {
        const { deploy, reached, close } = await deploys();
        try {
          const id = name === "deploy.start" ? "app" : "svc";
          const [own, other] = id === "app" ? ["app", "svc"] : ["svc", "app"];
          const before = await reached();
          for (const [host, says] of [
            [`${other}.example.com`, `is already in use. The card ${other} (${other}) holds it.`],
            [HOST, "reserved host of kitshn"],
            ["kitshn-s-vps-1.example.com", "session host of a machine"],
            ["app.elsewhere.test", "kitshn does not have the domain of app.elsewhere.test yet."],
            ["not a name", name === "service.apply" ? "such as app.example.com" : ""],
          ] as const) {
            const requestId = crypto.randomUUID();
            const refused = await deploy[name]("owner", [host], id, requestId);
            expect(refused.status, host).not.toBe(200);
            expect(text(refused), host).toContain(says);
            // Somebody who lost this answer reads it again, instead of a deploy that may have run.
            expect(await deploy[name]("owner", [host], id, requestId), host).toEqual(refused);
          }
          expect(await reached()).toEqual(before);
          expect(await held(own!)).toEqual([`${own}.example.com`]);
        } finally {
          await close();
        }
      },
    );

    it("refuses the spelling that the machine does not read, so the card never changes alone", async () => {
      const { daemon, reached, close } = await deploys();
      try {
        const before = await reached();
        const input = { cardId: "svc", command, hostname: "one.example.com" };
        const refused = await op("owner", "service.apply", input);
        expect([refused.status, text(refused)]).toEqual([400, expect.stringMatching(/^Name the address/)]);
        expect(await held("svc")).toEqual(["svc.example.com"]);
        expect(await reached()).toEqual(before);
        expect(daemon.socket.readyState).toBe(WebSocket.OPEN);
      } finally {
        await close();
      }
    });

    it.each(["deploy.start", "service.apply", "service.publish"] as const)(
      "needs use on the zone card for a new address of %s, asks for it, and needs nothing for a held one",
      async (name) => {
        const { daemon, pair, deploy, reached, close } = await deploys();
        const id = name === "deploy.start" ? "app" : "svc";
        const zone = "zone-example_com";
        try {
          await wireOf("card", id);
          await wireOf("machine", "vps-1", { ops: ["exec.run"] });
          const before = await reached();
          const refused = await deploy[name]("partner", ["free.example.com"]);
          expect([refused.status, text(refused)]).toEqual([
            403,
            expect.stringContaining("You may not use the domain of free.example.com here yet."),
          ]);
          expect(await reached()).toEqual(before);
          expect((await deploy[name]("partner", [`${id}.example.com`])).status).toBe(200);

          await wireOf("zone", zone, { level: "use", asks: "owner" });
          // Nobody is asked for an address that no approval can give.
          const taken = await deploy[name]("partner", [`${id === "app" ? "svc" : "app"}.example.com`]);
          expect([taken.status, text(taken)]).toEqual([403, expect.stringContaining("is already in use.")]);
          const asked = await deploy[name]("partner", ["free.example.com"]);
          expect(asked.status).toBe(202);
          expect(await held(id)).toEqual([`${id}.example.com`]);
          expect((await approveOnce((asked.body as { askId?: string }).askId)).status).toBe(200);
          const run = await deploy[name]("partner", ["free.example.com"]);
          expect(run.status).toBe(200);
          expect(await held(id)).toEqual(["free.example.com"]);
          // The approval still covers the Pass when the machine redeems it.
          if (name !== "service.apply") {
            const grant = run.body.data as { pass: string; jobId: string; placeId: string };
            expect(await redeem(daemon, grant, pair, "n")).toMatchObject({ ok: true });
          }
          // The card holds it now, so the approval that is spent is not missed.
          expect((await deploy[name]("partner", ["free.example.com"])).status).toBe(200);
        } finally {
          await close();
        }
      },
    );

    it("keeps the old address of a service open while nobody redeems the Pass of a publish with another one", async () => {
      const { daemon, deploy, close } = await deploys();
      const report = async (hostname: string) => {
        const seen = daemon.messages.length;
        const service = { kind: "port", port: 4567 };
        const exposures = [{ kind: "tunnel", cardId: "svc", hostname, service }];
        daemon.send({ type: "exposures", plugin: "service", exposures });
        expect(await daemon.next("exposure-result", seen)).toMatchObject({ dropped: [] });
      };
      const cf = new FakeCloudflare();
      // The rows of earlier tests come back at the end, so this run sees and removes only its own.
      const others = await inObject((sql) => {
        const rows = sql.exec("SELECT * FROM cf_objects").toArray();
        sql.exec("DELETE FROM cf_objects");
        return rows;
      });
      /** What kitshn wants at Cloudflare for the service alone, with the claims of the whole map. */
      const reconciled = () =>
        runInDurableObject(v3Env.KITSHN.getByName("kitshn"), async (_, durable) => {
          const { sql } = durable.storage;
          const graph = loadGraph(sql);
          const cards = new Map([...graph.cards].filter(([id]) => id === "vps-1" || id === "svc"));
          await reconcileCloudflare({
            sql,
            graph: { ...graph, cards },
            registry: createRegistry([]),
            config: {
              client: cf,
              zoneId: "zone-1",
              edgeScript: "kitshn",
              tunnelOf: () => "tunnel-1",
              teamName: "team",
              zone: "example.com",
              reservedHosts: new Set(),
            },
            now: Date.now(),
            expired: [],
          });
          const ingress = cf.calls.findLast((call) => call.op === "put" && call.kind === "tunnel_ingress");
          return {
            claims: [...claimedHostnames(sql, graph)]
              .flatMap(([host, id]) => (id === "svc" ? [host] : []))
              .sort(),
            routes: (ingress as unknown as { body: { ingress: { hostname: string }[] } }).body.ingress.map(
              (rule) => rule.hostname,
            ),
            objects: sql
              .exec<{ id: string }>(
                "SELECT kind || ' ' || key AS id FROM cf_objects WHERE desired IS NOT NULL AND key LIKE '%svc.example.com' ORDER BY id",
              )
              .toArray()
              .map((row) => row.id),
            removed: cf.calls.filter((call) => call.op === "remove").length,
          };
        });
      try {
        await report("svc.example.com");
        const objects = ["access_app svc:svc.example.com", "dns svc.example.com"];
        const before = await reconciled();
        expect(before).toEqual({
          claims: ["svc.example.com"],
          routes: ["svc.example.com"],
          objects,
          removed: 0,
        });

        expect((await deploy["service.publish"]("owner", ["next.example.com"])).status).toBe(200);
        expect(await held("svc")).toEqual(["next.example.com"]);
        const both = ["next.example.com", "svc.example.com"];
        expect(await reconciled()).toEqual({ claims: both, routes: both, objects, removed: 0 });
        const taken = await deploy["deploy.start"]("owner", ["svc.example.com"]);
        expect([taken.status, text(taken)]).toEqual([403, expect.stringContaining("(svc) holds it.")]);
        // The tunnel gate of the machine lets both addresses in.
        await until(
          () =>
            daemon.messages.some(
              (message) => message.type === "grants" && JSON.stringify(message).includes(both[0]!),
            ),
          "the grants of the new address",
        );
        const grants = daemon.messages.findLast((message) => message.type === "grants")!;
        expect(JSON.stringify(grants)).toContain(both[1]);

        // Only the report of the finished publish gives the old address up.
        await report("next.example.com");
        const after = await reconciled();
        expect([after.claims, after.routes, after.objects]).toEqual([[both[0]], [both[0]], []]);
      } finally {
        await inObject((sql) => {
          sql.exec("DELETE FROM cf_objects");
          for (const row of others)
            sql.exec(
              `INSERT INTO cf_objects (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
                .map(() => "?")
                .join(", ")})`,
              ...Object.values(row),
            );
          sql.exec("DELETE FROM plugin_kv WHERE scope_key = 'vps-1/service'");
        });
        await close();
      }
    });

    it("lets a preview take an address in a zone of its app, and a LAN card one outside of the zones", async () => {
      const { deploy, close } = await deploys();
      try {
        const links = [{ relation: "preview_of" as const, toCardId: "app", config: { pr: 7 } }];
        await put("app-pr-7", "compose", "pr-7.example.com", { links });
        await wireOf("preview", "app-pr-7");
        const preview = () => deploy["deploy.start"]("partner", ["pr-7b.example.com"], "app-pr-7");
        // The app counts only for somebody who controls it.
        expect((await preview()).status).toBe(403);
        await wireOf("card", "app");
        expect((await preview()).status).toBe(200);
        expect(await held("app-pr-7")).toEqual(["pr-7b.example.com"]);

        await put("svc", "service", "svc.corp.internal", {}, { ingress: "lan" });
        expect((await deploy["service.apply"]("owner", ["tools.corp.internal"])).status).toBe(200);
        expect(await held("svc")).toEqual(["tools.corp.internal"]);
      } finally {
        await close();
      }
    });
  });

  it("projects only presence to a visible machine viewer without unconditional metrics access", async () => {
    const daemon = await execDaemon();
    await askingWires(["place.stats", "state.read", "diagnostics.read"]);
    const socket = (await send("partner", "/ws", { headers: { upgrade: "websocket" } })).webSocket!;
    socket.accept();
    const events: Array<{ type: string }> = [];
    socket.addEventListener("message", (event) => {
      events.push(JSON.parse(String(event.data)));
    });
    try {
      const generation = crypto.randomUUID();
      daemon.send({ type: "status", generation, version: "3.0.0", os: "linux", plugins: [] });
      daemon.send({ type: "session-health", sample: { state: "ready", observedAt: Date.now() } });
      await until(() => events.some((e) => e.type === "place.connection"), "restricted connection");
      const limited = { generation: null, tunnel: null, agent: "connected", checkAllowed: false };
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "place.status",
            status: expect.objectContaining({ connection: expect.objectContaining(limited) }),
          }),
          expect.objectContaining({ type: "place.connection", connection: expect.objectContaining(limited) }),
        ]),
      );
      expect(await state("partner")).toMatchObject({ connections: { "vps-1": limited } });
      expect((await op("partner", "state.read", { _passive: true })).body.data).toMatchObject({
        places: expect.arrayContaining([
          expect.objectContaining({
            placeId: "vps-1",
            checkAllowed: false,
            connection: expect.objectContaining(limited),
          }),
        ]),
      });
      expect(JSON.stringify(events)).not.toContain(generation);
      // Diagnostics can be allowed even when metrics need consent.
      await inObject((sql) =>
        putWire(sql, {
          id: "w-partner-store",
          targetKind: "card",
          targetId: "vps-1",
          who: "partner",
          level: "view",
          ops: ["diagnostics.read"],
          needsPasskey: false,
          asks: null,
          endsAt: null,
        }),
      );
      const diagnostics = await op("partner", "diagnostics.read", { cardId: "vps-1" });
      expect(diagnostics.body.data).toMatchObject({ machine: { connection: limited } });
      expect(JSON.stringify(diagnostics.body)).not.toContain(generation);
    } finally {
      socket.close();
      await dropWires();
      daemon.socket.close();
    }
  });

  it("keeps stats connected through HTTP 530, a relay challenge, refusal and recovery without a Pass or Job", async () => {
    const daemon = await execDaemon();
    let http = 530;
    const relayed: Request[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      relayed.push(new Request(input, init));
      return new Response(null, {
        status: http,
        headers: {
          location: "https://login.cloudflareaccess.com/cdn-cgi/access/login/test",
          "x-kitshn-reply": relayed.at(-1)?.headers.get("x-kitshn-check") ?? "",
        },
      });
    });
    try {
      await inObject(async (sql) =>
        writeSecret(
          sql,
          await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
          "session-relay-token",
          JSON.stringify({ id: "st-relay", clientId: "relay.access", clientSecret: "relay-secret" }),
        ),
      );

      const generation = crypto.randomUUID();
      const sample = { state: "ready", observedAt: Date.now() + 120000 };
      daemon.send({
        type: "status",
        generation,
        version: "3.0.0",
        os: "linux",
        plugins: [],
        sessionProblem: "DO NOT SHARE",
      });
      daemon.send({ type: "session-health", sample });

      daemon.onRequest(() => ({ intervalMs: 30000, cpuCores: 4, memTotalBytes: 8e9, samples: [] }));
      const stats = async () =>
        expect((await op("owner", "place.stats", { cardId: "vps-1" })).status).toBe(200);
      await stats();
      const before = await op("owner", "state.read", { _passive: true });
      expect(before.body.data).toMatchObject({
        places: expect.arrayContaining([
          expect.objectContaining({
            placeId: "vps-1",
            connected: true,
            checkAllowed: true,
            connection: expect.objectContaining({
              generation,
              tunnel: { state: "ready", observedAt: expect.any(Number) },
              tunnelAgeMs: expect.any(Number),
            }),
          }),
        ]),
      });
      daemon.send({ type: "session-health", sample: { state: "down", observedAt: Date.now() - 120000 } });
      await stats();
      expect((await op("owner", "state.read", { _passive: true })).body.data).toMatchObject({
        places: expect.arrayContaining([
          expect.objectContaining({
            placeId: "vps-1",
            connection: expect.objectContaining({ tunnel: expect.objectContaining({ state: "down" }) }),
          }),
        ]),
      });
      expect(JSON.stringify(before.body)).not.toContain("DO NOT SHARE");
      expect(JSON.stringify((await op("partner", "state.read", { _passive: true })).body)).not.toContain(
        generation,
      );
      const count = () =>
        inObject((sql) =>
          sql
            .exec(
              "SELECT (SELECT COUNT(*) FROM jobs) AS jobs,(SELECT COUNT(*) FROM asks) AS asks,(SELECT COUNT(*) FROM passes) AS passes,(SELECT COUNT(*) FROM wires) AS wires",
            )
            .one(),
        );
      const counts = await count();
      const readiness = async () =>
        (
          await op("owner", "state.readiness", {
            _passive: true,
            call: { op: "exec.run", input: { cardId: "vps-1" } },
          })
        ).body.data;
      expect(await readiness()).toMatchObject({
        decision: "unknown",
        action: "check-route",
        routeScope: { viewer: "owner", generation },
        observedAt: null,
      });
      const check = async (who: "owner" | "partner", id = "vps-1", key = generation) =>
        await (
          await send(who, "/session?check=" + id, {
            method: "POST",
            headers: { "x-kitshn-viewer": who, "x-kitshn-generation": key },
          })
        ).json();
      expect(await check("partner")).toEqual(await check("partner", "missing"));
      expect(await check("owner", "vps-1", "old")).toEqual({ outcome: "unavailable" });
      expect(relayed).toHaveLength(0);
      for (const [code, outcome] of [
        [530, "unreachable"],
        [302, "unavailable"],
        [403, "refused"],
        [204, "reached"],
      ] as const) {
        http = code;
        expect(await check("owner")).toEqual({ outcome, http });
        expect(await readiness()).toMatchObject({ decision: "unknown", observedAt: null });
        await stats();
      }
      expect(relayed).toHaveLength(4);
      for (const req of relayed) {
        expect(req.url).toBe("https://kitshn-s-vps-1.example.com/session");
        expect(req.method).toBe("HEAD");
        expect(req.headers.has("upgrade")).toBe(false);
        expect(req.headers.has("cookie")).toBe(false);
        expect(req.headers.get("x-kitshn-generation")).toBe(generation);
      }
      expect(await count()).toEqual(counts);
    } finally {
      spy.mockRestore();
      await inObject((sql) => sql.exec("DELETE FROM secrets WHERE name = 'session-relay-token'"));
      daemon.socket.close();
    }
  });

  it("relays a browser Session to the session host of the Pass, with the relay token and none of the browser's credentials", async () => {
    const daemon = await execDaemon();
    const relayed: Request[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      relayed.push(new Request(input, init));
      return new Response("relayed");
    });
    try {
      await inObject(async (sql) =>
        writeSecret(
          sql,
          await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
          "session-relay-token",
          JSON.stringify({ id: "st-relay", clientId: "relay.access", clientSecret: "relay-secret" }),
        ),
      );
      const { thumbprint } = await sessionKey();
      const grant = (
        await op("owner", "exec.run", { cardId: "vps-1", argv: ["sh"], stdin: true, key: thumbprint })
      ).body.data as { pass: string };
      const path = `/session?pass=${encodeURIComponent(grant.pass)}`;
      const upgrade = {
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        cookie: "CF_Authorization=x",
      };
      expect((await send("owner", path)).status).toBe(426);
      // A page of another site never opens a Session with the login cookie of the admin host.
      for (const from of [{ origin: "https://evil.example" }, { "sec-fetch-site": "same-site" }])
        expect((await send("owner", path, { headers: { ...upgrade, ...from } })).status).toBe(403);
      // Only the caller of the Pass gets the relay.
      expect((await send("partner", path, { headers: upgrade })).status).toBe(404);
      expect(relayed).toEqual([]);
      expect(await (await send("owner", path, { headers: upgrade })).text()).toBe("relayed");
      const [out] = relayed;
      expect(out?.url).toBe(`https://kitshn-s-vps-1.example.com${path}`);
      expect(Object.fromEntries(out!.headers)).toEqual({
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "cf-access-client-id": "relay.access",
        "cf-access-client-secret": "relay-secret",
      });
    } finally {
      spy.mockRestore();
      await inObject((sql) => sql.exec("DELETE FROM secrets WHERE name = 'session-relay-token'"));
      daemon.socket.close();
    }
  });

  it("relays the Session of a GitHub Actions run on /deploy/session, with its OIDC token only", async () => {
    const daemon = await execDaemon();
    const relayed: Request[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      relayed.push(new Request(input, init));
      return new Response("relayed");
    });
    const shop: VerifiedIdentity = {
      verifier: "repo",
      externalId: "acme/shop",
      passkeyApp: false,
      preview: false,
    };
    try {
      await inObject(async (sql) => {
        await writeSecret(
          sql,
          await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
          "session-relay-token",
          JSON.stringify({ id: "st-relay", clientId: "relay.access", clientSecret: "relay-secret" }),
        );
        putMember(sql, {
          id: "repo:acme/shop",
          kind: "leaf",
          verifier: "repo",
          externalId: "acme/shop",
          body: { name: "acme/shop" },
        });
      });
      const { thumbprint } = await sessionKey();
      const grant = (
        await op("owner", "exec.run", { cardId: "vps-1", argv: ["sh"], stdin: true, key: thumbprint })
      ).body.data as { pass: string };
      // The Pass of a deploy: `deploy.start` answers one to the repo that called it.
      const hash = await passHash(grant.pass);
      await inObject((sql) => sql.exec("UPDATE passes SET caller = 'repo:acme/shop' WHERE hash = ?", hash));
      const path = `/deploy/session?pass=${encodeURIComponent(grant.pass)}`;
      const upgrade = {
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        authorization: "Bearer gh-jwt",
        cookie: "CF_Authorization=x",
      };
      // Access bypasses `/deploy`: a person's token or the dev identity never acts there.
      const githubEnv = { ...v3Env, DEPLOY_OWNER_IDS: "7" };
      expect((await worker.fetch(await request("owner", path, { headers: upgrade }), githubEnv)).status).toBe(
        401,
      );
      expect((await send("dev", path, { headers: upgrade })).status).toBe(401);
      const scopes: unknown[] = [];
      const as =
        (identity: VerifiedIdentity | null): Verify =>
        async (_, scope) => {
          scopes.push(scope);
          return identity;
        };
      const stub = v3Env.KITSHN.getByName("kitshn");
      const relay = (verify: Verify, headers: Record<string, string> = upgrade) =>
        relaySession(new Request(`https://${HOST}${path}`, { headers }), stub, verify, "deploy");
      expect((await relay(as(null))).status).toBe(401);
      // H2, also for a verifier that would take a login on a deploy path.
      expect((await relay(as({ ...shop, verifier: "person", externalId: "owner@example.com" }))).status).toBe(
        403,
      );
      // Only the repo that holds the Pass gets the relay.
      expect((await relay(as({ ...shop, externalId: "acme/other" }))).status).toBe(404);
      expect((await relay(as(shop), { ...upgrade, origin: "https://evil.example" })).status).toBe(403);
      // A plain GET tells the CLI why a dial would fail: here it would pass.
      const { upgrade: _, ...plain } = upgrade;
      expect((await relay(as(shop), plain)).status).toBe(426);
      expect(relayed).toEqual([]);
      expect(await (await relay(as(shop))).text()).toBe("relayed");
      expect(scopes.every((scope) => scope === "deploy")).toBe(true);
      const [out] = relayed;
      expect(out?.url).toBe(
        `https://kitshn-s-vps-1.example.com/session?pass=${encodeURIComponent(grant.pass)}`,
      );
      // The OIDC token and the cookie stay behind; the daemon sees the relay's own service token.
      expect(Object.fromEntries(out!.headers)).toEqual({
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "cf-access-client-id": "relay.access",
        "cf-access-client-secret": "relay-secret",
      });
    } finally {
      spy.mockRestore();
      await inObject((sql) => {
        sql.exec("DELETE FROM secrets WHERE name = 'session-relay-token'");
        deleteMember(sql, "repo:acme/shop");
      });
      daemon.socket.close();
    }
  });

  it("answers the keepalive of a daemon without its message handler", async () => {
    const daemon = await execDaemon();
    try {
      const seen = daemon.messages.length;
      daemon.socket.send(CONNECT_PING);
      expect(await daemon.next("pong", seen)).toEqual({ type: "pong" });
    } finally {
      daemon.socket.close();
    }
  });

  type Grant = { pass: string; jobId: string; placeId: string };
  /** partner runs `exec.run` on vps-1 with no Ask, and reads every key of `my-secrets`. */
  const partnerRuns = () =>
    inObject((sql) => {
      putWire(sql, {
        id: "w-partner-asks",
        targetKind: "card",
        targetId: "vps-1",
        who: "partner",
        level: "control",
        ops: ["exec.run"],
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
      putWire(sql, {
        id: "w-partner-store",
        targetKind: "card",
        targetId: "my-secrets",
        who: "partner",
        level: "control",
        ops: ["secrets.read.*"],
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    });
  /** Waits until the Job row of `jobId` is in `state`. */
  const jobIn = async (jobId: string, state: string) => {
    for (let i = 0; i < 100 && (await jobRow(jobId))?.state !== state; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    return jobRow(jobId);
  };

  it("redeems a Pass only on its machine, before it expires and outside a Pause, with the store keys while their Wire holds", async () => {
    const daemon = await execDaemon();
    await partnerRuns();
    expect(
      (
        await op("owner", "secrets.set", {
          cardId: "my-secrets",
          key: "DB_URL",
          value: "postgres://db",
          preview: false,
        })
      ).status,
    ).toBe(200);
    try {
      const { pair, thumbprint } = await sessionKey();
      const call = async (more: object = {}) =>
        (
          await op("partner", "exec.run", {
            cardId: "vps-1",
            argv: ["psql"],
            env: { A: "1" },
            secrets: ["my-secrets"],
            key: thumbprint,
            ...more,
          })
        ).body.data as Grant;
      // The store keys join the caller's own variables at the redeem, never before.
      const grant = await call();
      expect(await redeem(daemon, grant, pair, "n1")).toMatchObject({
        ok: true,
        job: { spec: { env: { DB_URL: "postgres://db", A: "1" } } },
      });
      // A store says nothing about how programs start, unless the caller names the key or sets the variable.
      const steering = { cardId: "my-secrets", key: "NODE_OPTIONS", preview: false };
      expect((await op("owner", "secrets.set", { ...steering, value: "--trace" })).status).toBe(200);
      expect(await redeem(daemon, await call(), pair, "s1")).toMatchObject({
        ok: false,
        error: expect.stringContaining("The stores give NODE_OPTIONS, which changes how programs start"),
      });
      expect(await redeem(daemon, await call({ allowKeys: ["NODE_OPTIONS"] }), pair, "s2")).toMatchObject({
        ok: true,
        job: { spec: { env: { NODE_OPTIONS: "--trace", A: "1" } } },
      });
      expect(await redeem(daemon, await call({ env: { NODE_OPTIONS: "" } }), pair, "s3")).toMatchObject({
        ok: true,
        job: { spec: { env: { NODE_OPTIONS: "" } } },
      });
      expect((await op("owner", "secrets.delete", steering)).status).toBe(200);
      // Another machine gets the answer of an unknown Pass.
      const other = await call();
      expect(
        await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (_, durable) =>
          redeemPass(
            durable.storage,
            "vps-2" as never,
            { passId: other.pass, nonce: "n2", proof: { signature: "", jwk: {} } },
            Date.now(),
            {
              inject: async () => ({ values: {}, secretKeys: [] }),
              holds: async () => () => false,
              goesOn: async () => () => false,
            },
          ),
        ),
      ).toEqual({ ok: false, error: "No such Pass on this machine." });
      const late = await call();
      await inObject((sql) =>
        sql.exec("UPDATE passes SET expires_at = ? WHERE job_id = ?", Date.now() - 1, late.jobId),
      );
      expect(await redeem(daemon, late, pair, "n3")).toMatchObject({ ok: false, error: "The Pass expired." });
      // A5: the next Pass prunes the expired one, and the Job of a Pass that no daemon redeemed ends as canceled.
      const paused = await call();
      expect(await jobRow(late.jobId)).toMatchObject({ state: "canceled", endedAt: expect.any(Number) });
      await op("owner", "pause.set", { paused: true });
      expect(await redeem(daemon, paused, pair, "n4")).toMatchObject({
        ok: false,
        error: expect.stringContaining("paused"),
      });
      await op("owner", "pause.set", { paused: false });
      const revoked = await call();
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id = 'w-partner-store'"));
      expect(await redeem(daemon, revoked, pair, "n5")).toMatchObject({
        ok: false,
        error: "The Wire of this Session is gone.",
      });

      // The alarm prunes too, so a Job never waits for the next Pass; a redeemed Pass leaves its Job as it is.
      await inObject((sql) =>
        sql.exec(
          "UPDATE passes SET expires_at = ? WHERE job_id IN (?, ?)",
          Date.now() - 1,
          revoked.jobId,
          grant.jobId,
        ),
      );
      expect((await jobRow(revoked.jobId))?.state).toBe("queued");
      await runAlarm(v3Env.KITSHN.getByName("kitshn"));
      expect(await jobRow(revoked.jobId)).toMatchObject({ state: "canceled", endedAt: expect.any(Number) });
      expect((await jobRow(grant.jobId))?.state).toBe("queued");
      expect(
        await inObject((sql) =>
          sql.exec("SELECT hash FROM passes WHERE job_id = ?", revoked.jobId).toArray(),
        ),
      ).toEqual([]);
    } finally {
      await op("owner", "pause.set", { paused: false });
      await op("owner", "secrets.delete", { cardId: "my-secrets", key: "DB_URL", preview: false });
      await dropWires();
      daemon.socket.close();
    }
  });

  it("marks the dial Sessions of a daemon lost when it comes back with a new bootId, and leaves Jobs with a shim", async () => {
    const status = (bootId: string) => ({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [],
      user: "kitshn",
      bootId,
    });
    let daemon = await execDaemon();
    daemon.onRequest((message) => (message.type === "job-start" ? {} : new Error("no")));
    try {
      daemon.send(status("boot-1"));
      const { pair, thumbprint } = await sessionKey();
      const forward = (await op("owner", "exec.forward", { cardId: "vps-1", port: 5432, key: thumbprint }))
        .body.data as Grant;
      expect((await redeem(daemon, forward, pair, "n")).ok).toBe(true);
      daemon.send({ type: "job-report", jobId: forward.jobId, event: { kind: "start" } });
      const detached = (
        await op("owner", "exec.run", { cardId: "vps-1", argv: ["sleep", "9"], detach: true })
      ).body.data as { jobId: string };
      expect((await jobIn(forward.jobId, "running"))?.state).toBe("running");
      expect((await jobRow(detached.jobId))?.state).toBe("running");
      // The same daemon process reconnects: nothing ends.
      daemon.socket.close();
      daemon = await execDaemon();
      daemon.send(status("boot-1"));
      await received(daemon.socket);
      expect((await jobRow(forward.jobId))?.state).toBe("running");
      // A new process: its dial Session is gone, and the job-shim of the detached Job reports for itself.
      daemon.send(status("boot-2"));
      expect(await jobIn(forward.jobId, "lost")).toMatchObject({
        state: "lost",
        endedAt: expect.any(Number),
      });
      expect((await jobRow(detached.jobId))?.state).toBe("running");
    } finally {
      daemon.socket.close();
    }
  });

  /** Cloudflare answers with the service token of `machine2`, so `connect("machine2")` is the new computer. */
  const cloudflareGives = (clientId: string) =>
    runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) => {
      const answers: Readonly<Record<string, unknown>> = {
        "POST /accounts/acct/access/service_tokens": { id: "st-2", client_id: clientId, client_secret: "s" },
        "POST /accounts/acct/cfd_tunnel": { id: "tun-2" },
        "GET /accounts/acct/cfd_tunnel/tun-2/token": "tunnel-token",
      };
      const account = {
        accountId: "acct",
        call: async (method: string, path: string) => answers[`${method} ${path}`] ?? {},
      };
      return vi
        .spyOn(instance as unknown as { accountApi: () => unknown }, "accountApi")
        .mockReturnValue(account);
    });
  const closeOf = (socket: WebSocket) =>
    new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve(event.code);
      });
    });
  const isConnected = async () =>
    ((await (await send("owner", "/api/plugins")).json()) as PluginsList).machines.find(
      (each) => each.placeId === "vps-1",
    )?.connected;

  it("lets another computer take the place of a machine: the old one is out at once, and its Jobs and apps are not on the new one", async () => {
    const old = await execDaemon();
    old.onRequest((message) => (message.type === "job-start" ? {} : new Error("no")));
    await inObject((sql) =>
      sql.exec(
        "UPDATE card_capabilities SET config=json_set(config,'$.deploy',json('{}')) WHERE card_id='groceries' AND capability='workload'",
      ),
    );
    await inObject((sql) =>
      putPluginKv(sql, "deploy-place", "groceries", new TextEncoder().encode("vps-1").buffer),
    );
    const spy = await cloudflareGives(MACHINE2_CLIENT_ID);
    let next: Awaited<ReturnType<typeof connect>> | null = null;
    try {
      const running = (await op("owner", "exec.run", { cardId: "vps-1", argv: ["sleep", "9"], detach: true }))
        .body.data as { jobId: string };
      const joined = await op("owner", "machine.join", { placeId: "vps-1" });
      const code = (joined.body.data as { token: string }).token;
      expect(await isConnected()).toBe(true);

      const closed = closeOf(old.socket);
      const key = await newMachineKey();
      const traded = await worker.fetch(
        new Request(`https://${HOST}/join/exchange`, {
          method: "POST",
          body: JSON.stringify({ code, publicKey: key.x }),
        }),
        v3Env,
      );
      expect(traded.status).toBe(200);
      expect(await closed).toBe(4005);
      expect(await isConnected()).toBe(false);
      // The old computer comes back with the credentials that it still has.
      expect((await send("machine", "/connect", { headers: { upgrade: "websocket" } })).status).toBe(403);

      next = await connect("machine2");
      await answer(next, key, V3_PROTOCOL);
      const status = { type: "status", version: "3.0.0", os: "linux", plugins: [], bootId: "new-boot" };
      next.send({ ...status, installation: "new-computer" });
      expect((await jobIn(running.jobId, "lost"))?.state).toBe("lost");
      const placed = async () => (await state("owner")).placements["groceries"];
      expect(await placed()).toMatchObject({ lastDeploy: null, deployed: false, missing: true });
      // The releases stayed on the old computer, so a redeploy never asks the new one to start one of them.
      expect(
        await inObject((sql) => getCard(sql, "groceries")?.capabilities.workload?.config),
      ).not.toHaveProperty("deploy");
      // A restart of the same computer changes nothing, and a report of the app from there finds it.
      next.send({ ...status, bootId: "next-boot", installation: "new-computer" });
      await received(next.socket);
      expect((await placed())?.missing).toBe(true);
      const exposure = {
        kind: "tunnel",
        cardId: "groceries",
        hostname: "groceries.example.com",
        service: { kind: "port", port: 3000 },
      };
      next.send({ type: "exposures", plugin: "compose", exposures: [exposure] });
      await next.next("exposure-result");
      expect(await placed()).toMatchObject({ lastDeploy: "vps-1", deployed: true });
    } finally {
      spy.mockRestore();
      await inObject((sql) => {
        deletePluginKv(sql, "deploy-place", "groceries");
        sql.exec("DELETE FROM meta WHERE key IN ('daemon-boot:vps-1','daemon-installation:vps-1')");
      });
      old.socket.close();
      next?.socket.close();
    }
  });

  it.each([true, false])(
    "ends what a computer opened on another machine, for itself and for its agents, once it is out (cut off: %s)",
    async (cutOff) => {
      const daemon = await execDaemon();
      const key2 = await addSecondMachine();
      const spy = await cloudflareGives("third.access");
      const agent = async (name: string, input: unknown) => {
        const claim = { placeId: "vps-2", plugin: "t3", subject: "helper" };
        const response = await send("machine2", `/op/${name}`, {
          method: "POST",
          headers: { "x-kitshn-attest": (await signAttestation(key2, claim, Date.now())).token },
          body: JSON.stringify(input),
        });
        return (await response.json()) as { data: Grant };
      };
      try {
        // The first call makes the Member of the agent.
        await agent("ask.cancel", { askId: "none" });
        await inObject((sql) => {
          const helper = findLeaf(loadGraph(sql), "place", "vps-2/t3:helper")!;
          for (const who of ["vps-2", helper])
            putWire(sql, { ...shareWire("vps-1"), id: `w-${who}`, who, level: "control" });
        });
        const { pair, thumbprint } = await sessionKey();
        const input = { cardId: "vps-1", argv: ["top"], key: thumbprint };
        const own = (await op("machine2", "exec.run", input)).body.data as Grant;
        const opened = (await agent("exec.run", input)).data;
        const unused = (await agent("exec.run", input)).data;
        const other = (await op("owner", "exec.run", input)).body.data as Grant;
        for (const [index, grant] of [own, opened, other].entries()) {
          expect((await redeem(daemon, grant, pair, `n${index}`)).ok).toBe(true);
          daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "start" } });
          expect((await jobIn(grant.jobId, "running"))?.state).toBe("running");
        }
        const seen = daemon.messages.length;
        const joined = await op("owner", "machine.join", { placeId: "vps-2", ...(cutOff ? { cutOff } : {}) });
        if (!cutOff) {
          // A code alone ends nothing.
          expect((await redeem(daemon, own, pair, "n0")).ok).toBe(true);
          const body = {
            code: (joined.body.data as { token: string }).token,
            publicKey: (await newMachineKey()).x,
          };
          const traded = await worker.fetch(
            new Request(`https://${HOST}/join/exchange`, { method: "POST", body: JSON.stringify(body) }),
            v3Env,
          );
          expect(traded.status).toBe(200);
        }
        const closed = (await daemon.next("sessions-close", seen)) as unknown as { jobIds: string[] };
        expect(closed.jobIds.toSorted()).toEqual([own.jobId, opened.jobId].toSorted());
        expect((await redeem(daemon, unused, pair, "late")).ok).toBe(false);
      } finally {
        spy.mockRestore();
        await inObject((sql) => sql.exec("DELETE FROM wires WHERE id LIKE 'w-%vps-2%'"));
        daemon.socket.close();
      }
    },
  );

  it.each([
    ["machine", "exec.run"],
    ["agent", "exec.run"],
    ["machine", "compose.logs_live"],
  ])(
    "gives a request of the old computer (%s, %s) no Pass when another one took its place meanwhile",
    async (who, name) => {
      const daemon = await execDaemon([
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [{ name: "compose.logs_live", mode: "session", level: "use" }],
        },
      ]);
      await waitDaemonStatus("vps-1");
      const key2 = await addSecondMachine();
      const spy = await cloudflareGives("third.access");
      const { thumbprint } = await sessionKey();
      const run = async () => {
        const claim = { placeId: "vps-2", plugin: "t3", subject: "helper" };
        const attest = { "x-kitshn-attest": (await signAttestation(key2, claim, Date.now())).token };
        return send("machine2", `/op/${name}`, {
          method: "POST",
          headers: who === "agent" ? attest : {},
          body: JSON.stringify(
            name === "exec.run"
              ? { cardId: "vps-1", argv: ["top"], key: thumbprint }
              : { cardId: "groceries", key: thumbprint },
          ),
        });
      };
      const counts = () =>
        inObject((sql) =>
          sql
            .exec("SELECT (SELECT count(*) FROM passes) AS passes, (SELECT count(*) FROM jobs) AS jobs")
            .one(),
        );
      const traded = Promise.withResolvers<void>();
      let hold: { mockRestore: () => void } | null = null;
      try {
        await run();
        await inObject((sql) => {
          const member = findLeaf(loadGraph(sql), "place", who === "agent" ? "vps-2/t3:helper" : "vps-2")!;
          for (const cardId of ["vps-1", "groceries"])
            putWire(sql, { ...shareWire(cardId), id: `w-old-${cardId}`, who: member, level: "control" });
        });
        expect((await run()).status).toBe(200);
        const joined = await op("owner", "machine.join", { placeId: "vps-2" });
        const before = await counts();
        let signedIn = false;
        // The request signed in, and waits before the rule.
        hold = await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) => {
          const object = instance as unknown as { askKey: () => Promise<unknown> };
          const askKey = object.askKey.bind(instance);
          return vi.spyOn(object, "askKey").mockImplementationOnce(async () => {
            signedIn = true;
            await traded.promise;
            return askKey();
          });
        });
        const late = run();
        await until(() => signedIn, "the request");
        const body = {
          code: (joined.body.data as { token: string }).token,
          publicKey: (await newMachineKey()).x,
        };
        const trade = await worker.fetch(
          new Request(`https://${HOST}/join/exchange`, { method: "POST", body: JSON.stringify(body) }),
          v3Env,
        );
        expect(trade.status).toBe(200);
        traded.resolve();
        const answer = await late;
        expect(answer.status).toBe(403);
        expect(await answer.text()).toContain("Another computer took the place of this machine");
        expect(await counts()).toEqual(before);
      } finally {
        traded.resolve();
        hold?.mockRestore();
        spy.mockRestore();
        await inObject((sql) => sql.exec("DELETE FROM wires WHERE id LIKE 'w-old-%'"));
        daemon.socket.close();
      }
    },
  );

  it("closes the Sessions of a lost computer while Cloudflare still makes the next token", async () => {
    const daemon = await execDaemon();
    await addSecondMachine();
    const made = Promise.withResolvers<void>();
    let asked = false;
    const spy = await runInDurableObject(v3Env.KITSHN.getByName("kitshn"), (instance) =>
      vi.spyOn(instance as unknown as { accountApi: () => unknown }, "accountApi").mockReturnValue({
        accountId: "acct",
        call: async (method: string, path: string) => {
          if (method !== "POST" || !path.endsWith("/access/service_tokens")) return {};
          asked = true;
          await made.promise;
          return { id: "st-3", client_id: "third.access", client_secret: "test" };
        },
      }),
    );
    try {
      await inObject((sql) =>
        putWire(sql, { ...shareWire("vps-1"), id: "w-lost", who: "vps-2", level: "control" }),
      );
      const { pair, thumbprint } = await sessionKey();
      const input = { cardId: "vps-1", argv: ["top"], key: thumbprint };
      const grant = (await op("machine2", "exec.run", input)).body.data as Grant;
      expect((await redeem(daemon, grant, pair, "n")).ok).toBe(true);
      daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "start" } });
      expect((await jobIn(grant.jobId, "running"))?.state).toBe("running");
      const seen = daemon.messages.length;
      let answered = false;
      const cut = op("owner", "machine.join", { placeId: "vps-2", cutOff: true }).finally(
        () => (answered = true),
      );
      await until(() => asked, "the call to Cloudflare");
      expect((await daemon.next("sessions-close", seen)) as unknown).toMatchObject({ jobIds: [grant.jobId] });
      expect(answered).toBe(false);
      made.resolve();
      expect((await cut).status).toBe(200);
    } finally {
      made.resolve();
      spy.mockRestore();
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id = 'w-lost'"));
      daemon.socket.close();
    }
  });

  it("hears nothing about the computer from a daemon that names no installation", async () => {
    const daemon = await execDaemon();
    const status = { type: "status", version: "3.0.0", os: "linux", plugins: [] };
    try {
      daemon.send({ ...status, bootId: "boot-1", installation: "same-folder" });
      await received(daemon.socket);
      await inObject((sql) => {
        deletePluginKv(sql, "missing-app", "groceries");
        putPluginKv(sql, "deploy-place", "groceries", new TextEncoder().encode("vps-1").buffer);
      });
      const placed = async () => (await state("owner")).placements["groceries"];
      for (const next of [{ bootId: "older-daemon" }, { bootId: "boot-3", installation: "same-folder" }]) {
        daemon.send({ ...status, ...next });
        await received(daemon.socket);
        expect(await placed()).toMatchObject({ lastDeploy: "vps-1", deployed: true });
      }
      daemon.send({ ...status, bootId: "boot-4", installation: "other-folder" });
      await received(daemon.socket);
      expect(await placed()).toMatchObject({ deployed: false, missing: true });
    } finally {
      await inObject((sql) => {
        for (const kind of ["deploy-place", "missing-app"]) deletePluginKv(sql, kind, "groceries");
        sql.exec("DELETE FROM meta WHERE key IN ('daemon-boot:vps-1','daemon-installation:vps-1')");
      });
      daemon.socket.close();
    }
  });

  it("cuts a lost computer off before another one joins", async () => {
    const old = await execDaemon();
    const spy = await cloudflareGives(MACHINE2_CLIENT_ID);
    try {
      const closed = closeOf(old.socket);
      expect((await op("owner", "machine.join", { placeId: "vps-1", cutOff: true })).status).toBe(200);
      expect(await closed).toBe(4005);
      expect(await isConnected()).toBe(false);
      expect((await send("machine", "/connect", { headers: { upgrade: "websocket" } })).status).toBe(403);
    } finally {
      spy.mockRestore();
      old.socket.close();
    }
  });

  it("closes on reconnect the Sessions whose Wire went while the daemon was away, once, and counts a deleted store as a revoke", async () => {
    let daemon = await execDaemon();
    await partnerRuns();
    await inObject((sql) => {
      putCard(sql, storeCard("tmp-store", { capabilities: { values_meta: {} } }));
      putWire(sql, {
        id: "w-partner-tmp",
        targetKind: "card",
        targetId: "tmp-store",
        who: "partner",
        level: "control",
        ops: ["secrets.read.*"],
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    });
    try {
      const { pair, thumbprint } = await sessionKey();
      const open = async (secrets: string[], nonce: string) => {
        const grant = (
          await op("partner", "exec.run", { cardId: "vps-1", argv: ["top"], secrets, key: thumbprint })
        ).body.data as Grant;
        expect((await redeem(daemon, grant, pair, nonce)).ok).toBe(true);
        daemon.send({ type: "job-report", jobId: grant.jobId, event: { kind: "start" } });
        expect((await jobIn(grant.jobId, "running"))?.state).toBe("running");
        return grant;
      };
      // A store that goes away closes the Session of its Job, and the push to the daemons still runs.
      const stored = await open(["tmp-store"], "s1");
      const seen = daemon.messages.length;
      // Exercise the actual deletion. A later unrelated rename no longer invalidates the machine policy.
      expect((await op("owner", "card.delete", { cardId: "tmp-store" })).status).toBe(200);
      expect(await daemon.next("sessions-close", seen)).toEqual({
        type: "sessions-close",
        jobIds: [stored.jobId],
        reason: "revoked",
      });

      // The Wire goes while the daemon is away: the close waits for its reconnect.
      const grant = await open([], "s2");
      daemon.socket.close();
      for (let i = 0; i < 100; i++) {
        const list = (await (await send("owner", "/api/plugins")).json()) as PluginsList;
        if (!list.machines.find((each) => each.placeId === "vps-1")?.connected) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await op("owner", "wire.delete", { wireId: "w-partner-asks" })).status).toBe(200);
      daemon = await execDaemon();
      expect(await daemon.next("sessions-close")).toEqual({
        type: "sessions-close",
        jobIds: [grant.jobId],
        reason: "revoked",
      });
      // Once: the next graph change closes nothing again.
      const backgroundDone = await watchBackground(v3Env.KITSHN.getByName("kitshn"));
      const after = daemon.messages.length;
      expect((await op("owner", "room.rename", { roomId: "databases", name: "Databases" })).status).toBe(200);
      await backgroundDone();
      await received(daemon.socket);
      expect(daemon.messages.slice(after).filter((message) => message.type === "sessions-close")).toEqual([]);
    } finally {
      await inObject((sql) => {
        sql.exec("DELETE FROM wires WHERE id = 'w-partner-tmp'");
        sql.exec("DELETE FROM cards WHERE id = 'tmp-store'");
      });
      await op("owner", "room.rename", { roomId: "databases", name: "Databases" });
      await dropWires();
      daemon.socket.close();
    }
  });

  it("starts a Job on approval only for the call that the Ask bound, while its caller holds the Wire and kitshn runs (K-1780)", async () => {
    const daemon = await execDaemon();
    daemon.onRequest((message) => (message.type === "job-start" ? {} : new Error("no")));
    await askingWires(["exec.run"]);
    const stored = (askId: string) =>
      inObject(
        (sql) =>
          JSON.parse(sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id = ?", askId).one().spec) as {
            run?: { op: string; input: Record<string, unknown> };
          },
      );
    const starts = () => daemon.messages.filter((message) => message.type === "job-start").length;
    try {
      const call = { cardId: "vps-1", argv: ["backup.sh"], detach: true };
      // A raw variable stays out of the Ask, so its approval starts nothing: the caller sends the call again.
      const withEnv = askIdOf(await op("partner", "exec.run", { ...call, env: { A: "1" } }));
      expect((await stored(withEnv)).run).toBeUndefined();
      expect((await approveOnce(withEnv)).status).toBe(200);
      expect(starts()).toBe(0);

      // The Ask keeps the input that its binding covers, as kitshn decoded it, never the raw input.
      const asked = askIdOf(await op("partner", "exec.run", { ...call, junk: "x" }));
      expect((await stored(asked)).run).toEqual({
        op: "exec.run",
        input: {
          cardId: "vps-1",
          argv: ["backup.sh"],
          env: {},
          cwd: null,
          secrets: [],
          stdin: false,
          detach: true,
        },
        placeId: "vps-1",
        passkey: false,
        preview: false,
      });
      // A changed stored call does not start: its binding is no longer the one that the approver saw.
      await inObject((sql) =>
        sql.exec(
          `UPDATE asks SET spec = json_set(spec, '$.run.input.argv', json('["rm","-rf","/"]')) WHERE id = ?`,
          asked,
        ),
      );
      const changed = await approveOnce(asked);
      expect([changed.status, JSON.stringify(changed.body)]).toEqual([
        403,
        expect.stringContaining("Something that this request decides on changed"),
      ]);
      expect(starts()).toBe(0);

      // A Pause ends the request, and Resume does not bring it back.
      const inPause = askIdOf(await op("partner", "exec.run", call));
      await op("owner", "pause.set", { paused: true });
      expect((await approveOnce(inPause)).status).toBe(423);
      await op("owner", "pause.set", { paused: false });
      const over = await approveOnce(inPause);
      expect([over.status, JSON.stringify(over.body)]).toEqual([
        400,
        expect.stringContaining("This request ended with a Pause"),
      ]);
      // Once the caller's Wire is gone, the approval starts nothing.
      const after = askIdOf(await op("partner", "exec.run", call));
      await inObject((sql) => sql.exec("DELETE FROM wires WHERE id = 'w-partner-asks'"));
      const gone = await approveOnce(after);
      expect([gone.status, JSON.stringify(gone.body)]).toEqual([
        403,
        expect.stringContaining("Something that this request decides on changed"),
      ]);
      expect(starts()).toBe(0);
    } finally {
      await op("owner", "pause.set", { paused: false });
      await dropWires();
      daemon.socket.close();
    }
  });

  it("refuses the re-send of an approved Action once its params, cwd, stores, stdin or the Action itself change", async () => {
    const daemon = await execDaemon();
    // A control Action: partner runs `use` Actions of groceries through the household with no Ask.
    const restart = {
      title: "Restart",
      level: "control",
      run: ["docker", "compose", "restart", "{service}"],
      service: "web",
      params: { service: { type: "enum", values: ["web", "worker"] } },
    };
    const before = await inObject((sql) => getCard(sql, "groceries"));
    const setActions = (actions: unknown) =>
      inObject((sql) => putCard(sql, withCapability(before!, "actions", actions as JsonObject)));
    await setActions({ restart });
    await askingWires(["action.restart"], "groceries");
    try {
      const { thumbprint } = await sessionKey();
      const base = { cardId: "groceries", params: { service: "web" }, key: thumbprint };
      for (const route of ["action.run", "action.restart"]) {
        const mixed = await op("partner", route, { ...base, action: "restart", body: { quantity: 2 } });
        expect(mixed.status).toBe(400);
      }
      const asked = await op("partner", "action.restart", base);
      expect(asked.status).toBe(202);
      const view = (await (
        await send("owner", `/api/asks/${String((asked.body as { askId?: string }).askId)}`)
      ).json()) as { text: string };
      expect(view.text).toContain("run the Action restart (docker compose restart web)");
      expect((await approveOnce((asked.body as { askId?: string }).askId)).status).toBe(200);
      for (const changed of [
        { params: { service: "worker" } },
        { cwd: "/srv" },
        { secrets: ["my-secrets"] },
        { stdin: true },
      ]) {
        const resent = await op("partner", "action.restart", { ...base, ...changed });
        expect([JSON.stringify(changed), resent.status]).toEqual([JSON.stringify(changed), 202]);
      }
      // A redeploy that changes the Action changes what the approval covered.
      await setActions({ restart: { ...restart, run: ["docker", "compose", "kill", "{service}"] } });
      expect((await op("partner", "action.restart", base)).status).toBe(202);
      await setActions({ restart });
      expect((await op("partner", "action.restart", base)).status).toBe(200);
    } finally {
      await inObject((sql) => putCard(sql, before!));
      await dropWires();
      daemon.socket.close();
    }
  });

  it("an app that moved to another machine ends an approved command, and a new version of it does not (#786)", async () => {
    const daemon = await execDaemon();
    const before = (await inObject((sql) => getCard(sql, "groceries")))!;
    const restart = { title: "Restart", level: "control", run: ["uptime"] };
    const other = { ...restart, run: ["hostname"] };
    const app = withCapability(before, "actions", { restart });
    const put = (change: Partial<typeof before>) => inObject((sql) => putCard(sql, { ...app, ...change }));
    await inObject((sql) => putCard(sql, storeCard("other-box", { capabilities: { place: {} } })));
    await put({});
    await askingWires(["action.restart"], "groceries");
    try {
      const { thumbprint } = await sessionKey();
      const run = () => op("partner", "action.restart", { cardId: "groceries", key: thumbprint });
      const askId = askIdOf(await run());
      expect((await approveOnce(askId)).status).toBe(200);
      const next = async () => (await op("partner", "ask.read", { askId })).body.data;
      // A release brings another address, other notes and another Action beside this one.
      const released = withCapability(withCapability(app, "actions", { restart, other }), "workload", {
        ...app.capabilities["workload"]!.config,
        hostname: "new.example.com",
      });
      await put({ ...released, notes: "new" });
      expect(await next()).toMatchObject({ state: "approved", nextAction: { kind: "retryExact" } });
      await put({ placeId: "other-box" });
      expect(await next()).toMatchObject({ state: "expired", nextAction: { kind: "resubmit" } });
      const again = await run();
      expect([again.status, askIdOf(again) === askId]).toEqual([202, false]);
      expect(daemon.messages.some((message) => message.type === "job-start")).toBe(false);
    } finally {
      await inObject((sql) => {
        putCard(sql, before);
        sql.exec("DELETE FROM cards WHERE id='other-box'");
      });
      await dropWires();
      daemon.socket.close();
    }
  });

  it("defines Actions only by a deploy or actions.configure, runs a service only on Compose apps, and gives them only store keys that leave the host alone (A1, A2)", async () => {
    const daemon = await execDaemon();
    daemon.onRequest((message) =>
      message.type === "job-start" ? { code: 0, signal: null, stdout: "", stderr: "", truncated: false } : {},
    );
    const restart = { title: "Restart", level: "use", run: ["docker", "compose", "restart"], service: "web" };
    const before = await inObject((sql) => getCard(sql, "groceries"));
    await inObject((sql) => {
      putCard(sql, withCapability(before!, "actions", { restart }));
      putCard(
        sql,
        storeCard("t3-box", {
          placeId: "vps-1",
          capabilities: { "external:t3": { type: "t3-app" }, actions: { restart } },
        }),
      );
      putCard(sql, storeCard("action-store", { capabilities: { values_meta: {} } }));
    });
    try {
      // No kernel op writes Actions.
      for (const [name, input] of [
        [
          "card.create",
          { name: "app", roomId: PRIVATE_ROOM_ID, placeId: null, capabilities: { actions: {} } },
        ],
        ["card.set_capability", { cardId: "groceries", capability: "actions", config: { restart } }],
      ] as const) {
        const refused = await op("owner", name, input);
        expect([refused.status, JSON.stringify(refused.body)]).toEqual([
          400,
          expect.stringContaining(`The actions capability comes from actions.*, not from ${name}.`),
        ]);
      }
      // Only a Compose app runs an Action in a service.
      const notApp = await op("owner", "action.restart", { cardId: "t3-box", wait: true });
      expect([notApp.status, JSON.stringify(notApp.body)]).toEqual([
        400,
        expect.stringContaining("Compose app"),
      ]);
      // An Action takes no env from its caller.
      expect(
        (await op("owner", "action.restart", { cardId: "groceries", env: { A: "1" }, wait: true })).status,
      ).toBe(400);
      // A store key that steers the host never reaches an Action, at the start or at the redeem.
      await op("owner", "secrets.set", { cardId: "action-store", key: "TOKEN", value: "t", preview: false });
      expect(
        (await op("owner", "action.restart", { cardId: "groceries", secrets: ["action-store"], wait: true }))
          .status,
      ).toBe(200);
      expect(daemon.messages.filter((message) => message.type === "job-start").at(-1)).toMatchObject({
        spec: { kind: "action", env: { TOKEN: "t" } },
      });
      await op("owner", "secrets.set", {
        cardId: "action-store",
        key: "LD_PRELOAD",
        value: "/x.so",
        preview: false,
      });
      const waited = await op("owner", "action.restart", {
        cardId: "groceries",
        secrets: ["action-store"],
        wait: true,
      });
      expect([waited.status, JSON.stringify(waited.body)]).toEqual([
        400,
        expect.stringContaining("LD_PRELOAD"),
      ]);
      // `kitshn do` has no --allow, so the refusal does not send anybody there.
      await op("owner", "secrets.delete", { cardId: "action-store", key: "LD_PRELOAD", preview: false });
      const editor = { cardId: "action-store", key: "EDITOR", preview: false };
      await op("owner", "secrets.set", { ...editor, value: "vi" });
      const refused = await op("owner", "action.restart", {
        cardId: "groceries",
        secrets: ["action-store"],
        wait: true,
      });
      expect(JSON.stringify(refused.body)).toMatch(/EDITOR, which changes(?!.*--allow)/);
      await op("owner", "secrets.delete", editor);
      await op("owner", "secrets.set", {
        cardId: "action-store",
        key: "LD_PRELOAD",
        value: "/x.so",
        preview: false,
      });
      const { pair, thumbprint } = await sessionKey();
      const grant = (
        await op("owner", "action.restart", {
          cardId: "groceries",
          secrets: ["action-store"],
          key: thumbprint,
        })
      ).body.data as Grant;
      expect(await redeem(daemon, grant, pair, "n")).toMatchObject({
        ok: false,
        error: expect.stringContaining("LD_PRELOAD"),
      });
      // The refusal comes before the use of the Pass, so its expiry still ends the Job.
      expect(
        await inObject((sql) =>
          sql.exec("SELECT used_nonce FROM passes WHERE job_id = ?", grant.jobId).one(),
        ),
      ).toEqual({ used_nonce: null });
    } finally {
      await inObject((sql) => {
        putCard(sql, before!);
        sql.exec("DELETE FROM \"values\" WHERE card_id = 'action-store'");
        sql.exec("DELETE FROM cards WHERE id IN ('t3-box', 'action-store')");
      });
      daemon.socket.close();
    }
  });

  it("rejects root, another SSH user or an invalid key before approval or a Job", async () => {
    const rootDaemon = await execDaemon([], "root");
    await askingWires(["exec.ssh"]);
    const jobs = () => inObject((sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM jobs").one().n);
    try {
      const { thumbprint } = await sessionKey();
      const good =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
      const root = await op("owner", "exec.ssh", {
        cardId: "vps-1",
        user: "root",
        sshPublicKey: good,
        key: thumbprint,
      });
      expect([root.status, JSON.stringify(root.body)]).toEqual([
        403,
        expect.stringContaining("never logs in as root"),
      ]);
      rootDaemon.socket.close();
      const daemon = await execDaemon();
      try {
        const count = await jobs();
        const other = await op("partner", "exec.ssh", {
          cardId: "vps-1",
          user: "deploy",
          sshPublicKey: good,
          key: thumbprint,
        });
        expect(other.status).toBe(403);
        expect(JSON.stringify(other.body)).toContain("daemon's user kitshn only, not deploy");
        // The type alone, with no key after it.
        const bad = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 me@laptop";
        const owner = await op("owner", "exec.ssh", {
          cardId: "vps-1",
          user: "kitshn",
          sshPublicKey: bad,
          key: thumbprint,
        });
        expect(owner.status).toBe(400);
        // partner would make an Ask: none comes for a call that can only fail.
        const partner = await op("partner", "exec.ssh", {
          cardId: "vps-1",
          user: "kitshn",
          sshPublicKey: bad,
          key: thumbprint,
        });
        expect(partner.status).toBe(400);
        expect(await jobs()).toBe(count);
        expect(
          await inObject((sql) =>
            sql
              .exec(
                "SELECT id FROM asks WHERE caller = 'partner' AND shape = 'exec.ssh' AND state = 'pending'",
              )
              .toArray(),
          ),
        ).toEqual([]);
      } finally {
        daemon.socket.close();
      }
    } finally {
      await dropWires();
      rootDaemon.socket.close();
    }
  });
});

describe("machine metrics and Compose health (protocol 4.1)", () => {
  /** A daemon of protocol 4.1 that answers every `stats` request with `data`. */
  async function statsDaemon(protocol = V3_PROTOCOL) {
    const key = await seedWithMachine();
    const daemon = await connect();
    await answer(daemon, key, protocol);
    daemon.send({ type: "status", version: "3.0.0", os: "linux", plugins: [] });
    daemon.socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.type !== "stats") return;
      const target = message["target"] as { kind: string };
      daemon.send({
        type: "result",
        id: message["id"],
        ok: true,
        data:
          target.kind === "place"
            ? { intervalMs: 30_000, cpuCores: 4, memTotalBytes: 8e9, samples: [] }
            : {
                intervalMs: 180_000,
                samples: [{ at: Date.now(), cpuPct: 12, memUsedBytes: 1e6, memLimitBytes: 0 }],
                containers: [],
                health: null,
                previewLimits: null,
              },
      });
    });
    await daemon.next("grants");
    return daemon;
  }

  it("answers compose.stats and place.stats at view from the daemon, with the deploys of the window", async () => {
    const daemon = await statsDaemon();
    const object = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(object, (_, durable) => {
      durable.storage.sql.exec(
        `INSERT INTO jobs (id, place_id, card_id, kind, caller, state, progress, summary, created_at)
         VALUES ('deploy-1', 'vps-1', 'groceries', 'deploy', 'owner', 'succeeded', NULL, NULL, ?)`,
        Date.now() - 60_000,
      );
    });
    // partner sees `groceries` through the household set, but not the machine.
    const stats = await op("partner", "compose.stats", { cardId: "groceries", window: "6h" });
    expect(stats.status).toBe(200);
    expect(stats.body.data).toMatchObject({
      cardId: "groceries",
      placeId: "vps-1",
      window: "6h",
      intervalMs: 180_000,
      // The tests share one object, so other deploys of groceries can be in the window too.
      deploys: expect.arrayContaining([expect.objectContaining({ jobId: "deploy-1", state: "succeeded" })]),
    });
    expect(daemon.messages.find((message) => message.type === "stats")).toMatchObject({
      target: { kind: "compose", cardId: "groceries" },
      windowMs: 21_600_000,
      maxPoints: 120,
    });
    expect((await op("partner", "place.stats", { cardId: "vps-1" })).status).toBe(403);
    // A caller who cannot see the card learns nothing of its kind.
    expect((await op("partner", "compose.stats", { cardId: "vps-1" })).status).toBe(403);
    const place = await op("owner", "place.stats", { cardId: "vps-1", window: "1h", maxPoints: 60 });
    expect(place.body.data).toMatchObject({
      cardId: "vps-1",
      cpuCores: 4,
      deploys: expect.arrayContaining([expect.objectContaining({ jobId: "deploy-1" })]),
    });
    // The wrong kind of card, and a card that does not exist.
    expect((await op("owner", "compose.stats", { cardId: "vps-1" })).status).toBe(400);
    expect((await op("owner", "place.stats", { cardId: "nope" })).status).toBe(404);
    daemon.socket.close();
  });

  it("forwards a preview cap only for a preview card, never for production (K-906)", async () => {
    const daemon = await statsDaemon();
    const object = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(object, (_, durable) =>
      putCard(
        durable.storage.sql,
        storeCard("groceries-pr-7", {
          roomId: "family",
          placeId: "vps-1",
          capabilities: { workload: { driver: "compose" } },
          links: [{ relation: "preview_of", toCardId: "groceries", config: { pr: 7 } }],
        }),
      ),
    );
    const { thumbprint } = await newSessionKey().then(async (pair) => ({
      thumbprint: await jwkThumbprint(await exportSessionJwk(pair.publicKey)),
    }));
    /** The input that the daemon gets with the Pass of the deploy Session (`compose.deploy_bundle`). */
    const deploy = async (cardId: string, hostname: string) => {
      const started = await op("owner", "deploy.start", {
        cardId,
        key: thumbprint,
        hostnames: [hostname],
        bundle: {
          file: "compose.yaml",
          port: null,
          environment: "production",
          recipeKey: "groceries",
          dump: null,
          // A caller cannot put a card in another preview group or give it a cap of its own.
          previewGroup: "minecraft",
          previewLimits: { cpus: 64, memoryBytes: 1 },
        },
        previewLimits: { cpus: 1, memory: "512m" },
      });
      expect([started.status, JSON.stringify(started.body)]).toEqual([200, expect.anything()]);
      const jobId = String((started.body.data as Record<string, unknown>)["jobId"]);
      const spec = await runInDurableObject(object, (_, durable) =>
        durable.storage.sql.exec<{ spec: string }>("SELECT spec FROM passes WHERE job_id = ?", jobId).one(),
      );
      return (JSON.parse(spec.spec) as { input: Record<string, unknown> }).input;
    };
    const prod = await deploy("groceries", "groceries.example.com");
    expect(prod).not.toHaveProperty("previewGroup");
    expect(prod).not.toHaveProperty("previewLimits");
    const preview = await deploy("groceries-pr-7", "groceries-pr-7.example.com");
    expect(preview).toMatchObject({
      previewGroup: "groceries",
      previewLimits: { cpus: 1, memoryBytes: 512 * 1024 * 1024 },
    });
    // The bundle op of the daemon opens only through deploy.start, never as a plugin op of its own.
    daemon.send({
      type: "status",
      version: "3.0.0",
      os: "linux",
      plugins: [
        {
          plugin: "compose",
          version: "3.0.0",
          external: false,
          capability: { workload: ["compose"] },
          ops: [
            { name: "compose.deploy_bundle", mode: "session", level: "control" },
            // A machine from before it went still announces it, and keeps its other ops.
            { name: "compose.deploy", mode: "call", level: "control" },
          ],
        },
      ],
    });
    await waitDaemonStatus("vps-1", 1);
    const gone = await op("owner", "compose.deploy", { cardId: "groceries", compose: "services: {}" });
    expect([gone.status, (gone.body as { error?: { message: string } }).error?.message]).toEqual([
      404,
      "compose.deploy is gone. Update kitshn on this computer, then deploy again.",
    ]);
    const direct = await op("owner", "compose.deploy_bundle", { cardId: "groceries", key: thumbprint });
    expect([direct.status, (direct.body as { error?: { message: string } }).error?.message]).toEqual([
      403,
      expect.stringContaining("runs only through deploy.start"),
    ]);
    daemon.socket.close();
  });

  it("keeps the release that a deploy Session reports at its end, and fails at once for an offline machine", async () => {
    const daemon = await statsDaemon();
    const object = v3Env.KITSHN.getByName("kitshn");
    const { thumbprint } = await newSessionKey().then(async (pair) => ({
      thumbprint: await jwkThumbprint(await exportSessionJwk(pair.publicKey)),
    }));
    const input = {
      cardId: "groceries",
      key: thumbprint,
      hostnames: ["groceries.example.com"],
      bundle: {
        file: "compose.yaml",
        port: null,
        environment: "production",
        recipeKey: "groceries",
        dump: null,
      },
    };
    const started = await op("owner", "deploy.start", input);
    expect(started.body.data).toMatchObject({ kind: "session", machine: expect.any(String) });
    const jobId = String((started.body.data as Record<string, unknown>)["jobId"]);
    const deploy = {
      releaseTag: "r-2031-01-05-abc",
      previousReleaseTag: null,
      commit: null,
      imageDigest: null,
      strategy: "recreate",
      slot: null,
      retainedReleases: ["r-2031-01-05-abc"],
    };
    daemon.send({ type: "job-report", jobId, event: { kind: "start" } });
    daemon.send({ type: "job-report", jobId, event: { kind: "exit", code: 0, signal: null, deploy } });
    const deployState = () =>
      runInDurableObject(object, (_, durable) => {
        const job = getJob(durable.storage.sql, jobId);
        const state = getCard(durable.storage.sql, "groceries")?.capabilities.workload?.config["deploy"];
        return { job: job?.state, state };
      });
    let seen = await deployState();
    for (let i = 0; i < 200 && seen.state === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen = await deployState();
    }
    expect(seen).toMatchObject({ job: "succeeded", state: { activeRelease: "r-2031-01-05-abc" } });
    daemon.socket.close();
    let offline = await op("owner", "deploy.start", input);
    for (let i = 0; i < 200 && offline.status !== 503; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      offline = await op("owner", "deploy.start", input);
    }
    expect([offline.status, (offline.body as { error?: { code: string } }).error?.code]).toEqual([
      503,
      "offline",
    ]);
  });

  it("keeps a problem in plugin_kv, shows it in /api/state, pushes it to tabs that see the card, and writes nothing for the same state", async () => {
    const daemon = await statsDaemon();
    const object = v3Env.KITSHN.getByName("kitshn");
    const tab = await send("partner", "/ws", { headers: { upgrade: "websocket" } });
    const socket = tab.webSocket!;
    socket.accept();
    const events: Array<{ type: string; cardId?: string; health?: unknown }> = [];
    socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
    const oom = {
      state: "oom-killed",
      since: Date.now(),
      service: "web",
      restarts: 0,
      exitCode: 137,
    } as const;
    // A card of another place is dropped: `minecraft` is a port card.
    daemon.send({ type: "card-health-sync", cards: { groceries: oom, minecraft: oom } });
    await until(() => events.some((event) => event.type === "card.health"), "a card.health event");
    expect(events.filter((event) => event.type === "card.health")).toEqual([
      { type: "card.health", cardId: "groceries", health: oom },
    ]);
    expect((await state("partner")).cardHealth).toEqual({ groceries: oom });
    await runInDurableObject(object, async (_, durable) => {
      const { applyCardHealthSync, seesCard, storedHealth } = await import("../src/v3/kernel/stats.ts");
      const sql = durable.storage.sql;
      const graph = loadGraph(sql);
      expect(storedHealth(sql, "vps-1" as never)).toEqual({ groceries: oom });
      // A steady-state reconnect changes nothing, so nothing is written or pushed.
      expect(applyCardHealthSync(sql, graph, "vps-1" as never, { groceries: oom })).toEqual([]);
      expect(seesCard(graph, "partner" as never, "groceries" as never, Date.now())).toBe(true);
      expect(seesCard(graph, "partner" as never, "vps-1" as never, Date.now())).toBe(false);
    });
    daemon.send({ type: "card-health", cardId: "groceries", health: null });
    await until(() => events.filter((event) => event.type === "card.health").length === 2, "the recovery");
    await runInDurableObject(object, (_, durable) => {
      expect(getPluginKv(durable.storage.sql, "card-health", "vps-1")).toBeNull();
    });
    expect((await state("owner")).cardHealth).toEqual({});
    socket.close();
    daemon.socket.close();
  });

  it("pushes place.status to the tabs that see the machine, with SSH readiness, and null when it goes offline", async () => {
    const daemon = await statsDaemon();
    const tabOf = async (who: "owner" | "partner") => {
      const socket = (await send(who, "/ws", { headers: { upgrade: "websocket" } })).webSocket!;
      socket.accept();
      const events: Array<{ type: string; placeId?: string; status?: unknown }> = [];
      socket.addEventListener("message", (event) => {
        events.push(JSON.parse(String(event.data)));
      });
      return { socket, events };
    };
    const owner = await tabOf("owner");
    const partner = await tabOf("partner");
    const statuses = (events: Array<{ type: string }>) =>
      events.filter((event) => event.type === "place.status");
    daemon.send({ type: "status", version: "3.1.0", os: "linux x64", plugins: [], sshProblem: null });
    await until(() => statuses(owner.events).length === 1, "a place.status event");
    expect(statuses(owner.events)).toEqual([
      {
        type: "place.status",
        placeId: "vps-1",
        status: {
          version: "3.1.0",
          os: "linux x64",
          plugins: [],
          sshReady: true,
          protocol: V3_PROTOCOL,
          connection: { agent: "connected", generation: null, tunnel: null, lastSeen: expect.any(Number) },
        },
      },
    ]);
    // Protocol 4.5: the effective containment states of the daemon reach the tabs as it reports them.
    daemon.send({
      type: "status",
      version: "3.1.0",
      os: "linux x64",
      plugins: [],
      sshProblem: "sshd does not trust kitshn yet: run sudo kitshn ssh install --data /srv/kitshn once",
      mesh: "off",
      uidCheck: "enforced",
      composeGuard: true,
    });
    await until(() => statuses(owner.events).length === 2, "a second place.status event");
    expect(statuses(owner.events)[1]).toMatchObject({
      status: {
        protocol: V3_PROTOCOL,
        mesh: "off",
        uidCheck: "enforced",
        composeGuard: true,
        sshReady: false,
        sshFirst: { command: "sudo kitshn ssh install --data /srv/kitshn" },
      },
    });
    daemon.socket.close();
    await until(() => statuses(owner.events).length === 3, "the offline place.status");
    expect(statuses(owner.events)[2]).toEqual({ type: "place.status", placeId: "vps-1", status: null });
    // partner does not see the place card, so it hears nothing of the machine.
    expect(statuses(partner.events)).toEqual([]);
    owner.socket.close();
    partner.socket.close();
  });

  it("answers the stats ops during a Pause, since they are reads", async () => {
    const daemon = await statsDaemon();
    expect((await op("owner", "pause.set", { paused: true })).status).toBe(200);
    try {
      expect((await op("partner", "compose.stats", { cardId: "groceries" })).status).toBe(200);
      expect((await op("owner", "place.stats", { cardId: "vps-1" })).status).toBe(200);
    } finally {
      await op("owner", "pause.set", { paused: false });
      daemon.socket.close();
    }
  });

  it("pushes card.health of a Private card to no tab that cannot reach it", async () => {
    const daemon = await statsDaemon();
    const object = v3Env.KITSHN.getByName("kitshn");
    await runInDurableObject(object, (_, durable) =>
      putCard(
        durable.storage.sql,
        storeCard("hidden-app", { placeId: "vps-1", capabilities: { workload: { driver: "compose" } } }),
      ),
    );
    const listen = async (who: "owner" | "partner") => {
      const socket = (await send(who, "/ws", { headers: { upgrade: "websocket" } })).webSocket!;
      socket.accept();
      const events: Array<{ type: string; cardId?: string }> = [];
      socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
      return { socket, health: () => events.filter((event) => event.type === "card.health") };
    };
    const owner = await listen("owner");
    const partner = await listen("partner");
    try {
      // Probing the kind of a card that the caller cannot see answers 403, never the 400 of a wrong kind.
      expect((await op("partner", "place.stats", { cardId: "hidden-app" })).status).toBe(403);
      const crash = {
        state: "crash-loop",
        since: Date.now(),
        service: "web",
        restarts: 5,
        exitCode: 1,
      } as const;
      daemon.send({ type: "card-health", cardId: "hidden-app", health: crash });
      // The owner tab gets it, so the push already went out when the partner tab is checked.
      await until(() => owner.health().length === 1, "the card.health event of the owner tab");
      expect(owner.health()).toEqual([{ type: "card.health", cardId: "hidden-app", health: crash }]);
      expect(partner.health()).toEqual([]);
      expect((await state("partner")).cardHealth).not.toHaveProperty("hidden-app");
    } finally {
      daemon.send({ type: "card-health", cardId: "hidden-app", health: null });
      await until(() => owner.health().length === 2, "the recovery");
      await runInDurableObject(object, (_, durable) =>
        durable.storage.sql.exec("DELETE FROM cards WHERE id = 'hidden-app'"),
      );
      owner.socket.close();
      partner.socket.close();
      daemon.socket.close();
    }
  });
});

it("ends direct Sessions at the transition to approval-only access and rechecks an actual approver", () => {
  const requirement = { ...cardTarget("mac" as CardId), op: "exec.run", level: "control" } as const;
  const gate = { caller: "alice", passkey: false, requirements: [requirement] };
  const temporary = testWire("temporary", { card: "mac" }, "alice", { level: "control", endsAt: 60000 });
  const ask = testWire("ask", { card: "mac" }, "alice", { level: "control", asks: "bob" });
  const authority = testWire("authority", { card: "mac" }, "bob", { level: "control", endsAt: 90000 });
  const graph = testWorld([temporary, ask, authority]);
  const snapshot = (session: Parameters<typeof gatePasses>[1]) =>
    machinePolicy(graph, 1, 120001, (t) => gatePasses(graph, session, t, () => false));
  expect(snapshot(gate)).toMatchObject({ current: true, transitions: [{ at: 60000, value: false }] });
  const approval = { by: "bob", approver: "bob", passkey: false, pending: [requirement] };
  expect(snapshot({ ...gate, approval })).toMatchObject({
    current: true,
    transitions: [{ at: 90000, value: false }],
  });
  expect(gatePasses(graph, { ...gate, approval: { ...approval, pending: [] } }, 70000, () => false)).toBe(
    false,
  );
});
