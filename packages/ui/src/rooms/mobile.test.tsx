import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";

/** A phone: every `max-width` query matches, `prefers-reduced-motion` does not. */
beforeEach(() => {
  localStorage.clear();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query.includes("max-width"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) satisfies MediaQueryList,
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renderApp = () => {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  return { call };
};
const map = () => screen.getByRole("application", { name: "Rooms map" });
const world = () => (document.querySelector(".world") as HTMLElement).style.transform;
const scale = () => Number(world().split("scale(")[1]?.split(")")[0]);
const finger = (pointerId: number, clientX: number, clientY: number) => ({
  pointerType: "touch",
  pointerId,
  button: 0,
  clientX,
  clientY,
});
const rooms = () => screen.getAllByRole("region", { name: /^Room / });

describe("phone map", () => {
  it("pans with one finger and pinch-zooms with two, across every room", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const all = rooms().length;
    expect(screen.queryByRole("group", { name: "Canvas mode" })).toBeNull();
    expect(screen.getByRole("button", { name: "Fit" })).toBeTruthy();

    const before = world();
    fireEvent.pointerDown(map(), finger(1, 100, 100));
    fireEvent.pointerMove(window, finger(1, 140, 170));
    fireEvent.pointerUp(window, finger(1, 140, 170));
    expect(world()).not.toBe(before);

    const zoom = scale();
    fireEvent.pointerDown(map(), finger(1, 100, 100));
    fireEvent.pointerDown(map(), finger(2, 200, 100));
    fireEvent.pointerMove(window, finger(2, 300, 100));
    fireEvent.pointerUp(window, finger(2, 300, 100));
    fireEvent.pointerUp(window, finger(1, 100, 100));
    expect(scale()).toBeGreaterThan(zoom);
    expect(rooms()).toHaveLength(all);
  });

  it("opens the lens menu from the topbar, not the pager, and pans no map from a finger on it", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const pager = screen.getByRole("navigation", { name: "Rooms" });
    expect(within(pager).queryByRole("button", { name: /^Lens: / })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Lens: Clean" }));
    await userEvent.keyboard("2");
    const lenses = screen.getByRole("dialog", { name: "Lenses" });
    const before = world();
    fireEvent.pointerDown(lenses, finger(1, 100, 100));
    fireEvent.pointerMove(window, finger(1, 140, 170));
    fireEvent.pointerUp(window, finger(1, 140, 170));
    expect(world()).toBe(before);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Lenses" })).toBeNull();
    expect(screen.getByRole("button", { name: "Lens: Links" })).toBeTruthy();
  });

  it("jumps to the next room from the pager in one glide, and keeps the other rooms", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const all = rooms().length;
    const pager = screen.getByRole("navigation", { name: "Rooms" });
    expect(within(pager).getByText("Private")).toBeTruthy();
    const before = world();
    await userEvent.click(within(pager).getByRole("button", { name: "Next room" }));
    expect(within(pager).getByText("Games")).toBeTruthy();
    expect(document.querySelector(".world")?.classList.contains("glide")).toBe(true);
    expect(world()).not.toBe(before);
    expect(rooms()).toHaveLength(all);
  });

  it("has one Who button, in the topbar, and keeps a Focus on map highlight in a pill once the panel closes", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const pager = screen.getByRole("navigation", { name: "Rooms" });
    expect(within(pager).queryByRole("button", { name: "Who" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Who/ })).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Who" }));
    const who = screen.getByRole("dialog", { name: /^Who/ });
    await userEvent.click(within(who).getByRole("option", { name: /^sam/ }));
    await userEvent.click(within(who).getByRole("button", { name: "Focus on map" }));
    // The map needs the whole phone screen: the panel closes and the pill holds the highlight.
    expect(screen.queryByRole("dialog", { name: /^Who/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^sam, \d+ rooms?: open in Who$/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(screen.queryByRole("button", { name: /: open in Who$/ })).toBeNull();
  });

  it("enters selection mode on a long-press, toggles cards on tap, and opens the Group Detail panel on Done", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const tile = (name: RegExp) => screen.getByRole("button", { name });
    fireEvent.pointerDown(tile(/^minecraft/), finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerUp(window, finger(1, 50, 50));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).getByText("1 card selected")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();

    fireEvent.pointerDown(tile(/^docs/), finger(1, 80, 80));
    fireEvent.pointerUp(window, finger(1, 80, 80));
    expect(within(bar).getByText("2 cards selected")).toBeTruthy();
    expect(tile(/^docs/).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("dialog", { name: "2 cards selected" })).toBeNull();

    await userEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "2 cards selected" })).toBeTruthy();
  });

  it("offers the menu of the card in the bar while exactly one card is selected", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const tile = (name: RegExp) => screen.getByRole("button", { name });
    const items = () => screen.getAllByRole("menuitem").map((item) => item.textContent);
    fireEvent.contextMenu(tile(/^minecraft/));
    const own = items();
    await userEvent.keyboard("{Escape}");

    fireEvent.pointerDown(tile(/^minecraft/), finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerUp(window, finger(1, 50, 50));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    fireEvent.pointerDown(tile(/^docs/), finger(1, 80, 80));
    fireEvent.pointerUp(window, finger(1, 80, 80));
    expect(within(bar).queryByRole("button", { name: /actions$/ })).toBeNull();
    fireEvent.pointerDown(tile(/^docs/), finger(1, 80, 80));
    fireEvent.pointerUp(window, finger(1, 80, 80));
    await userEvent.click(within(bar).getByRole("button", { name: "minecraft actions" }));
    expect(items()).toEqual(own);
    await userEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "minecraft" })).toBeTruthy();
  });
});

