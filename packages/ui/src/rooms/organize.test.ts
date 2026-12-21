import { type CardId, type RoomId } from "@kitshn/core/client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetPasskeySession, subscribeLoginPrompt, type PendingLogin } from "../lib/op.ts";

// `bun test --parallel=4` shares one module registry per worker, so an un-restored `vi.spyOn(globalThis, "fetch")` or
// `vi.spyOn(window, "open")` keeps its wrapped original and queued answers alive in any later file that reuses this
// worker. Restoring every spy here is a safety net on top of each test's own cleanup.
afterEach(() => {
  vi.restoreAllMocks();
  resetPasskeySession();
});
import { httpRoomsSource } from "./source.ts";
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
  it("never resends a mutation after a lost reply or offers unconfirmed Undo", async () => {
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
    expect(result).toMatchObject({
      ok: false,
      error: { code: "internal", message: "The change is unconfirmed. Check Activity before you try again." },
    });
    expect(spy.mock.calls).toEqual([[name, direct, { passkey: true }]]);
    expect((await source.load()).graph.rooms.filter((room) => room.name === direct.name)).toHaveLength(1);
    expect(hook.result.current.canUndo).toBe(false);
    expect(hook.result.current.notice).toContain("unconfirmed");
  });
  it("keeps a replay redirect passive until the user acts", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302 }));
    let prompt: PendingLogin | null = null;
    const unsubscribe = subscribeLoginPrompt((next) => (prompt = next));
    try {
      const replay = httpRoomsSource.call(name, input, { passkey: true, interactive: false });
      await vi.waitFor(() => expect(prompt?.status).toBe("ready"));
      expect(open).not.toHaveBeenCalled();
      unsubscribe();
      await expect(replay).rejects.toMatchObject({ status: 401 });
    } finally {
      unsubscribe();
      open.mockRestore();
      fetch.mockRestore();
      resetPasskeySession();
    }
  });

  it("stops a socket replay when the Worker adds a passkey requirement", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const pending = await act(() => hook.result.current.run(name, input));
    if (pending.ok || !("askId" in pending)) throw new Error("Missing Ask");
    const spy = vi.spyOn(source, "call").mockResolvedValue({
      ok: false,
      error: { code: "passkey", message: "Passkey required" },
    });
    await act(() =>
      source.asks.answer(
        { askId: pending.askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" },
        { passkey: false, keepalive: false },
      ),
    );
    await waitFor(() => expect(hook.result.current.notice).toContain("Passkey required"));
    expect(spy.mock.calls).toEqual([[name, input, { interactive: false }]]);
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
        [name, input, { interactive: false }],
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
