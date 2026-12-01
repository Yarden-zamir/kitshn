import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  PENDING_ASKS_PER_CALLER,
  getCard,
  getRoom,
  getWire,
  putCard,
  putMember,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { opNames } from "@kitshn/core";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";

/** WP2.1: the v3 kernel through the Worker, in a real SQLite Durable Object. */

const testEnv = env as unknown as TestEnv;
const HOUR = 60 * 60 * 1000;

const people = {
  ana: { verifier: "person", externalId: "ana@example.com" },
  bob: { verifier: "person", externalId: "bob@example.com" },
  agent: { verifier: "token", externalId: "agent.access" },
  stranger: { verifier: "person", externalId: "eve@example.com" },
} as const;
type Who = keyof typeof people;

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: "team",
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

/**
 * A fresh map: ana owns `admin` and controls `team`; the agent controls `team` after ana answers; bob controls
 * `lab` with a passkey. `app` sits in `team`, `site` in `lab`.
 */
async function seed() {
  const name = crypto.randomUUID();
  await runInDurableObject(testEnv.KITSHN_V3.getByName(name), (_, state) => {
    const sql = state.storage.sql;
    for (const id of ["owner", "team", "lab"])
      putRoom(sql, { id, parentRoomId: null, name: id, public: false });
    putCard(sql, { id: "admin", kind: "admin", placeId: null, roomId: "owner", public: false, body: {} });
    putCard(sql, { id: "app", kind: "file", placeId: null, roomId: "team", public: false, body: {} });
    putCard(sql, { id: "site", kind: "file", placeId: null, roomId: "lab", public: false, body: {} });
    for (const [id, { verifier, externalId }] of Object.entries(people))
      putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
    putWire(sql, wire("w-owner", { targetKind: "card", targetId: "admin" }));
    putWire(sql, wire("w-team", {}));
    putWire(sql, wire("w-agent", { who: "agent", asks: "ana" }));
    putWire(sql, wire("w-lab", { targetId: "lab", who: "bob", needsPasskey: true }));
  });
  return name;
}

const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);

const request = (object: string, who: Who, path: string, init: RequestInit = {}, passkeyApp = false) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...people[who], passkeyApp }),
        ...init.headers,
      },
    }),
    testEnv,
  );

interface OpAnswer {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
}

async function op(
  object: string,
  who: Who,
  name: string,
  input: unknown,
  route: { passkeyRoute?: boolean; passkeyApp?: boolean } = {},
) {
  const path = `/op/${route.passkeyRoute ? "passkey/" : ""}${name}`;
  const response = await request(
    object,
    who,
    path,
    { method: "POST", body: JSON.stringify(input) },
    route.passkeyApp,
  );
  return { status: response.status, body: (await response.json()) as OpAnswer };
}

const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

/** A new view Wire for bob on `team` that ends at `endsAt`. */
const timedWire = (endsAt: number) => ({
  wireId: null,
  targetKind: "room",
  targetId: "team",
  who: "bob",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt,
});

/** Waits until `check` holds, polling an explicit signal rather than sleeping a fixed time. */
async function until(check: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 100 && !(await check()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await check()).toBe(true);
}

const alarmAt = (object: string) => runInDurableObject(stub(object), (_, state) => state.storage.getAlarm());

