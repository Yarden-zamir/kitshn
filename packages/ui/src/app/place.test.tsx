// A reload of the page: the map and what was open over it come back. Arrange moves every Room, and its Undo is exact.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardId } from "@kitshn/core/client";
import { demoRoomsSource } from "../rooms/demo.ts";
import { UI_PREFS_KEY } from "../lib/prefs.ts";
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
    await from.saveLayout(
      {
        ...EMPTY_LAYOUT,
        rooms: { games: { x: 3000, y: 2000, cols: 3 }, "home-lab": { x: -500, y: 40, cols: 4 } },
      },
      "screen" as CardId,
    );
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

describe("the first layout", () => {
  const sized = async (width: number, height: number) => {
    cleanup();
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", height);
    await start();
    const flow = places();
    vi.unstubAllGlobals();
    return flow;
  };

  it("uses the size of the screen in a background tab that reports a window of 0 × 0", async () => {
    vi.spyOn(window.screen, "availWidth", "get").mockReturnValue(1440);
    vi.spyOn(window.screen, "availHeight", "get").mockReturnValue(900);
    const seen = await sized(1440, 900);
    expect(await sized(400, 900)).not.toEqual(seen);
    expect(await sized(0, 0)).toEqual(seen);
  });
});

describe("Overview mode", () => {
  const zoomedOut = async (overviewBelow?: number) => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    if (overviewBelow !== undefined) localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ overviewBelow }));
    await start();
    const map = screen.getByRole("application", { name: "Rooms map" });
    const zoom = () => Number.parseInt(document.querySelector(".zoom")!.textContent!, 10);
    for (let i = 0; i < 12 && zoom() < 66; i++)
      fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    const near = map.hasAttribute("data-overview");
    for (let i = 0; i < 12 && zoom() > 44; i++)
      fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    return { near, far: map.hasAttribute("data-overview") };
  };

  it("turns names into lines below 65% by default, and the name stays in the accessibility tree", async () => {
    expect(await zoomedOut()).toEqual({ near: false, far: true });
    expect(screen.getByRole("button", { name: /^riffle, / }).textContent).toContain("riffle");
  });

  it("shows the names as text again as soon as the zoom is back above the setting", async () => {
    await zoomedOut();
    const map = screen.getByRole("application", { name: "Rooms map" });
    const scale = () =>
      Number(/scale\((.+)\)/.exec(document.querySelector<HTMLElement>(".world")!.style.transform)![1]);
    const pinch = new WheelEvent("wheel", { deltaY: -Math.log(0.66 / scale()) * 100, bubbles: true });
    Object.defineProperty(pinch, "ctrlKey", { value: true });
    fireEvent(map, pinch);
    expect(scale()).toBeCloseTo(0.66, 2);
    await waitFor(() => expect(map.hasAttribute("data-overview")).toBe(false));
  });

  it("never does when it is Off", async () => {
    expect(await zoomedOut(0)).toEqual({ near: false, far: false });
  });

  it("on a phone, keeps the names of one Room, also of a big one, and shows lines further out", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query.includes("max-width"),
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(700);
    const from = source();
    // The first is so wide that a phone shows it below the zoom of the setting.
    await from.saveLayout(
      {
        ...EMPTY_LAYOUT,
        rooms: { games: { x: 0, y: 0, cols: 6 }, "home-lab": { x: 0, y: 2000, cols: 2 } },
      },
      "screen" as CardId,
    );
    await start(from);
    const map = screen.getByRole("application", { name: "Rooms map" });
    const lines = () => map.hasAttribute("data-overview");
    const zoom = () => Number.parseInt(document.querySelector(".zoom")!.textContent!, 10);
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const to = (name: string) => {
      for (let i = 0; i < 20 && document.querySelector(".pager strong")?.textContent !== name; i++)
        press("Next room");
    };
    to("Games");
    expect(zoom()).toBeLessThan(65);
    expect(lines()).toBe(false);
    press("Zoom out");
    expect(lines()).toBe(true);
    press("Zoom in");
    expect(lines()).toBe(false);
    // Beside a small Room, the same zoom already shows several.
    const big = zoom();
    to("Home lab");
    expect([zoom() > 65, lines()]).toEqual([true, false]);
    while (zoom() > big) press("Zoom out");
    expect(lines()).toBe(true);
  });
});
