import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

function renderApp() {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { call };
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tile = (name: RegExp) => screen.getByRole("button", { name });
const map = () => screen.getByRole("application", { name: "Rooms map" });
const world = () => (document.querySelector(".world") as HTMLElement).style.transform;
const pressed = (name: RegExp) => tile(name).getAttribute("aria-pressed");
const ghostPill = () => document.querySelector(".ghost .ghost-pill")?.textContent;
/** The op names that the source got, in order. */
const names = (call: ReturnType<typeof renderApp>["call"]) => call.mock.calls.map(([name]) => name);

/** A press and a release on the same spot: a click to the map. */
function click(element: HTMLElement, init: PointerEventInit = {}) {
  fireEvent.pointerDown(element, { button: 0, clientX: 10, clientY: 10, ...init });
  fireEvent.pointerUp(window, { button: 0, clientX: 10, clientY: 10, ...init });
}
function dragOn(element: HTMLElement, init: PointerEventInit = {}) {
  fireEvent.pointerDown(element, { button: 0, clientX: 100, clientY: 100, ...init });
  fireEvent.pointerMove(window, { clientX: 160, clientY: 130 });
  fireEvent.pointerUp(window, { button: init.button ?? 0, clientX: 160, clientY: 130 });
}
/** Presses `from`, moves past the drag slop over `over` (what `elementsFromPoint` answers), and keeps holding. */
function hold(from: HTMLElement, over: HTMLElement) {
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [over] });
  fireEvent.pointerDown(from, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(window, { clientX: 400, clientY: 400 });
}
function release() {
  fireEvent.pointerUp(window, { clientX: 400, clientY: 400 });
  Reflect.deleteProperty(document, "elementsFromPoint");
}
async function selectTwo(a: RegExp, b: RegExp) {
  click(tile(a), { shiftKey: true });
  click(tile(b), { metaKey: true });
  return screen.findByRole("dialog", { name: "2 cards selected" });
}

describe("card clicks", () => {
  it("opens a card on one click, and a drag moves it without opening it", async () => {
    const { call } = renderApp();
    const games = await room("Games");
    click(tile(/^minecraft/));
    expect(await screen.findByRole("dialog", { name: "minecraft" })).toBeTruthy();
    expect(pressed(/^minecraft/)).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(pressed(/^minecraft/)).toBe("false");

    hold(tile(/^docs/), games);
    release();
    expect(call).toHaveBeenCalledWith("card.move", { cardId: "docs", toRoomId: "games" });
    expect(screen.queryByRole("dialog", { name: "docs" })).toBeNull();
  });

  it("toggles cards with Shift or ⌘ and a click, opens the Group Detail panel, and clears on empty canvas", async () => {
    renderApp();
    await room("Games");
    click(tile(/^minecraft/), { shiftKey: true });
    expect(pressed(/^minecraft/)).toBe("true");
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();
    click(tile(/^minecraft/), { shiftKey: true });
    expect(pressed(/^minecraft/)).toBe("false");

    const group = await selectTwo(/^riffle,/, /^docs/);
    expect(within(group).getByRole("list", { name: "Selected cards" }).children).toHaveLength(2);
    await userEvent.click(within(group).getByRole("button", { name: "Remove docs from the selection" }));
    expect(screen.queryByRole("dialog", { name: "2 cards selected" })).toBeNull();
    expect(pressed(/^riffle,/)).toBe("true");

    click(map());
    expect(pressed(/^riffle,/)).toBe("false");
  });
});