describe("/op: Run, Ask, Refuse", () => {
  it("runs an op that a Wire covers and records the change", async () => {
    const object = await seed();
    const { status, body } = await op(object, "ana", "card.set_public", { cardId: "app", public: true });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, data: { changeId: expect.any(String) } });
    expect((await inDb(object, (sql) => getCard(sql, "app")))?.public).toBe(true);
  });

  it("refuses a caller without a Wire, an unknown identity, an unknown op and a bad input", async () => {
    const object = await seed();
    expect(
      (await op(object, "bob", "card.set_public", { cardId: "app", public: true })).body.error?.code,
    ).toBe("refused");
    await inDb(object, (sql) => sql.exec("DELETE FROM members WHERE id = 'stranger'"));
    expect((await op(object, "stranger", "card.set_public", {})).status).toBe(403);
    expect((await op(object, "ana", "card.nope", {})).status).toBe(404);
    expect((await op(object, "ana", "card.set_public", { cardId: "app" })).body.error?.code).toBe("invalid");
    expect(
      (await op(object, "ana", "card.set_public", { cardId: "gone", public: true })).body.error?.code,
    ).toBe("not-found");
  });

  it("counts a passkey only on /op/passkey/* through the passkey app (K-1723)", async () => {
    const object = await seed();
    const input = { cardId: "site", public: true };
    // The passkey app's session on the plain route still has no passkey.
    const plain = await op(object, "bob", "card.set_public", input, { passkeyApp: true });
    expect(plain.body.error?.code).toBe("passkey");
    const notApp = await op(object, "bob", "card.set_public", input, { passkeyRoute: true });
    expect([notApp.status, notApp.body.error?.code]).toEqual([403, "passkey"]);
    const passkey = await op(object, "bob", "card.set_public", input, {
      passkeyRoute: true,
      passkeyApp: true,
    });
    expect(passkey.body.ok).toBe(true);
  });

  it("rolls back a Wire edit that locks the owner out (K-105)", async () => {
    const object = await seed();
    const timed = await op(object, "ana", "wire.set", {
      ...timedWire(Date.now() + HOUR),
      wireId: "w-owner",
      targetKind: "card",
      targetId: "admin",
      who: "ana",
      level: "control",
    });
    expect([timed.status, timed.body.error?.code]).toEqual([409, "k105"]);
    expect((await op(object, "ana", "wire.delete", { wireId: "w-owner" })).body.error?.code).toBe("k105");
    expect(await inDb(object, (sql) => getWire(sql, "w-owner"))).toMatchObject({ endsAt: null });
  });

  it("stops ops that raise access during a pause and lets lowering ones run (K-1504)", async () => {
    const object = await seed();
    expect((await op(object, "ana", "pause.set", { paused: true })).body).toEqual({
      ok: true,
      data: { paused: true },
    });
    const raise = await op(object, "ana", "card.set_public", { cardId: "app", public: true });
    expect([raise.status, raise.body.error?.code]).toEqual([423, "paused"]);
    expect((await op(object, "ana", "wire.delete", { wireId: "w-agent" })).body.ok).toBe(true);
    expect((await op(object, "ana", "pause.set", { paused: false })).body.ok).toBe(true);
    expect((await op(object, "ana", "card.set_public", { cardId: "app", public: true })).body.ok).toBe(true);
  });
});

