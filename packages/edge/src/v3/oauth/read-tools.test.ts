import { buildGraph, type CardId, type MemberId } from "@kitshn/core";
import { expect, it } from "vitest";
import { HOUR, T0, wire, world } from "../reconcile/testkit.ts";
import { handleReadMcp } from "./read-tools.ts";

function fixture(count = 1) {
  const ids = Array.from({ length: count }, (_, i) => ("card-" + String(i).padStart(3, "0")) as CardId);
  const base = world([], {
    publicSite: true,
    cards: ids.map((id) => ({ id, capabilities: { workload: { driver: "compose" } } })),
  });
  const memberId = "reader" as MemberId;
  const graph = buildGraph({
    rooms: [...base.rooms.values()],
    cards: [...base.cards.values()].map((card) => ({
      ...card,
      name: card.id === ids[0] ? "Dashboard" : "private@example.com",
    })),
    members: [
      ...base.members.values(),
      { kind: "leaf", id: memberId, name: "Reader", verifier: "oauth", externalId: "hidden-identity" },
    ],
    wires: [
      ...base.wires.values(),
      wire("owner", { room: "work" }, "alice", { level: "control" }),
      ...ids.map((id) =>
        wire("grant-" + id, { card: id }, memberId, { ops: ["card.read"], endsAt: T0 + HOUR }),
      ),
    ],
  });
  const connection = {
    memberId,
    grantorId: "alice" as MemberId,
    expiresAt: T0 + HOUR,
    revokedAt: null,
    cardIds: [...ids].reverse(),
  };
  const message = (method: string, params?: unknown) =>
    handleReadMcp({ jsonrpc: "2.0", id: 1, method, params }, graph, connection, T0);
  const call = async (name: string, args?: unknown) => {
    const response = await message("tools/call", { name, arguments: args });
    expect(response).toMatchObject({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text" }] } });
    const { result } = response as { result: { content: { text: string }[]; structuredContent: unknown } };
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    return result.structuredContent;
  };
  return { message, call, connection, graph, ids };
}
const list = "kitshn.cards.list",
  get = "kitshn.cards.get";
it("offers two read tools independent of the number of shared cards", async () => {
  const { message, connection, graph } = fixture(100);
  const catalog = await message("tools/list");
  expect(catalog).toMatchObject({
    result: {
      tools: [
        { name: list, annotations: { readOnlyHint: true } },
        { name: get, annotations: { readOnlyHint: true } },
      ],
    },
  });
  expect(JSON.stringify(catalog)).not.toMatch(/card-000|hidden-identity|@example/);
  expect(await message("initialize")).toMatchObject({
    result: { capabilities: { tools: { listChanged: false } } },
  });
  expect(
    await handleReadMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, graph, connection, T0),
  ).toBeNull();
});
it("paginates only current grants and omits unrelated identity, location and configuration data", async () => {
  const { call, ids } = fixture(21);
  const page = await call(list);
  expect(page).toEqual({
    ok: true,
    data: {
      cards: ids
        .slice(0, 20)
        .map((cardId, i) => ({ cardId, name: i ? cardId : "Dashboard", placement: "machine" })),
      nextCursor: ids[19],
    },
  });
  expect(await call(list, { cursor: ids[19] })).toEqual({
    ok: true,
    data: { cards: [{ cardId: ids[20], name: ids[20], placement: "machine" }] },
  });
  expect(await call(get, { cardId: ids[0] })).toEqual({
    ok: true,
    data: { cardId: ids[0], name: "Dashboard", placement: "machine" },
  });
});
it("refuses stale tools, unselected public cards, missing cards and revoked reads uniformly", async () => {
  const { call, ids, connection } = fixture();
  const refused = await call(get, { cardId: "site" });
  expect(refused).toMatchObject({ ok: false, error: { code: "refused" } });
  expect(await call(get, { cardId: "missing" })).toEqual(refused);
  expect(await call(list, { cursor: "site" })).toEqual({ ok: true, data: { cards: [] } });
  expect(await call("state.read", {})).toEqual(refused);
  connection.cardIds.length = 0;
  expect(await call(get, { cardId: ids[0] })).toEqual(refused);
});
it("accepts only the declared arguments", async () => {
  const { call, ids } = fixture();
  for (const args of [{}, { cardId: ids[0], _intent: "extra" }, { cardId: 1 }, null, []])
    expect(await call(get, args)).toMatchObject({ error: { code: "invalid" } });
  for (const args of [{ cursor: 1 }, { limit: 100 }, { cardId: ids[0] }, null, []])
    expect(await call(list, args)).toMatchObject({ error: { code: "invalid" } });
});

it("refuses both tools after revocation, expiry or invalid selection", async () => {
  const { graph, connection, ids } = fixture();
  const request = (name: string) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: name === get ? { cardId: ids[0] } : {} },
  });
  for (const change of [
    { revokedAt: T0 },
    { expiresAt: T0 },
    { cardIds: Array(101).fill(ids[0]) },
    { cardIds: null },
    { cardIds: [ids[0], "bad id"] },
  ]) {
    for (const name of [list, get])
      expect(
        await handleReadMcp(request(name), graph, { ...connection, ...change } as typeof connection, T0),
      ).toMatchObject({ result: { isError: true, structuredContent: { error: { code: "refused" } } } });
  }
});

it("resumes past a revoked cursor without returning the removed Card", async () => {
  const { call, connection, ids } = fixture(21);
  const page = await call(list);
  expect(page).toMatchObject({ data: { nextCursor: ids[19] } });
  connection.cardIds = connection.cardIds.filter((id) => id !== ids[19]);
  expect(await call(list, { cursor: ids[19] })).toEqual({
    ok: true,
    data: { cards: [{ cardId: ids[20], name: ids[20], placement: "machine" }] },
  });
  expect(await call(get, { cardId: ids[19] })).toMatchObject({ error: { code: "refused" } });
  expect(await call(list)).not.toHaveProperty("data.nextCursor");
});
