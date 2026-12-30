// A view that gets nothing but the contract, and does with it what the Map does. It hears a copy of its state that went
// through `structuredClone`, as a view in another website would, so nothing in it can be a function or an element.
import {
  buildGraph,
  type CardId,
  type ViewTilesPatch,
  type MemberId,
  type RoomId,
  type ViewAsk,
  type ViewProps,
  type ViewRequest,
  type ViewState,
  viewMemberId,
} from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Activity } from "../rooms/activity.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { useSyncedLayout } from "../rooms/layout.ts";
import { RoomsMap } from "../rooms/RoomsMap.tsx";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { useRooms } from "../rooms/store.ts";
import { ViewFrame, type Arranged } from "./frame.tsx";
import { useViewPage } from "./page.ts";
import { sourceWithView } from "./view-fixture.ts";

const [NOTES, MINECRAFT, DOCS] = ["notes-page", "minecraft", "docs"] as CardId[] as [CardId, CardId, CardId];
const [GAMES, STORES, SITES] = ["games", "stores", "sites"] as RoomId[] as [RoomId, RoomId, RoomId];
const NOW = Date.now();
const NONE: ReadonlySet<CardId> = new Set();
const NO_JOBS: ReadonlyMap<CardId, Activity> = new Map();
const ENTRY = { id: "second", name: "Second", icon: { symbol: "card", tint: null, text: null, image: null } };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

/** A page with one view, on the real store of the Rooms and the demo kitshn behind it. */
function Page({
  source,
  view: View,
  hear,
  search = "",
}: {
  readonly source: RoomsSource;
  readonly search?: string;
  readonly view: (props: ViewProps) => React.ReactNode;
  readonly hear: (page: { arranged: Arranged | null; notice: unknown }) => void;
}) {
  const store = useRooms(source, () => {});
  const saveTiles = useCallback(
    (tiles: ViewTilesPatch, by?: MemberId) => source.saveTiles(tiles, store.snapshot!.screen!.id, by),
    [source, store.snapshot],
  );
  const [layout, setLayout] = useSyncedLayout(store.snapshot?.layout ?? null, saveTiles, store.setNotice);
  const [selection, setSelection] = useState(NONE);
  const arranged = useRef<Arranged | null>(null);
  const input = store.snapshot?.graph;
  const graph = useMemo(() => (input ? buildGraph(input) : null), [input]);
  const page = useViewPage(ENTRY, graph, store.setNotice);
  hear({ arranged: arranged.current, notice: store.notice });
  if (!store.snapshot || !graph) return null;
  return (
    <>
      <button onClick={() => page.run("arrange")}>Arrange</button>
      <button onClick={() => page.run("fit")}>Fit</button>
      <ViewFrame
        member={viewMemberId(ENTRY.id)}
        name="the Map"
        view={View}
        graph={graph}
        snapshot={store.snapshot}
        search={search}
        now={NOW}
        store={store}
        actions={store.actions}
        activity={NO_JOBS}
        selection={selection}
        onSelect={setSelection}
        onOpenCard={() => {}}
        removedApps={NONE}
        onAppRemoved={() => {}}
        apps={{} as never}
        onDrop={() => {}}
        layout={layout}
        onLayout={(update, _by, heard) => {
          setLayout(update);
          heard?.(true);
        }}
        onArranged={(next) => (arranged.current = next)}
        page={page}
      />
    </>
  );
}

/** The second view: it keeps what it gets, and a test asks through it. */
/** A kitshn that has a second view, with the shares of the Map. */
const kitshn = (more: object = {}) =>
  sourceWithView(demoRoomsSource({ latencyMs: 0, live: false, ...more }), "second");

