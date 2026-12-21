// A reload of the page: the map and what was open over it come back. Arrange moves every Room, and its Undo is exact.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import { EMPTY_LAYOUT } from "../rooms/grid.ts";
import { App } from "./App.tsx";

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

const source = () => demoRoomsSource({ latencyMs: 0, live: false });
const start = async (from = source()) => {
  render(<App demo source={from} />);
  await room("Games");
};
/** Unmounts like a page that goes away, and starts again with the storage that stays. */
const reload = async () => {
  cleanup();
  await start();
};
const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const world = () => document.querySelector<HTMLElement>(".world")!.style.transform;
const panelTitle = (name: string) => screen.queryByRole("heading", { name });
const places = () =>
  Object.fromEntries(
    [...document.querySelectorAll<HTMLElement>("section.room")].map((el) => [
      el.getAttribute("aria-label"),
      `${el.style.left} ${el.style.top}`,
    ]),
  );

describe("a reload", () => {
  it("keeps the pan and the zoom", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    await start();
    const map = screen.getByRole("application", { name: "Rooms map" });
    fireEvent.wheel(map, { deltaY: -20, ctrlKey: true, clientX: 200, clientY: 200 });
    fireEvent.wheel(map, { deltaX: 40, deltaY: 25 });
    const left = world();
    await reload();
    const numbers = (transform: string) => transform.match(/-?[\d.]+/g)!.map(Number);
    for (const [index, value] of numbers(world()).entries())
      expect(Math.abs(value - numbers(left)[index]!)).toBeLessThan(1.5);
  });

  it("opens the same panel again, and a closed one stays closed", async () => {
    await start();
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    expect(panelTitle("Settings")).toBeTruthy();
    await reload();
    expect(panelTitle("Settings")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await reload();
    expect(panelTitle("Settings")).toBeNull();
  });

  it("opens a linked card, not what was open before", async () => {
    await start();
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    window.history.replaceState(null, "", "/#card/riffle");
    await reload();
    expect(panelTitle("Settings")).toBeNull();
    expect(document.querySelector('[data-card="riffle"][aria-pressed="true"]')).toBeTruthy();
  });
});

describe("Arrange Rooms", () => {
  const arrange = async () => {
    fireEvent.contextMenu(screen.getByRole("application", { name: "Rooms map" }), { clientX: 5, clientY: 5 });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Arrange Rooms" }));
  };

  it("moves placed Rooms only on command, and Undo brings every Room back", async () => {
    const from = source();
    await from.saveLayout({
      ...EMPTY_LAYOUT,
      rooms: { games: { x: 3000, y: 2000, cols: 3 }, "home-lab": { x: -500, y: 40, cols: 4 } },
    });
    await start(from);
    const before = places();
    expect(before["Room Games"]).toBe("3000px 2000px");
    await arrange();
    await waitFor(() => expect(places()["Room Games"]).not.toBe("3000px 2000px"));
    expect(screen.getByText(/^Arranged \d+ Rooms\.$/)).toBeTruthy();
    await userEvent.click(screen.getAllByRole("button", { name: "Undo" }).at(-1)!);
    expect(places()).toEqual(before);
    expect(screen.queryByText(/^Arranged/)).toBeNull();
  });
});
