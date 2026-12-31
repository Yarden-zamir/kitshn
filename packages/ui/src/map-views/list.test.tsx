// The List in the page: what it shows, what it asks for, and what this device remembers of it.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { writePlace } from "../lib/place.ts";
import { UI_PREFS_KEY } from "../lib/prefs.ts";
import { viewMemberId } from "@kitshn/core/client";
import { DEMO_SCREEN, demoRoomsSource } from "../rooms/demo.ts";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  localStorage.setItem(
    UI_PREFS_KEY,
    JSON.stringify({ roomsViews: { [DEMO_SCREEN]: "list" }, knowsViews: true }),
  );
});
afterEach(() => vi.restoreAllMocks());

const renderApp = async ({ moves = false } = {}) => {
  const source = demoRoomsSource({ latencyMs: 0, live: false, moves });
  const call = vi.spyOn(source, "call");
  render(<App demo source={source} />);
  await room("Games");
  return { call };
};
const room = (name: string) => screen.findByRole("region", { name: `Room ${name}` });
const row = (id: string) => document.querySelector<HTMLElement>(`.list-view [data-card="${id}"]`)!;
const roomOf = (id: string) => row(id).closest("section")!.getAttribute("aria-label");
const line = (id: string) => row(id).querySelector(".list-line")?.textContent ?? "";
const dot = (id: string) => row(id).querySelector(".list-led")?.className ?? "";
const hold = (key: "{Meta>}" | "{Control>}", target: Element) => {
  const user = userEvent.setup();
  return user
    .keyboard(key)
    .then(() => user.click(target))
    .then(() => user.keyboard(key.replace("{", "{/").replace(">", "")));
};
const bar = () => screen.queryByRole("toolbar", { name: "Selection" });
const heading = (id: string) => document.querySelector<HTMLElement>(`[data-head="${id}"]`)!;
const openRooms = () =>
  [...document.querySelectorAll<HTMLElement>('[data-stop="room"][aria-expanded="true"]')].length;
const picked = () =>
  [...document.querySelectorAll<HTMLElement>('.list-view [aria-pressed="true"]')].map(
    (el) => el.dataset["card"],
  );

describe("the hint of the switch", () => {
  const phone = async () => {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ roomsViews: { [DEMO_SCREEN]: "list" } }));
    vi.spyOn(window.screen, "width", "get").mockReturnValue(390);
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: /max-width|coarse/.test(query),
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    await renderApp();
  };

  it("opens the choice, and does not come back", async () => {
    await phone();
    await userEvent.click(screen.getByRole("button", { name: /^Your Rooms as a list/ }));
    expect(screen.getByRole("menu", { name: "Show the Rooms as" })).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();
    expect(JSON.parse(localStorage.getItem(UI_PREFS_KEY)!).knowsViews).toBe(true);
  });
});

describe("a refusal that names the next step", () => {
  it("offers it as a button to whoever tried, and names no operation", async () => {
    const { call } = await renderApp();
    const needs = {
      what: "kitshn does not have example.org yet.",
      where: "https://dash.cloudflare.com",
      next: "Add it.",
      call: { op: "domains.add", input: { name: "example.org" } },
    };
    call.mockResolvedValue({ ok: false, error: { code: "refused", message: "Use domains.add.", needs } });
    const machines = await room("Machines");
    document.elementsFromPoint = () => [machines];
    document.elementFromPoint = () => machines;
    const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 10, clientY: 10 };
    const there = { ...mouse, clientX: 200, clientY: 200 };
    fireEvent.pointerDown(row("minecraft"), mouse);
    fireEvent.pointerMove(window, there);
    fireEvent.pointerUp(window, there);
    expect(await screen.findByRole("button", { name: "Fix this" })).toBeTruthy();
    expect(screen.getByText(needs.what)).toBeTruthy();
    expect(screen.queryByText(/domains\.add/)).toBeNull();
  });
});

describe("the sign beside a problem", () => {
  it("opens the note of kitshn, and stands beside nothing that is well", async () => {
    await renderApp();
    const signs = screen.getAllByRole("button", { name: /^What to do: riffle, / });
    expect(signs).toHaveLength(1);
    await userEvent.click(signs[0]!);
    const note = screen.getByRole("dialog", { name: "riffle" });
    expect(within(note).getByRole("button", { name: /^Copy all/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^What to do: handbook/ })).toBeNull();
  });
});

