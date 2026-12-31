import { buildGraph, type Card, type CardId, type RoomId } from "@kitshn/core/client";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { getJson, KernelReadError } from "../lib/kernel.ts";
import { NO_REPLY, OpTransportError } from "../lib/op.ts";
import { SaidNo } from "../lib/page-questions.ts";
import { reloadView } from "../lib/reload.ts";
import { demoRoomsSource } from "./demo.ts";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "./source.ts";
import { moveCards, RELOAD_FAILED, useRooms, type UndoNotice } from "./store.ts";

const MOVED = ["docs", "pr-412", "pr-415"];

async function mountDemo() {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const hook = renderHook(() => useRooms(source, () => {}));
  await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
  return { source, hook };
}

/** A promise and the function that resolves it. */
function held<T>() {
  let release: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}

describe("useRooms", () => {
  it("gives the message of a move the Undo of all its cards, and says what stays when a part fails", async () => {
    const { source, hook } = await mountDemo();
    const store = () => hook.result.current;
    const graph = buildGraph(store().snapshot!.graph);
    const cards = ["pi", "studio"].map((id) => graph.cards.get(id)!);
    const rooms = () =>
      cards.map((card) => store().snapshot!.graph.cards.find((each) => each.id === card.id)!.roomId);
    await act(async () => void (await moveCards(store(), graph, cards, "games" as RoomId)));
    expect(rooms()).toEqual(["games", "games"]);
    const said = () => store().notice as UndoNotice;
    expect([said().message, said().undo.length]).toEqual(["Moved 2 cards to Games.", 2]);
    // The passkey for the second one gets cancelled.
    const send = source.call;
    let calls = 0;
    vi.spyOn(source, "call").mockImplementation(async (name, input) => {
      calls += 1;
      return calls === 2
        ? { ok: false, error: { code: "refused", message: "You cancelled it." } }
        : send(name, input);
    });
    const { undo } = said();
    await act(async () => store().undoChanges(undo));
    expect(rooms()).toEqual(["games", "machines"]);
    expect(said().message).toBe("Took back 1 of 2 changes. The rest stays: You cancelled it.");
    expect(said().undo).toEqual([undo[0]]);
    await act(async () => store().undoChanges(said().undo));
    expect(rooms()).toEqual(["machines", "machines"]);
    expect([store().notice, store().canUndo]).toEqual([null, false]);
    await act(async () => store().undoChanges(undo));
    expect(store().notice).toBe("That is taken back already.");
    vi.restoreAllMocks();
  });

  it("reads the next map for a view that this one does not fit, and only one at a time", async () => {
    const { source, hook } = await mountDemo();
    const now = await source.load();
    const first = held<RoomsSnapshot>();
    const load = vi.spyOn(source, "load").mockReturnValueOnce(first.promise);
    let comes: Promise<boolean>[] = [];
    await act(async () => {
      comes = [hook.result.current.nextMap(), hook.result.current.nextMap()];
    });
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => first.release({ ...now, connections: {} }));
    expect(await Promise.all(comes)).toEqual([true, true]);
    load.mockRejectedValueOnce(new Error("offline"));
    await act(async () => expect(await hook.result.current.nextMap()).toBe(false));
    vi.restoreAllMocks();
  });

  it("follows a winning refresh and distinguishes a same-origin Access redirect", async () => {
    const { source, hook } = await mountDemo();
    const first = held<RoomsSnapshot>();
    const winner = await source.load();
    const load = vi.spyOn(source, "load").mockReturnValueOnce(first.promise).mockResolvedValueOnce(winner);
    await act(async () => {
      const check = hook.result.current.refresh();
      await hook.result.current.refresh();
      first.release({ ...winner, connections: {} });
      expect(await check).toBe(winner);
    });
    vi.stubGlobal("fetch", async () => ({ type: "opaqueredirect", status: 0 }));
    try {
      load.mockImplementationOnce(async () => {
        await getJson("/api/state");
        return winner;
      });
      expect(await hook.result.current.refresh()).toBe("login");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("draws every room that one batch creates as pending, and shows none of them before the Worker answers", async () => {
    const { source, hook } = await mountDemo();
    const gate = held<void>();
    const send = source.call;
    vi.spyOn(source, "call").mockImplementation(async (name, input) => {
      await gate.promise;
      return send(name, input);
    });
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = hook.result.current.runBatch([
        { name: "room.create", input: { name: "One", parentRoomId: null } },
        { name: "room.create", input: { name: "Two", parentRoomId: null } },
      ]);
    });
    const names = () => hook.result.current.snapshot?.graph.rooms.map((room) => room.name) ?? [];
    expect(names()).not.toContain("One");
    expect(
      hook.result.current.actions.flatMap((action) =>
        action.steps.map((step) => (step.kind === "create-room" ? step.name : step.kind)),
      ),
    ).toEqual(["One", "Two"]);
    gate.release();
    await act(async () => {
      await done;
    });
    expect(names()).toEqual(expect.arrayContaining(["One", "Two"]));
    expect(hook.result.current.actions).toEqual([]);
  });

  it("offers the passkey for a share, keeps its request id, and leaves a lost reply to the form", async () => {
    const { source, hook } = await mountDemo();
    const call = vi
      .spyOn(source, "call")
      .mockResolvedValueOnce({ ok: false, error: { code: "passkey", message: "Confirm with your passkey." } })
      .mockRejectedValueOnce(new TypeError("offline"));
    const input = {
      targetKind: "card",
      targetId: "docs" as CardId,
      who: [{ create: { verifier: "person", externalId: "dana@example.com" } }],
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    } as const;
    await act(async () => {
      const options = { click: true, quiet: true, passkey: false, sharing: { requestId: "same" } };
      const result = await hook.result.current.runCall({ name: "wire.share", input }, options);
      expect(result).toMatchObject({ ok: false, error: { code: "internal" } });
    });
    expect(call.mock.calls.map(([name, , options]) => [name, options])).toEqual([
      ["wire.share", { requestId: "same" }],
      ["wire.share", { requestId: "same", passkey: true }],
    ]);
    expect(hook.result.current.notice).toBeNull();
  });

  it("answers a call that does not reach kitshn as a failed result, with a notice and no rejection", async () => {
    const { source, hook } = await mountDemo();
    const before = hook.result.current.snapshot;
    vi.spyOn(source, "call").mockRejectedValueOnce(new Error("offline"));
    let result: unknown;
    await act(async () => {
      result = await hook.result.current.run("card.set_data", {
        cardId: "docs" as CardId,
        notes: "x",
      });
    });
    expect(result).toMatchObject({ ok: false, error: { code: "internal" } });
    expect(hook.result.current.notice).toContain("offline");
    expect(hook.result.current.snapshot).toBe(before);
  });

  it("never shows a snapshot load that ends after a newer load started", async () => {
    const { source, hook } = await mountDemo();
    const current = hook.result.current.snapshot;
    if (current === null) throw new Error("no snapshot");
    const slow = held<RoomsSnapshot>();
    vi.spyOn(source, "load")
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValueOnce({ ...current, admin: false });
    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = hook.result.current.reload();
      await hook.result.current.reload();
    });
    expect(hook.result.current.snapshot?.admin).toBe(false);
    await act(async () => {
      slow.release({ ...current, admin: true });
      await first;
    });
    expect(hook.result.current.snapshot?.admin).toBe(false);
  });

  it("clears the map once nothing is shared any more, and shows it again with the next load that works", async () => {
    const { source, hook } = await mountDemo();
    const load = vi
      .spyOn(source, "load")
      .mockRejectedValueOnce(new KernelReadError("/api/state", 403, null, true));
    await act(async () => hook.result.current.reload());
    expect(hook.result.current).toMatchObject({ snapshot: null, load: { status: "nothing" }, notice: null });
    // Another failure keeps the last map, as before.
    load.mockRestore();
    await act(async () => hook.result.current.reload());
    expect(hook.result.current.load.status).toBe("ready");
    vi.spyOn(source, "load").mockRejectedValueOnce(new KernelReadError("/api/state", 500));
    await act(async () => hook.result.current.reload());
    expect(hook.result.current.snapshot).not.toBeNull();
    expect(hook.result.current.notice).toContain(RELOAD_FAILED);
  });

  it("ignores a stale snapshot load failure after a newer load succeeded", async () => {
    const { source, hook } = await mountDemo();
    const current = hook.result.current.snapshot;
    if (current === null) throw new Error("no snapshot");
    let failSlow: (err: Error) => void = () => {};
    const slow = new Promise<RoomsSnapshot>((_, reject) => (failSlow = reject));
    vi.spyOn(source, "load")
      .mockImplementationOnce(() => slow)
      .mockResolvedValueOnce({ ...current, admin: false });
    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = hook.result.current.reload();
      await hook.result.current.reload();
    });
    expect(hook.result.current.load.status).toBe("ready");
    await act(async () => {
      failSlow(new Error("timed out"));
      await first;
    });
    expect(hook.result.current.load.status).toBe("ready");
    expect(hook.result.current.snapshot?.admin).toBe(false);
  });

  it("keeps simultaneous batches apart as distinct pending actions", async () => {
    const { source, hook } = await mountDemo();
    const gate = held<void>();
    const send = source.call;
    vi.spyOn(source, "call").mockImplementation(async (name, input) => {
      await gate.promise;
      return send(name, input);
    });
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = hook.result.current.run("room.create", { name: "Alpha", parentRoomId: null });
      second = hook.result.current.run("room.create", { name: "Beta", parentRoomId: null });
    });
    const { actions } = hook.result.current;
    expect(
      actions.map((action) => action.steps.map((step) => step.kind === "create-room" && step.name)),
    ).toEqual([["Alpha"], ["Beta"]]);
    expect(new Set(actions.map((action) => action.id)).size).toBe(2);
    gate.release();
    await act(async () => {
      await Promise.all([first, second]);
    });
  });

  it("retries once through the passkey route when an op answers code=passkey", async () => {
    const { source, hook } = await mountDemo();
    const send = source.call;
    const spy = vi.spyOn(source, "call").mockImplementationOnce(async () => ({
      ok: false as const,
      error: { code: "passkey", message: "This op needs a passkey: retry on /op/passkey/room.create." },
    }));
    spy.mockImplementationOnce((name, input, opts) => send(name, input, opts));
    let result: unknown;
    // `passkey: false`: the map did not know, so the Worker's refusal starts the passkey route.
    await act(async () => {
      result = await hook.result.current.runCall(
        { name: "room.create", input: { name: "Passkey Room", parentRoomId: null } },
        { passkey: false },
      );
    });
    expect(result).toMatchObject({ ok: true });
    expect(spy).toHaveBeenNthCalledWith(1, "room.create", {
      name: "Passkey Room",
      parentRoomId: null,
    });
    expect(spy).toHaveBeenNthCalledWith(
      2,
      "room.create",
      { name: "Passkey Room", parentRoomId: null },
      { passkey: true },
    );

    // A second passkey refusal stops after one retry instead of looping.
    const alwaysPasskey = vi.spyOn(source, "call").mockResolvedValue({
      ok: false as const,
      error: { code: "passkey", message: "This route needs a session of the passkey Access app." },
    });
    alwaysPasskey.mockClear();
    await act(async () => {
      result = await hook.result.current.runCall(
        { name: "room.create", input: { name: "Blocked", parentRoomId: null } },
        { passkey: false },
      );
    });
    expect(result).toMatchObject({ ok: false, error: { code: "passkey" } });
    expect(alwaysPasskey).toHaveBeenCalledTimes(2);
  });

  it("skips a duplicate snapshot reload when this tab's own graph.changed echo arrives, while reloading for other changes", async () => {
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    let push: (event: LiveEvent) => void = () => {
      throw new Error("not subscribed");
    };
    const source: RoomsSource = {
      ...base,
      subscribe(onEvent, onStatus) {
        push = onEvent;
        return base.subscribe(onEvent, onStatus);
      },
    };
    const onEvent = vi.fn();
    const load = vi.spyOn(source, "load");
    const hook = renderHook(() => useRooms(source, onEvent));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    load.mockClear();

    let changeId = "";
    await act(async () => {
      const result = await hook.result.current.run("room.create", {
        name: "Solo",
        parentRoomId: null,
      });
      if (!result.ok) throw new Error("expected ok");
      changeId = result.data.changeId;
    });
    expect(load).toHaveBeenCalledTimes(1);

    // Self-emitted socket echo for the same changeId still notifies onEvent, without firing a second load.
    await act(async () => {
      push({ type: "graph.changed", changeId });
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({ type: "graph.changed", changeId });

    // An event from another tab (unknown changeId or null) reloads normally.
    await act(async () => {
      push({ type: "graph.changed", changeId: "other-tab-change" });
    });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    await act(async () => {
      push({ type: "graph.changed", changeId: null });
    });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  });

  it("retries reloading if a post-op load fails after consuming that batch's graph.changed echo", async () => {
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    let push: (event: LiveEvent) => void = () => {
      throw new Error("not subscribed");
    };
    const source: RoomsSource = {
      ...base,
      subscribe(onEvent, onStatus) {
        push = onEvent;
        return base.subscribe(onEvent, onStatus);
      },
    };
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());

    const origLoad = source.load;
    let failLoad: (error: Error) => void = () => {};
    let loadStarted = () => {};
    const started = new Promise<void>((resolve) => (loadStarted = resolve));
    const load = vi
      .spyOn(source, "load")
      .mockImplementationOnce(
        () =>
          new Promise<RoomsSnapshot>((_, reject) => {
            failLoad = reject;
            loadStarted();
          }),
      )
      .mockImplementationOnce(() => origLoad());

    const origCall = source.call;
    let changeId = "";
    vi.spyOn(source, "call").mockImplementationOnce(async (name, input, options) => {
      const result = await origCall(name, input, options);
      if (result.ok && "changeId" in result.data && result.data.changeId !== null)
        changeId = result.data.changeId;
      return result;
    });

    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = hook.result.current.run("room.create", {
        name: "Recovered",
        parentRoomId: null,
      });
    });
    await started;
    // The batch's own echo lands while loadLatest() is still in flight, then loadLatest() fails.
    act(() => {
      push({ type: "graph.changed", changeId });
    });
    await act(async () => {
      failLoad(new Error("transient blip"));
      await done;
    });
    // finish() must retry via reload() so the committed room appears instead of reverting stale.
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(hook.result.current.snapshot?.graph.rooms.some((room) => room.name === "Recovered")).toBe(true),
    );
  });
});