async function secondView(source: RoomsSource = kitshn(), search = "") {
  const call = vi.spyOn(source, "call");
  let state!: ViewState;
  let send!: ViewProps["ask"];
  let heard: { arranged: Arranged | null; notice: unknown } = { arranged: null, notice: null };
  render(
    <Page
      source={source}
      search={search}
      hear={(next) => (heard = next)}
      view={({ state: given, ask }) => {
        state = structuredClone(given);
        send = ask;
        return <div data-testid="second">{given.cards.length} cards</div>;
      }}
    />,
  );
  await screen.findByTestId("second");
  const ask = (request: ViewAsk) => {
    const message: ViewRequest = structuredClone({ ...request, screen: state.screen });
    return send(message);
  };
  return {
    call,
    ask,
    send: (request: ViewRequest) => send(request),
    /** Asks, and waits until the answer and its state are there. */
    tell: async (request: ViewAsk) => {
      let answer: unknown;
      await act(async () => {
        answer = await ask(request);
      });
      return answer;
    },
    state: () => state,
    page: () => heard,
  };
}
const card = (state: ViewState, id: CardId) => state.cards.find((each) => each.id === id)!;
const names = (call: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } }) =>
  call.mock.calls.map(([name]) => name);

it("gets plain data only, with the Members and the Wires", async () => {
  const seen: ViewState[] = [];
  render(
    <Page
      source={kitshn({ moves: true })}
      hear={() => {}}
      view={({ state }) => {
        seen.push(state);
        return <div data-testid="second" />;
      }}
    />,
  );
  await screen.findByTestId("second");
  const state = seen.at(-1)!;
  expect(structuredClone(state)).toEqual(state);
  expect(state.facts.graph.members.size).toBeGreaterThan(0);
  expect(state.facts.graph.wires.size).toBeGreaterThan(0);
});

/** Every text in `value`, also in a Map, a Set and the keys of a record. */
const textsIn = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (value instanceof Map || value instanceof Set) return [...value].flatMap(textsIn);
  return typeof value === "object" && value !== null ? Object.entries(value).flatMap(textsIn) : [];
};

it("names what somebody typed into the search only in searchText", async () => {
  // Nothing else is written like this, so a text of the state that holds it comes from the search field.
  const typed = "mINEcRaFT";
  const view = await secondView(undefined, `  ${typed} `);
  const { searchText, ...rest } = view.state();
  expect(searchText).toBe(typed);
  expect(rest.found).toEqual({ cards: [MINECRAFT], rooms: [] });
  expect(textsIn(rest).filter((text) => text.includes(typed))).toEqual([]);
  // The scan reaches the Members and the Wires, which lie in Maps.
  expect(textsIn(rest)).toEqual(expect.arrayContaining(["dana@example.com", "wiresOn"]));
});

it("moves a card with a slot and a reason, and the tile lands in its slot", async () => {
  const view = await secondView();
  let land = () => {};
  const held = new Promise<void>((resolve) => (land = resolve));
  const send = view.call.getMockImplementation()!;
  view.call.mockImplementationOnce(async (...args) => {
    await held;
    return send(...args);
  });
  const slot = { col: 1, row: 6, w: 2, h: 1 };
  let answer: Promise<unknown>;
  await act(async () => {
    answer = view.ask({
      ask: "move-cards",
      cardIds: [NOTES],
      roomId: GAMES,
      reason: "It belongs there",
      slots: [{ cardId: NOTES, ...slot }],
    });
  });
  // On its way it waits in the slot, and it is still in its old Room.
  expect(view.state().facts.changes[0]?.steps[0]).toMatchObject({ kind: "card.move", slot });
  expect(view.state().moved?.cardIds).toEqual([NOTES]);
  expect(card(view.state(), NOTES).roomId).not.toBe(GAMES);
  expect(view.state().tiles.slots["card:notes-page"]).toBeUndefined();
  await act(async () => {
    land();
    expect(await answer).toBe("done");
  });
  expect(view.call).toHaveBeenCalledWith(
    "card.move",
    { cardId: NOTES, toRoomId: GAMES },
    { passkey: true, intent: "It belongs there", view: viewMemberId("second") },
  );
  expect(card(view.state(), NOTES).roomId).toBe(GAMES);
  expect(view.state().tiles.slots["card:notes-page"]).toEqual(slot);
});

