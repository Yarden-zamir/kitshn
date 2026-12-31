// Exercise the production route, real SQLite transactions and the Ask lifecycle with signed test identities.
import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { KITSHN_ROOM_ID, type OpName, type OpResult } from "@kitshn/core";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { signed } from "./worker.ts";

const context = env as unknown as V3Env;
const db = <T>(work: (sql: SqlStorage) => T) =>
  runInDurableObject(context.KITSHN.getByName("kitshn"), (_, state) => work(state.storage.sql));
const command = "organize.createRoomAndMove";
const grant = {
  who: "partner",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
} as const;
const input = {
  requestId: "pair",
  name: "Pair",
  parentRoomId: null,
  cards: [
    { cardId: "one", fromRoomId: "source" },
    { cardId: "two", fromRoomId: "old" },
  ],
  wires: [grant],
  promoteWireIds: ["direct-one", "direct-two"],
};

async function op<K extends OpName>(name: K | "ask.answer", body: unknown, who = "owner") {
  const email = `${who}@example.com`;
  const request = new Request(`https://kit.example.com/op/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-access-jwt-assertion": await accessToken("admin-aud", { email }),
    },
    body: JSON.stringify(body),
  });
  const response = await signed(request, email);
  return (await response.json()) as OpResult<K>;
}

const delegate = (sql: SqlStorage, fields: Partial<store.Wire>) =>
  store.putWire(sql, {
    ...grant,
    id: "delegate",
    level: "control",
    targetKind: "room",
    targetId: KITSHN_ROOM_ID,
    ...fields,
  });

const snapshot = () =>
  db((sql) => {
    const graph = loadGraph(sql);
    return {
      rooms: [...graph.rooms.values()],
      cards: [...graph.cards.values()],
      wires: [...graph.wires.values()],
      changes: store.recentChanges(sql, 10),
    };
  });

beforeEach(async () => {
  await reset();
  stubAccessCerts();
  const response = await worker.fetch(
    new Request("https://kit.example.com/api/state", {
      headers: { "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }) },
    }),
    context,
  );
  expect(response.status).toBe(200);
  await db((sql) => {
    store.putMember(sql, {
      id: "partner",
      kind: "leaf",
      verifier: "person",
      externalId: "partner@example.com",
      body: { name: "Partner" },
    });
    store.putRoom(sql, { id: "source", name: "Source", parentRoomId: null });
    store.putRoom(sql, { id: "old", name: "Old", parentRoomId: "source" });
    for (const id of ["one", "two"]) {
      store.putCard(
        sql,
        card(id, {
          roomId: id === "one" ? "source" : "old",
          notes: "not for consent",
          capabilities: { data: { private: "hidden" } },
        }),
      );
      store.putWire(sql, { id: `direct-${id}`, targetKind: "card", targetId: id, ...grant });
    }
    store.putWire(sql, { id: "old-wire", targetKind: "room", targetId: "old", ...grant });
  });
});

describe(command, () => {
  it("commits every row once and restores the Folder, its Wire and both direct grants in one Undo", async () => {
    const before = await snapshot();
    const result = await op(command, input);
    if (!result.ok) throw new Error(JSON.stringify(result));
    const { roomId, changeId } = result.data;
    const after = await snapshot();
    expect(after.changes).toHaveLength(1);
    // A lost reply must be recoverable even though the source Folder has already gone.
    expect(await op(command, input)).toEqual(result);
    expect(await op(command, { ...input, name: "Other" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(await op("command.status", { requestId: input.requestId })).toMatchObject({
      ok: true,
      data: { result: result.data },
    });
    expect(await snapshot()).toEqual(after);
    expect(after.changes[0]).toMatchObject({ id: Number(changeId), summary: `${command} ${roomId} 2 1` });
    expect(after.rooms.some((room) => room.id === "old")).toBe(false);
    expect(after.cards.filter((card) => card.roomId === roomId).map((card) => card.id)).toEqual([
      "one",
      "two",
    ]);
    expect(after.wires.filter((wire) => wire.targetId === roomId)).toEqual([
      { ...grant, targetKind: "room", targetId: roomId, id: expect.any(String) },
    ]);
    expect(after.wires.some((wire) => ["old-wire", ...input.promoteWireIds].includes(wire.id))).toBe(false);
    expect(await op("change.undo", { changeId })).toMatchObject({ ok: true });
    const restored = await snapshot();
    expect(restored).toEqual({ ...before, changes: expect.any(Array) });
    expect(restored.changes[0]?.undoes).toBe(Number(changeId));
  });

  it("requires original card and destination authority and caps grants before any write", async () => {
    for (const ops of [
      ["room.create"],
      ["room.create", "card.move", "wire.set", "wire.delete", "room.delete"],
    ]) {
      await db((sql) => delegate(sql, { ops }));
      const before = await snapshot();
      expect(await op(command, input, "partner")).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(await snapshot()).toEqual(before);
    }
  });

  it("requests passkey proof on the whole command before granting a Wire", async () => {
    await db((sql) => delegate(sql, { needsPasskey: true }));
    const before = await snapshot();
    expect(await op(command, input, "partner")).toMatchObject({
      ok: false,
      error: { code: "passkey", message: expect.stringContaining(`/op/passkey/${command}`) },
    });
    expect(await snapshot()).toEqual(before);
  });

  it("refuses cleanup without original room.delete and deletion without original wire.delete", async () => {
    for (const missing of ["room.delete", "wire.delete"]) {
      await db((sql) => {
        delegate(sql, {
          ops: ["room.create", "card.move", "wire.set", "room.delete", "wire.delete"].filter(
            (op) => op !== missing,
          ),
        });
        store.putWire(sql, { ...grant, id: "share", targetKind: "room", targetId: KITSHN_ROOM_ID });
      });
      const before = await snapshot();
      expect(await op(command, input, "partner")).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(await snapshot()).toEqual(before);
    }
  });

  it("refuses a compound Ask that lacks a common approver", async () => {
    await db((sql) => {
      delegate(sql, { ops: ["room.create"], asks: "owners" });
      delegate(sql, { id: "other", ops: ["card.move", "room.delete"], asks: "partner" });
    });
    const before = await snapshot();
    expect(await op(command, { ...input, wires: [], promoteWireIds: [] }, "partner")).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect(await snapshot()).toEqual(before);
  });

  it("rechecks the caller before it spends an approval", async () => {
    await db((sql) => delegate(sql, { targetId: "source", asks: "owners" }));
    const folder = { ...input, parentRoomId: "source", wires: [], promoteWireIds: [] };
    const pending = await op(command, folder, "partner");
    if (pending.ok || !("askId" in pending)) throw new Error(JSON.stringify(pending));
    await db((sql) => store.deleteWire(sql, "delegate"));
    const before = await snapshot();
    const answer = await op("ask.answer", {
      askId: pending.askId,
      answer: "approve",
      duration: "once",
      opScope: "op",
      targetScope: "card",
    });
    expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await snapshot()).toEqual(before);
    expect(await op(command, folder, "partner")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await snapshot()).toEqual(before);
  });

  it("does not grant its creator any extra access", async () => {
    await db((sql) => delegate(sql, { ops: ["room.create", "card.move"] }));
    const result = await op(
      command,
      { ...input, cards: input.cards.slice(0, 1), wires: [], promoteWireIds: [] },
      "partner",
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect((await snapshot()).wires.filter((wire) => wire.targetId === result.data.roomId)).toEqual([]);
  });

  it("rejects a stale move, a mismatched promotion, an unrelated Wire and invalid destinations without a partial change", async () => {
    const before = await snapshot();
    for (const patch of [
      { cards: [{ cardId: "one", fromRoomId: "old" }] },
      { wires: [{ ...grant, level: "use" }] },
      { promoteWireIds: ["old-wire"] },
      { parentRoomId: KITSHN_ROOM_ID },
      { parentRoomId: "old" },
      { cards: [...input.cards, input.cards[0]] },
      { requestId: "" },
    ])
      expect(await op(command, { ...input, ...patch })).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
    expect(await snapshot()).toEqual(before);
  });

  it("rolls the full change back on a late K-105 failure", async () => {
    await db((sql) => {
      for (const wire of loadGraph(sql).wires.values())
        if (wire.targetId === KITSHN_ROOM_ID) store.putWire(sql, { ...wire, endsAt: Date.now() + 60_000 });
    });
    const before = await snapshot();
    expect(await op(command, { ...input, wires: [], promoteWireIds: [] })).toMatchObject({
      ok: false,
      error: { code: "k105" },
    });
    expect(await snapshot()).toEqual(before);
  });

  it("binds one approval to the actual inherited Wires and repeats the gate before a write", async () => {
    await db((sql) => delegate(sql, { targetId: "source", asks: "owners" }));
    const folder = { ...input, parentRoomId: "source", wires: [], promoteWireIds: [] };
    const ask = async () => {
      const pending = await op(command, folder, "partner");
      if (pending.ok || !("askId" in pending)) throw new Error(JSON.stringify(pending));
      const { askId } = pending;
      const read = await op("ask.read", { askId });
      if (!read.ok) throw new Error(JSON.stringify(read));
      expect(read.data.text).toContain("Move two from old.");
      expect(read.data.text).toContain("Delete empty Folders old.");
      expect(read.data.text).not.toMatch(/not for consent|hidden/);
      return askId;
    };
    const approve = (askId: string) =>
      op("ask.answer", { askId, answer: "approve", duration: "once", opScope: "op", targetScope: "card" });
    const first = await ask();
    await db((sql) =>
      store.putWire(sql, {
        ...grant,
        id: "changed",
        targetKind: "room",
        targetId: "source",
        who: "everyone",
      }),
    );
    expect(await approve(first)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect((await snapshot()).changes).toHaveLength(0);
    folder.requestId = "fresh-review";
    const second = await ask();
    expect(second).not.toBe(first);
    expect((await snapshot()).changes).toHaveLength(0);
    expect(await approve(second)).toMatchObject({ ok: true });
    expect((await snapshot()).changes).toHaveLength(1);
    const made = await op(command, folder, "partner");
    expect(made).toMatchObject({ ok: true, data: { roomId: expect.any(String) } });
    expect((await snapshot()).changes).toHaveLength(1);
  });
});