describe("pending actions", () => {
  it.each([
    {
      call: { name: "room.rename", input: { roomId: "games" as RoomId, name: "Arcade" } },
      kind: "rename",
      done: (snapshot: RoomsSnapshot) => snapshot.graph.rooms.some((room) => room.name === "Arcade"),
    },
    {
      call: {
        name: "wire.set",
        input: {
          wireId: null,
          targetKind: "room",
          targetId: "games" as RoomId,
          who: "everyone",
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          endsAt: null,
        },
      },
      kind: "access",
      done: (snapshot: RoomsSnapshot) =>
        snapshot.graph.wires.some((wire) => wire.targetId === "games" && wire.who === "everyone"),
    },
    {
      call: {
        name: "card.create",
        input: { name: "Sketch", roomId: "games" as RoomId, placeId: null, capabilities: {} },
      },
      kind: "create-card",
      done: (snapshot: RoomsSnapshot) => snapshot.graph.cards.some((card) => card.name === "Sketch"),
    },
  ] as const)(
    "draws $kind as pending and never as done until the Worker answers",
    async ({ call, kind, done }) => {
      const { source, hook } = await mountDemo();
      const gate = held<void>();
      const send = source.call;
      vi.spyOn(source, "call").mockImplementationOnce(async (name, input, options) => {
        await gate.promise;
        return send(name, input, options);
      });
      let result: Promise<unknown> = Promise.resolve();
      act(() => {
        result = hook.result.current.runCall(call as never);
      });
      expect(hook.result.current.actions.flatMap((action) => action.steps.map((step) => step.kind))).toEqual([
        kind,
      ]);
      expect(done(hook.result.current.snapshot!)).toBe(false);
      gate.release();
      await act(async () => {
        await result;
      });
      expect(done(hook.result.current.snapshot!)).toBe(true);
      expect(hook.result.current.actions).toEqual([]);
    },
  );

  it("keeps a flow as one action across its batches, with the Room that it made, and ends it after the last", async () => {
    const { source, hook } = await mountDemo();
    const gate = held<void>();
    const send = source.call;
    vi.spyOn(source, "call")
      .mockImplementationOnce((name, input, options) => send(name, input, options))
      .mockImplementationOnce(async (name, input, options) => {
        await gate.promise;
        return send(name, input, options);
      });
    const step = {
      kind: "create-room",
      name: "Box",
      parentRoomId: "games" as RoomId,
      cardIds: ["minecraft" as CardId],
    } as const;
    let flow: Promise<unknown> = Promise.resolve();
    act(() => {
      flow = hook.result.current.trackAction([step], async (tracked) => {
        const created = await tracked.run("room.create", { name: "Box", parentRoomId: "games" as RoomId });
        if (!created.ok) return;
        await tracked.run("card.move", { cardId: "minecraft" as CardId, toRoomId: created.data.roomId });
      });
    });
    // The second batch waits: still one action, with the made Folder, and no flight of its own.
    await waitFor(() => expect(hook.result.current.actions[0]?.created).toHaveLength(1));
    expect(hook.result.current.actions).toHaveLength(1);
    expect(hook.result.current.flights).toEqual([]);
    gate.release();
    await act(async () => {
      await flow;
    });
    expect(hook.result.current.actions).toEqual([]);
  });
});

