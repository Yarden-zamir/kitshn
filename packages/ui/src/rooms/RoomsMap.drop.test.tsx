import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { demoRoomsSource } from "./demo.ts";
import { normalizeTaken } from "./drop/normalize.ts";
import { takeDataTransfer } from "./drop/take.ts";
import type { RoomsSource } from "./source.ts";

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "elementsFromPoint");
});

/** A `DataTransfer` as a browser hands it to a drop from the desktop. `clear` empties it, as the browser does after `drop`. */
function transfer(parts: {
  readonly files?: readonly File[];
  readonly text?: string;
  readonly uris?: string;
}) {
  const state = { ...parts };
  const dt = {
    get types() {
      return [
        ...(state.files?.length ? ["Files"] : []),
        ...(state.uris === undefined ? [] : ["text/uri-list"]),
        ...(state.text === undefined ? [] : ["text/plain"]),
      ];
    },
    get items() {
      return (state.files ?? []).map((file) => ({ kind: "file", getAsFile: () => file }));
    },
    get files() {
      return state.files ?? [];
    },
    getData: (type: string) =>
      type === "text/plain" ? (state.text ?? "") : type === "text/uri-list" ? (state.uris ?? "") : "",
    dropEffect: "none",
  };
  const clear = () => {
    state.files = [];
    state.text = "";
    state.uris = "";
  };
  return { dt: dt as unknown as DataTransfer, clear };
}

function renderApp({ demo = true, source }: { readonly demo?: boolean; readonly source?: RoomsSource } = {}) {
  const given = source ?? demoRoomsSource({ latencyMs: 0, live: false });
  const call = vi.spyOn(given, "call");
  render(<App demo={demo} source={given} />);
  return { source: given, call };
}

/** The Worker of the plugin ops: every `/op/<plugin op>` runs. */
function workerOps() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ ok: true, data: {} }, { status: 200 }));
}

const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const map = () => screen.getByRole("application", { name: "Rooms map" });
const pill = () => document.querySelector(".outside-drop .ghost-pill")?.textContent ?? null;
const framed = () =>
  [...document.querySelectorAll(".drop-target")].map((el) => el.getAttribute("aria-label"));
/** `elementsFromPoint` answers `over`, as the browser does for the pointer of the drag. */
const pointAt = (...over: Element[]) =>
  Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => over });

function dragOver(target: Element, dt: DataTransfer) {
  fireEvent.dragEnter(target, { dataTransfer: dt });
  fireEvent.dragOver(target, { dataTransfer: dt });
}

