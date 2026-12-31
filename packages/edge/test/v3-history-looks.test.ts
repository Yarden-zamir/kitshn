// Whoever controls a card reads in Activity what happened to it without a change of the map, such as a look inside
// (`history/who`).
import type { HistoryChangeItem } from "@kitshn/core/history";
import { expect } from "vitest";
import { putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { approval, owner, scenario, type Login } from "./identity-login.ts";

/** Each of these lines names one card and nothing else of the map. */
const LINES = [
  "site.go_back box 2026-12-31T10:00:00.000Z",
  "site.went_back box 2026-12-31T10:00:00.000Z",
  "site.undo_go_back box 2026-12-31T10:00:00.000Z",
  "site.undid_go_back box",
  "site.go_back_failed box",
  "site.block_visitor box v_1",
  "site.unblock_visitor box v_1",
  "github.delete_run_logs box acme/shop run 7",
];
scenario("what happened to an app or its repository shows to whoever controls the card", async (f) => {
  const { sql } = f;
  putRoom(sql, { id: "shed", parentRoomId: null, name: "Shed" });
  putCard(sql, card("box", { roomId: "shed" }));
  for (const [id, targetId] of [
    ["kim", "shed"],
    ["lee", "garden"],
  ] as const) {
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
    putWire(sql, { ...owner, id: id + "s", who: id, targetKind: "room", targetId });
  }
  sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
  const [kim, lee] = [await f.login("kim", true), await f.login("lee", true)];
  const kitshn = f.map as unknown as { recordChange(by: string, summary: string, cardId?: string): string };
  for (const line of LINES) kitshn.recordChange("owner", line, "box");
  // Without its card, a line is for owners alone.
  kitshn.recordChange("owner", LINES[0]!);
  const read = async (who: Login, query = "") =>
    (await who.history(query)).items.flatMap((item) => (item.kind === "change" ? [item] : []));
  expect((await read(kim)).map(({ summary }) => summary).toReversed()).toEqual(LINES);
  // It is a line of the card, also under View history.
  expect(await read(kim, "?cardId=box")).toHaveLength(LINES.length);
  expect((await read(kim)).some(({ undoable }) => undoable)).toBe(false);
  expect(await read(lee)).toEqual([]);
  expect(await read(f.admin)).toHaveLength(LINES.length + 1);
});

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
