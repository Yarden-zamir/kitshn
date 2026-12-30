import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardId } from "@kitshn/core/client";
import { App } from "../app/App.tsx";
import { DEMO_SCREEN, demoRoomsSource } from "./demo.ts";
import { type Layout } from "./grid.ts";
import { BY_MAP } from "../map-views/view-fixture.ts";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

function renderApp(rooms: Layout["rooms"] = {}) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  void source.saveTiles({ rooms }, DEMO_SCREEN as CardId);
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { call };
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tile = (name: RegExp) => screen.getByRole("button", { name });
const map = () => screen.getByRole("application", { name: "Rooms map" });
const world = () => (document.querySelector(".world") as HTMLElement).style.transform;
const pressed = (name: RegExp) => tile(name).getAttribute("aria-pressed");
/** The New Room button of a card matrix. Its name also holds the word of its gate. */
const NEW_ROOM = /New Room(?! options)/;
const ghostPill = () => document.querySelector(".ghost .ghost-pill")?.textContent;
/** The headline of the drag preview bar, one space between its parts: `Move minecraft from Games → Machines`. */
const impactHead = () => {
  const head = document.querySelector(".impact-bar .impact-head");
  return head ? [...head.children].map((part) => part.textContent).join(" ") : undefined;
};
/** The op names that the source got, in order. */
const names = (call: ReturnType<typeof renderApp>["call"]) => call.mock.calls.map(([name]) => name);
/** Clicks Confirm in the Confirm bar of a clicked Hoist or New Room. */
const confirm = async (panel: HTMLElement, bar: "Confirm hoist" | "Confirm new Room") =>
  userEvent.click(
    within(within(panel).getByRole("group", { name: bar })).getByRole("button", { name: "Confirm" }),
  );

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
/** The map view, read from the world transform `translate(Xpx, Ypx) scale(S)`. */
function viewOf() {
  const [x = 0, y = 0, s = 1] = world()
    .replace("translate(", "")
    .replace("px, ", " ")
    .replace("px) scale(", " ")
    .replace(")", "")
    .split(" ")
    .map(Number);
  return { x, y, s };
}
/** The viewport point of a world point. The viewport sits at the page origin in the test DOM. */
function at(wx: number, wy: number) {
  const view = viewOf();
  return { clientX: view.x + wx * view.s, clientY: view.y + wy * view.s };
}
/** The world box of a Room, from its inline style. */
function boxOf(region: HTMLElement) {
  const px = (value: string) => Number.parseFloat(value);
  const { left, top, width, height } = region.style;
  return { x: px(left), y: px(top), width: px(width), height: px(height) };
}
/** A marquee from one world point to another, released there. */
function marquee(
  from: readonly [number, number],
  to: readonly [number, number],
  init: PointerEventInit = {},
) {
  fireEvent.pointerDown(map(), { button: 0, ...at(...from), ...init });
  fireEvent.pointerMove(window, at(...to));
  fireEvent.pointerUp(window, { button: 0, ...at(...to) });
}
const roomTab = (region: HTMLElement, name: string) =>
  within(region).getByRole("button", { name: new RegExp(`^${name} \\d+$`) });
