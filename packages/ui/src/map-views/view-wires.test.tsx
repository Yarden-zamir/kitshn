// `access/view` in the page: what the shares of a view do not allow looks off and is refused, in words that name the view,
// while another view still can. Each request comes from the table of the contract, so a new one has to say here what it is.
import {
  buildGraph,
  cardTarget,
  isMachineCard,
  PLACE_EDGE_ID,
  roomTarget,
  VIEW_LEFT_OUT,
  VIEW_REQUESTS,
  viewMemberId,
  viewNames,
  type AskId,
  type Graph,
  type CardId,
  type MemberId,
  type RoomId,
  type PageQuestion,
  type ViewAsk,
  type ViewProps,
  type ViewRight,
  type ViewState,
} from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askPerson, hostQuestions, openQuestions, pauseView } from "../lib/page-questions.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { configDriftOf } from "../rooms/deployments.ts";
import { CLEAN } from "../rooms/lenses.ts";
import { demoMoves } from "../ask/demo-requests.ts";
import type { ViewReads } from "../lib/state.ts";
import { healthIssues } from "../views/health.ts";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { useRooms } from "../rooms/store.ts";
import { cutGraph, namesHidden } from "./cut.ts";
import { ViewFrame } from "./frame.tsx";
import { GONE, mayAsk, mayShareView, needsOf, refusalOf, viewMayPart, viewRefusalOf } from "./rights.ts";
import { DOCS, GAMES, NOTES, PREVIEWS, REQUESTS, RIFFLE, SITES, withView } from "./view-fixture.ts";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
// A pause lasts as long as the page, and these tests share one.
afterEach(() => pauseView(MAP, false));

const NAMES: readonly string[] = [...new Set(Object.values(VIEW_REQUESTS).flat()), "room.delete"];
const FULL: ViewRight = { on: null, level: "control", ops: null, needsPasskey: false, asks: false };
const without = (...names: readonly string[]): ViewRight => ({
  ...FULL,
  ops: NAMES.filter((name) => !names.includes(name)),
});
const MAP = viewMemberId("map");
const ALL = Object.values(REQUESTS);
/** The kernel alone knows what an operation needs. */
const WORKED_OUT = ALL.filter(({ ask }) => ask !== "call");

const base = await demoRoomsSource({ latencyMs: 0, live: false }).load();
const withRights = (
  snapshot: RoomsSnapshot,
  may: readonly ViewRight[],
  reads: ViewReads | "all" = "all",
): RoomsSnapshot => ({
  ...snapshot,
  views: { ...snapshot.views, [MAP]: { name: "View: Map", reads, may } },
});
const rightsOf = (may: readonly ViewRight[], view: MemberId | null = MAP) => ({
  graph: buildGraph(base.graph),
  snapshot: withRights(base, may),
  view,
});

