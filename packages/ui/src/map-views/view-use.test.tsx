// The views in the whole app: the switch, what a view may do and the way there, and a view that goes and comes back.
import { viewMemberId, type CardId, type MemberId } from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import { pauseView } from "../lib/page-questions.ts";
import { readUiPrefs, UI_PREFS_KEY } from "../lib/prefs.ts";
import { DEMO_SCREEN } from "../rooms/demo.ts";
import { viewDemoSource } from "../rooms/demo-view.ts";
import type { LiveEvent, RoomsSource } from "../rooms/source.ts";

const TABLE = "machine-table" as CardId;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

const prefs = (more: object) => localStorage.setItem(UI_PREFS_KEY, JSON.stringify(more));
const shows = (view: string) => prefs({ roomsViews: { [DEMO_SCREEN]: view }, cardViews: [TABLE] });
/** The app, on a demo that somebody else can change too. */
async function open(source: RoomsSource = viewDemoSource({ latencyMs: 0, live: false })) {
  const call = vi.spyOn(source, "call");
  let notify: (event: LiveEvent) => void = () => {};
  const { subscribe } = source;
  vi.spyOn(source, "subscribe").mockImplementation((onEvent, onLive) => {
    notify = onEvent;
    return subscribe(onEvent, onLive);
  });
  render(<App demo source={source} />);
  await screen.findByRole("navigation", { name: "Views" });
  await waitFor(() => expect(document.querySelector(".view-frame")).toBeTruthy());
  const changed = () => act(async () => notify({ type: "graph.changed", changeId: crypto.randomUUID() }));
  return { source, call, changed };
}
/** A share of this view that lets it see everything and do nothing. */
async function onlySees(source: RoomsSource, view: string) {
  const who = viewMemberId(view);
  const wire = (await source.load()).graph.wires.find((each) => each.who === who)!;
  const { id: wireId, ...rest } = wire;
  expect(await source.call("wire.set", { ...rest, wireId, level: "view" } as never)).toMatchObject({
    ok: true,
  });
}
const menu = async () => {
  await userEvent.click(screen.getByRole("button", { name: /, choose a view$/ }));
  return screen.getByRole("menu", { name: "Show the Rooms as" });
};
const inspector = () => screen.findByRole("region", { name: "Member Inspector" });

describe("the switch", () => {
  it("says which view shows, leads to what it may do, and adds a view that a card brings", async () => {
    prefs({ roomsViews: { [DEMO_SCREEN]: "map" } });
    await open();
    const choice = await menu();
    const views = within(choice).getAllByRole("menuitemradio");
    expect(views.map((each) => [each.textContent, each.getAttribute("aria-checked")])).toEqual([
      ["Map", "true"],
      ["List", "false"],
    ]);
    expect(within(choice).getByRole("group", { name: "Views that you can add" }).textContent).toContain(
      "Second map · Add",
    );
    await userEvent.click(within(choice).getByRole("menuitem", { name: "Machine table · Add" }));
    expect(await screen.findByRole("button", { name: "Machine table, choose a view" })).toBeTruthy();
    expect(readUiPrefs().cardViews).toEqual([TABLE]);
    await userEvent.click(within(await menu()).getByRole("menuitem", { name: "What Machine table may do" }));
    expect((await inspector()).textContent).toContain("Machine table");
  });
});