describe("Asks", () => {
  it("dedupes a pending Ask and caps each caller at 10", async () => {
    const object = await seed();
    const first = await op(object, "agent", "card.set_public", { cardId: "app", public: true });
    expect([first.status, first.body.askId]).toEqual([202, expect.any(String)]);
    const again = await op(object, "agent", "card.set_public", { cardId: "app", public: true });
    expect(again.body.askId).toBe(first.body.askId);
    for (let index = 1; index < PENDING_ASKS_PER_CALLER; index++)
      expect(
        (await op(object, "agent", "room.create", { name: `r${index}`, parentRoomId: "team", public: false }))
          .status,
      ).toBe(202);
    const capped = await op(object, "agent", "room.create", {
      name: "one too many",
      parentRoomId: "team",
      public: false,
    });
    expect(capped.body.error?.code).toBe("refused");
  });

  it("grants a 1h Wire on approval, so the next matching call runs at once", async () => {
    const object = await seed();
    const input = { cardId: "app", public: true };
    const { body } = await op(object, "agent", "card.set_public", input);
    const askId = body.askId;
    const approve = { askId, answer: "approve", duration: "1h", targetScope: "card", opScope: "op" };
    expect((await op(object, "bob", "ask.answer", approve)).body.error?.code).toBe("refused");
    expect((await op(object, "agent", "ask.answer", approve)).body.error?.code).toBe("refused");
    const answered = await op(object, "ana", "ask.answer", approve);
    expect(answered.body).toEqual({ ok: true, data: { wireId: expect.any(String) } });
    const granted = await inDb(object, (sql) => getWire(sql, String(answered.body.data?.wireId)));
    expect(granted).toMatchObject({
      targetKind: "card",
      targetId: "app",
      who: "agent",
      ops: ["card.set_public"],
    });
    expect(granted?.endsAt).toBeGreaterThan(Date.now() + HOUR - 60_000);
    expect((await op(object, "agent", "card.set_public", { cardId: "app", public: false })).body.ok).toBe(
      true,
    );
    // The Wire covers only this op on this card.
    expect(
      (await op(object, "agent", "card.set_public", { cardId: "site", public: true })).body.error?.code,
    ).toBe("refused");
    expect(
      (await op(object, "agent", "room.create", { name: "x", parentRoomId: "team", public: false })).status,
    ).toBe(202);
    expect((await op(object, "ana", "ask.answer", approve)).body.error?.code).toBe("invalid");
  });

  it("runs the re-send of a one-shot approval once (K-1714), and a denied Ask stays denied", async () => {
    const object = await seed();
    const input = { name: "lab-folder", parentRoomId: "team", public: false };
    const asked = await op(object, "agent", "room.create", input);
    const once = {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect((await op(object, "ana", "ask.answer", once)).body).toEqual({ ok: true, data: { wireId: null } });
    expect((await op(object, "agent", "room.create", input)).body.ok).toBe(true);
    const next = await op(object, "agent", "room.create", input);
    expect(next.status).toBe(202);
    expect(next.body.askId).not.toBe(asked.body.askId);
    expect((await op(object, "ana", "ask.answer", { askId: next.body.askId, answer: "deny" })).body.ok).toBe(
      true,
    );
    expect((await op(object, "agent", "room.create", input)).body.askId).not.toBe(next.body.askId);
  });

  it("serves the Approval UI only the Asks that the viewer made or answers", async () => {
    const object = await seed();
    const { body } = await op(object, "agent", "card.set_public", { cardId: "app", public: true });
    const pending = async (who: Who) =>
      ((await (await request(object, who, "/api/asks/pending")).json()) as { asks: { id: string }[] }).asks;
    expect((await pending("ana")).map((ask) => ask.id)).toEqual([body.askId]);
    expect(await pending("bob")).toEqual([]);
    const read = await request(object, "agent", `/api/asks/${body.askId}`);
    expect(await read.json()).toMatchObject({ op: "card.set_public", state: "pending", caller: "agent" });
    expect((await request(object, "bob", `/api/asks/${body.askId}`)).status).toBe(404);
    expect((await op(object, "agent", "ask.cancel", { askId: body.askId })).body.ok).toBe(true);
    expect(await pending("ana")).toEqual([]);
  });
});

describe("change.undo", () => {
  it("reverses a change, refuses a second undo, and undoes the undo", async () => {
    const object = await seed();
    const changed = await op(object, "ana", "card.set_public", { cardId: "app", public: true });
    const undone = await op(object, "ana", "change.undo", { changeId: changed.body.data?.changeId });
    expect(undone.body.ok).toBe(true);
    expect((await inDb(object, (sql) => getCard(sql, "app")))?.public).toBe(false);
    expect(
      (await op(object, "ana", "change.undo", { changeId: changed.body.data?.changeId })).body.error?.code,
    ).toBe("invalid");
    expect((await op(object, "ana", "change.undo", { changeId: undone.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect((await inDb(object, (sql) => getCard(sql, "app")))?.public).toBe(true);
  });

  it("brings back a deleted Wire and removes a created room", async () => {
    const object = await seed();
    const deleted = await op(object, "ana", "wire.delete", { wireId: "w-lab" });
    await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId });
    expect(await inDb(object, (sql) => getWire(sql, "w-lab"))).toMatchObject({
      who: "bob",
      needsPasskey: true,
    });
    const created = await op(object, "ana", "room.create", {
      name: "Folder",
      parentRoomId: "team",
      public: false,
    });
    const roomId = String(created.body.data?.roomId);
    expect(await inDb(object, (sql) => getRoom(sql, roomId))).toMatchObject({ parentRoomId: "team" });
    await op(object, "ana", "change.undo", { changeId: created.body.data?.changeId });
    expect(await inDb(object, (sql) => getRoom(sql, roomId))).toBeNull();
  });
});

describe("/mcp", () => {
  const rpc = async (object: string, who: Who, message: object) =>
    (await (
      await request(object, who, "/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      })
    ).json()) as { result?: Record<string, unknown>; error?: { code: number } };

  it("lists every kernel op as a tool with an object input schema", async () => {
    const object = await seed();
    const { result } = await rpc(object, "agent", { id: 1, method: "tools/list" });
    const tools = result?.tools as { name: string; inputSchema: { type: string } }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual([...opNames].sort());
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
  });

  it("calls ops through the same rule as /op", async () => {
    const object = await seed();
    const call = (who: Who, name: string, args: object) =>
      rpc(object, who, { id: 2, method: "tools/call", params: { name, arguments: args } });
    const ran = await call("ana", "card.set_public", { cardId: "app", public: true });
    expect(ran.result).toMatchObject({ isError: false, structuredContent: { ok: true } });
    const asked = await call("agent", "card.set_public", { cardId: "app", public: false });
    expect(asked.result).toMatchObject({
      isError: false,
      structuredContent: { ok: false, askId: expect.any(String) },
    });
    // MCP has no passkey route, so a passkey Wire never covers it.
    const passkey = await call("bob", "card.set_public", { cardId: "site", public: true });
    expect(passkey.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "passkey" } },
    });
    expect((await call("ana", "card.nope", {})).error?.code).toBe(-32602);
  });
});

describe("alarm", () => {
  const setTimed = async (object: string, endsAt: number) =>
    String((await op(object, "ana", "wire.set", timedWire(endsAt))).body.data?.wireId);

  // Miniflare runs a due alarm by itself, so these tests wait for its effects instead of calling it.
  it("keeps the earliest due time and expires timed Wires through the K-409 hook", async () => {
    const object = await seed();
    const soon = Date.now() + HOUR;
    const soonId = await setTimed(object, soon);
    await setTimed(object, soon + HOUR);
    expect(await alarmAt(object)).toBe(soon);
    const pastId = await setTimed(object, Date.now() - 1000);
    await until(async () => (await inDb(object, (sql) => getWire(sql, pastId))) === null);
    expect(await runInDurableObject(stub(object), (instance) => instance.revoked)).toEqual([pastId]);
    expect(await inDb(object, (sql) => getWire(sql, soonId))).not.toBeNull();
    await until(async () => (await alarmAt(object)) === soon);
  });

  it("keeps expired Wires and retries when the K-409 hook fails, without throwing", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance) => {
      instance.failRevoke = true;
    });
    const before = Date.now();
    const pastId = await setTimed(object, before - 1000);
    await until(async () => ((await alarmAt(object)) ?? 0) > before + 30_000);
    expect(await inDb(object, (sql) => getWire(sql, pastId))).not.toBeNull();
    expect(await runInDurableObject(stub(object), (instance) => instance.revoked)).toEqual([]);
  });
});