describe("what a view may ask for", () => {
  it.each(WORKED_OUT)("says for $ask each name that its share needs", (request) => {
    const needs = needsOf(request, rightsOf([FULL])).map(({ op }) => op);
    for (const name of viewNames(request))
      expect(
        needs.some((op) => (name === "action.*" ? op!.startsWith("action.") : op === name)),
        name,
      ).toBe(true);
    expect(viewRefusalOf(request, rightsOf([FULL]))).toBeNull();
  });

  for (const request of WORKED_OUT)
    for (const name of viewNames(request))
      it(`stops ${request.ask} without ${name}, names the view, and leaves the List and the person alone`, () => {
        const rights = rightsOf([without(name)]);
        expect(viewRefusalOf(request, rights)).toMatch(/"View: Map" may not/);
        expect(viewRefusalOf(request, { ...rights, view: "view:list" as MemberId })).toBeNull();
        expect(viewRefusalOf(request, { ...rights, view: null })).toBeNull();
      });

  it("needs an outright share for what stays on the page, and lets kitshn ask for a change", () => {
    const passkey = rightsOf([{ ...FULL, needsPasskey: true }]);
    expect(viewRefusalOf(REQUESTS["open-card"], passkey)).toMatch(/Only with a passkey may "View: Map"/);
    expect(viewRefusalOf(REQUESTS["rename-card"], passkey)).toBeNull();
    const asks = rightsOf([{ ...FULL, asks: true }]);
    expect(viewRefusalOf(REQUESTS.select, asks)).toMatch(/Only with an approval/);
    expect(viewRefusalOf(REQUESTS["delete-room"], asks)).toBeNull();
  });

  it("refuses nothing where the share asks the person at the page, and looks different from an approval", () => {
    const asks = rightsOf([{ ...FULL, asks: "page" }]);
    for (const request of WORKED_OUT) expect(viewRefusalOf(request, asks), request.ask).toBeNull();
    expect(viewMayPart("move-cards", "slots", asks)).toBe(true);
  });

  it("gives nothing to a view that kitshn does not name, and everything where it names none", () => {
    expect(viewRefusalOf(REQUESTS["open-card"], rightsOf([FULL], "view:machines" as MemberId))).toMatch(
      /may not/,
    );
    const older = { ...rightsOf([]), snapshot: { ...base, views: undefined } };
    expect(viewRefusalOf(REQUESTS["open-card"], older)).toBeNull();
  });

  it("says of what the view may not read the same as of what is gone", () => {
    const rights = rightsOf([FULL]);
    const reads = { rooms: [], cards: [], members: [], wires: [] };
    const blind = {
      ...rights,
      snapshot: { ...rights.snapshot, views: { [MAP]: { ...rights.snapshot.views![MAP]!, reads } } },
    };
    const named = WORKED_OUT.filter((request) =>
      /[^a-z](cardIds?|roomId|folderId)":[^n]/.test(JSON.stringify(request)),
    );
    expect(named.length).toBeGreaterThan(18);
    for (const request of named) {
      expect(refusalOf(request, blind), request.ask).toBe(GONE);
      expect(refusalOf(request, rights), request.ask).toBeNull();
    }
  });

  it("knows the parts that a request goes on without", () => {
    const rights = rightsOf([without("screen.arrange", "room.delete")]);
    expect(viewMayPart("move-cards", "slots", rights)).toBe(false);
    expect(viewMayPart("move-cards", "folders", rights, roomTarget(PREVIEWS))).toBe(false);
    expect(viewMayPart("move-cards", "folders", rightsOf([FULL]), roomTarget(PREVIEWS))).toBe(true);
    for (const parts of Object.values(VIEW_LEFT_OUT))
      for (const name of Object.values(parts)) expect(NAMES).toContain(name);
  });
});

const NO_JOBS = new Map();

