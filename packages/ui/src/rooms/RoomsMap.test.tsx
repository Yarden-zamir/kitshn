import type { CardId, RoomId } from "@kitshn/core/client";
import { Profiler } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { writeUiPrefs } from "../lib/prefs.ts";
import { demoRoomsSource, DEMO_SCREEN } from "./demo.ts";
import { CELL_H, CELL_W, GAP, ROOM_GRID } from "./grid.ts";
import type { RoomsSource } from "./source.ts";
import { BY_MAP } from "../map-views/view-fixture.ts";

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  // A test that opens a view (`#inbox`) must not open it for the next one.
  window.history.replaceState(null, "", "/");
});

function renderApp(source: RoomsSource = demoRoomsSource({ latencyMs: 0, live: false })) {
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { source, call };
}

/** The zoom of the map now, from the transform of its world layer. */
const scale = () => {
  const scaled = document.querySelector<HTMLElement>(".world")?.style.transform.split("scale(")[1];
  return scaled === undefined ? 1 : Number.parseFloat(scaled);
};
const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const tile = (name: RegExp) => screen.getByRole("button", { name });
/** Opens the card filter of the topbar, which starts as a search icon, and returns its field. */
async function openSearch() {
  await userEvent.click(screen.getByRole("button", { name: "Search cards" }));
  return screen.getByRole("searchbox", { name: "Search cards" });
}
/** A tile on the map, while a panel that names the same cards is open. */
const mapTile = (name: RegExp) =>
  within(screen.getByRole("application", { name: "Rooms map" })).getByRole("button", { name });

/** Presses `from`, moves past the drag slop over `over` (what `elementsFromPoint` answers), and keeps holding. */
function hold(from: HTMLElement, over: HTMLElement, keys: { readonly metaKey?: boolean } = {}) {
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [over] });
  fireEvent.pointerDown(from, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(window, { clientX: 400, clientY: 400, ...keys });
}
function release() {
  fireEvent.pointerUp(window, { clientX: 400, clientY: 400 });
  Reflect.deleteProperty(document, "elementsFromPoint");
}
function drag(from: HTMLElement, over: HTMLElement) {
  hold(from, over);
  release();
}
const tier = (matrix: HTMLElement, level: string) =>
  matrix.querySelector<HTMLElement>(`.tier-${level}`) ?? fail(`no ${level} tier`);
const fail = (message: string): never => {
  throw new Error(message);
};
const ghostPill = () => document.querySelector(".ghost .ghost-pill")?.textContent;
/** Unfolds the Move picker of the open card panel. */
async function openMove() {
  await userEvent.click(screen.getByRole("button", { name: "Move ▾" }));
  return screen.getByRole("group", { name: "Move to" });
}
/** The headline of the drag preview bar, one space between its parts: `minecraft · Games → Machines`. */
const impactHead = () => {
  const head = document.querySelector(".impact-bar .impact-head");
  return head ? [...head.children].map((part) => part.textContent).join(" ") : undefined;
};
/** Opens the Who panel from the topbar, the one Who entry point. */
async function openWho() {
  await userEvent.click(screen.getByRole("button", { name: "Who" }));
  return screen.getByRole("dialog", { name: /^Who/ });
}
/** The Member row of the Who panel. */
const memberRow = (who: HTMLElement, name: string) =>
  within(within(who).getByRole("listbox", { name: "Members" })).getByRole("option", {
    name: new RegExp(`^${name}`),
  });
/** Picks a Member in the Who panel and lights it on the map with `Focus on map`. */
async function focusOnMap(who: HTMLElement, name: string) {
  await userEvent.click(memberRow(who, name));
  await userEvent.click(
    within(within(who).getByRole("region", { name: "Member Inspector" })).getByRole("button", {
      name: "Focus on map",
    }),
  );
}
const pill = () => screen.queryByRole("button", { name: /: open in Who$/ });