describe("the icon of a row", () => {
  const icon = (id: string) => row(id).querySelector<HTMLImageElement>(".list-icon img");

  it("is the one of its website, which the List asks for itself", async () => {
    await renderApp();
    await waitFor(() => expect(icon("riffle")?.src ?? "").toMatch(/^data:image/));
    // A page with no icon of its own, and a machine.
    expect(icon("studio")).toBeNull();
    expect(icon("pi")).toBeNull();
    fireEvent.error(icon("riffle")!);
    expect(icon("riffle")).toBeNull();
    expect(row("riffle").querySelector(".list-icon .icon")).not.toBeNull();
  });

  it("is the one of its kind where this browser hides the icons of websites", async () => {
    const prefs = { roomsViews: { [DEMO_SCREEN]: "list" }, knowsViews: true, favicons: false };
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
    await renderApp();
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(document.querySelectorAll(".list-view .list-icon img")).toHaveLength(0);
  });
});

describe("the website of a card", () => {
  const large = {
    version: 1,
    rooms: {},
    windows: {},
    display: {},
    slots: { "card:riffle": { col: 0, row: 0, w: 3, h: 2 } },
  };
  const shown = () =>
    [...document.querySelectorAll(".list-view .card-preview")].map(
      (each) => each.closest("li")!.querySelector<HTMLElement>("[data-card]")!.dataset["card"],
    );

  it("shows below its row where the Map shows it, also where an older List hid them all", async () => {
    localStorage.setItem("kitshn-layout-demo", JSON.stringify(large));
    writePlace("list", { previews: false });
    await renderApp();
    await waitFor(() => expect(shown()).toEqual(["riffle"]));
  });

  it("is its picture where it has one, and the website itself only where it has none", async () => {
    const slot = { col: 0, row: 0, w: 3, h: 2 };
    // Both run as a website on the Map, and only one has a picture.
    const display = { "card:docs": { livePreview: "on" } };
    localStorage.setItem(
      "kitshn-layout-demo",
      JSON.stringify({ ...large, display, slots: { "card:riffle": slot, "card:docs": slot } }),
    );
    await renderApp();
    const at = (id: string) => row(id).closest("li")!.querySelector(".card-preview");
    await waitFor(() => expect(at("docs")?.querySelector("img")).toBeTruthy());
    await waitFor(() => expect(at("riffle")?.querySelector(".site-page")).toBeTruthy());
    expect(at("docs")!.querySelector(".site-page")).toBeNull();
  });

  it("opens the card with a press on its website", async () => {
    localStorage.setItem("kitshn-layout-demo", JSON.stringify(large));
    await renderApp();
    await waitFor(() => expect(shown()).toEqual(["riffle"]));
    await userEvent.click(document.querySelector(".list-preview")!);
    expect(await screen.findByRole("heading", { name: "riffle" })).toBeTruthy();
  });
});

describe("the switch", () => {
  it("shows the Rooms as Map or List, and keeps the choice on this device", async () => {
    await renderApp();
    expect(screen.queryByRole("application", { name: "Rooms map" })).toBeNull();
    const views = screen.getByRole("navigation", { name: "Views" });
    await userEvent.click(within(views).getByRole("button", { name: /^List/ }));
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Map" }));
    expect(await screen.findByRole("application", { name: "Rooms map" })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(UI_PREFS_KEY)!).roomsViews[DEMO_SCREEN]).toBe("map");
  });

  it("falls back to a view of kitshn when the card of the chosen view is gone", async () => {
    localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({ roomsViews: { [DEMO_SCREEN]: "a-card-that-is-gone" } }),
    );
    render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
    expect(await screen.findByRole("application", { name: "Rooms map" })).toBeTruthy();
  });
});