/** The frame around the Map and the real store, with a kitshn whose shares of the Map change. */
async function page(
  first: readonly ViewRight[] = [FULL],
  {
    reads = "all",
    from = (snapshot) => snapshot,
    ...more
  }: {
    readonly reads?: ViewReads | "all";
    readonly from?: (snapshot: RoomsSnapshot) => RoomsSnapshot;
  } & Partial<
    Pick<ComponentProps<typeof ViewFrame>, "requested" | "actions" | "issues" | "activity" | "apps">
  > = {},
) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const { load, subscribe } = source;
  let may = first;
  let notify: (event: LiveEvent) => void = () => {};
  vi.spyOn(source, "load").mockImplementation(async () =>
    withRights(withView(from(await load()), "other"), may, reads),
  );
  vi.spyOn(source, "subscribe").mockImplementation((onEvent, onLive) => {
    notify = onEvent;
    return subscribe(onEvent, onLive);
  });
  const call = vi.spyOn(source, "call");
  const operate = vi.fn<NonNullable<RoomsSource["operate"]>>(async () => ({ ok: true, data: { load: 3 } }));
  Object.assign(source, { operate });
  const seen: { state?: ViewState; ask?: ViewProps["ask"]; notice?: unknown; opened: unknown[] } = {
    opened: [],
  };
  const View = ({ state, ask }: ViewProps) => {
    seen.state = state;
    seen.ask = ask;
    return <div data-testid="view" />;
  };
  function Page() {
    const store = useRooms(source, () => {});
    const { snapshot } = store;
    seen.notice = store.notice;
    if (!snapshot) return null;
    return (
      <ViewFrame
        member={MAP}
        name="the Map"
        view={View}
        graph={buildGraph(snapshot.graph)}
        snapshot={snapshot}
        search="docs"
        now={Date.now()}
        store={store}
        activity={NO_JOBS}
        selection={new Set([DOCS])}
        onSelect={() => seen.opened.push("select")}
        onOpenCard={() => seen.opened.push("card")}
        openCard={DOCS}
        onSearch={() => seen.opened.push("search")}
        onChangeIcon={() => {}}
        onOpenHistory={() => {}}
        apps={{} as never}
        onDrop={() => {}}
        layout={snapshot.layout}
        onLayout={(_update, _by, heard) => {
          seen.opened.push("tiles");
          heard?.(true);
        }}
        page={{
          lens: CLEAN,
          setLens: () => {},
          highlight: () => {},
          who: null,
          knows: () => false,
          onKnows: () => {},
          command: null,
        }}
        {...more}
      />
    );
  }
  render(<Page />);
  await screen.findByTestId("view");
  const tell = async (request: ViewAsk) => {
    let answer: unknown;
    await act(async () => {
      answer = await seen.ask!({ ...request, screen: seen.state!.screen });
    });
    return answer;
  };
  const start = async (request: ViewAsk) => {
    const heard: { answer?: unknown } = {};
    await act(async () => {
      void seen.ask!({ ...request, screen: seen.state!.screen }).then((it) => (heard.answer = it));
    });
    return heard;
  };
  /** Somebody changes the shares of the Map elsewhere. */
  const share = (next: readonly ViewRight[]) =>
    act(async () => {
      may = next;
      notify({ type: "graph.changed", changeId: crypto.randomUUID() });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const names = () => call.mock.calls.map(([name]) => name);
  return { seen, tell, start, share, names, call, operate };
}

describe("a view that asks its person", () => {
  const change: PageQuestion = {
    change: "c1",
    view: { id: MAP, name: "View: Map" },
    op: "room.rename",
    text: "rename",
    decision: { headline: null, lines: [], undo: null, access: null },
    target: { kind: "room", name: "Games" },
    quiet: [],
  };

  it("leads only whoever may change its shares there", () => {
    const { graph, snapshot } = rightsOf([]);
    expect(mayShareView({ graph, snapshot }, MAP)).toBe(true);
    expect(mayShareView({ graph, snapshot: { ...snapshot, viewer: "dana" as MemberId } }, MAP)).toBe(false);
    // Who does not see the Member of the view cannot know about its shares.
    expect(mayShareView({ graph, snapshot }, "gone" as MemberId)).toBe(false);
  });

  it("says what its share allows somewhere, so a view starts nothing that could not end", async () => {
    const can = (may: readonly ViewRight[]) => mayAsk(rightsOf(may));
    expect(new Set(can([FULL]))).toEqual(new Set(ALL.map(({ ask }) => ask)));
    const reads: ViewRight = { ...FULL, level: "view" };
    expect(can([reads])).toEqual(expect.arrayContaining(["read-pages", "call"]));
    for (const ask of ["move-cards", "place-tiles", "open-card", "run-action"] as const)
      expect(can([reads]), ask).not.toContain(ask);
    // One Room is enough, and so is a share that asks first.
    const some: ViewRight = { ...FULL, on: roomTarget(GAMES), ops: ["card.move"], asks: true };
    expect(can([reads, some])).toContain("move-cards");
    const { seen } = await page([reads]);
    expect(seen.state!.may).toEqual(can([reads]));
  });

  it("changes and opens nothing while its person paused it, and says so until they let it go on", async () => {
    const { tell, seen, names } = await page();
    act(() => pauseView(MAP));
    // The frame can be on the page before it listens, and catches up then.
    expect(await screen.findByText(/^You paused the Map/)).toBeTruthy();
    for (const request of WORKED_OUT.filter(
      ({ ask }) => !["knows", "read-pages", "show-previews"].includes(ask),
    ))
      expect(await tell(request), request.ask).toBe("refused");
    expect([names(), seen.opened]).toEqual([[], []]);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Let it go on" })));
    expect(screen.queryByText(/^You paused/)).toBeNull();
    expect(await tell(REQUESTS["rename-room"])).toBe("done");
  });

  it("says that it is paused, also when the pause came before the frame listened", async () => {
    let drawn = false;
    let early: Element | null | undefined;
    const watch = new MutationObserver(() => {
      if (drawn || screen.queryByTestId("view") === null) return;
      drawn = true;
      pauseView(MAP);
      early = document.querySelector(".view-paused");
    });
    watch.observe(document.body, { childList: true, subtree: true });
    await page();
    watch.disconnect();
    expect([drawn, early]).toEqual([true, null]);
    expect(await screen.findByText(/^You paused the Map/)).toBeTruthy();
  });

  it("hears what is wrong where a refusal names the next step, and kitshn gets the button for it", async () => {
    const { tell, operate, seen } = await page();
    const needs = {
      what: "kitshn does not have example.org yet.",
      where: "https://dash.cloudflare.com",
      next: "Add it.",
      call: { op: "domains.add", input: { name: "example.org" } },
    };
    operate.mockResolvedValue({
      ok: false,
      error: {
        code: "refused",
        message: "kitshn does not have example.org yet. Ask with domains.add.",
        needs,
      },
    });
    expect(await tell(REQUESTS.call)).toEqual({ why: needs.what });
    expect(seen.notice).toEqual({ needs });
  });

  it("gets a no for each open question when its person goes to another view", async () => {
    await page();
    const stop = hostQuestions();
    const said = [
      askPerson(change),
      askPerson({ ...change, view: { id: "view:list" as MemberId, name: "" } }),
    ];
    cleanup();
    expect(await said[0]).toBe(false);
    expect(openQuestions().map(({ question }) => question.view?.id)).toEqual(["view:list"]);
    stop();
    expect(await said[1]).toBe(false);
  });
});

describe("the website of a card in a view", () => {
  const at = { x: 0, y: 0, width: 160, height: 90 };
  const large = (snapshot: RoomsSnapshot): RoomsSnapshot => ({
    ...snapshot,
    layout: { ...snapshot.layout, slots: { "card:riffle": { col: 0, row: 0, w: 3, h: 2 } } },
  });
  const drawn = () => document.querySelectorAll(".preview-layer .card-preview").length;
  const both = { ask: "show-previews", previews: [DOCS, RIFFLE].map((cardId) => ({ cardId, at })) } as const;

  it("shows where the view asks for it, by the choice for the Map, and goes when the view asks for others", async () => {
    const { tell, seen } = await page([FULL], { from: large });
    const previewOf = (id: CardId) => seen.state!.cards.find((card) => card.id === id)!.preview;
    expect(previewOf(RIFFLE)).toBeNull();
    await tell({ ask: "read-pages", cardIds: [DOCS, RIFFLE] });
    await waitFor(() => expect([previewOf(RIFFLE), previewOf(DOCS)]).toEqual(["live", null]));
    expect(await tell(both)).toBe("done");
    expect(drawn()).toBe(1);
    expect(await tell({ ask: "show-previews", previews: [] })).toBe("done");
    expect(drawn()).toBe(0);
  });

  it("needs a share that reads the card, and nothing else", async () => {
    const reads = { ...FULL, level: "view", ops: ["state.read"] } as const;
    const { tell, share } = await page([{ ...reads, on: cardTarget(RIFFLE) }], { from: large });
    expect(await tell({ ask: "show-previews", previews: [{ cardId: DOCS, at }] })).toBe("refused");
    await tell({ ask: "read-pages", cardIds: [RIFFLE] });
    expect(await tell(both)).toBe("done");
    await waitFor(() => expect(drawn()).toBe(1));
    await share([]);
    expect(await tell(both)).toBe("refused");
  });

  it("goes with the right to read the card, and says of a hidden card the same as of none", async () => {
    const some = { rooms: [GAMES], cards: [DOCS], members: [], wires: [] };
    const { tell } = await page([FULL], { from: large, reads: some });
    for (const cardId of [RIFFLE, "gone" as CardId])
      expect(await tell({ ask: "show-previews", previews: [{ cardId, at }] })).toBe("refused");
    expect(drawn()).toBe(0);
  });
});

describe("the frame", () => {
  it.each(WORKED_OUT)("refuses $ask without its share, sends nothing, and says why", async (request) => {
    const { tell, seen, names } = await page([without(...viewNames(request))]);
    expect(await tell(request)).toBe("refused");
    expect(names()).toEqual([]);
    expect(seen.opened).toEqual([]);
    if (["knows", "read-pages", "show-previews"].includes(request.ask)) expect(seen.notice).toBeNull();
    else
      expect(seen.notice).toMatchObject({
        message: expect.stringMatching(/"View: Map" may not/),
        view: MAP,
        change: "Change what the Map may do",
      });
  });

  it("sends each change under the name of the view", async () => {
    const { tell, call } = await page();
    expect(await tell(REQUESTS["rename-card"])).toBe("done");
    expect(call).toHaveBeenCalledWith("card.set_data", { cardId: DOCS, name: "Other" }, { view: MAP });
  });

  it("moves the cards without their places, and leaves the empty Folder, where the view may not do those", async () => {
    const { tell, names, seen } = await page([without("screen.arrange", "room.delete")]);
    const cardIds = seen.state!.cards.filter(({ roomId }) => roomId === PREVIEWS).map(({ id }) => id);
    expect(cardIds.length).toBeGreaterThan(0);
    const slots = cardIds.map((cardId, at) => ({ cardId, col: at, row: 9, w: 1, h: 1 }));
    expect(await tell({ ask: "move-cards", cardIds, roomId: SITES, slots })).toBe("done");
    expect(new Set(names())).toEqual(new Set(["card.move"]));
    expect(seen.opened).toEqual([]);
    expect(seen.state!.rooms.some(({ id }) => id === PREVIEWS)).toBe(true);
  });

  it("deletes the empty Folder where the view may", async () => {
    const { tell, names, seen } = await page();
    const cardIds = seen.state!.cards.filter(({ roomId }) => roomId === PREVIEWS).map(({ id }) => id);
    expect(await tell({ ask: "move-cards", cardIds, roomId: SITES })).toBe("done");
    expect(names().at(-1)).toBe("room.delete");
  });
});

describe("any operation", () => {
  /** Whether somebody pressed something a moment ago, as the browser says it. */
  const pressed = (isActive: boolean) =>
    vi.spyOn(navigator, "userActivation", "get").mockReturnValue({ isActive, hasBeenActive: true });
  beforeEach(() => {
    if (!("userActivation" in navigator))
      Object.defineProperty(navigator, "userActivation", { configurable: true, get: () => undefined });
  });

  it("goes out under the name of the view, and its result comes back", async () => {
    const { tell, operate } = await page();
    pressed(true);
    expect(await tell(REQUESTS.call)).toEqual({ result: { load: 3 } });
    expect(operate).toHaveBeenCalledWith("place.stats", { cardId: "homelab" }, null, {
      view: MAP,
      interactive: true,
    });
  });

  it("says why it did not run, to the view and to the person", async () => {
    const { tell, operate, seen } = await page();
    pressed(true);
    const message = 'You may do this, but "View: Map" may not.';
    operate.mockResolvedValue({ ok: false, error: { code: "refused", message } });
    expect(await tell(REQUESTS.call)).toEqual({ why: message });
    expect(seen.notice).toContain(message);
  });

  it("asks nobody and shows nothing while nobody presses anything", async () => {
    const { tell, operate, seen } = await page();
    pressed(false);
    operate.mockResolvedValue({ ok: false, error: { code: "approval", message: "This needs an approval." } });
    expect(await tell(REQUESTS.call)).toEqual({ why: "This needs an approval." });
    expect(operate.mock.calls[0]![3]).toMatchObject({ interactive: false });
    expect(seen.notice).toBeNull();
  });

  it("hears no name in a reason that its share does not show, and the person reads it all", async () => {
    const why = 'Only dana can let "View: Map" change this.';
    for (const members of [[], ["dana" as MemberId]]) {
      cleanup();
      const { tell, operate } = await page([FULL], { reads: { rooms: [], cards: [], members, wires: [] } });
      operate.mockResolvedValue({ ok: false, error: { code: "refused", message: why } });
      expect(await tell(REQUESTS.call)).toEqual({
        why: members.length > 0 ? why : expect.stringMatching(/^kitshn refused it/),
      });
    }
  });

  it("waits for an approval, and takes no name that is no operation", async () => {
    const { tell, operate } = await page();
    pressed(true);
    operate.mockResolvedValue({
      ok: false,
      askId: "ask-1" as AskId,
    });
    expect(await tell(REQUESTS.call)).toBe("waits");
    operate.mockClear();
    for (const op of ["../api/state", "passkey/pause.set", "state", ""])
      expect(await tell({ ask: "call", op, input: {} })).toBe("unknown");
    expect(operate).not.toHaveBeenCalled();
  });
});

describe("a menu of kitshn that a view opens", () => {
  const items = () => screen.getAllByRole("menuitem") as HTMLButtonElement[];
  it.each([
    ["Delete card", "card.delete", { cardId: NOTES }],
    ["Move to", "card.move", { cardId: NOTES }],
    ["Move to", "room.move", { roomId: PREVIEWS }],
    ["Rename", "room.rename", { roomId: GAMES }],
    ["New folder", "room.create", { roomId: GAMES }],
    ["Turn into Room", "room.turn_into_room", { roomId: PREVIEWS }],
  ] as const)("shows %s off without %s, and says why", async (label, name, about) => {
    const { start, share } = await page([without(name)]);
    await start({ ask: "menu", of: about, at: { x: 1, y: 1 } });
    const entry = items().find((item) => item.textContent!.startsWith(label))!;
    expect(entry.disabled || entry.getAttribute("aria-disabled") === "true").toBe(true);
    expect(entry.textContent).toMatch(/"View: Map" may not/);
    await share([FULL]);
    await act(async () => void fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" }));
    await start({ ask: "menu", of: about, at: { x: 1, y: 1 } });
    const again = items().find((item) => item.textContent!.startsWith(label))!;
    expect(again.textContent).not.toMatch(/may not/);
  });

  it("refuses an entry whose right went away while the menu was open", async () => {
    const { start, share, names, seen } = await page();
    await start({ ask: "menu", of: { roomId: GAMES }, at: { x: 1, y: 1 } });
    await share([without("room.create")]);
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: /^New folder/ })));
    expect(names()).toEqual([]);
    expect(seen.notice).toMatchObject({
      message: expect.stringMatching(/"View: Map" may not/),
      view: MAP,
      change: "Change what the Map may do",
    });
  });
});

