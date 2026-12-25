import { PLACE_EDGE_ID, PRIVATE_ROOM_ID, sessionHostname } from "@kitshn/core/client";
import type { ActiveConfig } from "@kitshn/core/active-site";
import type { JsonObject } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type Peer, V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { putCard, putCfObject, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { EDGE_SITE } from "../src/v3/kernel/connect.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { checkScript, machineConfig } from "./site-conformance.ts";
import { kernel, made, op, person, setPause, v3Env, wire } from "./worker.ts";

/**
 * A machine and a Site at Cloudflare: the peer that the daemon gets, and what the Worker answers to the request that the
 * daemon makes of it. Access is a stand-in: it signs the login of the service token. The mesh in between has the same
 * calls in packages/daemon/src/v3/site-active.test.ts.
 */

beforeEach(() => stubAccessCerts());

const sql = <T>(work: (sql: SqlStorage, storage: DurableObjectStorage) => T) =>
  runInDurableObject(kernel(), (_, state) => work(state.storage.sql, state.storage));

/** What the reconciler keeps once Cloudflare confirmed the address: its Access application and its Worker route. */
const routed = (host: string, script = "kitshn") =>
  sql((sql) => {
    const applied = (id: string, body: JsonObject, aud = "") => ({ id, aud, body, revoke: false });
    const row = { desired: null, error: null, retryAt: null };
    const app = applied(`app-${host}`, { domain: host }, `aud-${host}`);
    putCfObject(sql, { ...row, kind: "access_app", key: `host-app:${host}`, applied: app });
    if (host.endsWith(".workers.dev"))
      putCfObject(sql, {
        ...row,
        kind: "page_worker",
        key: host,
        applied: applied("w", { script: host.split(".")[0]!, service: script }),
      });
    else
      putCfObject(sql, {
        ...row,
        kind: "worker_route",
        key: host,
        applied: applied("r", { pattern: host + "/*", script, zoneId: "zone" }),
      });
  });

async function site(
  host: string,
  active: ActiveConfig | null = machineConfig,
  roomId: string = PRIVATE_ROOM_ID,
) {
  const cardId = await made(
    "card.create",
    {
      name: host,
      roomId,
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: host } },
    },
    "cardId",
  );
  if (active) await made("site.configure", { cardId, active }, "changeId");
  await routed(host);
  return cardId;
}

/** The request that Access passes on when the daemon of \`id\` calls with its service token. */
const as =
  (id: string, host: string) =>
  async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", await accessToken(`aud-${host}`, { common_name: `${id}.access` }));
    return worker.fetch(new Request(`https://${host}${path}`, { ...init, headers }), v3Env);
  };

const peersOf = (message: Record<string, unknown> | undefined) =>
  (message as { policy: { peers: Peer[] } }).policy.peers;
/** The reach list that the daemon of a machine gets when it connects now. */
async function reach(box: Awaited<ReturnType<typeof machine>>) {
  const daemon = await box.daemon(V3_PROTOCOL);
  const peers = peersOf(await daemon.until("grants"));
  daemon.socket.close();
  return peers;
}

