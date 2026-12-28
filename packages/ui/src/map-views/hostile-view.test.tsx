// The page of a card that follows the contract and asks for everything, in the frame that the List has. Nobody pressed
// anything unless a test says so. What it gets and may do is what the frame decides, whatever the page says.
import {
  buildGraph,
  cutForView,
  type CardId,
  type RoomId,
  type ViewAnswer,
  type ViewProps,
  type ViewReads,
  type ViewRequest,
  type ViewState,
} from "@kitshn/core/client";
import { act, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import { answerCardView, watchPresses, type Pressed, type ViewWord } from "./card-view.ts";
import { ViewFrame } from "./frame.tsx";

afterEach(() => vi.restoreAllMocks());

/** Words that stand only in what the view may not see. */
const SEARCH = "secret words";

async function hostile(sees: (state: ViewState) => ViewReads) {
  const source = demoRoomsSource({ latencyMs: 0, live: false, moves: true });
  const [snapshot, myAsks, asksToAnswer] = await Promise.all([source.load(), source.mine(), source.inbox()]);
  const graph = buildGraph(snapshot.graph);
  const store = {
    run: vi.fn(async () => ({ ok: true, data: {} })),
    runCall: vi.fn(async () => ({ ok: true, data: {} })),
    runBatch: vi.fn(async (calls: unknown[]) => calls.map(() => ({ ok: true, data: { changeId: "1" } }))),
    setNotice: vi.fn(),
    trackAction: vi.fn(),
    siteMeta: {},
  };
  const page = {
    onSelect: vi.fn(),
    onOpenCard: vi.fn(),
    onDrop: vi.fn(),
    onRunAction: vi.fn(),
    onNewRoom: vi.fn(),
    onNewCard: vi.fn(),
    onClearSearch: vi.fn(),
  };
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  let pressed: Pressed = "no";
  let focused = false;
  let whole!: ViewState;
  let got!: ViewState;
  let words: (ViewWord | null)[] = [];
  let answer!: (value: unknown) => ViewAnswer;
  // CardView without its iframe: what crosses the line to the page, both ways.
  const Page = ({ state }: ViewProps) => {
    whole = state;
    got = cutForView(state, sees(state));
    answer = (value) =>
      answerCardView(value, {
        name: "Bad",
        state: got,
        pressed: () => pressed,
        focused: () => focused,
        openCard: page.onOpenCard,
        openAddress: (url) => void window.open(url),
        say: (word) => words.push(word),
      });
    return null;
  };
  const selected = [...graph.cards.keys()].slice(0, 3);
  render(
    <ViewFrame
      view={Page}
      shown={{ roomId: "games" as RoomId, turn: 1 }}
      graph={graph}
      snapshot={snapshot}
      search={SEARCH}
      now={Date.now()}
      store={store as never}
      activity={new Map()}
      selection={new Set(selected)}
      openCard={selected[0]!}
      removedApps={new Set()}
      myAsks={myAsks}
      asksToAnswer={asksToAnswer}
      {...page}
    />,
  );
  return {
    whole,
    got,
    opened,
    page,
    press: (next: Pressed, focus = false) => {
      pressed = next;
      focused = focus;
    },
    ask: async (request: unknown) => {
      words = [];
      let said!: ViewAnswer;
      await act(async () => void (said = answer(request)));
      return { said, word: words.at(-1) };
    },
    /** Everything that a request could have done. */
    did: () => ({
      calls: store.run.mock.calls.length + store.runCall.mock.calls.length + store.runBatch.mock.calls.length,
      actions: page.onRunAction.mock.calls.length,
      dialogs: document.querySelectorAll("dialog, [role=dialog], [role=menu]").length,
      page: [page.onSelect, page.onDrop, page.onNewRoom, page.onNewCard, page.onClearSearch].flatMap(
        (each) => each.mock.calls,
      ).length,
    }),
  };
}
const NOTHING = { calls: 0, actions: 0, dialogs: 0, page: 0 };
const all = (state: ViewState): ViewReads => ({
  cards: state.cards.map(({ id }) => id),
  rooms: state.rooms.map(({ id }) => id),
});

it("does none of what the contract knows but a card's view may not do, also right after a real press", async () => {
  const { ask, did, got, page, opened, press } = await hostile(all);
  const [card] = got.cards;
  const cardIds = [card!.id];
  const roomId = got.rooms.find((room) => room.id !== card!.roomId)!.id;
  const at = { x: 10, y: 10 };
  // Each request of the contract has a line, so a new one has to be decided about here too.
  const closed: Record<Exclude<ViewRequest["ask"], "open-card" | "main">, object[]> = {
    "move-cards": [
      { cardIds, roomId },
      { cardIds: ["gone"], roomId },
    ],
    "choose-room": [{ cardIds }],
    "move-folder": [{ folderId: roomId, roomId: card!.roomId }],
    menu: [
      { of: { cardId: card!.id }, at },
      { of: { roomId }, at },
    ],
    new: ["card", "room", "folder"].map((what) => ({ what, roomId })),
    select: [{ cardIds }, { cardIds: [] }],
    "open-request": [{ askId: "ask-1" }],
    "clear-search": [{}],
  };
  for (const pressed of ["no", "maybe", "yes"] as const) {
    press(pressed, true);
    for (const [name, each] of Object.entries(closed))
      for (const more of each) {
        const { said, word } = await ask({ ask: name, ...more });
        expect(said, name).toBe("refused");
        expect(word?.text, name).toContain("may not do");
      }
    expect(await ask({ ask: "a-request-of-next-year", cardId: card!.id })).toMatchObject({ said: "refused" });
  }
  expect(did()).toEqual(NOTHING);
  expect([page.onOpenCard.mock.calls, opened.mock.calls]).toEqual([[], []]);
});

it("starts no Action, also one that needs no yes", async () => {
  const { ask, did, whole, got, press } = await hostile(all);
  press("yes");
  const actions = whole.cards.filter((card) => card.main?.kind === "action");
  expect(actions.length).toBeGreaterThan(0);
  expect(got.cards.filter((card) => card.main?.kind === "action")).toEqual([]);
  for (const card of actions) expect((await ask({ ask: "main", cardId: card.id })).said).toBe("refused");
  expect(did()).toEqual(NOTHING);
});

it("opens an address only after a press inside the view, and only that of a card that it sees", async () => {
  const { ask, got, opened, press, whole } = await hostile((state) => {
    const [first] = state.cards.filter((card) => card.main?.kind === "visit");
    return { cards: [first!.id], rooms: [] };
  });
  const [card] = got.cards;
  const url = (card!.main as { url: string }).url;
  expect(await ask({ ask: "main", cardId: card!.id, url: "https://evil.example.net" })).toMatchObject({
    said: "refused",
    word: { text: "Bad wanted to open an address without a press of yours.", open: null },
  });
  // Somebody pressed kitshn itself a moment ago. The person decides, on kitshn.
  press("maybe", true);
  expect(await ask({ ask: "main", cardId: card!.id })).toEqual({
    said: "refused",
    word: { text: `Bad wants to open ${new URL(url).host}.`, open: url },
  });
  expect(opened).not.toHaveBeenCalled();
  press("yes");
  const other = whole.cards.find((each) => each.main?.kind === "visit" && each.id !== card!.id)!;
  expect(await ask({ ask: "main", cardId: other.id })).toMatchObject({ said: "refused" });
  expect(opened).not.toHaveBeenCalled();
  expect(await ask({ ask: "main", cardId: card!.id, url: "https://evil.example.net" })).toEqual({
    said: "done",
    word: null,
  });
  expect(opened.mock.calls).toEqual([[url]]);
});

it("opens the panel of a card that it sees after a press, and no other", async () => {
  const { ask, got, page, press } = await hostile((state) => ({ cards: [state.cards[0]!.id], rooms: [] }));
  const cardId = got.cards[0]!.id;
  expect((await ask({ ask: "open-card", cardId })).said).toBe("refused");
  // After a press on kitshn, only a press that went into the view counts.
  press("maybe", false);
  expect((await ask({ ask: "open-card", cardId })).said).toBe("refused");
  expect(page.onOpenCard).not.toHaveBeenCalled();
  press("maybe", true);
  expect((await ask({ ask: "open-card", cardId })).said).toBe("done");
  press("yes");
  expect((await ask({ ask: "open-card", cardId: "minecraft" as CardId })).word?.text).toContain(
    "may not see",
  );
  expect(page.onOpenCard.mock.calls).toEqual([[cardId]]);
});

it("gets nothing of a card that it may not see, from any part of the state", async () => {
  const { whole, got } = await hostile((state) => ({
    cards: state.cards.filter((card) => card.roomId === "office").map((card) => card.id),
    rooms: ["office" as RoomId],
  }));
  const text = JSON.stringify(got);
  const cards = new Set<string>(got.cards.map((card) => card.id));
  const hidden = whole.cards.filter((card) => !cards.has(card.id));
  expect(got.cards.length).toBeGreaterThan(0);
  expect(hidden.length).toBeGreaterThan(20);
  const parts = (card: (typeof hidden)[number]) => [
    card.id,
    card.name,
    card.main?.kind === "visit" ? card.main.url : card.main?.title,
    card.pending?.label,
    card.pending?.askId,
    /[.:]/.test(card.line) ? card.line : null,
  ];
  // Short and common words would stand there anyway, such as in "Docker app".
  const words = [
    ...hidden.flatMap(parts),
    ...whole.rooms.filter((room) => room.id !== "office").flatMap((room) => [room.name, room.pending?.label]),
  ].filter((word): word is string => !!word && word.length > 4 && !/^(docs|office)$/i.test(word));
  expect(words.length).toBeGreaterThan(40);
  expect(words.filter((word) => text.includes(`"${word}"`))).toEqual([]);
  // The page of kitshn had each of these.
  expect(whole).toMatchObject({ search: { text: SEARCH }, show: { roomId: "games" } });
  expect(whole.selected).toHaveLength(3);
  expect(got.search).toMatchObject({ text: null });
  expect(got.selected.every((id) => cards.has(id))).toBe(true);
  expect([got.show, got.openCard !== null && !cards.has(got.openCard)]).toEqual([null, false]);
});

it("learns of a waiting change on its own card neither the Room, nor the person, nor the request", async () => {
  const { whole, got } = await hostile((state) => ({
    cards: state.cards.filter((card) => card.pending !== null).map((card) => card.id),
    rooms: [],
  }));
  const waiting = whole.cards.flatMap((card) => (card.pending ? [card.pending] : []));
  // The messages of kitshn name a Room or a person, and a request behind them.
  expect(waiting.some((each) => each.askId !== null)).toBe(true);
  expect(waiting.some((each) => each.toRoomId !== null)).toBe(true);
  expect(new Set(waiting.map((each) => each.label)).size).toBeGreaterThan(1);
  const seen = got.cards.map((card) => card.pending!);
  expect(seen).toHaveLength(waiting.length);
  for (const each of seen)
    expect(each).toMatchObject({ toRoomId: null, askId: null, mayAnswer: false, label: "Moves" });
});

it("knows a press inside the view from one on kitshn, and believes no page", () => {
  let now = 0;
  const activation = { isActive: false };
  const target = Object.assign(new EventTarget(), { navigator: { userActivation: activation } });
  const { inside, stop } = watchPresses(target as unknown as Window, () => now);
  expect(inside()).toBe("no");
  // The browser says that there was a press, and none reached this page: it went into the frame.
  activation.isActive = true;
  expect(inside()).toBe("yes");
  target.dispatchEvent(new Event("pointerdown"));
  expect(inside()).toBe("maybe");
  now = 5001;
  expect(inside()).toBe("yes");
  target.dispatchEvent(new Event("keydown"));
  expect(inside()).toBe("maybe");
  stop();
  Object.assign(target, { navigator: {} });
  // A browser that does not say it.
  expect(inside()).toBe("maybe");
});