describe("a right that goes away while something is open", () => {
  it("fails the move in the list of Rooms, which then shows each Room off", async () => {
    const { start, share, names, seen } = await page();
    const heard = await start({ ask: "choose-room", cardIds: [NOTES] });
    const rooms = within(screen.getByRole("group", { name: "Move to" }));
    const target = () => rooms.getByRole("button", { name: /^Machines/ });
    expect(target().getAttribute("aria-disabled")).toBeNull();
    await share([without("card.move")]);
    expect(target().getAttribute("aria-disabled")).toBe("true");
    await act(async () => void fireEvent.click(target()));
    expect(names()).toEqual([]);
    expect(heard.answer).toBeUndefined();
    // A press that was on its way is refused too.
    expect(await seen.ask!({ ...REQUESTS["move-cards"], screen: seen.state!.screen })).toBe("refused");
  });

  it("removes no app with its card where the view may not", async () => {
    const both = async (may: readonly ViewRight[]) => {
      cleanup();
      const { start } = await page(may);
      await start({ ask: "delete-card", cardId: RIFFLE });
      const dialog = await screen.findByRole("dialog", { name: /^Delete riffle/ });
      return within(dialog).queryByRole("button", { name: /^Remove app and delete card/ });
    };
    expect(await both([FULL])).toBeTruthy();
    // A list of names holds no removal.
    expect(await both([without("card.move")])).toBeNull();
    // The dialog is a question to the person at the page. It asks no Member and proves no passkey for the view.
    expect(await both([{ ...FULL, asks: "page" }])).toBeTruthy();
    expect(await both([{ ...FULL, asks: true }])).toBeNull();
    expect(await both([{ ...FULL, needsPasskey: true }])).toBeNull();
  });

  it("asks nobody again for the card once its app is gone", async () => {
    const remove = vi.fn(async () => ({ ok: true, data: {} }));
    const apps = {
      cardStays: async () => null,
      remove,
      teardown: remove,
      removeService: remove,
      removeSite: remove,
    };
    const { start, call } = await page([{ ...FULL, asks: "page" }], { apps: apps as never });
    const press = async (name: RegExp) =>
      act(async () => void fireEvent.click(await screen.findByRole("button", { name })));
    const views = () =>
      call.mock.calls.flatMap(([name, , opts]) => (name === "card.delete" ? [opts?.view ?? null] : []));
    await start({ ask: "delete-card", cardId: RIFFLE });
    await press(/^Remove app and delete card/);
    await waitFor(() => expect(views()).toEqual([null]));
    expect(remove).toHaveBeenCalledOnce();
  });

  it("fails the delete in the warning before it", async () => {
    const { start, share, names, seen } = await page();
    const heard = await start({ ask: "delete-card", cardId: RIFFLE });
    const dialog = await screen.findByRole("dialog", { name: /^Delete riffle/ });
    await share([without("card.delete")]);
    await act(
      async () => void fireEvent.click(within(dialog).getByRole("button", { name: "Delete only the card" })),
    );
    await waitFor(() => expect(heard.answer).toBe("refused"));
    expect(names()).toEqual([]);
    expect(seen.notice).toMatchObject({
      message: expect.stringMatching(/"View: Map" may not/),
      view: MAP,
      change: "Change what the Map may do",
    });
  });

  it("fails the new name in the dialog of kitshn", async () => {
    const { tell, share, names, seen } = await page();
    await tell({ ask: "edit-name", of: { roomId: GAMES } });
    await share([without("room.rename")]);
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Other" } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Rename" })));
    expect(names()).toEqual([]);
    expect(seen.notice).toMatchObject({
      message: expect.stringMatching(/"View: Map" may not/),
      view: MAP,
      change: "Change what the Map may do",
    });
  });
});