describe("what the page asks of the open view", () => {
  const palette = async (entry: string) => {
    await userEvent.keyboard("{Meta>}k{/Meta}");
    await userEvent.keyboard(entry);
    await userEvent.click((await screen.findAllByRole("option", { name: new RegExp(entry) }))[0]!);
  };

  it.each([
    ["Fit map", "Fit"],
    ["Arrange Rooms", "Arrange Rooms"],
    ["Lens: Links", "lenses"],
  ])("stays in the List for %s, and says that it does not know it", async (entry, word) => {
    await renderApp();
    await palette(entry);
    expect(await screen.findByText(`List does not know “${word}”. Choose another view for it.`)).toBeTruthy();
    expect(row("minecraft")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(UI_PREFS_KEY)!).roomsViews[DEMO_SCREEN]).toBe("list");
  });

  it("goes to the Map when that is open", async () => {
    localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({ roomsViews: { [DEMO_SCREEN]: "map" }, knowsViews: true }),
    );
    await renderApp();
    await palette("Arrange Rooms");
    expect(await screen.findByText(/^Arranged \d+ Rooms\.$/)).toBeTruthy();
    await palette("Lens: Links");
    expect(document.querySelector(".lens-edges")).not.toBeNull();
  });

  it("gives access to the Room under a Member that somebody drags in from the Who panel", async () => {
    const { call } = await renderApp();
    await userEvent.click(screen.getByRole("button", { name: "Who" }));
    const members = within(await screen.findByRole("listbox", { name: "Members" }));
    const games = await room("Games");
    document.elementsFromPoint = () => [games];
    fireEvent.pointerDown(members.getByRole("option", { name: /^dana/ }), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 400 });
    expect(games.classList.contains("over")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 400, clientY: 400 });
    expect(games.classList.contains("over")).toBe(false);
    expect(call).toHaveBeenCalledWith(
      "wire.set",
      expect.objectContaining({ targetKind: "room", targetId: "games", who: "dana", level: "view" }),
    );
  });
});

describe("what a card says", () => {
  it("takes the state and the words from Health", async () => {
    await renderApp();
    expect([dot("pr-88"), line("pr-88")]).toEqual(["list-led problem", "Ran out of memory and stopped"]);
    expect(dot("riffle")).toBe("list-led attention");
  });

  it("is never louder than Health: as many cards to fix now as the Health tab counts", async () => {
    await renderApp();
    fireEvent.click(heading("games"), { altKey: true });
    const red = [...document.querySelectorAll(".list-sums .list-led.problem")].reduce(
      (sum, dot) => sum + Number.parseInt(dot.parentElement!.textContent!, 10),
      0,
    );
    expect(red).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: `Health, ${red} need attention` })).toBeTruthy();
  });

  it("shows no state where nothing watches the card, and never repeats the name", async () => {
    await renderApp();
    expect([dot("notes-page"), line("notes-page")]).toEqual(["", "File"]);
    expect(line("place-edge")).toBe("");
  });

  it("shows a waiting move where the card is and where it goes, with the request behind both", async () => {
    await renderApp({ moves: true });
    const request = /^Moves to Sites.*: open the request$/;
    // The requests of the viewer load after the Rooms.
    const sticker = await within(await room("Games")).findByRole("button", { name: request });
    expect(sticker.textContent).toContain("Sites");
    expect(
      await within(await room("Sites")).findByRole("button", { name: /^minecraft, Moves to Sites/ }),
    ).toBeTruthy();
    await userEvent.click(sticker);
    expect(await screen.findByRole("dialog", { name: "Pending move" })).toBeTruthy();
  });
});

describe("Rooms", () => {
  it("fold, and stay folded after a reload", async () => {
    await renderApp();
    await userEvent.click(
      within(await room("Games")).getByRole("button", { name: /^Games/, expanded: true }),
    );
    expect(row("minecraft")).toBeNull();
    cleanup();
    await renderApp();
    expect(row("minecraft")).toBeNull();
  });

  it("open with their Folder for a card that a link names", async () => {
    window.history.replaceState(null, "", "/#card/photos");
    await renderApp();
    await waitFor(() => expect(row("photos")).toBeTruthy());
  });

  it("are found by their name, with all their cards", async () => {
    await renderApp();
    await userEvent.click(screen.getByRole("button", { name: "Search cards" }));
    await userEvent.keyboard("games");
    await waitFor(() => expect(screen.getByText("1 Room, 1 card found")).toBeTruthy());
    expect(row("minecraft")).toBeTruthy();
  });
});

