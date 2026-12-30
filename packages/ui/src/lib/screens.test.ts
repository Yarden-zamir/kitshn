import { type CardId, EMPTY_TILES } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import type { RoomsSnapshot, ScreenShown } from "../rooms/source.ts";
import { addressOf, chosenScreen, onScreen, screenUrl, viewsOf } from "./screens.ts";

const make = (id: string, more: Partial<ScreenShown> = {}): ScreenShown => ({
  id: id as CardId,
  name: id,
  tiles: id,
  views: null,
  first: null,
  start: false,
  arranges: true,
  layout: EMPTY_TILES as ScreenShown["layout"],
  ...more,
});
const [home, wall] = [make("home", { start: true }), make("wall", { views: ["list"], first: "list" })];
const screens = [home, wall];
const views = [{ id: "map" }, { id: "list" }, { id: "machines" }];
const none = { roomsViews: {} };

describe("the Screen of a device", () => {
  const chosen = (search: string, screen: string | null = null) =>
    chosenScreen(screens, addressOf(search), { screen });
  it("is the one in the address, else the one that somebody chose, else the start", () => {
    expect(chosen("?screen=wall", "home")).toEqual({ screen: wall, gone: null });
    expect(chosen("", "wall")).toEqual({ screen: wall, gone: null });
    expect(chosen("")).toEqual({ screen: home, gone: null });
  });
  it("goes back to one that is there, and says so", () => {
    expect(chosen("", "taken-away")).toEqual({ screen: home, gone: "device" });
    // A dead link does not change what the device shows by itself.
    expect(chosen("?screen=taken-away", "wall")).toEqual({ screen: wall, gone: "address" });
    expect(chosenScreen([], addressOf("?screen=x"), { screen: null })).toEqual({ screen: null, gone: null });
  });
  it("shows the tiles of that Screen, and changes nothing where it is open already", () => {
    const snapshot = { screen: home, layout: home.layout } as RoomsSnapshot;
    expect(onScreen(snapshot, home)).toBe(snapshot);
    expect(onScreen(snapshot, wall)).toMatchObject({ screen: wall, layout: wall.layout });
  });
});

describe("the views of a Screen", () => {
  it("are the ones that it names, and the first one of it opens", () => {
    expect(viewsOf(wall, views, none, false)).toMatchObject({
      views: [{ id: "list" }],
      open: { id: "list" },
    });
    expect(viewsOf(home, views, none, false).open.id).toBe("map");
    expect(viewsOf(home, views, none, true).open.id).toBe("list");
    expect(viewsOf(make("x", { first: "machines" }), views, none, true).open.id).toBe("machines");
  });
  it("keep what somebody chose on this device for each Screen, while it offers that", () => {
    const prefs = { roomsViews: { home: "machines", wall: "map" } };
    expect(viewsOf(home, views, prefs, false).open.id).toBe("machines");
    expect(viewsOf(wall, views, prefs, false).open.id).toBe("list");
  });
  it("are all of them where none that it names is there", () => {
    expect(viewsOf(make("x", { views: ["gone"] }), views, none, false).views).toEqual(views);
  });
});

it("puts a Screen into the address and leaves the rest of it alone", () => {
  const at = new URL("https://home.example.com/?demo=1#card/shop");
  const shown = screenUrl({ screen: "wall", bars: "hide" }, at);
  expect(shown.href).toBe("https://home.example.com/?demo=1&screen=wall&bars=off#card/shop");
  expect(addressOf(shown.search)).toEqual({ screen: "wall", bars: false, display: true });
  // Its bars can show for a while, and it stays a display.
  expect(addressOf(screenUrl({ bars: "show" }, shown).search)).toEqual({
    screen: "wall",
    bars: true,
    display: true,
  });
  expect(screenUrl({ screen: null, bars: null }, shown).href).toBe(at.href);
  expect(addressOf(at.search)).toEqual({ screen: null, bars: true, display: false });
});