describe("phone card drag", () => {
  const tile = (name: RegExp) => screen.getByRole("button", { name });
  const folder = (name: string) => screen.getByRole("button", { name: new RegExp(`^Folder ${name}`) });
  const calls = (call: ReturnType<typeof renderApp>["call"]) => call.mock.calls.map(([name]) => name);
  /** `elementsFromPoint` answers `over`, as the browser does for the pointer of the drag. */
  const pointAt = (over: Element) =>
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [over] });
  afterEach(() => Reflect.deleteProperty(document, "elementsFromPoint"));
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

  it("pans the map when a finger swipes across a card or a Folder before it holds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    for (const pressed of [tile(/^minecraft/), folder("Previews")]) {
      const before = world();
      fireEvent.pointerDown(pressed, finger(1, 50, 50));
      await act(() => vi.advanceTimersByTime(100));
      fireEvent.pointerMove(window, finger(1, 90, 120));
      expect(pressed.hasAttribute("data-armed")).toBe(false);
      expect(map().classList.contains("drag-active")).toBe(false);
      expect(document.querySelector(".ghost")).toBeNull();
      // The hold delay passes mid-swipe: the pan goes on and nothing lifts.
      await act(() => vi.advanceTimersByTime(400));
      fireEvent.pointerMove(window, finger(1, 120, 160));
      fireEvent.pointerUp(window, finger(1, 120, 160));
      expect(world()).not.toBe(before);
      expect(document.querySelector(".ghost")).toBeNull();
      expect(pressed.hasAttribute("data-armed")).toBe(false);
    }
    await settle();
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Folder Previews" })).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
    expect(calls(call)).not.toContain("card.move");
    expect(calls(call)).not.toContain("room.move");
  });

  it("lifts a card that a finger holds, and a move then drags it into another Room", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const machines = screen.getByRole("region", { name: "Room Machines" });
    const card = tile(/^minecraft/);
    fireEvent.pointerDown(card, finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(300));
    expect(card.hasAttribute("data-armed")).toBe(true);
    const before = world();
    pointAt(machines);
    fireEvent.pointerMove(window, finger(1, 400, 400));
    expect(map().classList.contains("drag-active")).toBe(true);
    expect(document.querySelector(".ghost")).toBeTruthy();
    expect(card.hasAttribute("data-armed")).toBe(false);
    fireEvent.pointerUp(window, finger(1, 400, 400));
    expect(world()).toBe(before);
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "card.move",
        { cardId: "minecraft", toRoomId: "machines" },
        expect.anything(),
      ),
    );
    await within(machines).findByRole("button", { name: /^minecraft/ });
    await settle();
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
  });

  it("selects a held card on release without a move, and leaves a held Folder closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const previews = folder("Previews");
    fireEvent.pointerDown(previews, finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(300));
    expect(previews.hasAttribute("data-armed")).toBe(true);
    fireEvent.pointerUp(window, finger(1, 50, 50));
    expect(previews.hasAttribute("data-armed")).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(screen.queryByRole("region", { name: "Folder Previews" })).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();

    const card = tile(/^minecraft/);
    fireEvent.pointerDown(card, finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(300));
    // Android's `contextmenu` for the same press opens no menu over the lifted card.
    fireEvent.contextMenu(card, { clientX: 50, clientY: 50 });
    expect(screen.queryByRole("menu", { name: "minecraft actions" })).toBeNull();
    fireEvent.pointerUp(window, finger(1, 50, 50));
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).getByText("1 card selected")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(screen.queryByRole("dialog", { name: "minecraft" })).toBeNull();
    expect(calls(call)).not.toContain("card.move");
  });

  it("opens a card on a quick tap, with no drag and no selection", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const card = tile(/^minecraft/);
    fireEvent.pointerDown(card, finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(100));
    fireEvent.pointerUp(window, finger(1, 52, 51));
    expect(card.hasAttribute("data-armed")).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(screen.getByRole("dialog", { name: "minecraft" })).toBeTruthy();
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
    expect(document.querySelector(".ghost")).toBeNull();
  });

  it("pans in selection mode when a finger swipes across a card, and still toggles it on a tap", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    fireEvent.pointerDown(tile(/^minecraft/), finger(1, 50, 50));
    await act(() => vi.advanceTimersByTime(300));
    fireEvent.pointerUp(window, finger(1, 50, 50));
    const bar = screen.getByRole("toolbar", { name: "Selection" });

    const docs = tile(/^docs/);
    const before = world();
    fireEvent.pointerDown(docs, finger(1, 80, 80));
    // A hold in selection mode lifts nothing either: the swipe after it still pans.
    await act(() => vi.advanceTimersByTime(300));
    expect(docs.hasAttribute("data-armed")).toBe(false);
    fireEvent.pointerMove(window, finger(1, 140, 160));
    fireEvent.pointerUp(window, finger(1, 140, 160));
    expect(world()).not.toBe(before);
    expect(document.querySelector(".ghost")).toBeNull();
    expect(within(bar).getByText("1 card selected")).toBeTruthy();

    fireEvent.pointerDown(docs, finger(1, 80, 80));
    fireEvent.pointerUp(window, finger(1, 80, 80));
    expect(within(bar).getByText("2 cards selected")).toBeTruthy();
    await settle();
    expect(calls(call)).not.toContain("card.move");
  });

  it("pinch-zooms when a second finger lands while the first holds a card", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const card = tile(/^minecraft/);
    const zoom = scale();
    fireEvent.pointerDown(card, finger(1, 100, 100));
    await act(() => vi.advanceTimersByTime(100));
    fireEvent.pointerDown(card, finger(2, 200, 100));
    await act(() => vi.advanceTimersByTime(400));
    expect(card.hasAttribute("data-armed")).toBe(false);
    fireEvent.pointerMove(window, finger(2, 300, 100));
    fireEvent.pointerUp(window, finger(2, 300, 100));
    fireEvent.pointerUp(window, finger(1, 100, 100));
    expect(scale()).toBeGreaterThan(zoom);
    expect(document.querySelector(".ghost")).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
  });

  it("drags a card with a mouse at once, with no hold", async () => {
    const { call } = renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const machines = screen.getByRole("region", { name: "Room Machines" });
    const mouse = { pointerType: "mouse", pointerId: 1, button: 0, buttons: 1 };
    pointAt(machines);
    fireEvent.pointerDown(tile(/^minecraft/), { ...mouse, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { ...mouse, clientX: 400, clientY: 400 });
    expect(map().classList.contains("drag-active")).toBe(true);
    expect(document.querySelector(".ghost")).toBeTruthy();
    fireEvent.pointerUp(window, { ...mouse, buttons: 0, clientX: 400, clientY: 400 });
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        "card.move",
        { cardId: "minecraft", toRoomId: "machines" },
        expect.anything(),
      ),
    );
    await within(machines).findByRole("button", { name: /^minecraft/ });
    await settle();
  });
});