it("saves no slot for a move that kitshn refuses", async () => {
  const view = await secondView();
  view.call.mockResolvedValueOnce({ ok: false, error: { code: "refused", message: "No." } });
  const slots = [{ cardId: NOTES, col: 0, row: 6, w: 1, h: 1 }];
  expect(await view.tell({ ask: "move-cards", cardIds: [NOTES], roomId: GAMES, slots })).toBe("refused");
  expect(view.state().tiles.slots["card:notes-page"]).toBeUndefined();
});

it("renames a Room in place, in a field of its own", async () => {
  const view = await secondView();
  await view.tell({ ask: "edit-name", of: { roomId: GAMES }, here: true });
  expect(view.state().naming).toEqual({ of: { roomId: GAMES }, name: "Games", here: true });
  expect(view.state().busy).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await view.tell({ ask: "rename-room", roomId: GAMES, name: " Play " })).toBe("done");
  expect(view.call).toHaveBeenCalledWith(
    "room.rename",
    { roomId: GAMES, name: "Play" },
    { view: viewMemberId("second") },
  );
  expect(view.state().naming).toBeNull();
  expect(view.state().rooms.find((room) => room.id === GAMES)?.name).toBe("Play");
});

it("opens sharing at a place, moves it there, and closes it", async () => {
  const view = await secondView();
  const box = { left: 100, top: 50, width: 1200, height: 900 } as DOMRect;
  vi.spyOn(screen.getByTestId("second"), "getBoundingClientRect").mockReturnValue(box);
  await view.tell({ ask: "share", of: { roomId: GAMES }, at: { x: 400, y: 130 } });
  const panel = screen.getByRole("dialog", { name: "Access for Games" });
  expect([panel.style.left, panel.style.top]).toEqual(["300px", "80px"]);
  const opened = view.state().share;
  expect(opened?.of).toEqual({ roomId: GAMES });
  // The same one again only moves it, and keeps it inside the view.
  await view.tell({ ask: "share", of: { roomId: GAMES }, at: { x: 5000, y: 130 } });
  expect(screen.getByRole("dialog", { name: "Access for Games" })).toBe(panel);
  expect(panel.style.left).toBe("732px");
  expect(view.state().share).toEqual(opened);
  await view.tell({ ask: "share", of: null });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("gives a Member a Wire", async () => {
  const view = await secondView();
  const dana = "dana" as MemberId;
  const wires = () => view.state().facts.graph.wiresOn.get("room:games") ?? [];
  expect(wires().some((wire) => wire.who === dana && wire.level === "view")).toBe(false);
  const of = { roomId: GAMES };
  expect(await view.tell({ ask: "give-access", of, memberId: dana, level: "view" })).toBe("done");
  expect(wires().some((wire) => wire.who === dana && wire.level === "view")).toBe(true);
});

it("makes a Folder from cards, in a slot", async () => {
  const view = await secondView();
  const slot = { col: 0, row: 7, w: 1, h: 1 };
  const answer = await view.tell({ ask: "make-folder", cardIds: [DOCS, NOTES], roomId: SITES, slot });
  expect(answer).toBe("done");
  const { roomId } = view.state().made!;
  expect(view.state().rooms.find((room) => room.id === roomId)?.parentId).toBe(SITES);
  expect([DOCS, NOTES].map((id) => card(view.state(), id).roomId)).toEqual([roomId, roomId]);
  expect(view.state().tiles.slots[`room:${roomId}`]).toEqual(slot);
});

it("places tiles, takes a place away, and stores nothing that no Screen can show", async () => {
  const view = await secondView();
  const place = { x: 40, y: 60, cols: 3 };
  await view.tell({ ask: "place-tiles", tiles: { rooms: { games: place, sites: { x: 1, y: 2, cols: 4 } } } });
  expect(view.state().tiles.rooms).toMatchObject({ games: place, sites: { x: 1, y: 2, cols: 4 } });
  await view.tell({ ask: "place-tiles", tiles: { rooms: { sites: null } } });
  expect(view.state().tiles.rooms["games"]).toEqual(place);
  expect(view.state().tiles.rooms["sites"]).toBeUndefined();
  const odd = {
    rooms: { stores: { x: Number.NaN, y: 0, cols: 2 } },
    slots: { "card:docs": "here" as never },
  };
  await view.tell({ ask: "place-tiles", tiles: odd });
  expect(view.state().tiles.rooms[STORES]).toBeUndefined();
  expect(view.state().tiles.slots["card:docs"]).toBeUndefined();
  await view.tell({ ask: "place-tiles", tiles: { rooms: { games: { x: 0, y: 20, cols: 3 } } }, all: true });
  expect(view.page().arranged?.before.rooms["games"]).toEqual(place);
});

it("adds entries to a menu of kitshn, and hears which one somebody chose", async () => {
  const view = await secondView();
  const at = { x: 20, y: 20 };
  const open = async (choose: string) => {
    let answer: Promise<unknown>;
    await act(async () => {
      const sizes = [{ id: "big", label: "Big" }];
      const more = { title: "Sizes of docs", entries: sizes };
      answer = view.ask({
        ask: "menu",
        of: { cardId: DOCS },
        at,
        entries: [
          { id: "turn", label: "Turn it", before: "move" },
          { id: "size", label: "Size…", more },
        ],
      });
    });
    for (const name of choose.split(" > "))
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name })));
    return answer!;
  };
  expect(await open("Turn it")).toEqual({ picked: "turn" });
  expect(await open("Size… > Big")).toEqual({ picked: "big" });
  // An entry of kitshn does its work through the same door.
  expect(await open("Access Matrix")).toEqual({ picked: "access" });
  expect(view.state().share?.of).toEqual({ cardId: DOCS });
  let closed: unknown;
  await act(async () => void view.ask({ ask: "menu", of: { cardId: DOCS }, at }).then((it) => (closed = it)));
  await act(async () => void fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" }));
  expect(closed).toBe("refused");
});