/** What the frame hands on from the page. Both views go through it, so a path that gets lost there is lost in both. */
describe.each(["map", "list"])("the frame around the view %s", (view) => {
  const menu = async (item: string, id = "minecraft") => {
    localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({ roomsViews: { [DEMO_SCREEN]: view }, knowsViews: true }),
    );
    const { call } = await renderApp();
    fireEvent.contextMenu(document.querySelector(`.map-host [data-card="${id}"]`)!, {
      clientX: 5,
      clientY: 5,
    });
    await userEvent.click(await screen.findByRole("menuitem", { name: item }));
    return { call };
  };

  it("opens the wizard for somebody new from the access of a card", async () => {
    await menu("Access Matrix");
    const matrix = within(await screen.findByRole("dialog", { name: "Access for minecraft" }));
    await userEvent.click(matrix.getByRole("button", { name: "Add a Member at VIEW" }));
    await userEvent.click(await screen.findByRole("button", { name: "+ Someone new…" }));
    expect(await screen.findByRole("dialog", { name: /^Add someone/ })).toBeTruthy();
  });

  it("opens the history of a card", async () => {
    await menu("View history");
    expect(await screen.findByRole("heading", { name: "Activity" })).toBeTruthy();
  });

  it("opens the icons of a card", async () => {
    await menu("Change icon…");
    expect(await screen.findByRole("dialog", { name: "Card icon" })).toBeTruthy();
  });

  it("deletes a card", async () => {
    const { call } = await menu("Delete card");
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.delete", { cardId: "minecraft" }, { view: viewMemberId(view) }),
    );
  });

  it("asks before it deletes a card whose app still runs", async () => {
    const { call } = await menu("Delete card", "riffle");
    expect(await screen.findByRole("dialog", { name: /riffle/ })).toBeTruthy();
    expect(call.mock.calls.map(([name]) => name)).not.toContain("card.delete");
  });
});

describe("all Rooms at once", () => {
  it("fold and open with Alt, and one Room alone without it", async () => {
    await renderApp();
    const rooms = openRooms();
    expect(rooms).toBeGreaterThan(2);
    await userEvent.click(heading("games"));
    expect(openRooms()).toBe(rooms - 1);
    // The Room that somebody presses decides: this one is closed, so all open.
    fireEvent.click(heading("games"), { altKey: true });
    expect(openRooms()).toBe(rooms);
    fireEvent.click(heading("games"), { altKey: true });
    expect(openRooms()).toBe(0);
  });

  it("fold when somebody holds the arrow, and the click at its end opens nothing again", async () => {
    await renderApp();
    const at = { pointerId: 1, pointerType: "touch", button: 0, clientX: 0, clientY: 0 };
    const press = (target: HTMLElement, time: number, clientX = 0) => {
      fireEvent.pointerDown(target, { ...at, clientX });
      act(() => {
        vi.advanceTimersByTime(time);
      });
      fireEvent.pointerUp(target, { ...at, clientX });
      fireEvent.click(target, { detail: 1 });
      act(() => {
        vi.advanceTimersByTime(500);
      });
    };
    const rooms = openRooms();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      press(heading("games"), 500);
      expect(openRooms()).toBe(0);
      press(heading("games"), 100);
      expect(openRooms()).toBe(1);
      // Beside the arrow it is a slow press on the name.
      press(heading("games"), 500, 120);
      expect(openRooms()).toBe(0);
      press(heading("games"), 500);
      expect(openRooms()).toBe(rooms);
    } finally {
      vi.useRealTimers();
    }
  });

  it("have an entry in the menu of a Room, and none in the menu of a Folder", async () => {
    await renderApp();
    await userEvent.click(screen.getByRole("button", { name: "Games actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Fold all Rooms" }));
    await waitFor(() => expect(openRooms()).toBe(0));
    await userEvent.click(screen.getByRole("button", { name: "Games actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Unfold all Rooms" }));
    await waitFor(() => expect(openRooms()).toBeGreaterThan(2));
    const folder = document.querySelector<HTMLElement>('[data-stop="folder"]')!;
    fireEvent.contextMenu(folder, { clientX: 5, clientY: 5 });
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /fold all Rooms/i })).toBeNull();
  });
});