describe("Rooms map", () => {
  it("shows Private flush with muted cards, and blooms the cards that a Wire reaches", async () => {
    renderApp();
    const privateRoom = await room("Private");
    expect(privateRoom.classList.contains("private")).toBe(true);
    expect(
      within(privateRoom)
        .getByRole("button", { name: /^notes\.html/ })
        .classList.contains("muted"),
    ).toBe(true);
    expect(
      within(privateRoom)
        .getByRole("button", { name: /^trip\.mp4/ })
        .classList.contains("lit"),
    ).toBe(true);
    expect(tile(/^riffle/).classList.contains("lit")).toBe(true);
  });

  it("moves a card from its panel through card.move, and Undo reverts it", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^notes\.html/), { key: "Enter" });
    const moveTo = await openMove();
    await userEvent.click(within(moveTo).getByRole("button", { name: /^Games/ }));
    expect(call).toHaveBeenCalledWith(
      "card.move",
      { cardId: "notes-page", toRoomId: "games" },
      { passkey: true },
    );
    const moved = await within(await room("Games")).findByRole("button", { name: /^notes\.html/ });
    expect(moved.classList.contains("lit")).toBe(true);
    // The message of the move has its own Undo, beside the one of the topbar.
    const said = (await screen.findByText("Moved notes.html to Games.")).closest<HTMLElement>(".toast")!;
    await userEvent.click(within(said).getByRole("button", { name: "Undo" }));
    expect(await within(await room("Private")).findByRole("button", { name: /^notes\.html/ })).toBeTruthy();
  });

  it("previews the access change and the gate of a drag to another Room in the bottom bar", async () => {
    renderApp();
    const machines = await room("Machines");
    hold(tile(/^minecraft/), machines);
    const bar = document.querySelector(".impact-bar") as HTMLElement;
    expect(bar.getAttribute("role")).toBe("status");
    // minecraft leaves Games, where family has use; sam's direct Wire moves with it.
    const chip = (text: string) => within(bar).getByText(text).closest(".chip") ?? fail(`no chip ${text}`);
    expect(chip("family").classList.contains("diff-lose")).toBe(true);
    expect(chip("t3 on studio").classList.contains("diff-gain")).toBe(true);
    expect(within(bar).queryByText("sam")).toBeNull();
    expect(within(bar).getByRole("button", { name: "1 other keeps it" })).toBeTruthy();
    // VIEW is empty before and after, so the bar leaves the tier out.
    expect(bar.querySelector(".tier-view")).toBeNull();
    // Control on minecraft comes only through an Ask, and Machines needs a passkey: the passkey owner Wire covers both.
    expect(bar.querySelector(".gate-tag.gate-passkey")?.textContent).toBe("🔑Passkey");
    expect(bar.querySelector(".impact-why")?.textContent).toBe("via you → control Wire on kitshn");
    release();
    expect(document.querySelector(".impact-bar")).toBeNull();
  });

  it("keeps a same-room drag to a minimal Reorder pill with no preview bar", async () => {
    renderApp();
    const games = await room("Games");
    hold(tile(/^minecraft/), games);
    expect(document.querySelector(".impact-bar")).toBeNull();
    expect(ghostPill()).toMatch(/^(Reorder in Games|Push aside)$/);
    release();
  });

  it("flips Sum the moment ⌘ goes down or up mid-drag, with no pointer move", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    hold(tile(/^minecraft/), machines);
    expect(impactHead()).toBe("minecraft · Games → Machines");
    expect(ghostPill()).toBeUndefined();

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(ghostPill()).toBe("⌘ Sum Wires of Games and Machines");
    expect(impactHead()).toBeUndefined();
    expect(machines.classList.contains("sum")).toBe(true);

    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(impactHead()).toBe("minecraft · Games → Machines");
    expect(machines.classList.contains("sum")).toBe(false);
    release();
    expect(call).toHaveBeenCalledWith(
      "card.move",
      { cardId: "minecraft", toRoomId: "machines" },
      { passkey: true, ...BY_MAP },
    );
    expect(call.mock.calls.map(([name]) => name)).not.toContain("organize.createRoomAndMove");
  });

  it("leaves the layout of the target Room alone on a ⌘ Sum drop", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const save = vi.spyOn(source, "saveTiles");
    const { call } = renderApp(source);
    const machines = await room("Machines");
    hold(tile(/^minecraft/), machines, { metaKey: true });
    expect(ghostPill()).toBe("⌘ Sum Wires of Games and Machines");
    release();
    await waitFor(() =>
      expect(call).toHaveBeenCalledExactlyOnceWith(
        "organize.createRoomAndMove",
        expect.objectContaining({
          name: "Games + Machines",
          cards: [{ cardId: "minecraft", fromRoomId: "games" }],
          wires: expect.arrayContaining([
            expect.objectContaining({ who: "family" }),
            expect.objectContaining({ who: "t3-studio" }),
          ]),
        }),
        { passkey: true, ...BY_MAP },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    const slots = save.mock.calls.map(([layout]) => Object.keys(layout.slots ?? {}));
    expect(slots.flat()).not.toContain("card:minecraft");
  });

  it("refuses a ⌘ Sum drop with a notice when the target Room disappears mid-drag", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    let notify: ((event: { readonly type: "graph.changed"; readonly changeId: string }) => void) | null =
      null;
    const origSubscribe = source.subscribe.bind(source);
    vi.spyOn(source, "subscribe").mockImplementation((onEvent, onLive) => {
      notify = onEvent as typeof notify;
      return origSubscribe(onEvent, onLive);
    });
    const created = await source.call("room.create", {
      name: "Ephemeral",
      parentRoomId: null,
    });
    if (!created.ok) throw new Error("failed to create Ephemeral room");
    const ephemeralId = created.data.roomId;

    const { call } = renderApp(source);
    const ephemeral = await room("Ephemeral");
    hold(tile(/^minecraft/), ephemeral, { metaKey: true });
    expect(ghostPill()).toBe("⌘ Sum Wires of Games and Ephemeral");

    // Target Room vanishes over WS while the drag is still held.
    await source.call("room.delete", { roomId: ephemeralId });
    act(() => notify?.({ type: "graph.changed", changeId: "ext-1" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Room Ephemeral" })).toBeNull());

    release();
    expect(await screen.findByText(/is gone, so nothing moved\./)).toBeTruthy();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("organize.createRoomAndMove");
  });

  it("drops nothing when the browser cancels the pointer mid-drag", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    for (const lifted of [
      tile(/^minecraft/),
      within(await room("Sites")).getByRole("button", { name: /^Folder Previews/ }),
    ]) {
      hold(lifted, machines);
      expect(document.querySelector(".ghost")).toBeTruthy();
      fireEvent.pointerCancel(window, { clientX: 400, clientY: 400 });
      Reflect.deleteProperty(document, "elementsFromPoint");
      expect(document.querySelector(".ghost")).toBeNull();
    }
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.move");
    expect(call.mock.calls.map(([name]) => name)).not.toContain("room.move");
  });

  it("puts a Room back where it was when Escape cancels its drag", async () => {
    const { source } = renderApp();
    const save = vi.spyOn(source, "saveTiles");
    const games = await room("Games");
    const at = () => ({ left: games.style.left, top: games.style.top });
    const before = at();
    const tab = within(games).getByRole("button", { name: /^Games \d+$/ });
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [] });
    fireEvent.pointerDown(tab, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 210, clientY: 160 });
    expect(at()).not.toEqual(before);
    fireEvent.keyDown(window, { key: "Escape" });
    Reflect.deleteProperty(document, "elementsFromPoint");
    expect(at()).toEqual(before);
    // Nothing of the half-done drag reaches the saved layout.
    await new Promise((resolve) => setTimeout(resolve, 600));
    for (const [layout] of save.mock.calls) expect(layout.rooms?.["games"]).toBeUndefined();
  });

  it("opens no menu for the contextmenu of a touch long-press, and keeps the right-click menu", async () => {
    renderApp();
    await room("Games");
    const card = tile(/^minecraft/);
    const menu = () => screen.queryByRole("menu", { name: "minecraft actions" });
    fireEvent.pointerDown(card, { button: 0, pointerType: "touch", clientX: 10, clientY: 10 });
    // Android fires `contextmenu` for the same press, before or after the hold lifts the card.
    fireEvent.contextMenu(card, { clientX: 10, clientY: 10 });
    expect(menu()).toBeNull();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    fireEvent.contextMenu(card, { clientX: 10, clientY: 10 });
    expect(menu()).toBeNull();
    // A release in place picks the card.
    fireEvent.pointerUp(window, { pointerType: "touch", clientX: 10, clientY: 10 });
    expect(screen.getByRole("toolbar", { name: "Selection" })).toBeTruthy();
    fireEvent.contextMenu(card, { clientX: 10, clientY: 10 });
    expect(menu()).toBeNull();
    // A mouse right-click still opens the menu of the card.
    const click = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(click, "pointerType", { value: "mouse" });
    act(() => {
      card.dispatchEvent(click);
    });
    expect(menu()).toBeTruthy();
  });

  it("offers no Rename for the Private room, in its menu or on a double-click", async () => {
    renderApp();
    const privateRoom = await room("Private");
    await userEvent.click(within(privateRoom).getByRole("button", { name: "Room Private actions" }));
    const menu = screen.getByRole("menu", { name: "Room Private actions" });
    expect(within(menu).queryByRole("menuitem", { name: "Rename" })).toBeNull();
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.doubleClick(within(privateRoom).getByRole("button", { name: /^Private \d+/ }));
    expect(within(privateRoom).queryByRole("textbox")).toBeNull();
  });

  it("opens the Access Matrix on the next tab click after a Room drag that ended off the tab", async () => {
    renderApp();
    const games = await room("Games");
    const tab = within(games).getByRole("button", { name: /^Games \d+$/ });
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [] });
    fireEvent.pointerDown(tab, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 90, clientY: 10 });
    // The release lands off the tab, so no click follows it.
    release();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    fireEvent.click(tab);
    expect(await screen.findByRole("dialog", { name: /^Access for/ })).toBeTruthy();
  });

  it("nests a Room in another Room as a Folder on ⌘+drag, and refuses a Room that holds Folders", async () => {
    const { call } = renderApp();
    const machines = await room("Machines");
    const roomTab = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name} \\d+$`) });

    hold(roomTab("Sites"), machines, { metaKey: true });
    expect(ghostPill()).toBe("Sites has folders, so it cannot nest.");
    expect(machines.classList.contains("over-combine")).toBe(false);
    release();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("room.move");

    hold(roomTab("Games"), machines);
    expect(document.querySelector(".ghost")).toBeNull();
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(ghostPill()).toBe("Nest as folder in Machines");
    expect(machines.classList.contains("over-combine")).toBe(true);
    release();
    // The first drag above placed the Room, and that goes out before the move.
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "room.move",
        { roomId: "games", toParentRoomId: "machines" },
        { passkey: true, ...BY_MAP },
      ),
    );
    expect(await within(await room("Machines")).findByRole("button", { name: /^Folder Games/ })).toBeTruthy();
  });

  it("refuses every change while paused, and says so", async () => {
    renderApp();
    await room("Games");
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Pause or lock down…" }));
    const dialog = await screen.findByRole("dialog", { name: "Pause kitshn" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Pause" }));
    expect(await screen.findByText("PAUSED")).toBeTruthy();
    fireEvent.keyDown(tile(/^notes\.html/), { key: "Enter" });
    const moveTo = await openMove();
    const gamesButton = within(moveTo).getByRole("button", { name: /^Games/ });
    expect(gamesButton.getAttribute("aria-disabled")).toBe("true");
    expect(within(moveTo).getAllByLabelText("Paused: kitshn is paused.").length).toBeGreaterThan(0);
    await userEvent.click(gamesButton);
    expect(await within(await room("Private")).findByRole("button", { name: /^notes\.html/ })).toBeTruthy();
  });

  it("pans and zooms via wheel and pointer drag without re-rendering the map tree", async () => {
    const onRender = vi.fn();
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    // Left on the map, so the Access Matrix beside it has room to move.
    await source.saveTiles({ rooms: { "home-lab": { x: -900, y: 20, cols: 4 } } }, DEMO_SCREEN as CardId);
    const check = vi.spyOn(source.stores, "checkMany");
    render(
      <Profiler id="app" onRender={onRender}>
        <App demo source={source} />
      </Profiler>,
    );
    await room("Games");
    // Let the debounced initial badges land before attributing renders to camera input.
    await waitFor(() => expect(check).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(check.mock.results.map((result) => result.value));
    });
    const mapEl = screen.getByRole("application", { name: "Rooms map" });
    Object.defineProperty(mapEl, "clientWidth", { configurable: true, value: 1200 });
    Object.defineProperty(mapEl, "clientHeight", { configurable: true, value: 800 });
    const worldEl = document.querySelector(".world") as HTMLElement;
    const zoomEl = document.querySelector(".zoom") as HTMLElement;

    // Open Access Matrix to confirm it tracks camera motion imperatively too.
    await userEvent.click(screen.getByRole("button", { name: "Home lab 4" }));
    const matrixEl = screen.getByRole("dialog", { name: "Access for Home lab" });
    const startTransform = worldEl.style.transform;
    const startZoom = zoomEl.textContent;
    const startMatrixLeft = matrixEl.style.left;

    onRender.mockClear();

    // Wheel pan right + pinch-zoom: zero React renders.
    for (let i = 0; i < 5; i += 1) {
      fireEvent.wheel(mapEl, { deltaX: -60, deltaY: -20 });
    }
    expect(worldEl.style.transform).not.toBe(startTransform);
    expect(mapEl.classList.contains("wheeling")).toBe(true);
    expect(matrixEl.style.left).not.toBe(startMatrixLeft);

    // Wheel inside an open Access Matrix scrolls the matrix instead of panning the map.
    const beforeMatrixWheel = worldEl.style.transform;
    fireEvent.wheel(matrixEl, { deltaY: 40 });
    expect(worldEl.style.transform).toBe(beforeMatrixWheel);

    // happy-dom's WheelEvent constructor drops modifier/pointer fields from MouseEventInit.
    const zoomWheel = new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true });
    Object.defineProperties(zoomWheel, {
      ctrlKey: { value: true },
      clientX: { value: 200 },
      clientY: { value: 150 },
    });
    fireEvent(mapEl, zoomWheel);
    expect(zoomEl.textContent).not.toBe(startZoom);
    expect(onRender).toHaveBeenCalledTimes(0);

    // Wait for wheel settle to clear `.wheeling`.
    await waitFor(() => expect(mapEl.classList.contains("wheeling")).toBe(false));
    expect(onRender).toHaveBeenCalledTimes(0);

    // Middle-button pan drag: zero renders on pointerDown, pointerMove, and pointerUp.
    onRender.mockClear();
    fireEvent.pointerDown(mapEl, { button: 1, clientX: 100, clientY: 100 });
    const beforePan = worldEl.style.transform;
    for (let i = 1; i <= 6; i += 1) {
      fireEvent.pointerMove(window, { clientX: 100 + i * 15, clientY: 100 + i * 10 });
    }
    expect(worldEl.style.transform).not.toBe(beforePan);
    expect(mapEl.classList.contains("pan-active")).toBe(true);

    fireEvent.pointerUp(window, { button: 1, clientX: 190, clientY: 160 });
    expect(mapEl.classList.contains("pan-active")).toBe(false);
    expect(onRender).toHaveBeenCalledTimes(0);

    // Switching Access Matrix from a Room to a Card in the same Room positions the newly mounted matrix.
    const expectedLeft = matrixEl.style.left;
    fireEvent.contextMenu(tile(/^riffle/), { clientX: 120, clientY: 120 });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Access Matrix" }));
    const cardMatrix = await screen.findByRole("dialog", { name: "Access for riffle" });
    expect(cardMatrix.style.left).toBe(expectedLeft);
  });
});

describe("Access Matrix", () => {
  it("keeps the room matrix open across Who, Inbox and card navigation", async () => {
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Home lab 4" }));
    await openWho();
    await userEvent.click(screen.getByRole("button", { name: /Inbox/ }));
    // The Inbox names riffle too, as a link to its panel.
    fireEvent.keyDown(mapTile(/^riffle/), { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "Access for Home lab" })).toBeTruthy();
  });

  it("groups Wires by CTRL / USE / VIEW with the rollup of direct Wires inside", async () => {
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Home lab 4" }));
    const matrix = screen.getByRole("dialog", { name: "Access for Home lab" });
    expect(within(matrix).getByTestId("rollup").textContent).toBe(
      "2 things inside have shares of their own.",
    );
    const use = within(matrix).getByText("USE").closest(".tier") as HTMLElement;
    expect(within(use).getByText("family")).toBeTruthy();
    expect(within(use).getByText("2 ops")).toBeTruthy();
    expect(within(use).getByText("asks you")).toBeTruthy();
  });

  it("shows the Wires of the top Room as inherited `via kitshn` chips, and no kitshn Room on the map", async () => {
    renderApp();
    await screen.findByRole("button", { name: "Home lab 4" });
    expect(screen.queryByRole("button", { name: /^kitshn/ })).toBeNull();
    // A Private card inherits them too, and an inherited chip is no button: it opens no editor.
    for (const [open, name] of [
      [/^riffle/, "riffle"],
      [/^notes\.html/, "notes.html"],
    ] as const) {
      fireEvent.keyDown(tile(open), { key: "Enter" });
      const control = tier(screen.getByRole("dialog", { name: `Access for ${name}` }), "control");
      const chip = within(control).getByText("ops bot").closest(".chip") as HTMLElement;
      expect(chip.classList.contains("inherited")).toBe(true);
      expect(chip.tagName).toBe("SPAN");
      expect(within(chip).getByText("every op")).toBeTruthy();
      expect(within(chip).getByText("via kitshn")).toBeTruthy();
    }
  });

  it("wires Everyone like any Member: green, inherited below, with a warning above VIEW, and revoked", async () => {
    const { call } = renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Home lab 4" }));
    const matrix = screen.getByRole("dialog", { name: "Access for Home lab" });
    // Everyone may hold any level; above VIEW the editor warns that it reaches anyone on the internet.
    await userEvent.click(within(matrix).getByRole("button", { name: "Add a Member at USE" }));
    await userEvent.type(within(matrix).getByRole("searchbox", { name: "Find a Member" }), "Everyone");
    await userEvent.click(
      within(within(matrix).getByRole("group", { name: "Who" })).getByRole("button", { name: "Everyone" }),
    );
    expect(within(matrix).getByText(/Anyone on the internet, signed in or not, gets USE/)).toBeTruthy();
    expect(within(matrix).getByRole("group", { name: "Expiry" })).toBeTruthy();
    await userEvent.click(within(matrix).getByRole("button", { name: "Add a Member at VIEW" }));
    await userEvent.type(within(matrix).getByRole("searchbox", { name: "Find a Member" }), "Everyone");
    await userEvent.click(
      within(within(matrix).getByRole("group", { name: "Who" })).getByRole("button", { name: "Everyone" }),
    );
    expect(within(matrix).queryByText(/Anyone on the internet/)).toBeNull();
    await userEvent.click(within(matrix).getByRole("button", { name: "Add Wire" }));
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ targetKind: "room", targetId: "home-lab", who: "everyone", level: "view" }),
    );
    const chip = await within(tier(matrix, "view")).findByRole("button", { name: /^Everyone/ });
    expect(chip.classList.contains("everyone")).toBe(true);

    // A card of the Room shows Everyone inherited, in green.
    fireEvent.keyDown(tile(/^riffle/), { key: "Enter" });
    const card = screen.getByRole("dialog", { name: "Access for riffle" });
    const inherited = within(tier(card, "view")).getByText("Everyone").closest(".chip") as HTMLElement;
    expect(inherited.classList.contains("inherited") && inherited.classList.contains("everyone")).toBe(true);
    expect(within(inherited).getByText("via Home lab")).toBeTruthy();

    // The public site of the demo: its Wire of everyone revokes like any Wire.
    fireEvent.keyDown(tile(/^trek-site/), { key: "Enter" });
    const site = screen.getByRole("dialog", { name: "Access for trek-site" });
    await userEvent.click(within(tier(site, "view")).getByRole("button", { name: /^Everyone/ }));
    await userEvent.click(within(site).getByRole("button", { name: "Revoke" }));
    expect(call).toHaveBeenCalledWith("wire.delete", { wireId: "w-trek-everyone" });
    await waitFor(() =>
      expect(within(tier(site, "view")).queryByRole("button", { name: /^Everyone/ })).toBeNull(),
    );
  });

  it("extends a timed Wire and makes a card public through Everyone", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.keyDown(tile(/^minecraft/), { key: "Enter" });
    const matrix = screen.getByRole("dialog", { name: "Access for minecraft" });
    await userEvent.click(within(matrix).getByRole("button", { name: /^sam/ }));
    await userEvent.click(within(matrix).getByRole("button", { name: "+1h" }));
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ wireId: "w-mc-sam", who: "sam" }),
    );
    await userEvent.click(within(matrix).getByRole("button", { name: "Add a Member at VIEW" }));
    await userEvent.type(within(matrix).getByRole("searchbox", { name: "Find a Member" }), "Everyone");
    await userEvent.click(
      within(within(matrix).getByRole("group", { name: "Who" })).getByRole("button", { name: "Everyone" }),
    );
    await userEvent.click(within(matrix).getByRole("button", { name: "Add Wire" }));
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ targetKind: "card", targetId: "minecraft", who: "everyone", level: "view" }),
    );
    const games = await room("Games");
    const mcPill = await within(games).findByLabelText("2 direct Wires, makes this card public");
    expect(mcPill.classList.contains("public")).toBe(true);
    expect(within(games).queryByText("PUBLIC")).toBeNull();
  });

  it("marks a Room that Everyone views with a green globe and a green Wire count", async () => {
    renderApp();
    const games = await room("Games");
    expect(within(games).queryByRole("img", { name: "Public" })).toBeNull();
    await userEvent.click(within(games).getByRole("button", { name: /^Games \d+$/ }));
    const matrix = screen.getByRole("dialog", { name: "Access for Games" });
    await userEvent.click(within(matrix).getByRole("button", { name: "Add a Member at VIEW" }));
    await userEvent.type(within(matrix).getByRole("searchbox", { name: "Find a Member" }), "Everyone");
    await userEvent.click(
      within(within(matrix).getByRole("group", { name: "Who" })).getByRole("button", { name: "Everyone" }),
    );
    await userEvent.click(within(matrix).getByRole("button", { name: "Add Wire" }));
    expect(await within(games).findByRole("img", { name: "Public" })).toBeTruthy();
    const count = within(games).getByRole("button", { name: /, public$/ });
    expect(count.classList.contains("public")).toBe(true);
  });

  it("explains on a zone card what its use Wires do", async () => {
    renderApp();
    await room("Private");
    fireEvent.keyDown(tile(/^example\.com/), { key: "Enter" });
    const matrix = screen.getByRole("dialog", { name: "Access for example.com" });
    expect(within(matrix).getByRole("note").textContent).toContain("claim new hostnames in this DNS zone");
  });
});

describe("Who panel on the map", () => {
  it("has one Who button: no floating drawer, and Who in the canvas menu opens the panel", async () => {
    renderApp();
    await room("Games");
    expect(screen.getAllByRole("button", { name: /^Who/ })).toHaveLength(1);
    expect(document.querySelector(".who-dock")).toBeNull();
    fireEvent.contextMenu(screen.getByRole("application", { name: "Rooms map" }), { clientX: 5, clientY: 5 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Who" }));
    expect(screen.getByRole("dialog", { name: /^Who/ })).toBeTruthy();
  });

  it("highlights where a Member reaches from Focus on map, with a pill that reopens the panel and clears", async () => {
    renderApp();
    await room("Games");
    const who = await openWho();
    await focusOnMap(who, "sam");
    expect((await room("Games")).classList.contains("lit")).toBe(true);
    expect((await room("Machines")).classList.contains("dim")).toBe(true);
    expect(mapTile(/^minecraft/).querySelector(".tier-mark")?.textContent).toBe("CTRL");
    expect(mapTile(/^studio/).classList.contains("dim")).toBe(true);
    expect(pill()?.getAttribute("aria-label")).toMatch(/^sam, \d+ rooms?: open in Who$/);

    // Clearing the highlight while the panel is in Lens mode exits Lens mode cleanly.
    expect(who.classList.contains("lens")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(pill()).toBeNull();
    expect(who.classList.contains("lens")).toBe(false);
    expect((await room("Machines")).classList.contains("dim")).toBe(false);

    await focusOnMap(who, "sam");
    await userEvent.click(within(who).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: /^Who/ })).toBeNull();
    await userEvent.click(pill()!);
    const reopened = screen.getByRole("dialog", { name: /^Who/ });
    expect(within(reopened).getByRole("heading", { name: "sam" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(pill()).toBeNull();
    expect((await room("Machines")).classList.contains("dim")).toBe(false);
  });

  it("highlights public Rooms and cards for Everyone", async () => {
    renderApp();
    await room("Games");
    await focusOnMap(await openWho(), "Everyone");
    expect(mapTile(/^trek-site/).classList.contains("dim")).toBe(false);
    expect(mapTile(/^riffle/).classList.contains("dim")).toBe(true);
    expect((await room("Sites")).classList.contains("lit")).toBe(true);
    expect((await room("Games")).classList.contains("dim")).toBe(true);
  });

  it("wires a Member dragged from the panel onto a Room, and a click only selects it", async () => {
    const { call } = renderApp();
    const games = await room("Games");
    const who = await openWho();
    await userEvent.click(memberRow(who, "dana"));
    expect(memberRow(who, "dana").getAttribute("aria-selected")).toBe("true");
    expect(call.mock.calls.map(([name]) => name)).not.toContain("wire.set");

    hold(memberRow(who, "dana"), games);
    expect(ghostPill()).toBe("dana: drop on a Room, card or tier");
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(true);
    release();
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ targetKind: "room", targetId: "games", who: "dana", level: "view" }),
    );
    expect(await screen.findByText("dana now has view on Games.")).toBeTruthy();
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(false);
  });

  it("never wires on a sloppy click inside the row, touch press, Escape, blur, lost button, or panel drop", async () => {
    const { call } = renderApp();
    const games = await room("Games");
    const who = await openWho();
    const row = memberRow(who, "dana");

    // Sloppy 12px press-move-release staying inside the row's own bounding box never fades or wires.
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 240, 44));
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [games] });
    fireEvent.pointerDown(row, { button: 0, pointerType: "mouse", clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerType: "mouse", buttons: 1, clientX: 32, clientY: 20 });
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(false);
    fireEvent.pointerUp(window, { pointerType: "mouse", clientX: 32, clientY: 20 });
    expect(call.mock.calls.map(([name]) => name)).not.toContain("wire.set");

    // Touch press on a Member row never starts drag-to-wire.
    fireEvent.pointerDown(row, { button: 0, pointerType: "touch", clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerType: "touch", clientX: 400, clientY: 400 });
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(false);
    fireEvent.pointerUp(window, { pointerType: "touch", clientX: 400, clientY: 400 });

    // Escape mid-drag cancels the drag without closing the Who panel or wiring.
    fireEvent.pointerDown(row, { button: 0, pointerType: "mouse", clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerType: "mouse", buttons: 1, clientX: 400, clientY: 400 });
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(false);
    expect(screen.getByRole("dialog", { name: /^Who/ })).toBeTruthy();
    fireEvent.pointerUp(window, { pointerType: "mouse", clientX: 400, clientY: 400 });

    // Window blur or a mouse move with buttons=0 cancels an active drag so the panel never stays stuck faded.
    fireEvent.pointerDown(row, { button: 0, pointerType: "mouse", clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerType: "mouse", buttons: 1, clientX: 400, clientY: 400 });
    // A website in a preview that takes the focus leaves the drag as it is, because the page still has it.
    fireEvent.blur(window);
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(true);
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.blur(window);
    focus.mockRestore();
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(false);

    fireEvent.pointerDown(row, { button: 0, pointerType: "mouse", clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerType: "mouse", buttons: 1, clientX: 400, clientY: 400 });
    fireEvent.pointerMove(window, { pointerType: "mouse", buttons: 0, clientX: 410, clientY: 410 });
    expect(document.querySelector(".map")?.classList.contains("who-drag")).toBe(false);

    // Dropping over an overlay panel wires nothing.
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [who, games] });
    fireEvent.pointerDown(row, { button: 0, pointerType: "mouse", clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { pointerType: "mouse", buttons: 1, clientX: 400, clientY: 400 });
    release();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("wire.set");
  });

  it("drags Everyone onto a tier like any Member, and never onto the Private room", async () => {
    const { call } = renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^minecraft/), { clientX: 40, clientY: 40 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Access Matrix" }));
    const matrix = screen.getByRole("dialog", { name: "Access for minecraft" });
    const everyone = memberRow(await openWho(), "Everyone");
    drag(everyone, await room("Private"));
    expect(await screen.findByText("The Private room holds no Wires. Drop on a card instead.")).toBeTruthy();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("wire.set");
    hold(everyone, tier(matrix, "view"));
    expect(tier(matrix, "view").classList.contains("over")).toBe(true);
    release();
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ targetKind: "card", targetId: "minecraft", who: "everyone", level: "view" }),
    );
    expect(await within(tier(matrix, "view")).findByRole("button", { name: /^Everyone/ })).toBeTruthy();
  });

  it("opens the search from its icon, keeps it open while it filters, and folds it back on Escape or when left empty", async () => {
    renderApp();
    await room("Games");
    expect(screen.queryByRole("searchbox")).toBeNull();
    let field = await openSearch();
    expect(document.activeElement).toBe(field);
    await userEvent.type(field, "example.com");
    // A filter in force stays on screen when the focus leaves it.
    await userEvent.click(document.body);
    expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "Search cards" }).value).toBe(
      "example.com",
    );
    expect(tile(/^secrets/).classList.contains("dim")).toBe(true);
    // Escape clears the filter, folds the field and hands the focus back to the icon.
    field = screen.getByRole("searchbox", { name: "Search cards" });
    expect(screen.queryByText(/^Nothing matches/)).toBeNull();
    await userEvent.type(field, "zzz");
    expect((await screen.findByText(/^Nothing matches/)).textContent).toMatch(/zzz”\.$/);
    act(() => field.focus());
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Search cards" }));
    expect(tile(/^secrets/).classList.contains("dim")).toBe(false);
    // An empty field that loses the focus folds back too.
    await openSearch();
    // Tab moves to Commands, still inside the search, so it stays open.
    await userEvent.tab();
    expect(screen.queryByRole("searchbox")).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Commands" }));
    act(() => screen.getByRole("button", { name: "New" }).focus());
    expect(screen.queryByRole("searchbox")).toBeNull();
    // Its close button clears it the same way.
    await userEvent.type(await openSearch(), "trek");
    await userEvent.click(screen.getByRole("button", { name: "Close search" }));
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("keeps the search icon in place while the search is open, and closes the search from it", async () => {
    renderApp();
    await room("Games");
    const toggle = screen.getByRole("button", { name: "Search cards" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const field = await openSearch();
    // The same button stays mounted, so the controls after it do not move.
    expect(screen.getByRole("button", { name: "Search cards" })).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(field.id);
    await userEvent.type(field, "trek");
    // A press on it while open clears the filter and folds the field, and the focus stays on it.
    await userEvent.click(toggle);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    // Pressed again on an empty open field, it closes it the same way.
    await openSearch();
    await userEvent.click(toggle);
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("highlights search matches the same way", async () => {
    renderApp();
    await room("Games");
    await userEvent.type(await openSearch(), "example.com");
    expect(tile(/^riffle/).classList.contains("dim")).toBe(false);
    expect(tile(/^secrets/).classList.contains("dim")).toBe(true);
  });
});

describe("quick rename on the map", () => {
  const rename = async (element: HTMLElement) => {
    const original = element.textContent;
    await userEvent.dblClick(element);
    const dialog = screen.getByRole("dialog", { name: `Rename ${original}` });
    expect(screen.getAllByRole("dialog")).toEqual([dialog]);
    const input = within(dialog).getByLabelText<HTMLInputElement>("Name");
    expect(input.value).toBe(original);
    return input;
  };

  it("renames a card once, with just the trimmed name, without opening its panel", async () => {
    const { call } = renderApp();
    const input = await rename(within(await room("Sites")).getByText("docs"));
    expect(input.maxLength).toBe(120);
    fireEvent.change(input, { target: { value: "  Guide  " } });
    await userEvent.keyboard("{Enter}");
    expect(call).toHaveBeenCalledExactlyOnceWith("card.set_data", { cardId: "docs", name: "Guide" }, BY_MAP);
    expect(await within(await room("Sites")).findByText("Guide")).toBeTruthy();
  });

  it("keeps a Folder closed for its title and its preview names, and open for its header and cards", async () => {
    localStorage.setItem(
      "kitshn-layout-demo",
      JSON.stringify({
        version: 1,
        slots: {
          "room:media": { col: 0, row: 0, w: 2, h: 2 },
          "card:photos": { col: 0, row: 0, w: 2, h: 2 },
        },
      }),
    );
    const { call } = renderApp();
    await room("Home lab");
    const folder = tile(/^Folder Media/);
    const cancel = async () => userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect((await rename(within(folder).getByText("Media"))).maxLength).toBe(80);
    await cancel();
    const input = await rename(within(folder).getByText("jellyfin"));
    fireEvent.change(input, { target: { value: "Cinema" } });
    await userEvent.keyboard("{Enter}");
    expect(call).toHaveBeenCalledExactlyOnceWith(
      "card.set_data",
      { cardId: "jellyfin", name: "Cinema" },
      BY_MAP,
    );
    expect(await within(folder).findByText("Cinema")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Folder Media" })).toBeNull();

    fireEvent.keyDown(folder, { key: "Enter" });
    const win = screen.getByRole("region", { name: "Folder Media" });
    await rename(within(win).getByText("photos"));
    await cancel();
    await rename(within(win).getByText("Home lab"));
    await cancel();
    const title = await rename(within(win).getByText("Media"));
    fireEvent.change(title, { target: { value: "Movies" } });
    await userEvent.keyboard("{Enter}");
    expect(call).toHaveBeenLastCalledWith("room.rename", { roomId: "media", name: "Movies" }, BY_MAP);
    expect(await screen.findByRole("region", { name: "Folder Movies" })).toBeTruthy();
  });

  it("waits for the second click on the Room name and leaves the Access Matrix closed", async () => {
    const { call } = renderApp();
    const sites = await room("Sites");
    const name = within(sites).getByText("Sites");
    await userEvent.dblClick(name);
    const input = screen.getByRole("textbox", { name: "Rename Sites" });
    fireEvent.change(input, { target: { value: "New title" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(call).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps a context click and a selection click on a name out of rename", async () => {
    const { call } = renderApp();
    const name = within(await room("Sites")).getByText("config");
    fireEvent.contextMenu(name);
    expect(screen.getByRole("menu", { name: "config actions" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    const user = userEvent.setup();
    await user.keyboard("{Shift>}");
    await user.click(name);
    await user.keyboard("{/Shift}");
    expect(tile(/^config,/).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("opens a name on one mouse click, cancels the wait for a drag and opens a touch tap at once", async () => {
    renderApp();
    const sites = await room("Sites");
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      const name = within(sites).getByText("config");
      await userEvent.click(name);
      expect(screen.queryByRole("dialog")).toBeNull();
      drag(name, sites);
      await act(() => vi.advanceTimersByTimeAsync(600));
      expect(screen.queryByRole("dialog")).toBeNull();

      await userEvent.click(name);
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(600));
      expect(screen.getByRole("dialog", { name: "config" })).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.pointerDown(name, { button: 0, pointerType: "touch" });
      fireEvent.pointerUp(name, { button: 0, pointerType: "touch" });
      expect(screen.getByRole("dialog", { name: "config" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["Pause", "view only"])(
    "respects the kernel gate for both cards and Rooms with %s",
    async (access) => {
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      const snapshot = await source.load();
      const dana = snapshot.graph.members.find((member) => member.id === "dana")!;
      vi.spyOn(source, "load").mockResolvedValue(
        access === "Pause" ? { ...snapshot, pauseMode: "pause" } : { ...snapshot, viewer: dana.id },
      );
      const { call } = renderApp(source);
      const sites = await room("Sites");
      await userEvent.dblClick(within(sites).getByText("config"));
      expect(screen.queryByRole("dialog")).toBeNull();
      await userEvent.dblClick(within(sites).getByText("Sites"));
      expect(within(sites).queryByRole("textbox")).toBeNull();
      expect(call).not.toHaveBeenCalled();
    },
  );
});

describe("live Asks", () => {
  it("announces a new Ask in the bottom-right toast and opens the Inbox from it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<App demo source={demoRoomsSource({ latencyMs: 0 })} />);
      await room("Games");
      await act(() => vi.advanceTimersByTimeAsync(3000));
      const toast = await screen.findByText(/claude-laptop wants to deploy riffle/);
      await userEvent.click(
        within(toast.closest(".toast") as HTMLElement).getByRole("button", { name: "Review" }),
      );
      expect(await screen.findByRole("dialog", { name: "Inbox" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Folders", () => {
  const folderTile = (container: HTMLElement) =>
    within(container).getByRole("button", { name: /^Folder Previews/ });

  it("reorders a Folder inside its own Room with a ghost and a slot preview, and saves the slot", async () => {
    const { call } = renderApp();
    const sites = await room("Sites");
    const before = { left: folderTile(sites).style.left, top: folderTile(sites).style.top };

    hold(folderTile(sites), sites);
    expect(ghostPill()).toBe("Reorder in Sites");
    expect(sites.querySelector(".slot-ghost")).toBeTruthy();
    expect(folderTile(sites).classList.contains("lifted")).toBe(true);
    release();

    const moved = folderTile(sites);
    expect({ left: moved.style.left, top: moved.style.top }).not.toEqual(before);
    expect(moved.classList.contains("landed")).toBe(true);
    expect(document.querySelector(".ghost")).toBeNull();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("room.move");
  });

  it("resizes a Folder tile from its corner knob with a live preview, and saves the new slot", async () => {
    const { source } = renderApp();
    const save = vi.spyOn(source, "saveTiles");
    const sites = await room("Sites");
    const knob = folderTile(sites).querySelector(".knob") ?? fail("no knob");
    const step = (CELL_W + GAP) * scale();

    fireEvent.pointerDown(knob, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 10, clientY: 10 + (CELL_H + GAP) * scale() });
    // A Folder takes a 1-wide tall footprint, which a card never does.
    expect(folderTile(sites).classList.contains("s1x2")).toBe(true);
    fireEvent.pointerMove(window, { clientX: 10 + step, clientY: 10 + (CELL_H + GAP) * scale() });
    expect(folderTile(sites).classList.contains("s2x2")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 10 + step, clientY: 10 + (CELL_H + GAP) * scale() });

    expect(folderTile(sites).classList.contains("s2x2")).toBe(true);
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          slots: expect.objectContaining({ "room:previews": expect.objectContaining({ w: 2, h: 2 }) }),
        }),
        DEMO_SCREEN,
        BY_MAP.view,
      ),
    );
  });

  it("shows the cards of a larger Folder tile in slots: a click opens a card, a drag carries it out", async () => {
    const { call } = renderApp();
    const sites = await room("Sites");
    const slots = () => [...folderTile(sites).querySelectorAll<HTMLElement>(".folder-slot")];
    expect(slots()).toHaveLength(0);

    fireEvent.contextMenu(folderTile(sites), { clientX: 20, clientY: 20 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Tile size…" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "2×2" }));
    expect(slots().map((slot) => slot.dataset.folderCard)).toEqual(["pr-412", "pr-415"]);

    fireEvent.pointerDown(slots()[0]!, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    expect(await screen.findByRole("button", { name: "Move ▾" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Folder Previews" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));

    drag(slots()[1]!, await room("Games"));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.move", { cardId: "pr-415", toRoomId: "games" }, BY_MAP),
    );
  });

  it("moves a Folder into another top-level Room through room.move, with a ghost on the way", async () => {
    const { call } = renderApp();
    const sites = await room("Sites");
    const games = await room("Games");

    hold(folderTile(sites), games);
    expect(impactHead()).toBe("Previews · Sites → Games");
    expect(games.classList.contains("over")).toBe(true);
    expect(games.querySelector(".slot-ghost")).toBeTruthy();
    release();

    expect(call).toHaveBeenCalledWith("room.move", { roomId: "previews", toParentRoomId: "games" }, BY_MAP);
    expect(await within(await room("Games")).findByRole("button", { name: /^Folder Previews/ })).toBeTruthy();
    expect(within(sites).queryByRole("button", { name: /^Folder Previews/ })).toBeNull();
  });

  it("saves no slot for a Folder whose room.move the Worker refuses, and leaves it in its Room", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const save = vi.spyOn(source, "saveTiles");
    const send = source.call;
    const { call } = renderApp(source);
    call.mockImplementation(async (name, input, options) =>
      name === "room.move"
        ? ({ ok: false, error: { code: "refused", message: "No." } } as never)
        : send(name, input, options),
    );
    const sites = await room("Sites");
    hold(folderTile(sites), await room("Games"));
    release();
    await waitFor(() => expect(call).toHaveBeenCalledWith("room.move", expect.anything(), BY_MAP));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(folderTile(await room("Sites"))).toBeTruthy();
    for (const [layout] of save.mock.calls)
      expect(Object.keys(layout.slots ?? {})).not.toContain("room:previews");
  });

  it("closes the Folder window on a click outside it, and keeps it on a click inside", async () => {
    renderApp();
    const sites = await room("Sites");
    await userEvent.click(folderTile(sites));
    const folderWindow = await screen.findByRole("region", { name: "Folder Previews" });
    await userEvent.click(folderWindow);
    expect(screen.getByRole("region", { name: "Folder Previews" })).toBeTruthy();

    await userEvent.click(await room("Games"));
    expect(screen.queryByRole("region", { name: "Folder Previews" })).toBeNull();
  });

  it("never drops a Folder into its own open window", async () => {
    const { call } = renderApp();
    const sites = await room("Sites");
    fireEvent.pointerDown(folderTile(sites), { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    const folderWindow = await screen.findByRole("region", { name: "Folder Previews" });

    drag(folderTile(sites), folderWindow);

    expect(call.mock.calls.map(([name]) => name)).not.toContain("room.move");
  });

  it("deletes a Folder once its last card is dragged out, and closes its window", async () => {
    const { call } = renderApp();
    const sites = await room("Sites");
    const folder = within(sites).getByRole("button", { name: /^Folder Previews/ });
    // A press with no move opens the Folder window.
    fireEvent.pointerDown(folder, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    const folderWindow = await screen.findByRole("region", { name: "Folder Previews" });
    // The first card leaves through its panel; the Folder keeps the other one.
    fireEvent.keyDown(within(folderWindow).getByRole("button", { name: /^pr-412/ }), { key: "Enter" });
    // You control Home lab with no Ask: a move into Games would wait for dana (demo Asks stay pending).
    await userEvent.click(within(await openMove()).getAllByRole("button", { name: /^Home lab/ })[0]!);
    await within(await room("Home lab")).findByRole("button", { name: /^pr-412/ });
    expect(call.mock.calls.map(([name]) => name)).not.toContain("room.delete");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));

    drag(within(folderWindow).getByRole("button", { name: /^pr-415/ }), await room("Home lab"));

    await waitFor(() => expect(call).toHaveBeenCalledWith("room.delete", { roomId: "previews" }, BY_MAP));
    expect(call.mock.calls.slice(-2)).toEqual([
      ["card.move", { cardId: "pr-415", toRoomId: "home-lab" }, BY_MAP],
      ["room.delete", { roomId: "previews" }, BY_MAP],
    ]);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Folder Previews" })).toBeNull());
    expect(within(sites).queryByRole("button", { name: /^Folder Previews/ })).toBeNull();
    expect(await screen.findByText(/Folder Previews was empty, so it is gone/)).toBeTruthy();
  });

  it("opens the Folder actions menu on a 2-column Folder window and turns it into a Room", async () => {
    localStorage.setItem(
      "kitshn-layout-demo",
      JSON.stringify({ version: 1, windows: { previews: { x: 40, y: 40, cols: 2, rows: 2 } } }),
    );
    const { call } = renderApp();
    const sites = await room("Sites");
    await userEvent.click(folderTile(sites));
    const win = await screen.findByRole("region", { name: "Folder Previews" });
    expect(within(win).queryByRole("button", { name: "Turn into room" })).toBeNull();
    await userEvent.click(within(win).getByRole("button", { name: "Folder Previews actions" }));
    const menu = screen.getByRole("menu", { name: "Folder Previews actions" });
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Turn into Room" }));
    expect(call).toHaveBeenCalledWith(
      "room.turn_into_room",
      { roomId: "previews" },
      { passkey: true, ...BY_MAP },
    );
  });

  it("reaches Access through the actions menu on a 1-column Folder window", async () => {
    localStorage.setItem(
      "kitshn-layout-demo",
      JSON.stringify({ version: 1, windows: { previews: { x: 40, y: 40, cols: 1, rows: 2 } } }),
    );
    renderApp();
    const sites = await room("Sites");
    await userEvent.click(folderTile(sites));
    const win = await screen.findByRole("region", { name: "Folder Previews" });
    expect(within(win).queryByRole("button", { name: "Access" })).toBeNull();
    await userEvent.click(within(win).getByRole("button", { name: "Folder Previews actions" }));
    const menu = screen.getByRole("menu", { name: "Folder Previews actions" });
    await userEvent.click(within(menu).getByRole("menuitem", { name: /^(Share|Access Matrix)$/ }));
    expect(await screen.findByRole("dialog", { name: "Access for Previews" })).toBeTruthy();
  });
});

describe("canvas lenses", () => {
  const eye = () => screen.getByRole("button", { name: /^Lens: / });
  const currentLens = () => eye().getAttribute("aria-label")?.slice("Lens: ".length);
  const openLenses = async () => {
    await userEvent.click(eye());
    return screen.getByRole("dialog", { name: "Lenses" });
  };

  it("switches lenses by key, keeps the Who pick in step with Access, and steps back with Escape", async () => {
    renderApp();
    await room("Games");
    await userEvent.keyboard("2");
    expect(currentLens()).toBe("Links");
    expect(document.querySelector(".lens-edges")).not.toBeNull();
    // A Who panel pick from Links shows Access on that Member, with the pill; clearing it goes back to Links.
    const who = await openWho();
    await focusOnMap(who, "sam");
    expect(currentLens()).toBe("Access");
    expect(mapTile(/^minecraft/).querySelector(".tier-mark")?.textContent).toBe("CTRL");
    expect(pill()?.getAttribute("aria-label")).toMatch(/^sam, /);
    await userEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(pill()).toBeNull();
    expect(who.classList.contains("lens")).toBe(false);
    expect(currentLens()).toBe("Links");
    // Escape on the map clears a pick the same way, then steps back from Links to Clean.
    await focusOnMap(who, "sam");
    await userEvent.click(within(who).getByRole("button", { name: "Close" }));
    await userEvent.keyboard("{Escape}");
    expect(pill()).toBeNull();
    expect(currentLens()).toBe("Links");
    await userEvent.keyboard("{Escape}");
    expect(currentLens()).toBe("Clean");
    expect(sessionStorage.getItem("kitshn.ui.lens.v1")).toBe(JSON.stringify({ id: "clean" }));
  });

  it("shows the pill for a Member picked in the Access lens, and its clear goes back to the Access overview", async () => {
    renderApp();
    await room("Games");
    await userEvent.keyboard("3");
    const lenses = await openLenses();
    await userEvent.click(within(lenses).getByRole("button", { name: /^Who/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "sam" }));
    // A pick in the menu of the popover keeps the popover open.
    expect(screen.getByRole("dialog", { name: "Lenses" })).toBe(lenses);
    expect(pill()?.getAttribute("aria-label")).toMatch(/^sam, /);
    expect(mapTile(/^minecraft/).querySelector(".tier-mark")?.textContent).toBe("CTRL");
    await userEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(pill()).toBeNull();
    expect(currentLens()).toBe("Access");
    // The press on the pill closed the popover, though the pill keeps its presses from the map.
    expect(screen.queryByRole("dialog", { name: "Lenses" })).toBeNull();
    expect(within(await openLenses()).getByRole("button", { name: /^Who/ }).textContent).toContain(
      "Overview",
    );
  });

  it("starts no marquee and no fit from a press or double-click on the lens popover", async () => {
    renderApp();
    await room("Games");
    const mapEl = screen.getByRole("application", { name: "Rooms map" });
    const worldEl = document.querySelector(".world") as HTMLElement;
    fireEvent.wheel(mapEl, { deltaX: -60, deltaY: -20 });
    const before = worldEl.style.transform;
    const dock = await openLenses();
    fireEvent.doubleClick(dock);
    expect(worldEl.style.transform).toBe(before);
    fireEvent.pointerDown(dock, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 300 });
    expect(document.querySelector(".marquee")).toBeNull();
    fireEvent.pointerUp(window, { clientX: 300, clientY: 300 });
  });

  it("reuses one batch across live badges and unrelated graph reloads, then rechecks changed bindings", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const check = vi.spyOn(source.stores, "checkMany");
    const subscribe = vi.spyOn(source, "subscribe");
    renderApp(source);
    await room("Games");
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    const signal = check.mock.calls[0]![1]!;
    const notify = subscribe.mock.calls.at(-1)![0];
    check.mockClear();
    act(() => {
      notify({ type: "place.status", placeId: "home", status: null });
      notify({ type: "card.health", cardId: "notes", health: null });
      notify({ type: "card.issue", cardId: "notes", issues: [] });
    });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    expect(signal.aborted).toBe(false);
    expect(check).not.toHaveBeenCalled();
    await source.call("room.create", { name: "New room", parentRoomId: null });
    act(() => notify({ type: "graph.changed", changeId: null }));
    await room("New room");
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
    expect(signal.aborted).toBe(false);
    expect(check).not.toHaveBeenCalled();
    await act(() => source.stores.setBindings("notes" as CardId, { stores: ["flags"] }));
    await waitFor(() => expect(signal.aborted).toBe(true));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
  });

  /** How many env keys the tile of a card says that its next deploy waits for. */
  const envOf = (id: string) => {
    const words = document.querySelector(`.world [data-card="${id}"]`)?.getAttribute("aria-label") ?? "";
    return Number(/(\d+) env keys? stops? the next deploy/.exec(words)?.[1] ?? 0);
  };

  it("defers the latest batch until the tab becomes visible and refreshes the env after value and secret edits", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const check = vi.spyOn(source.stores, "checkMany");
    renderApp(source);
    await room("Web apps");
    const api = "notes-api-values" as CardId;
    const vault = "notes-secrets" as CardId;
    await act(() => source.stores.set(api, "CACHE_TTL", "12", false, false));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 250)));
    expect(check).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(envOf("notes")).toBeGreaterThan(0));
    expect(check).toHaveBeenCalledTimes(1);
    const count = envOf("notes");
    expect(envOf("notes-api")).toBe(0);
    await act(() => source.stores.set(vault, "MAIL_PASS", "long-enough", false, true));
    await waitFor(() => expect(envOf("notes")).toBe(count - 1));
    await act(() => source.stores.delete(vault, "MAIL_PASS", false, true));
    await waitFor(() => expect(envOf("notes")).toBe(count));
    await act(() => source.stores.set(api, "CACHE_TTL", "86400", false, false));
    await waitFor(() => expect(envOf("notes-api")).toBe(1));
    expect(check).toHaveBeenCalledTimes(4);
  });

  it("tags the env on a Folder, and leaves a card to its one sign", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const { load } = source;
    // Previews is a Folder of Sites.
    vi.spyOn(source, "load").mockImplementation(async () => {
      const snapshot = await load();
      const cards = snapshot.graph.cards.map((card) =>
        card.id === "notes-api" ? { ...card, roomId: "previews" as RoomId } : card,
      );
      return { ...snapshot, graph: { ...snapshot.graph, cards } };
    });
    renderApp(source);
    expect(await screen.findByLabelText("notes-api: 1 env key blocks the next deploy")).toBeTruthy();
    expect(envOf("notes")).toBeGreaterThan(0);
    expect(screen.queryByLabelText(/^notes: \d+ env/)).toBeNull();
    await userEvent.keyboard("{Shift>}E{/Shift}");
    expect(screen.queryByLabelText(/env keys? blocks? the next deploy/)).toBeNull();
  });

  it("keeps the previous words until the refresh settles", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const check = vi.spyOn(source.stores, "checkMany");
    renderApp(source);
    await waitFor(() => expect(envOf("notes-api")).toBe(1));
    const held = Promise.withResolvers<Awaited<ReturnType<typeof source.stores.checkMany>>>();
    check.mockReturnValueOnce(held.promise);
    // The other card loses passive access in the same snapshot, and its words must go immediately.
    expect(envOf("notes")).toBeGreaterThan(0);
    const load = source.load;
    vi.spyOn(source, "load").mockImplementation(async () => ({
      ...(await load()),
      recipeCards: ["notes-api" as CardId],
    }));
    await act(() => source.stores.set("notes-api-values" as CardId, "CACHE_TTL", "12", false, false));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    expect(envOf("notes-api")).toBe(1);
    expect(envOf("notes")).toBe(0);
    await act(async () => {
      held.resolve([]);
      await held.promise;
    });
    expect(envOf("notes-api")).toBe(0);
  });

  it("checks all apps in one batch and reuses the result across lens changes", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const check = vi.spyOn(source.stores, "checkMany");
    renderApp(source);
    await room("Games");
    await waitFor(() => expect(check).toHaveBeenCalled());
    await act(async () => {
      await Promise.allSettled(check.mock.results.map((result) => result.value));
    });
    const calls = check.mock.calls.length;
    expect(calls).toBe(1);
    expect(check.mock.calls[0]![0]).toEqual(["notes", "notes-api"]);
    // Health needs them too, so neither a lens nor Env alerts asks again.
    await userEvent.keyboard("{Shift>}E{/Shift}");
    await userEvent.keyboard("2");
    await userEvent.keyboard("1");
    await userEvent.keyboard("2");
    expect(check).toHaveBeenCalledTimes(calls);
  });

  it("marks the card whose name somebody presses in Activity", async () => {
    renderApp();
    await room("Games");
    fireEvent.contextMenu(tile(/^minecraft/));
    await userEvent.click(screen.getByRole("menuitem", { name: "View history" }));
    const [name] = await screen.findAllByRole("button", { name: /^minecraft/ });
    const marked = () =>
      document.querySelector('.tile[data-card="minecraft"]')?.classList.contains("selected");
    expect(marked()).not.toBe(true);
    await userEvent.click(name!);
    await waitFor(() => expect(marked()).toBe(true));
    expect(document.querySelectorAll(".tile.selected")).toHaveLength(1);
  });

  it("counts the pill's rooms from the Member's reach while a search takes over the highlight", async () => {
    renderApp();
    await room("Games");
    await userEvent.keyboard("3");
    await userEvent.click(within(await openLenses()).getByRole("button", { name: /^Who/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: "sam" }));
    const before = pill()?.getAttribute("aria-label");
    expect(before).toMatch(/^sam, \d+ rooms?: open in Who$/);
    await userEvent.type(await openSearch(), "trek");
    expect(pill()?.getAttribute("aria-label")).toBe(before);
    expect(mapTile(/^minecraft/).querySelector(".lens-pips")).toBeNull();
  });

  it("picks a lens from the Eye popover, takes the lens keys inside it, and closes it on Escape before the lens steps back", async () => {
    renderApp();
    await room("Games");
    const lenses = await openLenses();
    expect(eye().getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(within(lenses).getByRole("button", { name: /^Links lens/ }));
    expect(currentLens()).toBe("Links");
    expect(within(lenses).getByRole("region", { name: "Show" })).toBeTruthy();
    await userEvent.keyboard("4");
    expect(currentLens()).toBe("Placement");
    expect(within(lenses).getByRole("switch", { name: "Problems only" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Lenses" })).toBeNull();
    expect(currentLens()).toBe("Placement");
    expect(document.activeElement).toBe(eye());
    // The `×` beside the Eye goes back to Clean in one click.
    await userEvent.click(screen.getByRole("button", { name: "Back to Clean lens" }));
    expect(currentLens()).toBe("Clean");
    expect(screen.queryByRole("button", { name: "Back to Clean lens" })).toBeNull();
  });

  it("takes the overlay keys and the lens keys from a focused switch, and closes when the focus leaves or ⌘K opens", async () => {
    renderApp();
    await room("Games");
    let lenses = await openLenses();
    await userEvent.keyboard("4");
    const problems = within(lenses).getByRole("switch", { name: "Problems only" });
    act(() => problems.focus());
    // A switch takes no typed text, so the lens keys still work; the pressed lens takes the focus of the gone switch.
    await userEvent.keyboard("2");
    expect(currentLens()).toBe("Links");
    expect(lenses.contains(document.activeElement)).toBe(true);
    const env = () => within(lenses).getByRole<HTMLInputElement>("switch", { name: /^Env alerts/ });
    const envOn = env().checked;
    await userEvent.keyboard("{Shift>}E{/Shift}");
    expect(env().checked).toBe(!envOn);
    // Focus that leaves the popover closes it, so its Escape can never reach the map behind it.
    act(() => screen.getByRole("button", { name: "Search cards" }).focus());
    expect(screen.queryByRole("dialog", { name: "Lenses" })).toBeNull();
    lenses = await openLenses();
    await userEvent.keyboard("{Meta>}k{/Meta}");
    expect(screen.queryByRole("dialog", { name: "Lenses" })).toBeNull();
    expect(currentLens()).toBe("Links");
  });

  it("ignores lens keys typed into a field", async () => {
    renderApp();
    await room("Games");
    await userEvent.type(await openSearch(), "3");
    expect(currentLens()).toBe("Clean");
  });
});

describe("room snap to grid", () => {
  const pos = (el: HTMLElement) => ({
    x: Number.parseFloat(el.style.left),
    y: Number.parseFloat(el.style.top),
  });
  const roomTab = (el: HTMLElement) => el.querySelector<HTMLElement>(".room-tab") ?? fail("no room tab");
  const dragBy = (handle: HTMLElement, dx: number, dy: number, releaseAfter = true) => {
    const s = scale();
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 100 + dx * s, clientY: 100 + dy * s });
    if (releaseAfter) fireEvent.pointerUp(window, { clientX: 100 + dx * s, clientY: 100 + dy * s });
  };

  it("moves Rooms freely when Snap rooms to grid is off, keeping drag-active on the map", async () => {
    renderApp();
    const games = await room("Games");
    const map = screen.getByRole("application", { name: "Rooms map" });
    expect(map.classList.contains("snap-grid")).toBe(false);
    const start = pos(games);
    dragBy(roomTab(games), 27, 13, false);
    expect(map.classList.contains("drag-active")).toBe(true);
    expect(map.classList.contains("room-dragging")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 127, clientY: 113 });
    expect(map.classList.contains("drag-active")).toBe(false);
    expect(map.classList.contains("room-dragging")).toBe(false);
    expect(pos(games)).toEqual({ x: start.x + 27, y: start.y + 13 });
  });

  it("snaps Room, multi-Room and Folder window drags to ROOM_GRID when enabled, and shows the aligned grid", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    await source.saveTiles(
      {
        rooms: { private: { x: 0, y: 20, cols: 4 }, games: { x: 546, y: 20, cols: 3 } },
      },
      DEMO_SCREEN as CardId,
    );
    const save = vi.spyOn(source, "saveTiles");
    renderApp(source);
    const games = await room("Games");
    const privateRoom = await room("Private");
    const map = screen.getByRole("application", { name: "Rooms map" });

    act(() => writeUiPrefs({ snapRoomsToGrid: true }));
    expect(map.classList.contains("snap-grid")).toBe(true);
    expect(map.style.backgroundSize).toBe(`${ROOM_GRID * scale()}px ${ROOM_GRID * scale()}px`);
    expect(map.style.backgroundPosition).not.toBe("");

    // Games starts at (546, 20) beside Private (0, 20). A straight downward drag snaps to (560, 40)
    // instead of rounding to x=540 and colliding with Private. Both drag-active and room-dragging survive render.
    dragBy(roomTab(games), 0, 15, false);
    expect(map.classList.contains("drag-active")).toBe(true);
    expect(map.classList.contains("room-dragging")).toBe(true);
    expect(pos(games)).toEqual({ x: 560, y: 40 });
    fireEvent.pointerUp(window, { clientX: 100, clientY: 115 });
    expect(map.classList.contains("drag-active")).toBe(false);
    expect(map.classList.contains("room-dragging")).toBe(false);
    expect(pos(games).x % ROOM_GRID).toBe(0);
    expect(pos(games).y % ROOM_GRID).toBe(0);

    // Escape mid-drag restores the previous snapped position and clears drag classes.
    const beforeCancel = pos(games);
    dragBy(roomTab(games), 47, 33, false);
    expect(pos(games)).toEqual({ x: 600, y: 80 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pos(games)).toEqual(beforeCancel);
    expect(map.classList.contains("drag-active")).toBe(false);
    expect(map.classList.contains("room-dragging")).toBe(false);

    // Dragging Private into negative coordinates snaps cleanly without -0.
    dragBy(roomTab(privateRoom), -27, -33);
    expect(pos(privateRoom)).toEqual({ x: -20, y: -20 });
    dragBy(roomTab(privateRoom), 20, 40);
    expect(pos(privateRoom)).toEqual({ x: 0, y: 20 });

    // Selecting both Private and Games and dragging them together keeps both on ROOM_GRID without overlapping.
    fireEvent.pointerDown(roomTab(privateRoom), { button: 0, shiftKey: true, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    fireEvent.pointerDown(roomTab(games), { button: 0, shiftKey: true, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    dragBy(roomTab(privateRoom), 17, 23);
    expect(pos(privateRoom)).toEqual({ x: 20, y: 40 });
    expect(pos(games)).toEqual({ x: 580, y: 60 });

    // Open a Folder window and drag its header: it snaps to ROOM_GRID too and preserves drag-active.
    const sites = await room("Sites");
    const folder = within(sites).getByRole("button", { name: /^Folder Previews/ });
    fireEvent.pointerDown(folder, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    const win = await screen.findByRole("region", { name: "Folder Previews" });
    const head = win.querySelector<HTMLElement>(".win-head") ?? fail("no win-head");
    dragBy(head, 33, 27, false);
    expect(map.classList.contains("drag-active")).toBe(true);
    expect(map.classList.contains("room-dragging")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 133, clientY: 127 });
    expect(pos(win).x % ROOM_GRID).toBe(0);
    expect(pos(win).y % ROOM_GRID).toBe(0);

    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          rooms: expect.objectContaining({
            private: expect.objectContaining({ x: 20, y: 40 }),
            games: expect.objectContaining({ x: 580, y: 60 }),
          }),
          windows: expect.objectContaining({
            previews: expect.objectContaining({ x: pos(win).x, y: pos(win).y }),
          }),
        }),
        DEMO_SCREEN,
        BY_MAP.view,
      ),
    );

    // Turning the setting off clears the aligned grid properties.
    act(() => writeUiPrefs({ snapRoomsToGrid: false }));
    expect(map.classList.contains("snap-grid")).toBe(false);
    expect(map.style.backgroundSize).toBe("");
    expect(map.style.backgroundPosition).toBe("");
  });
});