describe("what a view reads", () => {
  it("is the same object where its share gives it all, so nothing draws again", async () => {
    const { seen } = await page();
    expect(seen.state).toMatchObject({ selected: [DOCS], openCard: DOCS, searchText: "docs" });
    expect(seen.state!.facts.complete).toBe(true);
  });

  it("holds neither the search text nor what is open without the names for them", async () => {
    const { seen, share } = await page([without("screen.search")]);
    expect(seen.state!.searchText).toBeNull();
    expect(seen.state!.found!.cards).toContain(DOCS);
    expect(seen.state!.openCard).toBe(DOCS);
    await share([without("screen.read")]);
    expect(seen.state).toMatchObject({ searchText: "docs", openCard: null, selected: [] });
  });

  it("names nothing outside of the part that it may read", () => {
    const graph = buildGraph(base.graph);
    const room = graph.rooms.get(SITES)!;
    const cards = [...graph.cards.values()].filter(({ roomId }) => roomId === SITES);
    const wires = [...graph.wires.values()].filter(({ targetId }) => targetId === SITES);
    const members = wires.map(({ who }) => who);
    const cut = cutGraph(
      graph,
      { rooms: [SITES], cards: cards.map(({ id }) => id), wires: wires.map(({ id }) => id), members },
      base.viewer,
    );
    expect([...cut.rooms.values()]).toEqual([room]);
    expect(cut.cards.size).toBe(cards.length);
    // The settings of a card belong to the card. Whoever sees it reads them, and so does its view.
    const text = JSON.stringify([
      ...[...cut.cards.values()].map((card) => ({ ...card, capabilities: {} })),
      ...cut.wires.values(),
      ...cut.members.values(),
    ]);
    // The built-in edge is in every kitshn.
    const hidden = [...graph.cards.values()].filter(
      ({ id, roomId }) => roomId !== SITES && id !== PLACE_EDGE_ID,
    );
    for (const { id } of hidden) expect(text).not.toMatch(new RegExp(`"${id}"(?!:)`));
  });

  it("leaves out the hidden store behind Out of date", () => {
    const graph = buildGraph(base.graph);
    const drifts = (of: Graph) => [...of.cards.values()].flatMap((card) => configDriftOf(card)?.stores ?? []);
    const stores = drifts(graph);
    expect(stores.length).toBeGreaterThan(0);
    const cards = [...graph.cards.keys()].filter((id) => !stores.includes(id));
    const reads = { rooms: [...graph.rooms.keys()], cards, members: [], wires: [] };
    expect(drifts(cutGraph(graph, reads, base.viewer))).toEqual([]);
  });
});

