import type { CardId } from "@kitshn/core/client";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { App } from "../app/App.tsx";
import type { SiteChange, SitesSource, SiteTimeView, WaitingWork } from "../viewers/active-site.ts";
import { demoGraph, demoRoomsSource } from "./demo.ts";
import { EMPTY_LAYOUT } from "./grid.ts";
import { SiteTime } from "./SiteTime.tsx";

const NOW = Date.now();
const open: SiteChange = {
  change: 4,
  kind: "back",
  state: "open",
  to: NOW - 600_000,
  by: "dana",
  startedAt: NOW - 60_000,
  endedAt: NOW - 50_000,
  undo: { at: NOW - 60_000, until: NOW + 1_000_000 },
  problem: null,
  shapeProblem: null,
  missing: null,
};

function show(last: SiteChange | null, more: { unable?: string; waiting?: WaitingWork[] } = {}) {
  let view: SiteTimeView = { unable: more.unable ?? null, earliest: NOW - 2_592_000_000, last };
  const sites = {
    time: vi.fn(async () => view),
    waiting: vi.fn(async () => more.waiting ?? []),
    goBack: vi.fn<SitesSource["goBack"]>(async () => {
      view = { ...view, last: { ...open, state: "restoring", endedAt: null, undo: null } };
    }),
    undoGoBack: vi.fn<SitesSource["undoGoBack"]>(async () => {}),
    decideWaiting: vi.fn<SitesSource["decideWaiting"]>(async () => {}),
  };
  const page = (liveTick: number) => (
    <SiteTime
      cardId={"lunch" as CardId}
      sites={sites as unknown as SitesSource}
      viewer="you"
      liveTick={liveTick}
      now={NOW}
    />
  );
  const { rerender } = render(page(0));
  let ticks = 0;
  return {
    sites,
    /** The Worker takes a step and tells the open tabs. */
    set(next: SiteChange) {
      view = { ...view, last: next };
      rerender(page(++ticks));
    },
  };
}

it("sends the time that the dialog shows, and follows the app until it is open again", async () => {
  const { sites, set } = show(null);
  fireEvent.click(await screen.findByRole("button", { name: "Go back to…" }));
  const dialog = screen.getByRole("dialog", { name: "Go back to…" });
  fireEvent.click(within(dialog).getByRole("button", { name: "1 hour" }));
  const shown = within(dialog).getByText(/will show its data of/).textContent;
  fireEvent.click(within(dialog).getByRole("button", { name: "Go back with passkey" }));
  await screen.findByText("Closed for a moment");
  const [cardId, to] = sites.goBack.mock.calls[0]!;
  expect(cardId).toBe("lunch");
  expect(shown).toContain(
    new Date(to).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }),
  );
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Go back to…" }).disabled).toBe(true);
  // A closed app answers no list.
  expect(sites.waiting).not.toHaveBeenCalled();
  // A closed app that never opens must not cost a request every few seconds.
  const reads = sites.time.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect(sites.time).toHaveBeenCalledTimes(reads);
  set(open);
  await screen.findByText("Went back");
});

it("refuses a time that Cloudflare does not keep before anything is sent", async () => {
  const { sites } = show(null);
  fireEvent.click(await screen.findByRole("button", { name: "Go back to…" }));
  fireEvent.click(screen.getByRole("button", { name: "Other time" }));
  const field = screen.getByLabelText(/^Time ·/);
  const start = screen.getByRole<HTMLButtonElement>("button", { name: "Go back with passkey" });
  for (const value of ["2001-01-01T00:00:00", "2101-01-01T00:00:00", ""]) {
    fireEvent.change(field, { target: { value } });
    expect(start.disabled, value).toBe(true);
  }
  expect(sites.goBack).not.toHaveBeenCalled();
});

it("undoes exactly the change on the screen", async () => {
  const { sites } = show(open);
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  fireEvent.click(screen.getByRole("button", { name: "Undo with passkey" }));
  await waitFor(() => expect(sites.undoGoBack).toHaveBeenCalledWith("lunch", 4));
});

it("says whether waiting work went out already, and runs only what a person picks", async () => {
  const { sites } = show(open, {
    waiting: [
      { id: "a", kind: "call", name: "mail", since: NOW, targetCard: null, fate: NOW },
      { id: "b", kind: "schedule", name: "digest", since: NOW, targetCard: null, fate: "unsent" },
    ],
  });
  const list = await screen.findByRole("list", { name: "Waiting work" });
  expect(list.textContent).toContain("It went out on");
  expect(list.textContent).toContain("It never went out.");
  fireEvent.click(screen.getByRole("button", { name: /^Run digest/ }));
  await waitFor(() => expect(sites.decideWaiting.mock.calls).toEqual([["lunch", "b", "run"]]));
});

it("shows no button for an app that cannot do it", async () => {
  const { sites } = show(null, { unable: "This app keeps its data on a machine." });
  await waitFor(() => expect(sites.time).toHaveBeenCalled());
  await Promise.resolve();
  expect(screen.queryByRole("button")).toBeNull();
});

it("says that nothing changed when the app could not go back", async () => {
  show({
    ...open,
    state: "failed",
    undo: null,
    problem: "Cloudflare has no data of this app for that time.",
  });
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Cloudflare has no data of this app for that time. The data did not change.",
  );
  expect(screen.getByText("Did not go back")).toBeTruthy();
});

it("says that an Undo which failed is not undone", async () => {
  show({ ...open, kind: "undo", state: "failed", problem: "The app did not answer." });
  await screen.findByText("Not undone");
});

it("is on the page of an app also for an owner whose Wires need a passkey", async () => {
  const graph = demoGraph(NOW);
  const wires = graph.wires.map((wire) => ({ ...wire, needsPasskey: true }));
  const map = { graph: { ...graph, wires }, layout: EMPTY_LAYOUT };
  render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false, map })} />);
  const [tile] = await screen.findAllByRole("button", { name: /^trek-site/ });
  fireEvent.keyDown(tile!, { key: "Enter" });
  await screen.findByRole("region", { name: "Earlier data" });
});