describe("a tab that closes or cannot reload the map", () => {
  it("calls no onCommit once the map unmounted, and still answers the caller", async () => {
    const { source, hook } = await mountDemo();
    const gate = held<void>();
    const send = source.call;
    vi.spyOn(source, "call").mockImplementationOnce(async (name, input) => {
      await gate.promise;
      return send(name, input);
    });
    const onCommit = vi.fn();
    const call = { name: "room.rename", input: { roomId: "games", name: "Play" } } as Parameters<
      typeof hook.result.current.runBatch
    >[0][number];
    let batch: ReturnType<typeof hook.result.current.runBatch> = Promise.resolve([]);
    act(() => void (batch = hook.result.current.runBatch([call], { onCommit })));
    expect(reloadView().held).toBe(true);
    hook.unmount();
    gate.release();
    expect((await batch).map((result) => result.ok)).toEqual([true]);
    expect(onCommit).not.toHaveBeenCalled();
    expect(reloadView().held).toBe(false);
  });

  it("keeps the map that shows when a later load fails", async () => {
    const { source, hook } = await mountDemo();
    const before = hook.result.current.snapshot;
    vi.spyOn(source, "load").mockRejectedValue(new Error("offline"));
    await act(() => hook.result.current.reload());
    expect(hook.result.current.snapshot).toBe(before);
    expect(hook.result.current.load.status).toBe("failed");
    expect(hook.result.current.notice).toBe("Could not reload the map: offline");
  });
});