describe("the words that a view gets", () => {
  /** Every text of a state, wherever it stands. */
  const textsOf = (value: unknown, seen = new Set<unknown>()): string[] => {
    if (typeof value === "string") return [value];
    if (typeof value !== "object" || value === null || seen.has(value)) return [];
    seen.add(value);
    const inside = value instanceof Map || value instanceof Set ? [...value].flat() : Object.values(value);
    return inside.flatMap((each) => textsOf(each, seen));
  };
  /** Each Room, card and Member has a name that no other text of kitshn holds. */
  const marked = (id: string) => `⟦${id}⟧`;
  const from = (snapshot: RoomsSnapshot): RoomsSnapshot => {
    const mark = <T extends { readonly id: string; readonly name: string }>(all: readonly T[]) =>
      all.map((each) => ({ ...each, name: marked(each.id) }));
    const { rooms, cards, members } = snapshot.graph;
    return {
      ...snapshot,
      graph: { ...snapshot.graph, rooms: mark(rooms), cards: mark(cards), members: mark(members) },
    };
  };
  const [HOME, PI] = ["home-lab", "pi"] as [RoomId, CardId];
  const [toAnswer, ...mine] = demoMoves(Date.now());
  const claude = "claude-laptop" as MemberId;
  const says = {
    from,
    requested: {
      toAnswer: [{ ...toAnswer!, names: { ...toAnswer!.names!, caller: marked(claude) } }],
      mine: mine.map((each) => ({
        ...each,
        rows: each.rows.map((row) => ({ ...row, label: marked("dana") })),
      })),
      open: () => {},
    },
    actions: [
      { id: 1, passkey: false, created: [], steps: [{ kind: "place", cardId: RIFFLE, placeId: PI }] },
    ],
    issues: healthIssues({
      ...from(base),
      returned: null,
      graph: buildGraph(from(base).graph),
      now: Date.now(),
      diagnostics: null,
      failures: [],
      waitingRuns: [],
    }),
    activity: new Map([
      [DOCS, { id: "j", cardId: DOCS, kind: "deploy", state: "running", text: `Pulls on ${marked(PI)}` }],
    ]),
  } satisfies Parameters<typeof page>[1];
  const some = { rooms: [HOME, SITES], cards: [DOCS, RIFFLE], wires: [] };
  const named = (state: ViewState) => new Set(textsOf(state).flatMap((text) => text.match(/⟦[^⟧]*⟧/g) ?? []));

  it("name nobody and nothing that it may not read, in any text of its state", async () => {
    const { seen } = await page([FULL], { ...says, reads: { ...some, members: [] } });
    const state = seen.state!;
    // Its own part, and the person at the page.
    expect([...named(state)].toSorted()).toEqual([HOME, SITES, DOCS, RIFFLE, "you"].map(marked).toSorted());
    expect(state.cards.find(({ id }) => id === DOCS)!.pending!.label).toBe(
      `Moves to ${marked(HOME)}, somebody asks you`,
    );
    expect(state.cards.find(({ id }) => id === RIFFLE)!.pending!.label).toBe("A change waits");
    expect(state.facts.activity.get(DOCS)).toMatchObject({ kind: "deploy", text: null });
  });

  it("name no machine and no person where it reads all the rest, whatever is wrong with a card", async () => {
    const { graph } = from(base);
    const cards = graph.cards.filter((card) => !isMachineCard(card)).map(({ id }) => id);
    const reads = { rooms: graph.rooms.map(({ id }) => id), cards, members: [], wires: [] };
    const { seen } = await page([FULL], { ...says, reads });
    expect(seen.state!.cards.filter(({ wrong }) => wrong !== null).length).toBeGreaterThan(5);
    const own = new Set([...reads.rooms, ...cards, "you"].map(marked));
    expect([...named(seen.state!)].filter((name) => !own.has(name))).toEqual([]);
  });

  it("keep the name of each Member that it reads", async () => {
    const { seen } = await page([FULL], { ...says, reads: { ...some, members: [claude] } });
    expect(seen.state!.cards.find(({ id }) => id === DOCS)!.pending!.label).toBe(
      `Moves to ${marked(HOME)}, ${marked(claude)} asks you`,
    );
    expect(seen.state!.facts.moves.map(({ ask }) => ask.caller.name)).toEqual([marked(claude)]);
  });

  it("may name what every kitshn has, and no other name, also inside of a word", () => {
    const whole = buildGraph(base.graph);
    const hides = namesHidden(whole, cutGraph(whole, { ...some, members: [] }, base.viewer as MemberId));
    expect(hides("Do it in a panel of kitshn, or move it to Private.")).toBe(false);
    expect(hides("Only dana may do this.")).toBe(true);
    expect(hides("It is on pi.")).toBe(true);
    expect(hides("A pipe broke.")).toBe(false);
  });

  it("are whole for a view that reads everything", async () => {
    const { seen } = await page([FULL], says);
    const texts = textsOf(seen.state).join(" ");
    for (const text of [`${marked(claude)} asks you`, `waits for ${marked("dana")}`, `→ ${marked(PI)}`])
      expect(texts).toContain(text);
  });
});