describe("a Site at Cloudflare from a machine", () => {
  it("is a peer at its own address, and takes the machine as its Member until the share ends", async () => {
    const box = await machine("reader-box");
    const host = "script-board.example.com";
    const cardId = await site(host);
    await v3Env.BUCKET!.put(`site-releases/${cardId}/rev1/index.html`, "<h1>board</h1>");
    await sql((sql) => {
      sql.exec("INSERT OR REPLACE INTO site_heads VALUES (?, 'rev1')", cardId);
      sql.exec(
        "INSERT INTO site_releases (revision, card_id, caller, request_id, manifest, state, current, plan) VALUES ('rev1', ?, 'owner', 'test', 'digest', 'confirmed', 1, '{}')",
        cardId,
      );
    });
    const call = as(box.id, host);
    expect((await call("/")).status).toBe(403);
    expect((await call("/_kitshn/data/notes")).status).toBe(403);
    expect((await reach(box)).some((peer) => peer.cardId === cardId)).toBe(false);

    const share = await wire(cardId, box.id, "use");
    const peer = (await reach(box)).find((each) => each.cardId === cardId)!;
    expect(peer).toEqual({
      cardId,
      machineId: EDGE_SITE,
      address: host,
      capabilities: expect.arrayContaining(["workload"]),
      level: "use",
    });
    // A daemon of before asks the session host of a silent peer whether its machine answers. Here it has none to ask.
    expect(sessionHostname(peer.machineId, "example.com")).toBeNull();

    expect(await (await call("/")).text()).toBe("<h1>board</h1>");
    expect((await call("/")).headers.get("cache-control")).toBe("private, no-cache");
    await checkScript(box.id, `https://${host}`, call);

    const live = await call("/_kitshn/live", {
      headers: { upgrade: "websocket", origin: `https://${host}` },
    });
    expect(live.status).toBe(101);
    const socket = live.webSocket!;
    const heard: string[] = [];
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    socket.addEventListener("message", ({ data }) => heard.push(String(data)));
    socket.accept();
    await call("/_kitshn/data/notes", {
      method: "POST",
      headers: { origin: `https://${host}`, "x-kitshn-requested": "1" },
      body: '{"title":"live"}',
    });
    await expect.poll(() => heard.some((text) => text.includes('"live"'))).toBe(true);

    // The token of the application of another address proves nothing here.
    const other = await accessToken("aud-other.example.com", { common_name: `${box.id}.access` });
    const replayed = new Request(`https://${host}/`, { headers: { "cf-access-jwt-assertion": other } });
    expect((await worker.fetch(replayed, v3Env)).status).toBe(403);

    // A Pause closes a private Site for everybody, and the address with it.
    await setPause("pause");
    try {
      expect((await call("/")).status).toBe(403);
      expect((await call("/_kitshn/data/notes")).status).toBe(403);
      expect(await reach(box)).toEqual([]);
    } finally {
      await setPause("off");
    }

    const daemon = await box.daemon(V3_PROTOCOL);
    expect(peersOf(await daemon.until("grants")).some((each) => each.cardId === cardId)).toBe(true);
    const before = daemon.messages.filter(({ type }) => type === "grants").length;
    await made("wire.delete", { wireId: share }, "changeId");
    expect(peersOf(await daemon.until("grants", before + 1)).some((each) => each.cardId === cardId)).toBe(
      false,
    );
    await closed;
    expect((await call("/")).status).toBe(403);
    expect((await call("/_kitshn/data/notes")).status).toBe(403);
    daemon.socket.close();
  });

  it("keeps the level of the share, and opens nothing to a token Member or a machine with no share", async () => {
    const box = await machine("viewer-box");
    const stranger = await machine("stranger-box");
    const host = "view-board.example.com";
    const cardId = await site(host);
    await wire(cardId, box.id, "view");
    const call = as(box.id, host);
    const write = {
      method: "POST",
      headers: { origin: `https://${host}`, "x-kitshn-requested": "1" },
      body: "{}",
    };
    expect((await reach(box)).find((peer) => peer.cardId === cardId)?.level).toBe("view");
    expect((await call("/_kitshn/data/notes")).status).toBe(200);
    expect((await call("/_kitshn/data/notes", write)).status).toBe(403);
    expect((await as(stranger.id, host)("/_kitshn/data/notes")).status).toBe(403);
    // A token Member calls a webhook only. Nor does its client id stand for the machine that also has it.
    const token = await made(
      "member.set",
      { memberId: null, name: "bot", kind: "leaf", verifier: "token", externalId: `${box.id}.access` },
      "memberId",
    );
    await wire(cardId, token, "use");
    expect((await call("/_kitshn/data/notes")).status).toBe(401);
    expect((await call("/")).status).toBe(403);
  });
});

