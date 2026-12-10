// The `?demo=1` source acts as the Worker does, so the demo never shows what kitshn would not do.
import type { ChangeId, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { demoSource } from "../ask/demo.ts";
import { demoRoomsSource } from "./demo.ts";
import { demoSql } from "./demo-site.ts";

const changeIdOf = (result: { readonly ok: boolean; readonly data?: unknown }) =>
  (result.data as { readonly changeId: ChangeId }).changeId;

describe("demo Undo", () => {
  it("reverts only the change it undoes, and keeps the changes after it", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const first = await source.call("card.move", { cardId: "docs", toRoomId: "machines" as RoomId } as never);
    const second = await source.call("card.move", {
      cardId: "notes",
      toRoomId: "machines" as RoomId,
    } as never);
    expect(first.ok && second.ok).toBe(true);
    const undone = await source.call("change.undo", { changeId: changeIdOf(first) } as never);
    expect(undone.ok).toBe(true);
    const roomOf = async (id: string) =>
      (await source.load()).graph.cards.find((card) => card.id === id)?.roomId;
    expect(await roomOf("docs")).not.toBe("machines");
    expect(await roomOf("notes")).toBe("machines");
    // A change undoes once.
    expect((await source.call("change.undo", { changeId: changeIdOf(first) } as never)).ok).toBe(false);
  });
});

describe("demo Asks", () => {
  it("keeps a move that the rule answers with an Ask pending, in the queue that /ask shares, until it is approved", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const roomOf = async (id: string) =>
      (await source.load()).graph.cards.find((card) => card.id === id)?.roomId;
    const before = await roomOf("docs");
    // You hold control on Games through a Wire that asks dana.
    const asked = await source.call("card.move", { cardId: "docs", toRoomId: "games" as RoomId } as never);
    if (asked.ok || !("askId" in asked)) throw new Error("the move did not ask");
    expect(await roomOf("docs")).toBe(before);
    expect((await source.mine()).map((ask) => ask.id)).toContain(asked.askId);
    // `/ask/<askId>?demo=1` reads the same queue.
    const page = demoSource();
    expect((await page.load(asked.askId)).map((ask) => ask.id)).toContain(asked.askId);

    await source.asks.answer(
      { askId: asked.askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" },
      { passkey: false, keepalive: false },
    );
    expect(await roomOf("docs")).toBe("games");
    expect((await source.mine()).map((ask) => ask.id)).not.toContain(asked.askId);
    expect((await page.load(asked.askId)).map((ask) => ask.id)).not.toContain(asked.askId);
  });

  it("drops a denied Ask and changes nothing", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const asked = await source.call("card.move", { cardId: "docs", toRoomId: "games" as RoomId } as never);
    if (asked.ok || !("askId" in asked)) throw new Error("the move did not ask");
    await source.asks.answer({ askId: asked.askId, answer: "deny" }, { passkey: false, keepalive: false });
    expect((await source.load()).graph.cards.find((card) => card.id === "docs")?.roomId).not.toBe("games");
    expect(await source.mine()).not.toContainEqual(expect.objectContaining({ id: asked.askId }));
  });
});

describe("demo SQL", () => {
  const rows = [
    { collection: "guestbook", id: "r-1", data: { name: "Sam" } },
    { collection: "guestbook", id: "r-2", data: { name: "Dana" } },
    { collection: "signups", id: "s-1", data: { day: 1 } },
  ] as unknown as Parameters<typeof demoSql>[0];

  it("answers the count by collection and a simple select from its rows", () => {
    expect(demoSql(rows, "SELECT collection, count(*) AS rows FROM rows GROUP BY collection").rows).toEqual([
      { collection: "guestbook", rows: 2 },
      { collection: "signups", rows: 1 },
    ]);
    expect(
      demoSql(rows, "SELECT * FROM rows WHERE collection = 'guestbook' LIMIT 1").rows.map((row) => row["id"]),
    ).toEqual(["r-1"]);
  });

  it("says that any other query got no real result", () => {
    const [only] = demoSql(rows, "SELECT key FROM kv").rows;
    expect(String(only?.["demo"])).toContain("no result of your query");
  });
});