const isSelected = (region: HTMLElement) => region.classList.contains("selected");
const pressedCards = () => document.querySelectorAll("[data-card][aria-pressed='true']").length;
/** Drags a Room by its tab by `(dx, dy)` viewport pixels, and returns the pill shown mid-drag. */
function dragRoom(region: HTMLElement, name: string, dx: number, dy: number) {
  fireEvent.pointerDown(roomTab(region, name), { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(window, { clientX: 10 + dx, clientY: 10 + dy });
  const pill = ghostPill();
  fireEvent.pointerUp(window, { button: 0, clientX: 10 + dx, clientY: 10 + dy });
  return pill;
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
    expect(call).toHaveBeenCalledWith("card.move", { cardId: "docs", toRoomId: "games" }, BY_MAP);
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
    const sites = await room("Sites");
    const box = boxOf(sites);
    // Inside the card grid of Sites, below its head: cards only, no Room.
    const from = [box.x + 14, box.y + 34] as const;
    const to = [box.x + box.width - 14, box.y + box.height - 14] as const;
    const cards = sites.querySelectorAll("[data-card]").length;
    fireEvent.pointerDown(map(), { button: 0, ...at(...from) });
    fireEvent.pointerMove(window, at(...to));
    expect(document.querySelector(".marquee")).toBeTruthy();
    expect(pressed(/^docs/)).toBe("true");
    fireEvent.pointerUp(window, { button: 0, ...at(...to) });
    expect(document.querySelector(".marquee")).toBeNull();
    expect(await screen.findByRole("dialog", { name: `${cards} cards selected` })).toBeTruthy();
    expect(isSelected(sites)).toBe(false);

    click(map());
    click(tile(/^docs/), { shiftKey: true });
    marquee(from, to, { shiftKey: true });
    expect(await screen.findByRole("dialog", { name: `${cards - 1} cards selected` })).toBeTruthy();
    expect(pressed(/^docs/)).toBe("false");
  });

  it("selects the Rooms whose heads a marquee touches, never their cards, and moves them together", async () => {
    const { call } = renderApp({
      "home-lab": { x: 0, y: 400, cols: 4 },
      machines: { x: 700, y: 400, cols: 4 },
    });
    const homeLab = await room("Home lab");
    const machines = await room("Machines");
    const games = await room("Games");
    const [a, b] = [boxOf(homeLab), boxOf(machines)];
    expect(a.y).toBe(b.y);
    // A thin band over the two heads of one row of Rooms.
    marquee([a.x - 10, a.y - 5], [b.x + b.width + 10, b.y + 5]);
    expect(isSelected(homeLab) && isSelected(machines)).toBe(true);
    expect(isSelected(games)).toBe(false);
    expect(pressedCards()).toBe(0);
    expect(screen.getByRole("toolbar", { name: "Room selection" }).textContent).toMatch(/2 Rooms selected/);

    const { s } = viewOf();
    expect(dragRoom(homeLab, "Home lab", 60, 30)).toBe("Move 2 Rooms");
    expect(boxOf(homeLab)).toMatchObject({ x: a.x + 60 / s, y: a.y + 30 / s });
    expect(boxOf(machines)).toMatchObject({ x: b.x + 60 / s, y: b.y + 30 / s });
    expect(isSelected(homeLab) && isSelected(machines)).toBe(true);
    // A Room move changes the layout only: no op, and no nesting.
    expect(call.mock.calls.map(([name]) => name)).not.toContain("room.move");

    // A marquee over the whole canvas holds every Room, so it selects them all and still no card.
    marquee([-1e5, -1e5], [1e5, 1e5]);
    expect(document.querySelectorAll("section.room.selected")).toHaveLength(
      document.querySelectorAll("section.room").length,
    );
    expect(pressedCards()).toBe(0);
  });

  it("toggles Rooms with Shift and a click on the tab, moves them together, and clears with Escape or the canvas", async () => {
    const { call } = renderApp();
    const games = await room("Games");
    const machines = await room("Machines");
    const [a, b] = [boxOf(games), boxOf(machines)];
    click(roomTab(games, "Games"), { shiftKey: true });
    fireEvent.click(roomTab(games, "Games"));
    click(roomTab(machines, "Machines"), { shiftKey: true });
    fireEvent.click(roomTab(machines, "Machines"));
    expect(isSelected(games) && isSelected(machines)).toBe(true);
    // The toggle click never opens the Access Matrix.
    expect(screen.queryByRole("dialog", { name: /^Access for/ })).toBeNull();

    // A loose card from another Room joins the selection, and a Room drag leaves it where it is.
    click(tile(/^docs/), { shiftKey: true });
    expect(pressed(/^docs/)).toBe("true");
    const { s } = viewOf();
    expect(dragRoom(games, "Games", 60, 0)).toBe("Move 2 Rooms");
    expect(boxOf(games).x).toBe(a.x + 60 / s);
    expect(boxOf(machines).x).toBe(b.x + 60 / s);
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.move");
    expect(pressed(/^docs/)).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(isSelected(games) || isSelected(machines)).toBe(false);
    expect(pressed(/^docs/)).toBe("false");

    click(roomTab(games, "Games"), { shiftKey: true });
    click(tile(/^docs/), { shiftKey: true });
    click(map());
    expect(isSelected(games)).toBe(false);
    expect(pressed(/^docs/)).toBe("false");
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
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.move");
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();
  });
});