describe("the selection", () => {
  it("starts with a card, and its last one ends it", async () => {
    await renderApp();
    expect(bar()).toBeNull();
    await hold("{Meta>}", row("pi"));
    expect(bar()!.textContent).toContain("1 selected");
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(row("pi"));
    expect(bar()).toBeNull();
  });

  it("takes the cards that show with All, and All is gone while it has them", async () => {
    await renderApp();
    await userEvent.click(heading("games"));
    await hold("{Control>}", row("pi"));
    const shown = [...document.querySelectorAll<HTMLElement>(".list-view [data-card]")];
    await userEvent.click(within(bar()!).getByRole("button", { name: "Select all" }));
    expect(picked()).toHaveLength(shown.length);
    expect(within(bar()!).queryByRole("button", { name: "Select all" })).toBeNull();
    await userEvent.click(heading("games"));
    expect(picked()).not.toContain("minecraft");
    expect(within(bar()!).getByRole("button", { name: "Select all" })).toBeTruthy();
  });

  it("takes every card of a long Room with All and shows them, and leaves out a folded Room", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const { load } = source;
    const long = Array.from({ length: 14 }, (_, n) => `long-${n}`);
    vi.spyOn(source, "load").mockImplementation(async () => {
      const all = await load();
      const like = all.graph.cards.find(({ id }) => id === "notes-page")!;
      const cards = long.map((id) => ({ ...like, id, name: id, roomId: "games" }) as typeof like);
      return { ...all, graph: { ...all.graph, cards: [...all.graph.cards, ...cards] } };
    });
    render(<App demo source={source} />);
    await room("Games");
    await userEvent.click(heading("machines"));
    expect(row("long-0")).toBeTruthy();
    expect(within(await room("Games")).getByRole("button", { name: /^Show \d+ more$/ })).toBeTruthy();
    await hold("{Meta>}", row("long-0"));
    await userEvent.click(within(bar()!).getByRole("button", { name: "Select all" }));
    expect(picked()).toEqual(expect.arrayContaining(long));
    expect(heading("machines").getAttribute("aria-expanded")).toBe("false");
    // The bar counts what shows as picked, so nothing is picked out of sight.
    expect(bar()!.textContent).toContain(`${picked().length} selected`);
    await userEvent.click(heading("machines"));
    expect(picked()).not.toContain("pi");
  });

  it("takes them with the key too, and leaves the key to a text field", async () => {
    await renderApp();
    await userEvent.keyboard("{Meta>}a{/Meta}");
    expect(picked().length).toBeGreaterThan(3);
    await userEvent.keyboard("{Escape}");
    expect(bar()).toBeNull();
    const field = document.body.appendChild(document.createElement("input"));
    field.focus();
    await userEvent.keyboard("{Meta>}a{/Meta}");
    expect(bar()).toBeNull();
    field.remove();
  });
});