describe("moveCards", () => {
  it("shows a whole selection in flight until the batch lands, and reloads once at the end", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const first = hook.result.current.snapshot;
    if (first === null) throw new Error("no snapshot");
    const graph = buildGraph(first.graph);
    const cards = MOVED.map((id) => graph.cards.get(id)).filter((card): card is Card => !!card);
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
      done = moveCards(hook.result.current, graph, cards, "machines" as RoomId);
    });
    const view = () => hook.result.current.snapshot?.graph;
    const roomOf = (id: string) => view()?.cards.find((card) => card.id === id)?.roomId;
    const before = MOVED.map(roomOf);
    // In flight: the cards stay where they are, and each move waits as a flight to Machines.
    expect(before).not.toContain("machines");
    expect(hook.result.current.flights.map(({ cardId, toRoomId }) => [cardId, toRoomId])).toEqual(
      MOVED.map((id) => [id, "machines"]),
    );
    // The Folder that the move empties stays until its cards are out.
    expect(view()?.rooms.some((room) => room.id === "previews")).toBe(true);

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
    expect(MOVED.map(roomOf)).toEqual(["machines", "machines", "machines"]);
    expect(view()?.rooms.some((room) => room.id === "previews")).toBe(false);
    expect(hook.result.current.flights).toEqual([]);
  });

  it("ends a refused move's flight and leaves the card where it was", async () => {
    const { source, hook } = await mountDemo();
    const graph = buildGraph(
      hook.result.current.snapshot?.graph ?? { rooms: [], cards: [], members: [], wires: [] },
    );
    const card = graph.cards.get("docs");
    if (!card) throw new Error("no docs card");
    const gate = held<void>();
    vi.spyOn(source, "call").mockImplementationOnce(async () => {
      await gate.promise;
      return { ok: false, error: { code: "refused", message: "Needs control on Games." } };
    });
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = moveCards(hook.result.current, graph, [card], "machines" as RoomId);
    });
    expect(hook.result.current.flights).toHaveLength(1);
    gate.release();
    await act(async () => {
      await done;
    });
    expect(hook.result.current.flights).toEqual([]);
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "docs")?.roomId).toBe(
      card.roomId,
    );
    expect(hook.result.current.notice).toBe("Needs control on Games.");
  });

  it("marks a flight that waits for the passkey, and ends it when the passkey retry lands", async () => {
    const { source, hook } = await mountDemo();
    const graph = buildGraph(
      hook.result.current.snapshot?.graph ?? { rooms: [], cards: [], members: [], wires: [] },
    );
    const card = graph.cards.get("docs");
    if (!card) throw new Error("no docs card");
    const gate = held<void>();
    const send = source.call;
    vi.spyOn(source, "call")
      .mockImplementationOnce(async () => ({
        ok: false,
        error: { code: "passkey", message: "This op needs a passkey." },
      }))
      .mockImplementationOnce(async (name, input) => {
        await gate.promise;
        return send(name, input);
      });
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = moveCards(hook.result.current, graph, [card], "machines" as RoomId, { passkey: false });
    });
    expect(hook.result.current.flights.map((flight) => flight.passkey)).toEqual([false]);
    await waitFor(() => expect(hook.result.current.flights.map((flight) => flight.passkey)).toEqual([true]));
    gate.release();
    await act(async () => {
      await done;
    });
    expect(hook.result.current.flights).toEqual([]);
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "docs")?.roomId).toBe(
      "machines",
    );
  });

  it("sends a move that the preview knows needs a passkey through the passkey app from the first call", async () => {
    const { source, hook } = await mountDemo();
    const graph = buildGraph(
      hook.result.current.snapshot?.graph ?? { rooms: [], cards: [], members: [], wires: [] },
    );
    const card = graph.cards.get("docs");
    if (!card) throw new Error("no docs card");
    const gate = held<void>();
    const send = source.call;
    const call = vi.spyOn(source, "call").mockImplementationOnce(async (name, input) => {
      await gate.promise;
      return send(name, input);
    });
    const slot = { col: 2, row: 0, w: 1, h: 1 };
    let landed = false;
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = moveCards(hook.result.current, graph, [card], "machines" as RoomId, {
        passkey: true,
        slots: new Map([[card.id, slot]]),
        onLanded: () => {
          landed = true;
        },
      });
    });
    // No `Moving…` first: the flight waits for the passkey from the start, in the dropped slot.
    expect(hook.result.current.flights.map((flight) => [flight.passkey, flight.slot])).toEqual([
      [true, slot],
    ]);
    expect(call.mock.calls[0]?.[2]).toEqual({ passkey: true });
    gate.release();
    await act(async () => {
      await done;
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(landed).toBe(true);
    expect(hook.result.current.flights).toEqual([]);
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "docs")?.roomId).toBe(
      "machines",
    );
  });

  it("opens the passkey login on the click of a batch that needs it, before any call, and stops if it fails", async () => {
    const demo = demoRoomsSource({ latencyMs: 0, live: false });
    const login = held<void>();
    let fail: (error: Error) => void = () => {};
    const failed = new Promise<void>((_, reject) => (fail = reject));
    const preparePasskey = vi.fn<() => Promise<void> | null>().mockReturnValueOnce(failed);
    const source: RoomsSource = { ...demo, asks: { ...demo.asks, preparePasskey } };
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const call = vi.spyOn(source, "call");
    const move = {
      name: "card.move",
      input: { cardId: "docs" as CardId, toRoomId: "machines" as RoomId },
    } as const;
    let done: Promise<readonly unknown[]> = Promise.resolve([]);
    act(() => {
      done = hook.result.current.runBatch([move], { passkey: true, click: true });
    });
    // On the stack of the click, so the browser lets the popup open; no call goes out before the login.
    expect(preparePasskey).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
    fail(new OpTransportError(401, "Passkey confirmation cancelled."));
    await act(async () => {
      expect(await done).toEqual([
        { ok: false, error: { code: "refused", message: "Passkey confirmation cancelled." } },
      ]);
    });
    expect(call).not.toHaveBeenCalled();
    expect(hook.result.current.actions).toEqual([]);

    // A batch that does not start on a click never opens the popup; one that needs no passkey neither.
    await act(async () => {
      await hook.result.current.runBatch([move], { passkey: true });
      await hook.result.current.runBatch([move], { passkey: false, click: true });
    });
    expect(preparePasskey).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);

    // A blocked gesture popup falls through to the normal send so the in-page prompt can take over.
    preparePasskey.mockReturnValueOnce(
      Promise.reject(new OpTransportError(401, "Confirm your passkey first: allow popups.", true)),
    );
    await act(async () => {
      await hook.result.current.runBatch([move], { passkey: true, click: true });
    });
    expect(call).toHaveBeenCalledTimes(3);
    expect(call).toHaveBeenLastCalledWith("card.move", move.input, { passkey: true });

    // A login that completes lets the batch run through the passkey app.
    preparePasskey.mockReturnValueOnce(login.promise);
    const back = {
      name: "card.move",
      input: { cardId: "docs" as CardId, toRoomId: "sites" as RoomId },
    } as const;
    act(() => {
      done = hook.result.current.runBatch([back], { passkey: true, click: true });
    });
    expect(call).toHaveBeenCalledTimes(3);
    login.release();
    await act(async () => {
      await done;
    });
    expect(call).toHaveBeenLastCalledWith("card.move", back.input, { passkey: true });
  });

  it("keeps a landed move's flight until a snapshot shows it, when a newer load makes its own stale", async () => {
    const { source, hook } = await mountDemo();
    const graph = buildGraph(
      hook.result.current.snapshot?.graph ?? { rooms: [], cards: [], members: [], wires: [] },
    );
    const card = graph.cards.get("docs");
    if (!card) throw new Error("no docs card");
    const load = source.load.bind(source);
    const slowLoad = held<void>();
    // The move's own load ends after a newer one started (a live reload), so it is stale.
    vi.spyOn(source, "load").mockImplementationOnce(async () => {
      const result = await load();
      await slowLoad.promise;
      return result;
    });
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = moveCards(hook.result.current, graph, [card], "machines" as RoomId);
    });
    await waitFor(() => expect(source.load).toHaveBeenCalledTimes(1));
    let newer: Promise<void> = Promise.resolve();
    act(() => {
      newer = hook.result.current.reload();
    });
    await act(async () => {
      await newer;
    });
    slowLoad.release();
    await act(async () => {
      await done;
    });
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "docs")?.roomId).toBe(
      "machines",
    );
    expect(hook.result.current.flights).toEqual([]);
  });

  it("hears once that a move landed when a newer load overtakes the one of the move", async () => {
    const { source, hook } = await mountDemo();
    const graph = buildGraph(hook.result.current.snapshot!.graph);
    const load = source.load.bind(source);
    const [slow, fast] = [held<void>(), held<void>()];
    vi.spyOn(source, "load")
      .mockImplementationOnce(() => slow.promise.then(load))
      .mockImplementationOnce(() => fast.promise.then(load));
    /** The Room of the card on the screen when the drop saves its slot. */
    const landed = vi.fn();
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = moveCards(hook.result.current, graph, [graph.cards.get("docs")!], "machines" as RoomId, {
        onLanded: landed,
      });
    });
    await waitFor(() => expect(source.load).toHaveBeenCalledTimes(1));
    let newer: Promise<void> = Promise.resolve();
    act(() => {
      newer = hook.result.current.reload();
    });
    // The load of the move ends first, but a newer one is on its way.
    slow.release();
    await act(async () => {
      await done;
    });
    expect(landed).not.toHaveBeenCalled();
    fast.release();
    await act(async () => {
      await newer;
    });
    expect(landed).toHaveBeenCalledOnce();
    expect(hook.result.current.snapshot?.graph.cards.find(({ id }) => id === "docs")?.roomId).toBe(
      "machines",
    );
  });

  it("clears a landed batch's flight and updates the snapshot while another batch stays in flight", async () => {
    const { source, hook } = await mountDemo();
    const graph = buildGraph(
      hook.result.current.snapshot?.graph ?? { rooms: [], cards: [], members: [], wires: [] },
    );
    const first = graph.cards.get("docs");
    const second = graph.cards.get("notes");
    if (!first || !second) throw new Error("missing demo cards");
    const gateA = held<void>();
    const gateB = held<void>();
    const send = source.call;
    vi.spyOn(source, "call")
      .mockImplementationOnce(async (name, input) => {
        await gateA.promise;
        return send(name, input);
      })
      .mockImplementationOnce(async (name, input) => {
        await gateB.promise;
        return send(name, input);
      });

    let doneA: Promise<unknown> = Promise.resolve();
    let doneB: Promise<unknown> = Promise.resolve();
    act(() => {
      doneA = moveCards(hook.result.current, graph, [first], "machines" as RoomId);
      doneB = moveCards(hook.result.current, graph, [second], "machines" as RoomId);
    });
    expect(hook.result.current.flights.map((flight) => flight.cardId)).toEqual(["docs", "notes"]);

    gateA.release();
    await act(async () => {
      await doneA;
    });
    // Batch A landed immediately even though Batch B is still in flight.
    expect(hook.result.current.flights.map((flight) => flight.cardId)).toEqual(["notes"]);
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "docs")?.roomId).toBe(
      "machines",
    );

    gateB.release();
    await act(async () => {
      await doneB;
    });
    expect(hook.result.current.flights).toEqual([]);
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "notes")?.roomId).toBe(
      "machines",
    );
  });

  it("clears a landed flight on a newer snapshot even if a later move redirected the card elsewhere, and lets the demo cancel its own Ask", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const graph = buildGraph(hook.result.current.snapshot!.graph);
    const docs = graph.cards.get("docs");
    if (!docs) throw new Error("missing docs");

    const origLoad = source.load;
    const slowLoad = held<void>();
    vi.spyOn(source, "load")
      .mockImplementationOnce(async () => {
        await slowLoad.promise;
        return origLoad();
      })
      .mockImplementation(() => origLoad());

    let moveA: Promise<unknown> = Promise.resolve();
    act(() => {
      moveA = moveCards(hook.result.current, graph, [docs], "machines" as RoomId);
    });
    await waitFor(() => expect(hook.result.current.flights).toHaveLength(1));
    let moveB: Promise<unknown> = Promise.resolve();
    act(() => {
      moveB = moveCards(hook.result.current, graph, [docs], "home-lab" as RoomId);
    });
    await act(async () => {
      await moveB;
      slowLoad.release();
      await moveA;
    });
    expect(hook.result.current.flights).toEqual([]);
    expect(hook.result.current.snapshot?.graph.cards.find((each) => each.id === "docs")?.roomId).toBe(
      "home-lab",
    );

    // Demo Ask made by moving into Games can be cancelled cleanly.
    const moved = await source.call("card.move", { cardId: "docs" as CardId, toRoomId: "games" as RoomId });
    expect(moved.ok).toBe(false);
    if (moved.ok || !("askId" in moved)) throw new Error("expected askId");
    const cancelled = await source.call("ask.cancel", { askId: moved.askId });
    expect(cancelled).toEqual({ ok: true, data: {} });
    expect((await source.mine()).some((ask) => ask.id === moved.askId)).toBe(false);
  });

  it("handles a batch referencing a missing card or Wire without throwing or wedging live reloads", async () => {
    const demo = demoRoomsSource({ latencyMs: 0, live: false });
    let push: (event: LiveEvent) => void = () => {};
    const load = vi.fn(demo.load);
    const source: RoomsSource = {
      ...demo,
      load,
      subscribe: (onEvent) => {
        push = onEvent;
        return () => {};
      },
    };
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());

    await act(async () => {
      await expect(
        hook.result.current.run("card.delete", { cardId: "gone-card" as CardId }),
      ).resolves.toBeDefined();
      await expect(
        hook.result.current.run("wire.delete", { wireId: "gone-wire" as never }),
      ).resolves.toBeDefined();
      await expect(
        hook.result.current.run("card.move", {
          cardId: "gone-card" as CardId,
          toRoomId: "machines" as RoomId,
        }),
      ).resolves.toBeDefined();
    });
    const afterOps = load.mock.calls.length;

    // Live reload must still run (running.current must be back at 0).
    act(() => push({ type: "graph.changed", changeId: null }));
    await waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(afterOps));
  });
});