describe("selection", () => {
  it("drags the whole selection as one ghost and moves every card", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    await selectTwo(/^minecraft/, /^docs/);
    hold(tile(/^minecraft/), machines);
    expect(impactHead()).toBe("2 cards → Machines");
    expect(document.querySelector(".ghost-count")?.textContent).toBe("2");
    expect(tile(/^docs/).classList.contains("lifted")).toBe(true);
    release();
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "card.move",
        { cardId: "docs", toRoomId: "machines" },
        { passkey: true, ...BY_MAP },
      ),
    );
    expect(call).toHaveBeenCalledWith(
      "card.move",
      { cardId: "minecraft", toRoomId: "machines" },
      { passkey: true, ...BY_MAP },
    );
    expect(await within(await room("Machines")).findByRole("button", { name: /^docs/ })).toBeTruthy();
  });

  it("holds up to four real cards in the ghost stack, and hides the ⋯ of the lifted tiles", async () => {
    renderApp();
    const machines = await room("Machines");
    const picks = [/^minecraft/, /^docs/, /^config/, /^example\/riffle/, /^notes\.html/];
    click(tile(picks[0] ?? /^minecraft/), { shiftKey: true });
    for (const pick of picks.slice(1)) click(tile(pick), { metaKey: true });
    hold(tile(/^minecraft/), machines);
    const stack = document.querySelectorAll(".ghost-stack .ghost-card");
    expect(stack).toHaveLength(4);
    // The lead, under the pointer, paints last and carries the count.
    const lead = stack[stack.length - 1];
    expect(lead?.classList.contains("lead")).toBe(true);
    expect(lead?.textContent).toContain("minecraft");
    expect(lead?.querySelector(".ghost-count")?.textContent).toBe("5");
    expect(document.querySelectorAll(".ghost-stack .behind")).toHaveLength(3);
    expect(impactHead()).toBe("5 cards → Machines");
    const more = (name: RegExp) => tile(name).nextElementSibling;
    expect(tile(/^docs/).classList.contains("lifted")).toBe(true);
    expect(more(/^docs/)?.classList.contains("shown")).toBe(false);
    release();
    await waitFor(() => expect(more(/^docs/)?.classList.contains("shown")).toBe(true));
  });

  it("shows a labelled slot for every selected card where the drop puts it, and grows the Room to fit them", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    const gridOf = (region: HTMLElement) => region.querySelector<HTMLElement>(".room-grid");
    const gridHeight = () => Number.parseFloat(gridOf(machines)?.style.height ?? "");
    const before = gridHeight();
    click(tile(/^minecraft/), { shiftKey: true });
    click(tile(/^docs/), { metaKey: true });
    click(tile(/^config/), { metaKey: true });
    // The lead drops on the first cell of the second row, below the last row of Machines. The grid box sits at the
    // page origin in the test DOM, so a grid point is the pointer over the zoom.
    const { s } = viewOf();
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [machines] });
    fireEvent.pointerDown(tile(/^minecraft/), { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 5 * s, clientY: 104 * s });
    const ghosts = [...machines.querySelectorAll<HTMLElement>(".slot-ghost")];
    const slots = new Map(
      ghosts.map((ghost) => [ghost.textContent, { left: ghost.style.left, top: ghost.style.top }]),
    );
    expect([...slots.keys()].toSorted()).toEqual(["config", "docs", "minecraft"]);
    expect(gridHeight()).toBeGreaterThan(before);
    for (const ghost of ghosts)
      expect(Number.parseFloat(ghost.style.top) + Number.parseFloat(ghost.style.height)).toBeLessThanOrEqual(
        gridHeight(),
      );
    release();
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "card.move",
        { cardId: "config", toRoomId: "machines" },
        { passkey: true, ...BY_MAP },
      ),
    );
    // Every card lands on the slot that its ghost showed.
    for (const [name, slot] of slots) {
      const landed = await within(await room("Machines")).findByRole("button", {
        name: new RegExp(`^${name}`),
      });
      expect({ left: landed.style.left, top: landed.style.top }, name).toEqual(slot);
    }
  });

  it("makes the selection public, groups it into a Folder, and moves it to a Room", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "Make all public" }));
    for (const cardId of ["docs", "config"])
      expect(call).toHaveBeenCalledWith(
        "wire.set",
        expect.objectContaining({ targetKind: "card", targetId: cardId, who: "everyone", level: "view" }),
      );

    await userEvent.click(within(group).getByRole("button", { name: "Group into Folder" }));
    expect(call).toHaveBeenCalledWith("organize.createRoomAndMove", {
      name: "New folder",
      parentRoomId: "sites",
      requestId: expect.any(String),
      cards: [
        { cardId: "docs", fromRoomId: "sites" },
        { cardId: "config", fromRoomId: "sites" },
      ],
      wires: [],
      promoteWireIds: [],
    });
    expect(
      await within(await room("Sites")).findByRole("button", { name: /^Folder New folder, 2 cards/ }),
    ).toBeTruthy();

    const selected = within(screen.getByRole("dialog", { name: "2 cards selected" }));
    await userEvent.click(selected.getByRole("button", { name: "Move ▾" }));
    const moveTo = selected.getByRole("group", { name: "Move to" });
    // The merged matrix shows only while a pill previews a move.
    await userEvent.hover(within(moveTo).getByRole("button", { name: /^Games/ }));
    expect(selected.getByRole("group", { name: "Access after the change" })).toBeTruthy();
    // Games asks dana for each move of yours: the move waits for the "Why?" step, then sends the Why as the intent.
    await userEvent.click(within(moveTo).getByRole("button", { name: /^Games/ }));
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.move");
    const why = await screen.findByRole("dialog", { name: "Ask dana" });
    expect(within(why).getByText("Move 2 cards to Games")).toBeTruthy();
    await userEvent.type(within(why).getByRole("textbox", { name: "Why? · optional" }), "Game night configs");
    await userEvent.click(within(why).getByRole("button", { name: "Send request" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.move", expect.objectContaining({ toRoomId: "games" }), {
        intent: "Game night configs",
      }),
    );
    // As on the Worker, the first move makes an Ask that waits for dana and the batch stops there: nothing moves yet,
    // so the new Folder keeps its cards.
    expect(
      await screen.findByRole("button", { name: /waits to move into Games: Waits for dana$/ }),
    ).toBeTruthy();
    expect(names(call)).not.toContain("room.delete");
  });

  it("adds a Wire to every selected card, then Promote Wires → Room moves it onto a new Room", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "Add a Wire to all" }));
    await userEvent.type(within(group).getByRole("searchbox", { name: "Find a Member" }), "sam");
    await userEvent.click(
      within(within(group).getByRole("group", { name: "Who" })).getByRole("button", { name: /^sam/ }),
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
    expect(within(newRoom).getByText(/Leaves Sites. Its 2 Wires stop reaching these cards/)).toBeTruthy();
    const name = within(newRoom).getByLabelText("New Room name");
    await userEvent.clear(name);
    await userEvent.type(name, "Docs");
    call.mockClear();
    await userEvent.click(within(newRoom).getByRole("button", { name: /^Promote Wires → Room/ }));
    expect(names(call)).toEqual(["organize.createRoomAndMove"]);
    expect(call.mock.calls[0]?.[1]).toMatchObject({
      name: "Docs",
      cards: [{ cardId: "docs" }, { cardId: "config" }],
      wires: [{ who: "sam", level: "view" }],
      promoteWireIds: [expect.any(String), expect.any(String)],
    });
    expect(await room("Docs")).toBeTruthy();
  });

  it("hoists a direct Wire that cards inside share onto their Room from its Access Matrix", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "Add a Wire to all" }));
    await userEvent.type(within(group).getByRole("searchbox", { name: "Find a Member" }), "sam");
    await userEvent.click(
      within(within(group).getByRole("group", { name: "Who" })).getByRole("button", { name: /^sam/ }),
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

  it("makes a new Room from one card in its Access Matrix, after a preview", async () => {
    const { call } = renderApp();
    await room("Private");
    fireEvent.keyDown(tile(/^trip\.mp4/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "trip.mp4" });
    // Private holds no Wires, so there is nothing to hoist to.
    expect(within(panel).queryByRole("button", { name: /Hoist to/ })).toBeNull();
    const newRoom = within(panel).getByRole("button", { name: NEW_ROOM });
    await userEvent.hover(newRoom);
    expect(await within(panel).findByText("Preview · new Room")).toBeTruthy();
    // The Wire of dana leaves the card for the new Room, and the card keeps its access.
    expect(within(panel).getByText("dana").closest(".chip")?.className).toContain("diff-rise");
    expect(within(panel).getByRole("status").textContent).toContain("trip.mp4 keeps the same access");
    expect(call).not.toHaveBeenCalled();

    // A click keeps the preview with a Confirm bar; only Confirm runs it.
    await userEvent.click(newRoom);
    expect(call).not.toHaveBeenCalled();
    await confirm(panel, "Confirm new Room");
    expect(names(call)).toEqual(["organize.createRoomAndMove"]);
    expect(call.mock.calls[0]?.[1]).toMatchObject({
      name: "trip.mp4",
      parentRoomId: null,
      wires: [{ who: "dana", level: "view" }],
      promoteWireIds: ["w-video-dana"],
    });
    expect(await within(await room("trip.mp4")).findByRole("button", { name: /^trip\.mp4,/ })).toBeTruthy();
  });

  it("takes Wires of the old Room along to a new Room: one with + take, or all from the menu", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "minecraft" });
    await userEvent.hover(within(panel).getByRole("button", { name: NEW_ROOM }));
    // The Wires of Games stop reaching the card: each one offers + take.
    expect((await within(panel).findByRole("status")).textContent).toContain("Leaves Games");
    await userEvent.click(within(panel).getByRole("button", { name: "take family to the new Room" }));
    expect(within(panel).getByText("family").closest(".chip")?.className).toContain("diff-copy");
    expect(within(panel).getByText("Preview · new Room")).toBeTruthy();

    await userEvent.click(within(panel).getByRole("button", { name: "New Room options" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^Take the Games Wires too/ }));
    expect(within(panel).getByText("Preview · new Room + Games Wires")).toBeTruthy();
    expect(within(panel).getByRole("status").textContent).toContain(
      "sam gets control of the new Room itself",
    );
    expect(call).not.toHaveBeenCalled();

    await userEvent.click(within(panel).getByRole("button", { name: NEW_ROOM }));
    await confirm(panel, "Confirm new Room");
    expect(names(call)).toEqual(["organize.createRoomAndMove"]);
    const input = call.mock.calls[0]![1];
    if (!("wires" in input)) throw new Error("Missing Room Wires");
    expect(input.wires.map((wire) => wire.who).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      "family",
      "sam",
      "you",
    ]);
  });

  it("hoists one Wire of a card with ↑, and asks for a Confirm when the hoist widens access", async () => {
    const { call } = renderApp();
    await room("Sites");
    fireEvent.keyDown(tile(/^docs/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "docs" });
    await userEvent.click(within(panel).getByRole("button", { name: "Add a Member at VIEW" }));
    await userEvent.type(within(panel).getByRole("searchbox", { name: "Find a Member" }), "sam");
    await userEvent.click(
      within(within(panel).getByRole("group", { name: "Who" })).getByRole("button", { name: /^sam/ }),
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Add Wire" }));
    // The chip mounts again when the Worker gives the new Wire its id, so the click waits for that.
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("wire.set", expect.objectContaining({ who: "sam" })),
    );
    call.mockClear();
    await waitFor(async () => {
      const up = within(panel).queryByRole("button", { name: "Hoist sam VIEW to Sites" });
      if (up) await userEvent.click(up);
      // Every other card in Sites would get sam, so the first click only previews it.
      expect(within(panel).getByRole("status").textContent).toMatch(/other cards in Sites also get sam VIEW/);
    });
    expect(call).not.toHaveBeenCalled();
    await confirm(panel, "Confirm hoist");
    await waitFor(() => expect(names(call)).toEqual(["wire.set", "wire.delete"]));
    expect(call.mock.calls[0]?.[1]).toMatchObject({ targetKind: "room", targetId: "sites", who: "sam" });
  });

  it("asks for a Confirm when a hoist gives control of the Room itself", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "minecraft" });
    // minecraft is the only card in Games, so no other card changes. sam would still control Games.
    await userEvent.click(within(panel).getByRole("button", { name: "Hoist sam CTRL to Games" }));
    expect(within(panel).getByRole("status").textContent).toContain("sam gets control of Games itself");
    expect(call).not.toHaveBeenCalled();
    // The armed hoist stays when the pointer leaves the matrix: only a run, Cancel or Escape ends it.
    await userEvent.unhover(within(panel).getByRole("dialog", { name: "Access for minecraft" }));
    const bar = within(panel).getByRole("group", { name: "Confirm hoist" });
    fireEvent.keyDown(within(bar).getByRole("button", { name: "Confirm" }), { key: "Escape" });
    expect(within(panel).queryByRole("group", { name: "Confirm hoist" })).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("previews New Room on hover at once, and a click keeps it with a Confirm bar until Cancel", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "minecraft" });
    const newRoom = within(panel).getByRole("button", { name: NEW_ROOM });
    await userEvent.hover(newRoom);
    // No rest before the preview: it shows on the same hover.
    expect(within(panel).getByText("Preview · new Room")).toBeTruthy();
    await userEvent.click(newRoom);
    const bar = within(panel).getByRole("group", { name: "Confirm new Room" });
    expect(within(bar).getByRole("button", { name: "Confirm" })).toBeTruthy();
    // A sticky preview stays when the pointer crosses the other footer button.
    await userEvent.hover(within(panel).getByRole("button", { name: /Hoist to Games/ }));
    expect(within(panel).getByText("Preview · new Room")).toBeTruthy();
    await userEvent.click(within(bar).getByRole("button", { name: "Cancel" }));
    expect(within(panel).queryByRole("group", { name: "Confirm new Room" })).toBeNull();
    expect(within(panel).queryByText("Preview · new Room")).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("ends a hover preview of the floating matrix when the pointer leaves it, and on Escape", async () => {
    renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^minecraft/), { clientX: 40, clientY: 40 });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Access Matrix" }));
    const matrix = await screen.findByRole("dialog", { name: "Access for minecraft" });
    const newRoom = within(matrix).getByRole("button", { name: NEW_ROOM });
    await userEvent.hover(newRoom);
    expect(await within(matrix).findByText("Preview · new Room")).toBeTruthy();
    await userEvent.unhover(matrix);
    expect(within(matrix).queryByText("Preview · new Room")).toBeNull();

    await userEvent.hover(newRoom);
    expect(await within(matrix).findByText("Preview · new Room")).toBeTruthy();
    fireEvent.keyDown(newRoom, { key: "Escape" });
    expect(within(matrix).queryByText("Preview · new Room")).toBeNull();
  });

  it("blocks Hoist and New Room while paused, as the kernel refuses their calls", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    await source.call("pause.set", { paused: true });
    render(<App demo source={source} />);
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "minecraft" });
    for (const name of [/Hoist to Games/, NEW_ROOM, "New Room options"]) {
      const button = within(panel).getByRole("button", { name });
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect(within(panel).getAllByLabelText(/kitshn is paused\./).length).toBe(2);
  });

  it("hoists direct Wires from a single card or multi-card selection to their parent Room, after a preview", async () => {
    const { call } = renderApp();
    await room("Sites");
    const group = await selectTwo(/^docs/, /^config/);
    await userEvent.click(within(group).getByRole("button", { name: "Add a Wire to all" }));
    await userEvent.type(within(group).getByRole("searchbox", { name: "Find a Member" }), "sam");
    await userEvent.click(
      within(within(group).getByRole("group", { name: "Who" })).getByRole("button", { name: /^sam/ }),
    );
    await userEvent.click(within(group).getByRole("button", { name: "Add Wire" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "wire.set",
        expect.objectContaining({ targetId: "config", who: "sam" }),
      ),
    );

    // Multi-card GroupPanel shows Hoist Wires to parent; widening Wires start unchecked so user opts in explicitly.
    const hoistGroup = within(group).getByRole("group", { name: "Hoist Wires to Sites" });
    const samCheck = within(hoistGroup).getByRole("checkbox");
    expect((samCheck as HTMLInputElement).checked).toBe(false);
    await userEvent.click(samCheck);
    const plan = within(hoistGroup).getByRole("list", { name: "What changes" });
    expect(plan.textContent).toContain("Grants on Sites");
    expect(plan.textContent).toContain("and removes 2 card copies.");
    expect(plan.textContent).toContain("4 other cards in Sites also get");

    call.mockClear();
    await userEvent.click(within(hoistGroup).getByRole("button", { name: "Hoist Wire → Sites" }));
    await waitFor(() => expect(names(call)).toEqual(["wire.set", "wire.delete", "wire.delete"]));
    expect(call.mock.calls[0]?.[1]).toMatchObject({ targetKind: "room", targetId: "sites", who: "sam" });

    // One card: a direct Wire that Sites holds already goes up from the footer of its matrix, with a preview.
    click(map());
    fireEvent.keyDown(tile(/^docs/), { key: "Enter" });
    const panel = screen.getByRole("dialog", { name: "docs" });
    await userEvent.click(within(panel).getByRole("button", { name: "Add a Member at VIEW" }));
    await userEvent.click(
      within(within(panel).getByRole("group", { name: "Who" })).getByRole("button", { name: /^dana person/ }),
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Add Wire" }));
    const hoistAll = await within(panel).findByRole("button", { name: "↑ Hoist to Sites" });
    await userEvent.hover(hoistAll);
    expect(await within(panel).findByText("Preview · hoist")).toBeTruthy();
    // Sites holds `dana` already, so the hoist only removes the copy on the card and widens nothing.
    expect(within(panel).getByRole("status").textContent).toContain("Sites holds dana VIEW already");
    call.mockClear();
    await userEvent.click(hoistAll);
    expect(call).not.toHaveBeenCalled();
    await confirm(panel, "Confirm hoist");
    await waitFor(() => expect(names(call)).toEqual(["wire.delete"]));
  });

  it("shows a * badge on a Room when every card inside shares a direct Wire, and opens Access to hoist it", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    // No * initially on Machines.
    expect(
      within(machines).queryByRole("button", { name: "Open Access for Machines, hoist recommended" }),
    ).toBeNull();
    // Machines holds 2 cards (`studio` and `pi`); give both the same direct Wire for sam.
    const group = await selectTwo(/^studio/, /^pi/);
    await userEvent.click(within(group).getByRole("button", { name: "Add a Wire to all" }));
    await userEvent.type(within(group).getByRole("searchbox", { name: "Find a Member" }), "sam");
    await userEvent.click(
      within(within(group).getByRole("group", { name: "Who" })).getByRole("button", { name: /^sam/ }),
    );
    await userEvent.click(within(group).getByRole("button", { name: "Add Wire" }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("wire.set", expect.objectContaining({ targetId: "pi", who: "sam" }), {
        passkey: true,
      }),
    );
    click(map());

    const star = await within(await room("Machines")).findByRole("button", {
      name: "Open Access for Machines, hoist recommended",
    });
    expect(star.textContent).toBe("*");
    await userEvent.click(star);
    const matrix = await screen.findByRole("dialog", { name: "Access for Machines" });
    expect(matrix.textContent).toContain("* Recommended");
    call.mockClear();
    await userEvent.click(within(matrix).getByRole("button", { name: "Hoist to Room" }));
    await waitFor(() => expect(names(call)).toEqual(["wire.set", "wire.delete", "wire.delete"]));
    await waitFor(async () =>
      expect(
        within(await room("Machines")).queryByRole("button", {
          name: "Open Access for Machines, hoist recommended",
        }),
      ).toBeNull(),
    );
  });
});
