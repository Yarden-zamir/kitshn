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

const renderApp = () => render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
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

  it("pans no map from a finger on the lens sheet, and closes the sheet on Escape before it steps the lens back", async () => {
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(screen.getByRole("button", { name: "Lens: Clean" }));
    await userEvent.keyboard("2");
    const sheet = screen.getByRole("toolbar", { name: "Lenses" });
    const before = world();
    fireEvent.pointerDown(sheet, finger(1, 100, 100));
    fireEvent.pointerMove(window, finger(1, 140, 170));
    fireEvent.pointerUp(window, finger(1, 140, 170));
    expect(world()).toBe(before);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("toolbar", { name: "Lenses" })).toBeNull();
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
    // The pill and the lens sheet both sit above the pager: the open sheet hides the pill, and Escape brings it back.
    await userEvent.click(within(pager).getByRole("button", { name: /^Lens: / }));
    expect(screen.getByRole("toolbar", { name: "Lenses" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /: open in Who$/ })).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("toolbar", { name: "Lenses" })).toBeNull();
    expect(screen.getByRole("button", { name: /^sam, / })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear highlight" }));
    expect(screen.queryByRole("button", { name: /: open in Who$/ })).toBeNull();
  });

  it("enters selection mode on a long-press, toggles cards on tap, and opens the Group Detail panel on Done", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp();
    await screen.findByRole("region", { name: "Room Games" });
    const tile = (name: RegExp) => screen.getByRole("button", { name });
    fireEvent.pointerDown(tile(/^minecraft/), finger(1, 50, 50));
    act(() => vi.advanceTimersByTime(400));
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
});
