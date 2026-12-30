import { requestUrl } from "../lib/kernel-fixture.ts";
import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  PLACE_EDGE_ID,
  PRIVATE_ROOM_ID,
  isZoneCard,
  roomTarget,
} from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { applyCall, newWireCall } from "./apply.ts";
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
/** The answer of `release.deploy` for a page that is live already. */
const CONFIRMED = { state: "confirmed", revision: "revision" };
function workerOps(data: unknown = {}) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ ok: true, data }, { status: 200 }));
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
  it("keeps the picker open during matching and takes the same file into storage repair", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const plugins = await source.panels.plugins();
    const pending = Promise.withResolvers<typeof plugins>();
    vi.spyOn(source.panels, "plugins").mockReturnValueOnce(pending.promise);
    const { call } = renderApp({ source, demo: false });
    await room("Private");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Something else" }));
    const dialog = await screen.findByRole("dialog", { name: "New Card" });
    const picker = within(dialog).getByLabelText("Start from a file");
    const retry = () => userEvent.upload(picker, new File(["Lunch"], "notes.txt"));
    await retry();
    expect(within(dialog).getByText("Reading file…")).toBeTruthy();
    expect(fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }))).toBe(false);
    pending.resolve({ ...plugins, edgePlugins: [] });
    expect((await screen.findByRole("alert")).textContent).toContain("enable R2");
    expect(await screen.findByRole("button", { name: "Review Site storage" })).toBeTruthy();
    expect((await screen.findByRole("button", { name: "Deploy File" })).hasAttribute("disabled")).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });
  it.each(["lunch.html", "notes.txt"])(
    "reviews %s from New Card without creating anything on selection",
    async (filename) => {
      const { call } = renderApp({ demo: false });
      await room("Private");
      await userEvent.click(screen.getByRole("button", { name: "New" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Something else" }));
      const form = within(await screen.findByRole("dialog", { name: "New Card" }));
      const picker = form.getByLabelText("Start from a file") as HTMLInputElement;
      const open = vi.spyOn(picker, "click");
      await userEvent.type(form.getByLabelText("Name"), "Today");
      await userEvent.click(form.getByRole("button", { name: "Private" }));
      await userEvent.click(form.getByRole("button", { name: "Games" }));
      await userEvent.click(form.getByRole("button", { name: "Choose file" }));
      expect(open).toHaveBeenCalledTimes(1);
      await userEvent.upload(picker, new File(["Lunch"], filename));
      await screen.findByRole("button", { name: filename.endsWith(".html") ? "Deploy Site" : "Deploy File" });
      const dialog = within(screen.getByRole("dialog", { name: "New Card" }));
      expect((dialog.getByLabelText("Name") as HTMLInputElement).value).toBe("Today");
      expect(dialog.getByRole("button", { name: "Games", expanded: false })).toBeTruthy();
      await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      expect(call).not.toHaveBeenCalled();
    },
  );
  it("puts a picked folder online from its own menu item, and makes nothing before Deploy", async () => {
    const { call } = renderApp({ demo: false });
    await room("Private");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Put a page online" }));
    const form = within(await screen.findByRole("dialog", { name: "Put a page online" }));
    const page = Object.defineProperty(new File(["<h1>Lunch</h1>"], "index.html"), "webkitRelativePath", {
      value: "lunch/index.html",
    });
    await userEvent.upload(form.getByLabelText("A folder"), page);
    await screen.findByRole("button", { name: /^Deploy .*[Ss]ite$/ });
    const dialog = within(screen.getByRole("dialog", { name: "Put a page online" }));
    expect((dialog.getByLabelText("Name") as HTMLInputElement).value).toBe("lunch");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(call).not.toHaveBeenCalled();
  });

  it("offers a Compose app for a Compose file in Run an app", async () => {
    renderApp({ demo: false });
    await room("Private");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Run an app" }));
    const dialog = await screen.findByRole("dialog", { name: "Run an app" });
    await userEvent.upload(
      within(dialog).getByLabelText("A file"),
      new File(["services:\n  web:\n    image: nginx\n"], "compose.yml"),
    );
    expect(await screen.findByRole("button", { name: "Deploy Compose app" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Run an app" })).toBeTruthy();
  });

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

  it("frames Private on the open canvas even when shared Rooms are writable", async () => {
    renderApp();
    await room("Games");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt();
    dragOver(map(), dt);
    expect(pill()).toBe("Drop into Private");
    expect(framed()).toEqual(["Room Private"]);
  });

  it.each([true, false])(
    "drops HTML on a fresh owner's canvas and deploys Site (address %s)",
    async (address) => {
      const fetch = workerOps().mockImplementation(async (url) =>
        Response.json({
          ok: true,
          data: {
            state: requestUrl(url).includes("release.deploy") ? "staging" : "confirmed",
            revision: "revision",
            count: 1,
            files: [{ path: "index.html" }],
          },
        }),
      );
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      const snapshot = await source.load();
      const { graph, viewer } = snapshot;
      const owners = graph.members.find(({ id }) => id === "owners")!;
      vi.spyOn(source, "load").mockResolvedValue({
        ...snapshot,
        graph: {
          rooms: graph.rooms.filter(({ id }) => id === KITSHN_ROOM_ID || id === PRIVATE_ROOM_ID),
          members: graph.members.filter(
            ({ id }) => id === viewer || id === EVERYONE_MEMBER_ID || id === owners.id,
          ),
          wires: graph.wires
            .filter(({ targetId, who }) => targetId === KITSHN_ROOM_ID && who === viewer)
            .map((wire) => ({ ...wire, who: owners.id, needsPasskey: false })),
          cards: graph.cards
            .filter((card) => isZoneCard(card) || card.id === PLACE_EDGE_ID)
            .map((card) => (isZoneCard(card) ? { ...card, name: "My domain" } : card)),
        },
      });
      const { call } = renderApp({ source, demo: false });
      await room("Private");
      const { dt } = transfer({
        files: [new File(["<h1>Hello</h1>"], "First App.html", { type: "text/html" })],
      });
      pointAt();
      dragOver(map(), dt);
      expect(pill()).toBe("Drop into Private");
      fireEvent.drop(map(), { dataTransfer: dt });
      const dialog = within(await screen.findByRole("dialog", { name: "Drop on the map" }));
      const field = dialog.getByLabelText("Address (optional)") as HTMLInputElement;
      expect(field.value).toBe("");
      expect(dialog.getByText(/without a web link/i)).toBeTruthy();
      const suggestion = dialog.getByRole("button", { name: "Use first-app.example.com" });
      if (address) {
        await userEvent.click(suggestion);
        expect(document.activeElement).toBe(field);
        expect(dialog.getByText(/availability has not been checked/)).toBeTruthy();
      }
      const hostname = address ? "first-app.example.com" : null;
      expect(field.value).toBe(hostname ?? "");
      expect(call).not.toHaveBeenCalled();
      await userEvent.click(dialog.getByRole("button", { name: "Deploy Site" }));
      expect(await screen.findByText("Release confirmed.")).toBeTruthy();
      expect(call).toHaveBeenCalledWith("card.create", {
        name: "First App",
        roomId: PRIVATE_ROOM_ID,
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: null, name: "First App" } },
        siteDrop: expect.objectContaining({
          hostname,
          requestId: expect.any(String),
          files: [expect.objectContaining({ path: "index.html" })],
        }),
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls.map(([url]) => requestUrl(url))).toEqual([
        "/op/release.deploy",
        "/op/release.missing",
        "/op/release.upload",
        "/op/release.activate",
      ]);
    },
  );

  it("requires a Room choice when the map cannot establish who can see Private", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    vi.spyOn(source, "load").mockResolvedValue({ ...snapshot, admin: false });
    const { call } = renderApp({ source, demo: false });
    const target = await room("Private");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt();
    dragOver(map(), dt);
    expect(pill()).toMatch(/cannot verify/i);
    fireEvent.drop(map(), { dataTransfer: dt });
    expect(await screen.findByText(/cannot verify/i)).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
    pointAt(target);
    dragOver(target, dt);
    expect(pill()).toBe("Drop into Private");
  });

  it("explains disabled storage for a browser file entry", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    vi.spyOn(source.panels, "plugins").mockResolvedValue({
      ...(await source.panels.plugins()),
      edgePlugins: [],
    });
    const { call } = renderApp({ source, demo: false });
    const target = await room("Private");
    const file = new File(["x"], "notes.txt");
    const { dt } = transfer({ files: [file] });
    Object.defineProperty(dt, "items", {
      value: [
        {
          kind: "file",
          webkitGetAsEntry: () => ({
            isFile: true,
            isDirectory: false,
            name: file.name,
            file: (done: (f: File) => void) => done(file),
          }),
        },
      ],
    });
    pointAt(target);
    fireEvent.drop(target, { dataTransfer: dt });
    expect(await screen.findByText(/enable R2/)).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
  });

  it("does not silently drop into Private when it inherits Everyone from kitshn", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const shared = newWireCall(roomTarget(KITSHN_ROOM_ID), EVERYONE_MEMBER_ID, "view");
    const snapshot = await source.load();
    vi.spyOn(source, "load").mockResolvedValue(applyCall(snapshot, shared, "public"));
    const { call } = renderApp({ source });
    const target = await room("Private");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt();
    dragOver(map(), dt);
    expect(pill()).toMatch(/Everyone can view Private/);
    fireEvent.drop(map(), { dataTransfer: dt });
    expect(await screen.findByText(/Everyone can view Private/)).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
    pointAt(target);
    dragOver(target, dt);
    expect(pill()).toBe("Drop into Private");
  });

  it("refuses the canvas when Private needs control, but accepts an explicit writable Folder", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    const dana = snapshot.graph.members.find((member) => member.id === "dana")!;
    vi.spyOn(source, "load").mockResolvedValue({ ...snapshot, viewer: dana.id, admin: false });
    const { call } = renderApp({ source });
    const home = await room("Home lab");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt();
    dragOver(map(), dt);
    expect(pill()).toMatch(/control on Private/);
    expect(framed()).toEqual([]);
    fireEvent.drop(map(), { dataTransfer: dt });
    expect(await screen.findByText(/control on Private/)).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
    const media = home.querySelector('[data-folder="media"]')!;
    pointAt(media, home);
    dragOver(media, dt);
    expect(pill()).toBe("Drop into Media");
    fireEvent.drop(media, { dataTransfer: dt });
    const dialog = await screen.findByRole("dialog", { name: "Drop on the map" });
    expect(within(dialog).getByRole("button", { name: "Home lab / Media", expanded: false })).toBeTruthy();
  });

  it("does not pick the only writable Room when Private is missing from a partial map", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    const { graph } = snapshot;
    vi.spyOn(source, "load").mockResolvedValue({
      ...snapshot,
      admin: false,
      graph: {
        ...graph,
        rooms: graph.rooms.filter(({ id }) => id === "sites"),
        cards: [],
        wires: graph.wires.filter(({ targetId }) => targetId === "sites"),
      },
    });
    const { call } = renderApp({ source });
    const sites = await room("Sites");
    const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
    pointAt();
    fireEvent.drop(map(), { dataTransfer: dt });
    expect(await screen.findByText(/Private is unavailable/)).toBeTruthy();
    expect(call).not.toHaveBeenCalled();
    pointAt(sites);
    dragOver(sites, dt);
    expect(pill()).toBe("Drop into Sites");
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

  it.each(["canvas", "Room"])(
    "refuses a drop on the %s while kitshn is paused, and makes nothing",
    async (where) => {
      const source = demoRoomsSource({ latencyMs: 0, live: false });
      await source.call("pause.set", { paused: true, lockdown: false });
      const { call } = renderApp({ source });
      const games = await room("Games");
      const { dt } = transfer({ files: [new File(["x"], "photo.png")] });
      const target = where === "canvas" ? map() : games;
      pointAt(target);
      dragOver(target, dt);
      expect(pill()).toBe("kitshn is paused: resume it to drop");
      expect(framed()).toEqual([]);
      fireEvent.drop(target, { dataTransfer: dt });
      expect(await screen.findByText(/kitshn is paused, so a drop makes nothing/)).toBeTruthy();
      expect(call.mock.calls.map(([name]) => name)).not.toContain("card.create");
    },
  );

  it.each(["photo.png", "index.html"])("keeps the upload Ask link for a drop of %s", async (name) => {
    const fetch = workerOps().mockImplementation(async () =>
      Response.json({ ok: false, askId: "upload 1" }, { status: 202 }),
    );
    const { call } = renderApp({ demo: false });
    const games = await room("Games");
    const { dt } = transfer({ files: [new File(["test"], name)] });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    if (name === "index.html")
      await userEvent.click(await screen.findByRole("button", { name: "Deploy Site" }));
    const link = await screen.findByRole("link", { name: /Open the request/ });
    expect(link.getAttribute("href")).toBe("/ask/upload%201");
    expect(link.parentElement?.textContent).toContain("later in Activity");
    expect(screen.getByRole("button", { name: "Check approval" })).toBeTruthy();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.delete");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("release.deploy"), expect.anything());
  });

  it("runs a drop with one choice and nothing to settle at once, and selects its card", async () => {
    const fetch = workerOps(CONFIRMED);
    const { call } = renderApp({ demo: false });
    const games = await room("Games");
    const { dt, clear } = transfer({ files: [new File(["png"], "photo.png", { type: "image/png" })] });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    // The browser empties the DataTransfer once the drop handler returns; the drop has its files already.
    clear();
    expect(framed()).toEqual([]);
    expect(await screen.findByText("Release confirmed.")).toBeTruthy();
    expect(call).toHaveBeenCalledWith("card.create", {
      name: "photo.png",
      roomId: "games",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: null, name: "photo.png" } },
      siteDrop: expect.objectContaining({ files: [expect.objectContaining({ path: "photo.png" })] }),
    });
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("release.deploy"), expect.anything());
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
    workerOps(CONFIRMED);
    const { call } = renderApp({ demo: false });
    const games = await room("Games");
    const { dt } = transfer({ files: [new File(["<h1>hi</h1>"], "index.html", { type: "text/html" })] });
    pointAt(games);
    dragOver(games, dt);
    fireEvent.drop(games, { dataTransfer: dt });
    const dialog = await screen.findByRole("dialog", { name: "Drop on the map" });
    const choices = within(dialog).getByRole("group", { name: "Make it" });
    expect(
      within(within(dialog).getByRole("group", { name: "Room" })).getByRole("button", {
        name: "Games",
        expanded: false,
      }),
    ).toBeTruthy();
    await userEvent.click(within(choices).getByRole("button", { name: /^File/ }));
    expect(within(dialog).queryByLabelText("Address (optional)")).toBeNull();
    expect(within(dialog).queryByText(/without a web link/)).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Deploy File" }));
    expect(await screen.findByText("Release confirmed.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Drop on the map" })).toBeNull();
    expect(call).toHaveBeenCalledWith(
      "card.create",
      expect.objectContaining({
        capabilities: { workload: { driver: "site", hostname: null, name: "index.html" } },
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
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.create");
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
