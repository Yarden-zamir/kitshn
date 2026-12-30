// Two Screens that differ in everything, on one page (`access/screens`): their tiles, their views, their start and their way
// into the address. Nothing here may depend on which one came first.
import {
  AT_PAGE,
  buildGraph,
  cardTarget,
  type CardId,
  type MemberId,
  type ScreenCall,
} from "@kitshn/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_PREFS_KEY } from "../lib/prefs.ts";
import { hearScreen } from "../lib/screen-calls.ts";
import { DEMO_SCREEN, demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { WireEditor } from "../rooms/WireEditor.tsx";
import type { RoomsSource } from "../rooms/source.ts";
import { App } from "./App.tsx";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A kitshn with a second Screen: its own name, view and tiles. */
async function two(): Promise<{ readonly source: RoomsSource; readonly kitchen: CardId }> {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  const made = await source.call("card.create", {
    name: "Kitchen",
    roomId: "games" as never,
    placeId: null,
    capabilities: { screen: { views: ["list"], first: "list" } },
  });
  if (!made.ok) throw new Error(JSON.stringify(made));
  const kitchen = made.data.cardId;
  await source.saveTiles({ rooms: { games: { x: 3000, y: 2000, cols: 3 } } }, kitchen);
  return { source, kitchen };
}
const map = () => screen.queryByRole("application", { name: "Rooms map" });
const chooser = () =>
  userEvent.click(
    within(screen.getByRole("navigation", { name: "Views" })).getByRole("button", { name: /choose a view/ }),
  );
const prefs = () =>
  JSON.parse(localStorage.getItem(UI_PREFS_KEY) ?? "{}") as { screen?: string; roomsViews?: object };
const start = async (source: RoomsSource) => {
  const page = render(<App demo source={source} />);
  await screen.findByRole("region", { name: "Room Games" });
  return page;
};

describe("two Screens", () => {
  it("each show their own views and tiles, and the device remembers which one it shows", async () => {
    const { source, kitchen } = await two();
    const { unmount } = await start(source);
    expect(map()).toBeTruthy();
    await chooser();
    const screens = screen.getByRole("group", { name: "Screen of this device" });
    expect(
      within(screens)
        .getAllByRole("menuitemradio")
        .map((each) => [each.textContent, each.getAttribute("aria-checked")]),
    ).toEqual([
      ["Screen", "true"],
      ["Kitchen", "false"],
    ]);
    await userEvent.click(within(screens).getByRole("menuitemradio", { name: "Kitchen" }));
    await waitFor(() => expect(map()).toBeNull());
    expect(prefs().screen).toBe(kitchen);
    // It offers the List alone.
    await chooser();
    const menu = screen.getByRole("menu", { name: "Show the Rooms as" });
    expect(within(menu).queryByRole("menuitemradio", { name: "Map" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    unmount();
    await start(source);
    expect(map()).toBeNull();
  });

  it("name the first tab after the view where a new device starts, and after themselves elsewhere", async () => {
    const { source, kitchen } = await two();
    const names = () => {
      const tab = within(screen.getByRole("navigation", { name: "Views" })).getByRole("button", {
        name: /choose a view/,
      });
      const name = tab.querySelector(".view-tab-name")!;
      const parts = [...name.children].filter((part) => !part.classList.contains("view-tab-wide"));
      return { computer: name.textContent, phone: parts.map((part) => part.textContent).join("") };
    };
    await start(source);
    expect(names()).toEqual({ computer: "Map · Screen", phone: "Map" });
    await chooser();
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Kitchen" }));
    await waitFor(() => expect(names()).toEqual({ computer: "List · Kitchen", phone: "Kitchen" }));
    // The setting decides, and no name.
    await source.call("card.set_capability", {
      cardId: kitchen,
      capability: "screen",
      config: { views: ["list"], first: "list", start: true },
    });
    await source.call("card.set_capability", {
      cardId: DEMO_SCREEN as CardId,
      capability: "screen",
      config: {},
    });
    cleanup();
    await start(source);
    expect(names()).toEqual({ computer: "List · Kitchen", phone: "List" });
  });

  it("save a drag to the Screen that is open", async () => {
    const { source, kitchen } = await two();
    const save = vi.spyOn(source, "saveTiles");
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ screen: kitchen }));
    await source.call("card.set_capability", { cardId: kitchen, capability: "screen", config: {} });
    await start(source);
    const games = await screen.findByRole("region", { name: "Room Games" });
    expect([games.style.left, games.style.top]).toEqual(["3000px", "2000px"]);
    fireEvent.contextMenu(map()!, { clientX: 5, clientY: 5 });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Arrange Rooms" }));
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 2_000 });
    expect(new Set(save.mock.calls.map(([, id]) => id))).toEqual(new Set([kitchen]));
  });

  it("goes back to one that is there when somebody deletes the open one, and says which", async () => {
    const { source, kitchen } = await two();
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ screen: kitchen }));
    await source.call("card.delete", { cardId: kitchen });
    await start(source);
    expect(
      await screen.findByText(/^The Screen of this device is not here any more. It shows “Screen” now/),
    ).toBeTruthy();
    expect(prefs().screen).toBeNull();
    expect(map()).toBeTruthy();
  });

  it("opens the one in the address without the bars, for this page alone, with a way out", async () => {
    const { source, kitchen } = await two();
    window.history.replaceState(null, "", `/?screen=${kitchen}&bars=off`);
    await start(source);
    expect(map()).toBeNull();
    expect(prefs().screen ?? null).toBeNull();
    expect(document.querySelector(".shell")!.classList.contains("no-bars")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Show the bars" }));
    expect(document.querySelector(".shell")!.classList.contains("no-bars")).toBe(false);
    // The display hides them again without the link.
    await userEvent.click(screen.getByRole("button", { name: "Hide the bars" }));
    expect(document.querySelector(".shell")!.classList.contains("no-bars")).toBe(true);
    expect(window.location.search).toBe(`?screen=${kitchen}&bars=off`);
  });

  it("makes another one with the tiles of the open one, if somebody wants that", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    await source.saveTiles({ rooms: { games: { x: 700, y: 900, cols: 3 } } }, DEMO_SCREEN as CardId);
    const save = vi.spyOn(source, "saveTiles");
    await start(source);
    await chooser();
    await userEvent.click(screen.getByRole("menuitem", { name: "New Screen…" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New Screen" }));
    // Another page changes the open Screen, and this one has not heard of it.
    await source.saveTiles({ rooms: { games: { x: 710, y: 900, cols: 3 } } }, DEMO_SCREEN as CardId);
    save.mockClear();
    await userEvent.type(dialog.getByLabelText("Name"), "Wall");
    await userEvent.click(dialog.getByRole("button", { name: "Make it" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]).toMatchObject([{ rooms: { games: { x: 710, y: 900 } } }, expect.any(String)]);
    const [[, wall]] = save.mock.calls as unknown as [[unknown, string]];
    // It is for another device, so this one stays where it is, and the link comes at once.
    const ready = within(await screen.findByRole("dialog", { name: "Wall is ready" }));
    expect(prefs().screen ?? null).toBeNull();
    await userEvent.click(ready.getByRole("button", { name: /^Copy the link that shows Wall/ }));
    expect(await navigator.clipboard.readText()).toContain(`?screen=${wall}&bars=off`);
    await userEvent.click(ready.getByRole("button", { name: "Done" }));
    // With two of them, the first tab says which one this is.
    const views = within(screen.getByRole("navigation", { name: "Views" }));
    expect(views.getByRole("button", { name: "Map · Screen, choose a view" })).toBeTruthy();
  });

  it("changes its settings on its card, and hands over the start", async () => {
    const { source, kitchen } = await two();
    const call = vi.spyOn(source, "call");
    window.history.replaceState(null, "", "/");
    await start(source);
    act(() =>
      hearScreen(
        {
          type: "screen.do",
          call: "c",
          screen: DEMO_SCREEN as CardId,
          from: { id: "bot" as MemberId, name: "Helper" },
          does: { open: { cardId: kitchen } },
          asks: null,
        } as ScreenCall,
        () => {},
      ),
    );
    const settings = within(await screen.findByRole("region", { name: "Screen" }));
    // One view stays, whatever somebody presses.
    expect((settings.getByLabelText("List") as HTMLInputElement).disabled).toBe(true);
    await userEvent.click(settings.getByLabelText("Map"));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith("card.set_capability", {
        cardId: kitchen,
        capability: "screen",
        config: { first: "list" },
      }),
    );
    call.mockClear();
    await userEvent.click(settings.getByLabelText("Devices that chose no Screen show this one"));
    await waitFor(() =>
      expect(
        call.mock.calls.filter(([name]) => name === "card.set_capability").map(([, input]) => input),
      ).toMatchObject([
        { cardId: kitchen, config: { start: true } },
        { cardId: DEMO_SCREEN, config: {} },
      ]),
    );
  });
});

it("shows no status on the panel of a Screen, and goes back to Health after a call from outside", async () => {
  const { source, kitchen } = await two();
  window.history.replaceState(null, "", "/#health");
  render(<App demo source={source} />);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^Health/ }).getAttribute("aria-current")).toBe("page"),
  );
  await screen.findByRole("region", { name: "Room Games", hidden: true });
  const from = { id: "bot" as MemberId, name: "Helper" };
  const call = { type: "screen.do", call: "c", screen: DEMO_SCREEN as CardId, from, asks: null };
  act(() => hearScreen({ ...call, does: { open: { cardId: kitchen } } } as ScreenCall, () => {}));
  const settings = await screen.findByRole("region", { name: "Screen" });
  expect(settings.closest(".card-panel")!.textContent).not.toContain("Status unknown");
  await userEvent.click(screen.getByRole("button", { name: "Back to Health" }));
  expect(window.location.hash).toBe("#health");
  expect(screen.queryByRole("region", { name: "Screen" })).toBeNull();
});