it("does what the page asks when it knows it, and the page says so when it does not", async () => {
  const view = await secondView();
  await view.tell({ ask: "knows", things: ["arrange"] });
  fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
  expect(view.state().command).toEqual({ run: "arrange", turn: 1 });
  fireEvent.click(screen.getByRole("button", { name: "Fit" }));
  expect(view.state().command).toEqual({ run: "arrange", turn: 1 });
  expect(view.page().notice).toBe("Second does not know “Fit”. Choose another view for it.");
});

it("answers a request that it does not know, and refuses one for another Screen", async () => {
  const view = await secondView();
  expect(await view.tell({ ask: "fly" } as never)).toBe("unknown");
  expect(await view.tell({ ask: "constructor" } as never)).toBe("unknown");
  let answer: unknown;
  const elsewhere = "kitchen" as CardId;
  await act(async () => {
    answer = await view.send({ ask: "delete-card", cardId: DOCS, screen: elsewhere });
  });
  expect(answer).toBe("refused");
  expect(view.page().notice).toBe("This Screen is not here any more, so nothing changed.");
  expect(names(view.call)).not.toContain("card.delete");
});

/** A kitshn whose viewer loses every Wire once \`lose\` runs. */
function losing() {
  const source = kitshn();
  const { load, subscribe } = source;
  let lost = false;
  let notify: (event: LiveEvent) => void = () => {};
  vi.spyOn(source, "load").mockImplementation(async (): Promise<RoomsSnapshot> => {
    const all = await load();
    return lost ? { ...all, graph: { ...all.graph, wires: [] } } : all;
  });
  vi.spyOn(source, "subscribe").mockImplementation((onEvent, onLive) => {
    notify = onEvent;
    return subscribe(onEvent, onLive);
  });
  const lose = () =>
    act(async () => {
      lost = true;
      notify({ type: "graph.changed", changeId: "elsewhere" });
    });
  return { source, lose };
}