describe("a view that may only see", () => {
  const mouse = { button: 0, buttons: 1, pointerId: 1, pointerType: "mouse" };
  it.each([
    ["map", ".world .tile[data-card='minecraft']", ".ghost"],
    ["list", ".list-view [data-card='minecraft']", ".list-ghost"],
  ])(
    "starts no drag in the %s, and leads whoever may change that to its share",
    async (view, card, ghost) => {
      const source = viewDemoSource({ latencyMs: 0, live: false });
      await onlySees(source, view);
      shows(view);
      const { call } = await open(source);
      const from = await waitFor(() => document.querySelector<HTMLElement>(card)!);
      const machines = await screen.findByRole("region", { name: "Room Machines" });
      document.elementsFromPoint = () => [machines];
      document.elementFromPoint = () => machines;
      call.mockClear();
      fireEvent.pointerDown(from, { ...mouse, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { ...mouse, clientX: 400, clientY: 400 });
      expect(document.querySelector(ghost)).toBeNull();
      fireEvent.pointerUp(window, { ...mouse, clientX: 400, clientY: 400 });
      expect(call).not.toHaveBeenCalled();
      fireEvent.keyDown(from, { key: "Enter" });
      if (view === "list") fireEvent.click(from);
      const change = await screen.findByRole("button", {
        name: `Change what the ${view === "map" ? "Map" : "List"} may do`,
      });
      expect(change.closest(".toast")!.textContent).not.toContain("somebody with control");
      await userEvent.click(change);
      expect((await inspector()).textContent).toContain(`View: ${view === "map" ? "Map" : "List"}`);
    },
  );
});

describe("the view of a card", () => {
  it("has what it may do behind its name, and says in its bar that it is paused", async () => {
    shows(TABLE);
    await open();
    const bar = () => document.querySelector<HTMLElement>(".card-view-bar")!;
    await userEvent.click(within(bar()).getByRole("button", { name: "Pause" }));
    expect(within(bar()).getByRole("status").textContent).toMatch(/^Paused/);
    expect(within(bar()).queryByRole("button", { name: "Pause" })).toBeNull();
    // Nothing of kitshn lies over the page.
    expect(document.querySelector(".view-paused")).toBeNull();
    await userEvent.click(within(bar()).getByRole("button", { name: "Let it go on" }));
    expect(within(bar()).getByRole("button", { name: "Pause" })).toBeTruthy();
    await userEvent.click(within(bar()).getByRole("button", { name: "Machine table, what it may do" }));
    expect((await inspector()).textContent).toContain("Machine table");
    act(() => pauseView("member-of-machine-table" as MemberId, false));
  });

  it("takes back that it is gone, once an Undo brought it back", async () => {
    shows(TABLE);
    const { source, changed } = await open();
    const deleted = await source.call("card.delete", { cardId: TABLE });
    await changed();
    expect(await screen.findByText(/^The view Machine table is gone\./)).toBeTruthy();
    if (!deleted.ok) throw new Error("not deleted");
    await source.call("change.undo", { changeId: (deleted.data as { changeId: never }).changeId });
    await changed();
    await waitFor(() => expect(document.querySelector(".card-view-bar")).toBeTruthy());
    expect(screen.queryByText(/^The view Machine table is gone\./)).toBeNull();
  });

  it("lacks nothing on its card that a wider share gives", async () => {
    const source = viewDemoSource({ latencyMs: 0, live: false });
    const { graph } = await source.load();
    const who = "member-of-machine-table" as MemberId;
    const screens = graph.wires.find((wire) => wire.who === who && wire.ops?.includes("screen.open"))!;
    await source.call("wire.delete", { wireId: screens.id });
    prefs({ roomsViews: { [DEMO_SCREEN]: "list" } });
    const { changed } = await open(source);
    fireEvent.click(
      await waitFor(() => document.querySelector<HTMLElement>(`.list-view [data-card="${TABLE}"]`)!),
    );
    const section = await screen.findByRole("region", { name: "View of kitshn" });
    expect(section.textContent).toContain("does not have it");
    const { id: _id, ...wire } = screens;
    const all = { targetKind: "room", targetId: "kitshn", level: "control", ops: null } as const;
    expect(await source.call("wire.set", { ...wire, ...all, wireId: null } as never)).toMatchObject({
      ok: true,
    });
    await changed();
    await waitFor(() => expect(section.textContent).not.toContain("does not have it"));
  });
});
