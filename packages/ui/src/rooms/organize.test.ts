import { type CardId, type RoomId } from "@kitshn/core/client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mapRequestWatcher, watchMapRequests } from "../lib/map-requests.ts";
import { resetPasskeySession, subscribeLoginPrompt, type PendingLogin } from "../lib/op.ts";
import { organize } from "./organize.ts";
import { httpRoomsSource } from "./source.ts";
import { demoRoomsSource } from "./demo.ts";
import { useRooms } from "./store.ts";

// A test that fails before its own cleanup must not leave its `fetch` or `window.open` spy, or its passkey login, to
// the next test.
afterEach(() => {
  vi.restoreAllMocks();
  resetPasskeySession();
});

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

  it.each(["approve", "deny"] as const)(
    "keeps the map intact until an answer, and the approval makes the Room (%s)",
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
      expect(spy.mock.calls).toEqual([[name, input]]);
      const after = (await source.load()).graph;
      const room = after.rooms.find((room) => room.name === input.name);
      expect(room?.parentRoomId).toBe("games");
      expect(after.cards.find((card) => card.id === "minecraft")?.roomId).toBe(room?.id);
      // The same call again answers what was made.
      expect(await act(() => hook.result.current.run(name, input))).toMatchObject({
        ok: true,
        data: { roomId: room?.id },
      });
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

  it.each([
    ["approved", { state: "consumed", ran: "done" }, "done", 1],
    ["refused", { state: "denied" }, "stop", 0],
  ] as const)("places a Room on the open page once it is made (%s)", async (_, end, kind, times) => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const requests = watchMapRequests("sam", vi.fn(), vi.fn());
    onTestFinished(() => requests.close());
    let asked = false;
    const spy = vi.spyOn(source, "call").mockImplementation(async (op) => {
      if (op === "ask.read") return { ok: true, data: { nextAction: { kind } } } as never;
      if (asked) return { ok: true, data: { roomId: "made", changeId: "9" } } as never;
      asked = true;
      mapRequestWatcher()!("ask-1", { op: name, retry: vi.fn() });
      return { ok: false, askId: "ask-1", identityRequest: true } as never;
    });
    const onCommit = vi.fn();
    const { requestId: _id, ...plan } = input;
    expect(await act(() => organize(hook.result.current, plan, { onCommit }))).toBeNull();
    expect(onCommit).not.toHaveBeenCalled();
    const view = { id: "ask-1", op: name, caller: "sam", expiresAt: Date.now() + 60_000, ...end };
    await act(async () => requests.update([view as never]));
    await waitFor(() => expect(spy.mock.calls.map(([op]) => op)).toContain("ask.read"));
    await waitFor(() => expect(onCommit).toHaveBeenCalledTimes(times));
    const sent = spy.mock.calls.flatMap(([op, values]) => (op === name ? [values] : []));
    expect(sent).toEqual(Array(times + 1).fill(sent[0]));
    if (times) expect(onCommit).toHaveBeenCalledWith("made");
  });
});