describe("the panel of several picked cards", () => {
  const picks = async () => {
    await renderApp();
    await hold("{Meta>}", row("pi"));
    await userEvent.click(row("studio"));
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    return screen.findByRole("dialog", { name: "2 cards selected" });
  };

  it("leaves them picked when it closes without a change", async () => {
    const panel = await picks();
    await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("toolbar", { name: "Selection" }).textContent).toContain("2 selected");
    expect(picked()).toEqual(["pi", "studio"]);
  });

  it("follows what somebody picks beside it", async () => {
    await picks();
    await userEvent.click(row("minecraft"));
    expect(await screen.findByRole("dialog", { name: "3 cards selected" })).toBeTruthy();
    await userEvent.click(row("minecraft"));
    await userEvent.click(row("studio"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(picked()).toEqual(["pi"]);
  });
});

describe("a press that became something else", () => {
  const pointer = (type: string) => ({
    pointerId: 1,
    pointerType: type,
    button: 0,
    buttons: 1,
    clientX: 10,
    clientY: 10,
  });

  it("does not swallow the next Enter after a card was dragged to another Room", async () => {
    const { call } = await renderApp();
    const machines = await room("Machines");
    document.elementsFromPoint = () => [machines];
    document.elementFromPoint = () => machines;
    fireEvent.pointerDown(row("minecraft"), pointer("mouse"));
    fireEvent.pointerMove(window, { ...pointer("mouse"), clientX: 200, clientY: 200 });
    fireEvent.pointerUp(window, { ...pointer("mouse"), clientX: 200, clientY: 200 });
    await waitFor(() => expect(roomOf("minecraft")).toBe("Room Machines"));
    expect(call.mock.calls.filter(([name]) => name === "card.move")).toHaveLength(1);
    row("minecraft").focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "minecraft" })).toBeTruthy();
  });

  it("does not swallow the next key after a long press picked a card, nor take it back with a late click", async () => {
    await renderApp();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.pointerDown(row("minecraft"), pointer("touch"));
      act(() => {
        vi.advanceTimersByTime(500);
      });
      fireEvent.pointerUp(row("minecraft"), pointer("touch"));
      act(() => {
        vi.advanceTimersByTime(50);
      });
      fireEvent.click(row("minecraft"), { detail: 1 });
      expect(picked()).toEqual(["minecraft"]);
      fireEvent.click(row("minecraft"), { detail: 0 });
      expect(picked()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the focus", () => {
  it("goes back to the Room after its menu, and after a new Folder", async () => {
    await renderApp();
    const more = () => screen.getByRole("button", { name: "Games actions" });
    await userEvent.click(more());
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(more());
    await userEvent.click(more());
    await userEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    await screen.findByRole("button", { name: /^New folder/, expanded: false });
    expect(document.activeElement).toBe(more());
  });

  it("stays on the card that starts a selection from its menu, and comes back there with its end", async () => {
    await renderApp();
    row("pi").focus();
    await userEvent.keyboard("{ContextMenu}");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Select" }));
    await waitFor(() => expect(picked()).toEqual(["pi"]));
    expect(document.activeElement).toBe(row("pi"));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(row("pi"));
  });

  it("closes the access of a card with Escape", async () => {
    await renderApp();
    fireEvent.contextMenu(row("minecraft"), { clientX: 5, clientY: 5 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Access Matrix" }));
    (await screen.findByRole("dialog", { name: "Access for minecraft" })).focus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("somebody with nothing shared", () => {
  it("reads one message", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const { load } = source;
    vi.spyOn(source, "load").mockImplementation(async () => {
      const all = await load();
      return { ...all, admin: false, graph: { ...all.graph, rooms: [], cards: [], wires: [] } };
    });
    render(<App demo source={source} />);
    expect(await screen.findByText("Nothing is shared with you yet.")).toBeTruthy();
    expect(screen.queryByText("No cards yet.")).toBeNull();
  });
});

describe("the keyboard", () => {
  it.each([["{Shift>}{F10}{/Shift}"], ["{ContextMenu}"]])(
    "opens the menu of a card and of a Room with %s",
    async (keys) => {
      await renderApp();
      row("minecraft").focus();
      await userEvent.keyboard(keys);
      expect(await screen.findByRole("menu", { name: "minecraft actions" })).toBeTruthy();
      await userEvent.keyboard("{Escape}");
      document.querySelector<HTMLElement>('[data-head="games"]')!.focus();
      await userEvent.keyboard(keys);
      expect(await screen.findByRole("menu", { name: "Room Games actions" })).toBeTruthy();
    },
  );

  const list = () => document.querySelector<HTMLElement>(".list-rooms")!;
  const inTabOrder = () =>
    [...list().querySelectorAll<HTMLElement>("button")].filter((b) => b.tabIndex === 0);

  it("goes through the List as one Tab stop, with the buttons of the line where it stands", async () => {
    await renderApp({ moves: true });
    const lines = new Set(inTabOrder().map((each) => each.closest(".list-card, .list-head, .list-all")));
    expect(lines.size).toBe(1);
    row("riffle").focus();
    const visit = screen.getByRole("button", { name: "Visit riffle" });
    const sign = screen.getByRole("button", { name: /^What to do: riffle, / });
    expect(inTabOrder()).toEqual([row("riffle"), sign, visit]);
    await userEvent.tab();
    await userEvent.tab();
    expect(document.activeElement).toBe(visit);
    await userEvent.keyboard("{ArrowDown}");
    const next = document.activeElement as HTMLElement;
    expect(next.dataset["stop"]).toBeDefined();
    expect(next).not.toBe(row("riffle"));
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(row("riffle"));
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(list().contains(document.activeElement)).toBe(false);
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(visit);
  });

  it("reaches the sticker of a move that waits", async () => {
    await renderApp({ moves: true });
    const sticker = list().querySelector<HTMLElement>(".list-card:not(.coming) .list-waits")!;
    const card = sticker.closest("li")!.querySelector<HTMLElement>("[data-card]")!;
    card.focus();
    // The "!" of a card with a problem comes before it.
    await userEvent.tab();
    await userEvent.tab();
    expect(document.activeElement).toBe(sticker);
  });

  it("stands on a line that shows after a fold, and every card stays a button in a list", async () => {
    await renderApp();
    row("minecraft").focus();
    fireEvent.click(document.querySelector('[data-head="games"]')!);
    expect(inTabOrder().length).toBeGreaterThan(0);
    for (const card of list().querySelectorAll("[data-card]")) {
      expect(card.tagName).toBe("BUTTON");
      expect(card.closest("ul > li")).not.toBeNull();
    }
  });

  it("opens a card with Enter", async () => {
    await renderApp();
    row("minecraft").focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "minecraft" })).toBeTruthy();
  });
});

describe("cards", () => {
  it("start in the Room whose menu asks for one, in one dialog", async () => {
    await renderApp();
    await userEvent.click(screen.getByRole("button", { name: "Games actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "New card here" }));
    const dialogs = await screen.findAllByRole("dialog");
    expect(dialogs).toHaveLength(1);
    const where = within(dialogs[0]!).getByRole("group", { name: "Room" });
    expect(within(where).getByRole("button", { name: "Games" })).toBeTruthy();
  });

  it("open with a press, and get the focus back when their panel closes", async () => {
    await renderApp();
    await userEvent.click(row("minecraft"));
    expect(await screen.findByRole("dialog", { name: "minecraft" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(row("minecraft")));
  });

  it("are picked one after the other with the keyboard, and the menu of one acts on all", async () => {
    await renderApp();
    row("notes-page").focus();
    await userEvent.keyboard(" {ArrowDown} {ArrowDown} ");
    expect(picked()).toHaveLength(3);
    expect(document.activeElement).toBe(row(picked().at(-1)!));
    fireEvent.contextMenu(row("notes-page"), { clientX: 5, clientY: 5 });
    expect(screen.getByRole("menuitem", { name: "Move 3 cards to…" })).toBeTruthy();
  });

  it("move to another Room through the calls of the Map, and one Undo takes all back", async () => {
    const { call } = await renderApp();
    await hold("{Meta>}", row("pi"));
    await userEvent.click(row("studio"));
    await userEvent.click(screen.getByRole("button", { name: "Move to…" }));
    // A closed list of Rooms keeps the selection.
    await userEvent.keyboard("{Escape}");
    expect(picked()).toEqual(["pi", "studio"]);
    // A phone has no Escape, so the way out is a button.
    await userEvent.click(screen.getByRole("button", { name: "Move to…" }));
    const asks = (await screen.findByRole("group", { name: "Move to" })).closest<HTMLElement>("dialog")!;
    await userEvent.click(within(asks).getByRole("button", { name: "Cancel" }));
    expect(picked()).toEqual(["pi", "studio"]);
    expect(call.mock.calls.filter(([name]) => name === "card.move")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Move to…" }));
    const rooms = await screen.findByRole("group", { name: "Move to" });
    await userEvent.click(within(rooms).getByRole("button", { name: /^Stores/ }));
    await waitFor(() => expect([roomOf("pi"), roomOf("studio")]).toEqual(["Room Stores", "Room Stores"]));
    expect(call.mock.calls.filter(([name]) => name === "card.move")).toHaveLength(2);
    const said = (await screen.findByText("Moved 2 cards to Stores.")).closest<HTMLElement>(".toast")!;
    await userEvent.click(within(said).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect([roomOf("pi"), roomOf("studio")]).toEqual(["Room Machines", "Room Machines"]));
  });
});