describe("drops from outside the page", () => {
  it("frames the Room under the drag and keeps it while the drag crosses the cards inside", async () => {
    renderApp();
    const games = await room("Games");
    const tile = within(games).getByRole("button", { name: /^minecraft/ });
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt(games);
    dragOver(games, dt);
    expect(framed()).toEqual(["Room Games"]);
    expect(pill()).toBe("Drop into Games");
    // Into a card of the Room and out of the Room's own box: one enter more, one leave, so the frame never blinks off
    // (Safari gives no relatedTarget, so the count alone decides).
    pointAt(tile, games);
    fireEvent.dragEnter(tile, { dataTransfer: dt });
    fireEvent.dragLeave(games, { dataTransfer: dt });
    expect(framed()).toEqual(["Room Games"]);
    fireEvent.dragOver(tile, { dataTransfer: dt });
    expect(framed()).toEqual(["Room Games"]);
    // Out of the map: the last leave clears it.
    fireEvent.dragLeave(tile, { dataTransfer: dt });
    expect(framed()).toEqual([]);
    expect(pill()).toBeNull();
  });

  it("lands a drop on the open canvas in the first Room the viewer may add to", async () => {
    renderApp();
    await room("Games");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt();
    dragOver(map(), dt);
    expect(pill()).toMatch(/^Drop into /);
    expect(framed()).toHaveLength(1);
    expect(framed()[0]).not.toBe("Room Private");
  });

  it("never shows the drop frame during a kitshn drag or a native drag that started on the page", async () => {
    renderApp();
    const games = await room("Games");
    const machines = await room("Machines");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    // A card drag of the map is a pointer drag: a drag event during it is not a drop from outside.
    pointAt(machines);
    fireEvent.pointerDown(within(games).getByRole("button", { name: /^minecraft/ }), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 400 });
    dragOver(machines, dt);
    expect(framed()).toEqual([]);
    expect(pill()).toBeNull();
    fireEvent.pointerUp(window, { clientX: 400, clientY: 400 });
    // A link dragged out of a tile starts a native drag on the page.
    const { dt: link } = transfer({ uris: "https://example.com", text: "https://example.com" });
    fireEvent.dragStart(games);
    pointAt(games);
    dragOver(games, link);
    expect(pill()).toBeNull();
    fireEvent.dragEnd(games);
    dragOver(games, link);
    expect(pill()).toBe("Drop into Games");
  });

  it("refuses a drop while kitshn is paused, and makes nothing", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    await source.call("pause.set", { paused: true, lockdown: false });
    const { call } = renderApp({ source });
    const games = await room("Games");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt(games);
    dragOver(games, dt);
    expect(pill()).toBe("kitshn is paused: resume it to drop");
    expect(framed()).toEqual([]);
    fireEvent.drop(games, { dataTransfer: dt });
    expect(await screen.findByText(/kitshn is paused, so a drop makes nothing/)).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith("card.create", expect.anything());
  });

  it("runs a drop with one choice and nothing to settle at once, and selects its card", async () => {
    const fetch = workerOps();
    const { call } = renderApp({ demo: false });
    const games = await room("Games");
    const { dt, clear } = transfer({ files: [new File(["png"], "photo.png", { type: "image/png" })] });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    // The browser empties the DataTransfer once the drop handler returns; the drop has its files already.
    clear();
    expect(framed()).toEqual([]);
    expect(await screen.findByText("Made File: 1 card on the map.")).toBeTruthy();
    expect(call).toHaveBeenCalledWith("card.create", {
      name: "photo.png",
      roomId: "games",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, file: "photo.png" } },
    });
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("files.publish"), expect.anything());
    expect(screen.queryByRole("dialog", { name: "Drop on the map" })).toBeNull();
    // Queried again on each try: the tile of the optimistic card gives way to the one with the id of the Worker.
    await waitFor(async () =>
      expect(
        within(await room("Games"))
          .getByRole("button", { name: /^photo\.png/ })
          .classList.contains("selected"),
      ).toBe(true),
    );
  });

  it("opens the drop dialog for a drop with several choices, and deploys the picked one into the dropped Room", async () => {
    workerOps();
    const { call } = renderApp({ demo: false });
    const games = await room("Games");
    const { dt } = transfer({ files: [new File(["<h1>hi</h1>"], "index.html", { type: "text/html" })] });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    const dialog = await screen.findByRole("dialog", { name: "Drop on the map" });
    const choices = within(dialog).getByRole("group", { name: "Make it" });
    expect(
      within(within(dialog).getByRole("group", { name: "Room" }))
        .getByRole("button", { name: "Games" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await userEvent.click(within(choices).getByRole("button", { name: /^File/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Deploy File" }));
    expect(await screen.findByText("Made File: 1 card on the map.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Drop on the map" })).toBeNull();
    expect(call).toHaveBeenCalledWith(
      "card.create",
      expect.objectContaining({
        capabilities: { workload: expect.objectContaining({ driver: "site" }) },
        roomId: "games",
      }),
    );
  });

  it("opens the dialog on the demo map, and its Deploy says that the demo deploys nothing", async () => {
    const { call } = renderApp();
    const games = await room("Games");
    const { dt } = transfer({ files: [new File(["png"], "photo.png")] });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    const dialog = await screen.findByRole("dialog", { name: "Drop on the map" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Deploy File" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/demo map .* deploys nothing/);
    expect(call).not.toHaveBeenCalledWith("card.create", expect.anything());
  });

  it("says so when nothing on the map takes the drop", async () => {
    renderApp();
    const games = await room("Games");
    const { dt } = transfer({ text: "just some words" });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    expect(await screen.findByText(/Nothing on this map takes that drop/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Drop on the map" })).toBeNull();
  });

  it("ignores drags over a portaled menu above the map", async () => {
    renderApp();
    const games = await room("Games");
    const machines = await room("Machines");
    const tile = within(games).getByRole("button", { name: /^minecraft/ });
    fireEvent.contextMenu(tile, { clientX: 40, clientY: 40 });
    const menu = await screen.findByRole("menu");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt(machines);
    dragOver(menu, dt);
    expect(framed()).toEqual([]);
    expect(pill()).toBeNull();
  });
});

describe("takeDataTransfer", () => {
  it("keeps the files and text of a drop after the browser empties its DataTransfer", async () => {
    const { dt, clear } = transfer({ files: [new File(["a"], "a.txt")], text: "ignored" });
    const taken = takeDataTransfer(dt);
    clear();
    const payload = await normalizeTaken(taken);
    expect(payload.files.map((file) => file.path)).toEqual(["a.txt"]);
  });
});
