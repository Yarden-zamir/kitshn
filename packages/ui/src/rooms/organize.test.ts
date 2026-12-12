import { type CardId, type RoomId } from "@kitshn/core/client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { demoRoomsSource } from "./demo.ts";
import { useRooms } from "./store.ts";

const name = "organize.createRoomAndMove";
const input = {
  name: "Shared",
  parentRoomId: "games" as RoomId,
  requestId: "first",
  cards: [{ cardId: "minecraft" as CardId, fromRoomId: "games" as RoomId }],
  wires: [],
  promoteWireIds: [],
};

describe("one organization request", () => {
  it("recovers one lost reply without a second Room or Undo entry", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const send = source.call;
    const spy = vi.spyOn(source, "call").mockImplementationOnce(async (op, values, options) => {
      const result = await send(op, values, options);
      expect(result.ok).toBe(true);
      throw new TypeError("Response lost");
    });
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const direct = { ...input, parentRoomId: null };
    const result = await act(() => hook.result.current.run(name, direct));
    expect(result.ok).toBe(true);
    expect(spy.mock.calls).toEqual([
      [name, direct, { passkey: true }],
      [name, direct, { passkey: true }],
    ]);
    expect((await source.load()).graph.rooms.filter((room) => room.name === direct.name)).toHaveLength(1);
    act(() => hook.result.current.undo());
    await waitFor(() => expect(hook.result.current.canUndo).toBe(false));
    expect((await source.load()).graph.rooms.some((room) => room.name === direct.name)).toBe(false);
  });
  it.each(["approve", "deny"] as const)(
    "keeps the map intact until an answer and retries only on approval (%s)",
    async (answer) => {
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      const spy = vi.spyOn(source, "call");
      const hook = renderHook(() => useRooms(source, () => {}));
      await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
      const before = (await source.load()).graph;
      const askId = await act(async () => {
        const pending = await hook.result.current.run(name, input);
        if (pending.ok || !("askId" in pending)) throw new Error("Missing Ask");
        return pending.askId;
      });
      expect((await source.load()).graph).toEqual(before);
      expect(hook.result.current.canUndo).toBe(false);
      await act(async () => {
        await source.asks.answer(
          answer === "approve"
            ? { askId, answer, duration: "once", targetScope: "card", opScope: "op" }
            : { askId, answer },
          { passkey: false, keepalive: false },
        );
      });
      if (answer === "deny") {
        expect(spy).toHaveBeenCalledTimes(1);
        expect((await source.load()).graph).toEqual(before);
        return;
      }
      await waitFor(() => expect(hook.result.current.canUndo).toBe(true));
      expect(spy.mock.calls).toEqual([
        [name, input],
        [name, input],
      ]);
      const after = (await source.load()).graph;
      const room = after.rooms.find((room) => room.name === input.name);
      expect(room?.parentRoomId).toBe("games");
      expect(after.cards.find((card) => card.id === "minecraft")?.roomId).toBe(room?.id);
      expect(await source.call(name, input)).toEqual(await spy.mock.results[1]!.value);
      expect(await source.call(name, { ...input, name: "Different" })).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
      expect((await source.load()).graph).toEqual(after);
      act(() => hook.result.current.undo());
      await waitFor(() => expect(hook.result.current.canUndo).toBe(false));
      expect((await source.load()).graph).toEqual(before);
    },
  );
});
