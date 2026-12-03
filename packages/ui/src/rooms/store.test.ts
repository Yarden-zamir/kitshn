import { buildGraph, type Card, type CardId, type RoomId } from "@kitshn/core/client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { demoRoomsSource } from "./demo.ts";
import { moveCards, useRooms } from "./store.ts";

const MOVED = ["docs", "pr-412", "pr-415"];

describe("moveCards", () => {
  it("shows a whole selection moved at once, and reloads once at the end of the batch", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const first = hook.result.current.snapshot;
    if (first === null) throw new Error("no snapshot");
    const graph = buildGraph(first.graph);
    const cards = MOVED.map((id) => graph.cards.get(id as CardId)).filter((card): card is Card => !!card);
    expect(cards).toHaveLength(MOVED.length);

    const load = vi.spyOn(source, "load");
    // The first op waits, to look at the map in the middle of the batch.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const send = source.call;
    const call = vi.spyOn(source, "call").mockImplementationOnce(async (name, input) => {
      await held;
      return send(name, input);
    });

    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = moveCards(hook.result.current, graph, cards, "games" as RoomId);
    });
    const view = () => hook.result.current.snapshot?.graph;
    const roomOf = (id: string) => view()?.cards.find((card) => card.id === id)?.roomId;
    expect(MOVED.map(roomOf)).toEqual(["games", "games", "games"]);
    // The Folder that the move empties goes in the same step.
    expect(view()?.rooms.some((room) => room.id === "previews")).toBe(false);

    release();
    await act(async () => {
      await done;
    });
    expect(call.mock.calls.map(([name]) => name)).toEqual([
      "card.move",
      "card.move",
      "card.move",
      "room.delete",
    ]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(MOVED.map(roomOf)).toEqual(["games", "games", "games"]);
  });
});
