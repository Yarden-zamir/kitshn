// The `?demo=1` source acts as the Worker does, so the demo never shows what kitshn would not do.
import type { ChangeId, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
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

describe("demo requests", () => {
  const start = async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false, moves: true });
    const roomOf = async (id: string) =>
      (await source.load()).graph.cards.find((card) => card.id === id)?.roomId;
    const open = async () =>
      (await source.requests!.load()).requests.filter(({ state }) => state === "pending").map(({ id }) => id);
    return { source, roomOf, open };
  };
  it("keeps a move that the rule answers with a request waiting, until somebody takes it back", async () => {
    const { source, roomOf, open } = await start();
    const before = await roomOf("docs");
    // You hold control on Games through a Wire that asks dana.
    const asked = await source.call("card.move", { cardId: "docs", toRoomId: "games" as RoomId } as never);
    if (asked.ok || !("askId" in asked)) throw new Error("the move did not ask");
    expect(await open()).toContain(asked.askId);
    await source.requests!.takeBack(asked.askId);
    expect(await open()).not.toContain(asked.askId);
    expect(await roomOf("docs")).toBe(before);
  });

  it.each([
    ["approve", "home-lab"],
    ["deny", "sites"],
  ] as const)("%s the move of an agent", async (action, room) => {
    const { source, roomOf, open } = await start();
    const requestId = "request-move-docs";
    await source.requests!.respond({ requestId, rowId: "approver", nonce: "demo", action });
    expect(await open()).not.toContain(requestId);
    expect(await roomOf("docs")).toBe(room);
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