describe("card health", () => {
  it("accepts tunnel samples for the current generation without polling or reviving a disconnected agent", async () => {
    const demo = demoRoomsSource({ latencyMs: 0, live: false });
    let push: (event: LiveEvent) => void = () => {};
    const source: RoomsSource = {
      ...demo,
      load: vi.fn(demo.load),
      subscribe(onEvent) {
        push = onEvent;
        return () => {};
      },
    };
    const hook = renderHook(() => useRooms(source, () => {}));
    const current = () => hook.result.current.snapshot?.connections?.studio;
    await waitFor(() => expect(current()?.generation).toBe("demo"));
    const loads = vi.mocked(source.load).mock.calls.length;
    const connection = {
      agent: "connected",
      generation: "demo",
      lastSeen: 500,
      tunnel: { state: "down", observedAt: 500 },
    } as const;
    const event = { type: "place.connection", placeId: "studio", connection } as const;
    act(() => push(event));
    expect(current()).toEqual(connection);
    act(() => push({ ...event, connection: { ...connection, generation: "old" } }));
    expect(current()).toEqual(connection);
    act(() => push({ type: "place.status", placeId: "studio", status: null }));
    act(() => push(event));
    expect(current()).toMatchObject({ agent: "disconnected", lastSeen: 500, tunnel: null });
    expect(source.load).toHaveBeenCalledTimes(loads);
  });

  it("patches the badge of a card on card.health with no reload, and drops it when the card is healthy", async () => {
    const demo = demoRoomsSource({ latencyMs: 0, live: false });
    let push: (event: LiveEvent) => void = () => {};
    const source: RoomsSource = {
      ...demo,
      load: vi.fn(demo.load),
      subscribe: (onEvent) => {
        push = onEvent;
        return () => {};
      },
    };
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    expect(hook.result.current.snapshot?.cardHealth["riffle"]?.state).toBe("unhealthy");
    const loads = vi.mocked(source.load).mock.calls.length;
    const loop = { state: "crash-loop", since: 1, service: "web", restarts: 4, exitCode: 1 } as const;
    act(() => push({ type: "card.health", cardId: "jellyfin", health: loop }));
    expect(hook.result.current.snapshot?.cardHealth["jellyfin"]).toEqual(loop);
    act(() => push({ type: "card.health", cardId: "riffle", health: null }));
    expect(hook.result.current.snapshot?.cardHealth).not.toHaveProperty("riffle");
    expect(vi.mocked(source.load).mock.calls.length).toBe(loads);
  });
});