describe("which Sites a machine reaches", () => {
  const plain = { ops: null, needsPasskey: false, asks: null, endsAt: null } as const;

  it("lists only a share that asks for nothing, at an address that leads to this Worker", async () => {
    const box = await machine("list-box");
    const far = await machine("far-box");
    const owner = await person("list-owner@example.com");
    const ids = await sql((sql) => {
      const put = (id: string, workload: JsonObject, share: Partial<Wire> = {}, placeId = PLACE_EDGE_ID) => {
        putCard(sql, card(id, { placeId, capabilities: { workload } }));
        putWire(sql, {
          ...plain,
          id: `w-${id}`,
          targetKind: "card",
          targetId: id,
          who: box.id,
          level: "use",
          ...share,
        } as Wire);
      };
      const at = (name: string) => ({ driver: "site", hostname: `${name}.list.example.com` });
      put("l-plain", at("plain"));
      put("l-second", { driver: "site", hostnames: ["new.list.example.com", "old.list.example.com"] });
      put("l-included", { driver: "site", hostname: "page.sample-team.workers.dev" });
      put("l-ops", at("ops"), { ops: ["site.rows_list"] } as Partial<Wire>);
      put("l-asks", at("asks"), { asks: owner } as Partial<Wire>);
      put("l-ended", at("ended"), { endsAt: Date.now() - 1 });
      put("l-other", at("other"), { who: owner } as Partial<Wire>);
      put("l-waits", at("waits"));
      put("l-foreign", at("foreign"));
      put("l-taken", at("plain"));
      put("l-none", { driver: "site" });
      put("l-worker", { driver: "cf-worker", hostname: "worker.list.example.com" });
      put("l-moved", at("moved"), {}, far.id as never);
      return ["l-included", "l-moved", "l-plain", "l-second"];
    });
    for (const name of ["plain", "old", "ops", "asks", "ended", "other", "worker"])
      await routed(`${name}.list.example.com`);
    await routed("page.sample-team.workers.dev");
    // The route of the address still leads to an older Worker of the owner.
    await routed("foreign.list.example.com", "my-own-worker");

    const listed = async () => (await reach(box)).filter(({ cardId }) => cardId.startsWith("l-"));
    const peers = await listed();
    expect(peers.map(({ cardId }) => cardId)).toEqual(ids);
    expect(
      Object.fromEntries(peers.map(({ cardId, machineId, address }) => [cardId, [machineId, address]])),
    ).toEqual({
      "l-included": [EDGE_SITE, "page.sample-team.workers.dev"],
      // Its data and its files are on the other machine, so the request goes there.
      "l-moved": [far.id, "moved.list.example.com"],
      "l-plain": [EDGE_SITE, "plain.list.example.com"],
      // Cloudflare confirmed only the second address so far.
      "l-second": [EDGE_SITE, "old.list.example.com"],
    });
    // Back at Cloudflare, the Site is a peer again once its address leads there.
    await sql((sql) =>
      putCard(
        sql,
        card("l-moved", {
          capabilities: { workload: { driver: "site", hostname: "moved.list.example.com" } },
        }),
      ),
    );
    expect((await listed()).map(({ cardId }) => cardId)).not.toContain("l-moved");
    await routed("moved.list.example.com");
    expect((await listed()).find(({ cardId }) => cardId === "l-moved")?.machineId).toBe(EDGE_SITE);
  });

  it("matches the map for a machine with a Room share when a new Site is added", async () => {
    const box = await machine("room-box");
    const roomId = await made("room.create", { name: "Boards", parentRoomId: null }, "roomId");
    const wireId = await made(
      "wire.set",
      {
        ...plain,
        wireId: null,
        targetKind: "room",
        targetId: roomId,
        who: box.id,
        level: "use",
      },
      "wireId",
    );
    const host = "room-board.example.com";
    const cardId = await site(host, machineConfig, roomId);
    const map = await op("state.access", { _passive: true, cardId });
    expect(map.data?.["inheritedWires"]).toContainEqual(
      expect.objectContaining({ id: wireId, who: box.id, level: "use" }),
    );
    expect(map.data?.["grants"]).toContainEqual(
      expect.objectContaining({ wireId, leafId: box.id, level: "use", inherited: true }),
    );
    expect((await reach(box)).find((p) => p.cardId === cardId)).toMatchObject({
      address: host,
      machineId: EDGE_SITE,
      level: "use",
    });
    const call = as(box.id, host);
    expect(await (await call("/_kitshn/me")).json()).toMatchObject({
      kind: "place",
      principalId: box.id,
      level: "use",
    });
    const headers = {
      origin: "https://" + host,
      "x-kitshn-requested": "1",
      "content-type": "application/json",
    };
    const created = await call("/_kitshn/data/notes", { method: "POST", headers, body: '{"title":"first"}' });
    expect(created.status).toBe(201);
    const row = (await created.json()) as { id: string; revision: string };
    const changed = await call("/_kitshn/data/notes/" + row.id, {
      method: "PATCH",
      headers: { ...headers, "if-match": JSON.stringify(row.revision) },
      body: '{"done":true}',
    });
    expect(await changed.json()).toMatchObject({ createdBy: box.id, data: { done: true } });
  });

  it("stays small enough for the message of a large map", async () => {
    const box = await machine("large-box");
    const count = 1000;
    await sql((sql) => {
      putRoom(sql, { id: "large", name: "Large", parentRoomId: null });
      for (let i = 0; i < count; i++) {
        const host = `site-${i}.large.example.com`;
        putCard(
          sql,
          card(`large-${i}`, {
            roomId: "large",
            capabilities: { workload: { driver: "site", hostname: host } },
          }),
        );
        putCfObject(sql, {
          kind: "worker_route",
          key: host,
          desired: null,
          applied: { id: `r${i}`, aud: "", body: { pattern: host + "/*", script: "kitshn", zoneId: "z" } },
          error: null,
          retryAt: null,
        });
      }
      const share = { targetKind: "room", targetId: "large", who: box.id, level: "use" } as const;
      putWire(sql, { ...plain, ...share, id: "w-large" } as Wire);
    });
    const daemon = await box.daemon(V3_PROTOCOL);
    const message = (await daemon.until("grants"))!;
    daemon.socket.close();
    const peers = peersOf(message).filter(({ cardId }) => cardId.startsWith("large-"));
    expect(peers).toHaveLength(count);
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    expect(bytes(message) / count).toBeLessThan(200);

    // Every change within the lease repeats the whole list, and one message holds at most 32 of them.
    await sql((sql) => {
      const now = Date.now();
      for (let i = 0; i < 32; i++)
        putWire(sql, {
          ...plain,
          id: "extra-" + i,
          targetKind: "card",
          targetId: "large-" + i,
          who: box.id,
          level: "control",
          endsAt: now + 30_000 + i * 1_000,
        } as Wire);
    });
    const changing = await box.daemon(V3_PROTOCOL);
    const scheduled = (await changing.until("grants"))!;
    changing.socket.close();
    const changes = (scheduled["policy"] as { transitions: unknown[] }).transitions;
    expect(changes).toHaveLength(32);
    expect(bytes(scheduled) / count / (1 + changes.length)).toBeLessThan(200);
  });
});