it("opens what an agent sends on this page alone, and names who did", async () => {
  const { source } = await two();
  await start(source);
  const reply = vi.fn();
  const from = { id: "bot" as MemberId, name: "Helper" };
  const send = (does: ScreenCall["does"]) =>
    act(() =>
      hearScreen(
        { type: "screen.do", call: "c", screen: DEMO_SCREEN as CardId, from, does, asks: null },
        reply,
      ),
    );
  send({ open: { cardId: "minecraft" as CardId } });
  expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ result: "opened" }));
  expect(await screen.findByText("Helper opened minecraft")).toBeTruthy();
  send({ open: { cardId: "not-there" as CardId } });
  expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ result: "refused" }));
  send({ open: { history: "all" } });
  expect(await screen.findByRole("dialog", { name: "History" })).toBeTruthy();
});

it("proposes to ask first where somebody shares a Screen with an agent, and never overrides their choice", async () => {
  const demo = demoGraph(Date.now());
  const agent = {
    kind: "leaf",
    id: "helper",
    name: "helper",
    verifier: "token",
    externalId: "helper",
  } as const;
  const graph = buildGraph({ ...demo, members: [...demo.members, agent as never] });
  const onSend = vi.fn();
  const editor = (cardId: string) => (
    <WireEditor
      key={cardId}
      graph={graph}
      target={cardTarget(cardId as CardId)}
      wire={null}
      level="view"
      now={Date.now()}
      memberIcon={() => "person"}
      onSend={onSend}
      onClose={() => {}}
    />
  );
  const choose = async (name: string) => {
    const [search] = screen.getAllByRole("searchbox");
    await userEvent.clear(search!);
    await userEvent.type(search!, name);
    await userEvent.click((await screen.findAllByRole("button", { name: new RegExp(`^${name}`) }))[0]!);
  };
  const asks = () =>
    within(screen.getByRole("group", { name: "Asks" })).getByRole("button", { pressed: true }).textContent;
  const { rerender } = render(editor(DEMO_SCREEN));
  await choose("helper");
  await userEvent.click(screen.getByText("Operations, approval and passkey"));
  expect(asks()).toBe("The person at the page");
  await userEvent.click(screen.getByRole("button", { name: "Add Wire" }));
  expect(onSend.mock.calls[0]![0]).toMatchObject({ input: { who: "helper", level: "use", asks: AT_PAGE } });
  // Any other card, and a person on a Screen, get no such proposal.
  rerender(editor("docs"));
  await choose("helper");
  await userEvent.click(screen.getByText("Operations, approval and passkey"));
  expect(asks()).toBe("Runs at once");
});