describe("a new Room that waits for an approval", () => {
  const ROOM = {
    name: "Reading",
    parentRoomId: null,
    wires: [],
    cards: [{ cardId: "docs" as CardId, fromRoomId: "sites" as RoomId }],
    promoteWireIds: [],
    requestId: "request-1",
  };
  const status = (state: string, nextAction: object) => ({ ok: true, data: { state, nextAction } }) as never;
  const PENDING = status("pending", { kind: "wait", onApproval: "returnToClient" });
  const APPROVED = status("approved", { kind: "retryExact" });

  /** A tab that sent the command and got an Ask. `read` answers `ask.read`. */
  async function ask() {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const subscribe = vi.spyOn(source, "subscribe");
    const read = vi.fn(async (): Promise<never> => PENDING);
    const sent = vi.fn(
      async (): Promise<never> => ({ ok: true, data: { roomId: "r", changeId: "9" } }) as never,
    );
    sent.mockResolvedValueOnce({ ok: false, askId: "ask-1" } as never);
    vi.spyOn(source, "call").mockImplementation((name) => (name === "ask.read" ? read() : sent()));
    const hook = renderHook(() => useRooms(source, () => {}));
    await waitFor(() => expect(hook.result.current.snapshot).not.toBeNull());
    const [event, live] = subscribe.mock.calls[0]!;
    const run = () => hook.result.current.run("organize.createRoomAndMove", ROOM);
    return {
      hook,
      read,
      sent,
      run,
      event: (next: LiveEvent) => act(async () => event(next)),
      reconnect: () =>
        act(async () => {
          live("closed");
          live("connecting");
          live("open");
        }),
      show: () => act(async () => void document.dispatchEvent(new Event("visibilitychange"))),
    };
  }

  it.each(["reconnect", "show"] as const)(
    "is sent once when the tab missed the answer (%s)",
    async (back) => {
      const tab = await ask();
      await act(tab.run);
      await tab[back]();
      expect(tab.read).toHaveBeenCalledTimes(1);
      expect(tab.sent).toHaveBeenCalledTimes(1);
      expect(reloadView().held).toBe(true);
      tab.read.mockResolvedValue(APPROVED);
      await tab[back]();
      await tab[back]();
      await tab.event({ type: "ask.answered", askId: "ask-1", state: "approved" });
      expect(tab.sent).toHaveBeenCalledTimes(2);
      expect(reloadView().held).toBe(false);
    },
  );

  it("is sent once when two reads and the live event all say that it is approved", async () => {
    const tab = await ask();
    await act(tab.run);
    const answer = held<never>();
    tab.read.mockReturnValue(answer.promise);
    await tab.reconnect();
    await tab.show();
    await tab.event({ type: "ask.answered", askId: "ask-1", state: "approved" });
    await act(async () => answer.release(APPROVED));
    expect(tab.read).toHaveBeenCalledTimes(2);
    expect(tab.sent).toHaveBeenCalledTimes(2);
  });

  it("says only that it does not know, when kitshn did not answer", async () => {
    const tab = await ask();
    tab.sent.mockReset().mockRejectedValue(new OpTransportError(0, NO_REPLY));
    const save = () =>
      tab.hook.result.current.run("card.set_data", { cardId: "docs" as CardId, notes: "New" });
    expect(await act(save)).toMatchObject({ ok: false, error: { message: NO_REPLY } });
    tab.sent.mockRejectedValue(new OpTransportError(0, "Offline."));
    expect(await act(save)).toMatchObject({
      error: { message: "The change did not reach kitshn: Offline." },
    });
  });

  it("is sent when the approval came before the answer that names the Ask", async () => {
    const tab = await ask();
    const first = held<never>();
    tab.sent.mockReset().mockReturnValueOnce(first.promise);
    tab.sent.mockResolvedValue({ ok: true, data: { roomId: "r", changeId: "9" } } as never);
    tab.read.mockResolvedValue(APPROVED);
    let done: Promise<unknown> = Promise.resolve();
    act(() => void (done = tab.run()));
    await tab.event({ type: "ask.answered", askId: "ask-1", state: "approved" });
    await act(async () => {
      first.release({ ok: false, askId: "ask-1" } as never);
      await done;
    });
    await waitFor(() => expect(tab.sent).toHaveBeenCalledTimes(2));
  });

  it.each([
    ["denied", status("denied", { kind: "stop", reason: "denied" })],
    ["used", status("approved", { kind: "verify", reason: "consumed" })],
    ["expired", status("expired", { kind: "stop", reason: "expired" })],
    ["gone", { ok: false, error: { code: "not-found", message: "No Ask ask-1." } } as never],
  ])("ends with a notice and is never sent when the request is %s", async (_, answer) => {
    const tab = await ask();
    await act(tab.run);
    tab.read.mockResolvedValue(answer);
    await tab.reconnect();
    expect(tab.hook.result.current.notice).toBe("The request closed. Check the map before trying again.");
    expect(reloadView().held).toBe(false);
    await tab.reconnect();
    expect(tab.read).toHaveBeenCalledTimes(1);
    expect(tab.sent).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting while nobody can tell, or while kitshn is paused", async () => {
    const tab = await ask();
    await act(tab.run);
    tab.read.mockRejectedValueOnce(new Error("offline"));
    await tab.reconnect();
    tab.read.mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Try later." },
    } as never);
    await tab.show();
    tab.read.mockResolvedValueOnce(status("approved", { kind: "verify", reason: "paused" }));
    await tab.show();
    expect(tab.sent).toHaveBeenCalledTimes(1);
    tab.read.mockResolvedValueOnce(APPROVED);
    await tab.show();
    expect(tab.sent).toHaveBeenCalledTimes(2);
  });

  it("asks nothing when no request waits", async () => {
    const tab = await ask();
    await tab.reconnect();
    await tab.show();
    expect(tab.read).not.toHaveBeenCalled();
  });
});

it("shows nothing after somebody's own no, and takes away what stood there before", async () => {
  const { hook } = await mountDemo();
  act(() => hook.result.current.setNotice("Moved Shop."));
  expect(hook.result.current.notice).toBe("Moved Shop.");
  act(() => hook.result.current.setNotice(new SaidNo().message));
  expect(hook.result.current.notice).toBeNull();
});