it("fails a move when the right goes away while the list of Rooms is open", async () => {
  const { source, lose } = losing();
  const view = await secondView(source);
  let answer: unknown;
  await act(async () => {
    void view.ask({ ask: "choose-room", cardIds: [DOCS] }).then((given) => (answer = given));
  });
  const rooms = within(screen.getByRole("group", { name: "Move to" }));
  // This move needs the yes of somebody else, so kitshn asks why first. That question is open while the right goes.
  await act(async () => void fireEvent.click(rooms.getByRole("button", { name: /^Games/ })));
  const why = screen.getByRole("button", { name: /^(Send|Ask)/ });
  await lose();
  await waitFor(() => expect(view.state().facts.graph.wires.size).toBe(0));
  await act(async () => void fireEvent.click(why));
  await waitFor(() => expect(answer).toBe("refused"));
  expect(names(view.call)).not.toContain("card.move");
  expect(view.page().notice).toMatch(/\S/);
  expect(card(view.state(), DOCS).roomId).toBe(SITES);
});

it("refuses each change of the view itself once the right is gone", async () => {
  const { source, lose } = losing();
  const view = await secondView(source);
  await lose();
  await waitFor(() => expect(view.state().facts.graph.wires.size).toBe(0));
  const of = { roomId: GAMES };
  const changes: readonly ViewAsk[] = [
    { ask: "move-cards", cardIds: [DOCS], roomId: GAMES },
    { ask: "move-room", roomId: "previews" as RoomId, toRoomId: GAMES },
    { ask: "turn-into-room", folderId: "previews" as RoomId },
    { ask: "edit-name", of },
    { ask: "rename-card", cardId: DOCS, name: "Other" },
    { ask: "rename-room", roomId: GAMES, name: "Other" },
    { ask: "new-folder", roomId: GAMES },
    { ask: "make-folder", cardIds: [DOCS, NOTES], roomId: GAMES },
    { ask: "make-room", cardId: MINECRAFT, wiresOf: SITES },
    { ask: "delete-card", cardId: MINECRAFT },
    { ask: "delete-room", roomId: "attic" as RoomId },
    { ask: "give-access", of, memberId: "dana" as MemberId, level: "view" },
  ];
  for (const change of changes)
    expect([change.ask, await view.tell(change)]).toEqual([change.ask, "refused"]);
  expect(view.call).not.toHaveBeenCalled();
});

it("draws the Map from a copy of the state alone, with nothing of the page around it", async () => {
  const source = kitshn();
  const { load } = source;
  vi.spyOn(source, "load").mockImplementation(async () => {
    const all = await load();
    const waits = { lastDeploy: null, deployed: true, busy: false };
    return { ...all, emptySites: [DOCS], placements: { [MINECRAFT]: waits } };
  });
  const view = await secondView(source);
  const copy = structuredClone(view.state());
  const state: ViewState = {
    ...copy,
    facts: {
      ...copy.facts,
      machines: new Map([["pi" as CardId, { dot: "online", label: "Agent connected" }]]),
    },
  };
  const asked: ViewRequest[] = [];
  const ask = async (request: ViewRequest) => {
    asked.push(structuredClone(request));
    return "done" as const;
  };
  render(<RoomsMap state={state} ask={ask} />);
  const map = within(screen.getByRole("application", { name: "Rooms map" }));
  expect(map.getByRole("region", { name: "Room Games" })).toBeTruthy();
  // These three came around the props once: from contexts of the page.
  expect(map.getByRole("button", { name: /^pi, .*Agent connected/ })).toBeTruthy();
  expect(map.getByRole("button", { name: /^docs, .*No file yet/ })).toBeTruthy();
  expect(map.getByRole("button", { name: /^minecraft, .*Deployment place unknown/ })).toBeTruthy();
  fireEvent.keyDown(map.getByRole("button", { name: /^minecraft/ }), { key: "Enter" });
  expect(asked).toContainEqual({ ask: "open-card", cardId: MINECRAFT, screen: state.screen });
  expect(asked.every(({ screen: on }) => on === state.screen)).toBe(true);
});
