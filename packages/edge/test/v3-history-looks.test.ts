// Whoever controls a card reads in Activity that somebody looked inside (`history/who`).
import type { HistoryChangeItem } from "@kitshn/core/history";
import { expect } from "vitest";
import { putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { approval, owner, scenario, type Login } from "./identity-login.ts";

scenario("a look inside a card shows to whoever controls it, there where it was", async (f) => {
  const { sql } = f;
  putRoom(sql, { id: "shed", parentRoomId: null, name: "Shed" });
  putCard(sql, card("box", { roomId: "garden", capabilities: { values_meta: {} } }));
  for (const [id, targetId] of [
    ["kim", "garden"],
    ["lee", "shed"],
  ] as const) {
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
    putWire(sql, { ...owner, id: id + "s", who: id, targetKind: "room", targetId });
  }
  await f.grant([approval]);
  const [sam, kim, lee] = [
    await f.login("sam", true),
    await f.login("kim", true),
    await f.login("lee", true),
  ];
  let count = 0;
  const op = async (who: Login, name: string, input: object) => {
    const reply = await who.op(name, input, undefined, "r" + ++count);
    return reply.json<{ ok: boolean; askId?: string; data?: { request: string } }>();
  };
  const lines = async (who: Login) =>
    (await who.history()).items
      .filter((item): item is HistoryChangeItem => item.kind === "change" && item.op.startsWith("card.look"))
      .map((item) => [item.op, item.cardId, item.undoable] as const);

  const input = { cardId: "box", ops: ["jobs.list"] };
  const { askId } = await op(sam, "card.look", input);
  const answer = await f.admin.post("respond", { response: await f.admin.action(askId!, "approve") });
  expect(answer.status).toBe(200);
  const opened = await op(sam, "card.look", input);
  expect(opened).toMatchObject({ ok: true });
  expect(await lines(kim)).toEqual([["card.look", "box", false]]);
  expect(await lines(lee)).toEqual([]);

  // Kim ends it, and both read that. The card then goes to Lee, who reads nothing of before.
  expect(await op(kim, "card.look_end", { cardId: "box", request: opened.data!.request })).toMatchObject({
    ok: true,
  });
  const both = ["card.look_end", "card.look"];
  expect((await lines(kim)).map(([name]) => name)).toEqual(both);
  expect(await op(f.admin, "card.move", { cardId: "box", toRoomId: "shed" })).toMatchObject({ ok: true });
  expect(await lines(lee)).toEqual([]);
  expect((await lines(kim)).map(([name]) => name)).toEqual(both);
  // Who looked keeps their own line.
  expect((await lines(sam)).map(([name]) => name)).toContain("card.look");
});