describe("canvas", () => {
  it("selects the cards that a marquee touches, and Shift toggles them against the selection", async () => {
    renderApp();
    await room("Games");
    const cards = document.querySelectorAll("[data-card]").length;
    fireEvent.pointerDown(map(), { button: 0, clientX: -1e5, clientY: -1e5 });
    fireEvent.pointerMove(window, { clientX: 1e5, clientY: 1e5 });
    expect(document.querySelector(".marquee")).toBeTruthy();
    expect(pressed(/^minecraft/)).toBe("true");
    fireEvent.pointerUp(window, { button: 0, clientX: 1e5, clientY: 1e5 });
    expect(document.querySelector(".marquee")).toBeNull();
    expect(await screen.findByRole("dialog", { name: `${cards} cards selected` })).toBeTruthy();

    click(map());
    click(tile(/^minecraft/), { shiftKey: true });
    fireEvent.pointerDown(map(), { button: 0, clientX: -1e5, clientY: -1e5, shiftKey: true });
    fireEvent.pointerMove(window, { clientX: 1e5, clientY: 1e5 });
    fireEvent.pointerUp(window, { button: 0, clientX: 1e5, clientY: 1e5 });
    expect(await screen.findByRole("dialog", { name: `${cards - 1} cards selected` })).toBeTruthy();
    expect(pressed(/^minecraft/)).toBe("false");
  });

  it("pans on a left drag in Hand mode, and draws no marquee", async () => {
    renderApp();
    await room("Games");
    const modes = screen.getByRole("group", { name: "Canvas mode" });
    await userEvent.click(within(modes).getByRole("button", { name: "Hand" }));
    expect(map().classList.contains("hand")).toBe(true);
    const before = world();
    fireEvent.pointerDown(map(), { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 130 });
    expect(document.querySelector(".marquee")).toBeNull();
    fireEvent.pointerUp(window, { button: 0, clientX: 160, clientY: 130 });
    expect(world()).not.toBe(before);
  });

  it("pans over a card with Space and a drag, or with the middle button, and never moves the card", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(map().classList.contains("space")).toBe(true);
    let before = world();
    dragOn(tile(/^minecraft/));
    expect(world()).not.toBe(before);
    fireEvent.keyUp(window, { code: "Space", key: " " });
    expect(map().classList.contains("space")).toBe(false);

    before = world();
    dragOn(tile(/^minecraft/), { button: 1 });
    expect(world()).not.toBe(before);
    expect(call).not.toHaveBeenCalledWith("card.move", expect.anything());
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();
  });
});