describe("live WebSocket", () => {
  async function listen(object: string, who: Who) {
    const response = await request(object, who, "/ws", { headers: { upgrade: "websocket" } });
    const socket = response.webSocket;
    if (!socket) throw new Error(`no socket: ${response.status}`);
    socket.accept();
    const events: unknown[] = [];
    socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
    return { socket, events };
  }

  it("pushes graph changes to every tab and Ask events only to the caller and approvers", async () => {
    const object = await seed();
    const ana = await listen(object, "ana");
    const bob = await listen(object, "bob");
    const changed = await op(object, "ana", "card.set_public", { cardId: "app", public: true });
    const graphChanged = { type: "graph.changed", changeId: changed.body.data?.changeId };
    await until(() => ana.events.length === 1 && bob.events.length === 1);
    expect(bob.events).toEqual([graphChanged]);

    const asked = await op(object, "agent", "card.set_public", { cardId: "app", public: false });
    await until(() => ana.events.length === 2);
    expect(ana.events[1]).toEqual({ type: "ask.created", askId: asked.body.askId });
    await op(object, "ana", "wire.delete", { wireId: "w-agent" });
    await until(() => bob.events.length === 2);
    expect(bob.events.map((event) => (event as { type: string }).type)).toEqual([
      "graph.changed",
      "graph.changed",
    ]);
    ana.socket.close();
    bob.socket.close();
  });
});