describe("selection", () => {
  it("drags the whole selection as one ghost and moves every card", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    await selectTwo(/^minecraft/, /^docs/);
    hold(tile(/^minecraft/), machines);
    expect(ghostPill()).toBe("Move 2 cards to Machines");
    expect(document.querySelector(".ghost-count")?.textContent).toBe("2");
    expect(tile(/^docs/).classList.contains("lifted")).toBe(true);
    release();
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.move", { cardId: "docs", toRoomId: "machines" }),
    );
    expect(call).toHaveBeenCalledWith("card.move", { cardId: "minecraft", toRoomId: "machines" });
    expect(await within(await room("Machines")).findByRole("button", { name: /^docs/ })).toBeTruthy();
  });

  it("makes the selection public, groups it into a Folder, and moves it to a Room", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "Make all public" }));
    expect(call).toHaveBeenCalledWith("card.set_public", { cardId: "docs", public: true });
    expect(call).toHaveBeenCalledWith("card.set_public", { cardId: "config", public: true });

    await userEvent.click(within(group).getByRole("button", { name: "Group into Folder" }));
    expect(call).toHaveBeenCalledWith("room.create", {
      name: "New folder",
      parentRoomId: "sites",
      public: false,
    });
    expect(
      await within(await room("Sites")).findByRole("button", { name: /^Folder New folder, 2 cards/ }),
    ).toBeTruthy();

    const moveTo = within(screen.getByRole("dialog", { name: "2 cards selected" })).getByRole("group", {
      name: "Move to",
    });
    await userEvent.click(within(moveTo).getByRole("button", { name: "Games" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.move", { cardId: "config", toRoomId: "games" }),
    );
    // The new Folder lost its last card, so it goes.
    await waitFor(() => expect(names(call).at(-1)).toBe("room.delete"));
  });

  it("adds a Wire to every selected card, then Promote Wires → Room moves it onto a new Room", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "＋ Add a Wire to all" }));
    await userEvent.click(
      within(within(group).getByRole("group", { name: "Who" })).getByRole("button", { name: /sam/ }),
    );
    await userEvent.click(within(group).getByRole("button", { name: "Add Wire" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "wire.set",
        expect.objectContaining({ targetId: "config", who: "sam" }),
      ),
    );
    expect(call).toHaveBeenCalledWith("wire.set", expect.objectContaining({ targetId: "docs", who: "sam" }));

    const newRoom = within(group).getByRole("group", { name: "New Room" });
    expect(await within(newRoom).findByText("Grants on the Room")).toBeTruthy();
    expect(within(newRoom).getByText(/Leaves Sites: its 2 Wires stop reaching these cards/)).toBeTruthy();
    const name = within(newRoom).getByLabelText("New Room name");
    await userEvent.clear(name);
    await userEvent.type(name, "Docs");
    call.mockClear();
    await userEvent.click(within(newRoom).getByRole("button", { name: "Promote Wires → Room" }));
    await waitFor(() => expect(names(call)).toHaveLength(6));
    expect(names(call)).toEqual([
      "room.create",
      "wire.set",
      "card.move",
      "card.move",
      "wire.delete",
      "wire.delete",
    ]);
    expect(call.mock.calls[1]?.[1]).toMatchObject({ targetKind: "room", who: "sam", level: "view" });
    expect(await room("Docs")).toBeTruthy();
  });

  it("hoists a direct Wire that cards inside share onto their Room from its Access Matrix", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "＋ Add a Wire to all" }));
    await userEvent.click(
      within(within(group).getByRole("group", { name: "Who" })).getByRole("button", { name: /sam/ }),
    );
    await userEvent.click(within(group).getByRole("button", { name: "Add Wire" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "wire.set",
        expect.objectContaining({ targetId: "config", who: "sam" }),
      ),
    );
    click(map());

    await userEvent.click(screen.getByRole("button", { name: /^Sites \d+$/ }));
    const matrix = screen.getByRole("dialog", { name: "Access for Sites" });
    const hoists = within(matrix).getByRole("list", { name: "Direct Wires that cards inside share" });
    expect(hoists.textContent).toMatch(/on 2 of 6 cards · all 6 get it on the Room/);
    call.mockClear();
    await userEvent.click(within(hoists).getByRole("button", { name: "Hoist to Room" }));
    await waitFor(() => expect(names(call)).toEqual(["wire.set", "wire.delete", "wire.delete"]));
    expect(call.mock.calls[0]?.[1]).toMatchObject({ targetKind: "room", targetId: "sites", who: "sam" });
    await waitFor(() =>
      expect(within(matrix).queryByRole("list", { name: /cards inside share/ })).toBeNull(),
    );
  });

  it("promotes the direct Wires of one card to a new Room from its panel, after a preview", async () => {
    const { call } = renderApp();
    await room("Private");
    fireEvent.keyDown(tile(/^trip\.mp4/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "trip.mp4" });
    await userEvent.click(within(panel).getByRole("button", { name: "Promote Wires → Room" }));
    const preview = within(panel).getByRole("group", { name: "Promote Wires to a Room" });
    expect(within(preview).getByText(/and removes 1 card copy/)).toBeTruthy();
    expect(call).not.toHaveBeenCalled();

    await userEvent.click(within(preview).getByRole("button", { name: "Promote Wires → Room" }));
    await waitFor(() => expect(names(call)).toEqual(["room.create", "wire.set", "card.move", "wire.delete"]));
    expect(call.mock.calls[0]?.[1]).toEqual({ name: "trip.mp4", parentRoomId: null, public: false });
    expect(call.mock.calls[1]?.[1]).toMatchObject({ targetKind: "room", who: "dana", level: "view" });
    expect(call.mock.calls[3]?.[1]).toEqual({ wireId: "w-video-dana" });
    expect(await within(await room("trip.mp4")).findByRole("button", { name: /^trip\.mp4,/ })).toBeTruthy();
  });
});
