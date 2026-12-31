// The view nav of the topbar: each view opens over the map and lands in the address, and a card link in a view
// goes back to the map with the card panel open.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { execOpNames, opNames } from "@kitshn/core";
import type { MemberId } from "@kitshn/core/client";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_PREFS_KEY } from "../lib/prefs.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";
import { ViewNav } from "./ViewNav.tsx";

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => window.history.replaceState(null, "", "/"));

const renderApp = () => render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
const nav = () => screen.getByRole("navigation", { name: "Views" });
const ready = () => screen.findByRole("region", { name: "Room Games" });

describe("view nav", () => {
  it.each([
    [false, "Inbox, 100 waiting", "99+"],
    [true, "Inbox, sign in again", "!"],
  ])("keeps the full counts in the names, and gives none without a login: %s", (unknown, inbox, badge) => {
    const map = { id: "map", name: "Map", icon: { symbol: "fit", tint: null, text: null, image: null } };
    render(
      <ViewNav
        rooms={{
          views: [map],
          current: map,
          choose: vi.fn(),
          onAbout: null,
          more: [],
          onAdd: vi.fn(),
          onOffered: vi.fn(),
          screens: [],
          screen: undefined,
          onScreen: vi.fn(),
          onNewScreen: vi.fn(),
        }}
        home={{ current: null }}
        current="map"
        onSelect={vi.fn()}
        inbox={100}
        unknown={unknown}
        health={1200}
        disabled={false}
      />,
    );
    for (const [name, text] of [
      [inbox, badge],
      ["Health, 1200 need attention", "99+"],
    ] as const)
      expect(within(within(nav()).getByRole("button", { name })).getByText(text)).toBeTruthy();
  });
  it("selects only visible exact card IDs without opening an inspector or calling an operation", async () => {
    window.history.replaceState(null, "", "/#card/riffle");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ livePreviewsAbove: 0, overviewBelow: 0 }));
    vi.spyOn(source, "load").mockResolvedValue({
      ...snapshot,
      layout: {
        ...snapshot.layout,
        slots: { "card:riffle": { col: 0, row: 0, w: 3, h: 2 } },
        display: { "card:riffle": { livePreview: "on" } },
      },
    });
    const calls = [
      vi.spyOn(source, "runAction"),
      vi.spyOn(source, "call"),
      vi.spyOn(source.jobs, "list"),
      vi.spyOn(source, "actionSchedules"),
      vi.spyOn(source.apps, "diagnostics"),
      vi.spyOn(source.asks, "answer"),
    ];
    render(<App demo source={source} />);
    await ready();
    const selected = () => document.querySelector(".tile.selected")?.getAttribute("data-card");
    expect(selected()).toBe("riffle");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("[data-card=riffle] .site-page")).toBeNull();
    const visit = (hash: string) => {
      window.history.replaceState(null, "", "/" + hash);
      fireEvent(window, new Event("hashchange"));
    };
    visit("#card/riff");
    expect(selected()).toBeUndefined();
    expect(screen.getByText("This card is unavailable.")).toBeTruthy();
    visit("#card/riffle");
    expect(selected()).toBe("riffle");
    visit("");
    expect(selected()).toBeUndefined();
    expect(document.querySelector("[data-card=riffle] .site-page")).toBeTruthy();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  });
  it("returns to the map from a deep link with the Kitshn title", async () => {
    window.history.replaceState(null, "", "/#activity/riffle");
    renderApp();
    await screen.findByRole("heading", { name: "Activity" });
    await userEvent.click(screen.getByRole("button", { name: "Kitshn map" }));
    await ready();
    expect(window.location.hash).toBe("");
    expect(within(nav()).getByRole("button", { name: /^Map/ }).getAttribute("aria-current")).toBe("page");
  });
  const openDeploys = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Deploys" }));
    return within(await screen.findByRole("region", { name: "Live now" }));
  };

  it("opens Activity over the map, says what is live, and goes to the card for its actions", async () => {
    renderApp();
    await ready();
    expect(within(nav()).queryByRole("button", { name: "Releases" })).toBeNull();
    await userEvent.click(within(nav()).getByRole("button", { name: "Activity" }));
    expect(await screen.findByRole("heading", { name: "Activity" })).toBeTruthy();
    expect(window.location.hash).toBe("#activity");
    const live = await openDeploys();
    await userEvent.click(live.getByRole("button", { name: /^riffle Live on studio/ }));
    await userEvent.click(live.getByRole("button", { name: "Open card" }));
    expect(await screen.findByRole("dialog", { name: "riffle" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Activity" })).toBeNull();
    expect(window.location.hash).toBe("");
  });

  it("starts on the card of the hash, with its live row first", async () => {
    window.history.replaceState(null, "", "/#activity/riffle");
    renderApp();
    const live = within(await screen.findByRole("region", { name: "Live now" }));
    expect(live.getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "All cards" }));
    expect(window.location.hash).toBe("#activity");
    expect(screen.queryByRole("region", { name: "Live now" })).toBeNull();
  });

  it("shows no operation, release or variable name until somebody opens the details", async () => {
    window.history.replaceState(null, "", "/#activity");
    renderApp();
    await screen.findByText(/no feed/);
    const page = document.querySelector(".view")!;
    const names = [...opNames, ...execOpNames, "deploy.start", "values.set"];
    for (const lane of ["All", "Deploys", "Problems"]) {
      await userEvent.click(
        within(page as HTMLElement).getByRole("button", { name: new RegExp(`^${lane}`) }),
      );
      await waitFor(() => expect(page.querySelector('[aria-busy="false"] .row')).toBeTruthy());
      const more = within(page as HTMLElement).queryByRole("button", { name: /^Show \d+ more$/ });
      if (more) await userEvent.click(more);
      const text = page.textContent ?? "";
      for (const name of names) expect(text, lane).not.toContain(name);
      expect(text, lane).not.toMatch(/\d{14,}-[0-9a-f]{6}|\b[A-Z]+_[A-Z_]+\b/);
    }
  });

  it("opens the confirm step from Undo, and undoes nothing before it", async () => {
    window.history.replaceState(null, "", "/#activity");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const run = vi.spyOn(source, "call");
    render(<App demo source={source} />);
    const row = (await screen.findByRole("button", { name: /^dana gave sam control/ })).closest("li")!;
    await userEvent.click(within(row).getByRole("button", { name: "Undo" }));
    expect(await within(row).findByRole("button", { name: "Confirm Undo" })).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
    await userEvent.click(within(row).getByRole("button", { name: "Confirm Undo" }));
    expect(run.mock.calls.map(([op]) => op)).toEqual(["change.undo"]);
  });

  it("reads the error of a failed command only when the viewer needs no passkey", async () => {
    window.history.replaceState(null, "", "/#activity");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    const output = vi.spyOn(source.jobs, "output");
    // Another caller ran it, and the only Wire asks for a passkey.
    const page = await source.panels.history({});
    vi.spyOn(source.panels, "history").mockResolvedValue({
      ...page,
      items: page.items.map((item) =>
        item.kind === "job" ? { ...item, job: { ...item.job, caller: "claude-laptop" as MemberId } } : item,
      ),
    });
    vi.spyOn(source, "load").mockResolvedValue({
      ...snapshot,
      graph: {
        ...snapshot.graph,
        wires: snapshot.graph.wires.map((wire) => ({ ...wire, needsPasskey: true })),
      },
    });
    render(<App demo source={source} />);
    expect(await screen.findByText(/, and it failed/)).toBeTruthy();
    expect(output).not.toHaveBeenCalled();
  });

  it("ignores late pagination after switching Activity lanes", async () => {
    window.history.replaceState(null, "", "/#activity");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const first = await source.panels.history({});
    const late = Promise.withResolvers<typeof first>();
    vi.spyOn(source.panels, "history").mockImplementation(async (query) => {
      if (query.before) return late.promise;
      return query.category === "all" ? { ...first, next: "older" } : { ...first, items: [], next: null };
    });
    render(<App demo source={source} />);
    await userEvent.click(await screen.findByText("Load more"));
    await userEvent.click(screen.getByText("Deploys"));
    const empty = "Nothing happened here yet.";
    expect(await screen.findByText(empty)).toBeTruthy();
    await act(async () => late.resolve(first));
    expect(screen.getByText(empty)).toBeTruthy();
  });

  it("gives the command that finishes the exact Site revision", async () => {
    window.history.replaceState(null, "", "/#activity");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    render(<App demo source={source} />);
    const live = await openDeploys();
    const revision = (await source.load()).siteReleases["trek-site"]!.revision;
    const row = live.getByRole("button", { name: /^trek-site.*Address not checked/ });
    expect(live.queryByText(/release\.activate/)).toBeNull();
    await userEvent.click(row);
    expect(
      live.getByText(`kitshn op release.activate '{"cardId":"trek-site","revision":"${revision}"}'`),
    ).toBeTruthy();
  });

  it("says that a check did not run until Retry succeeds", async () => {
    window.history.replaceState(null, "", "/#health");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const history = vi.spyOn(source.panels, "history");
    const read = vi.spyOn(source.panels, "diagnostics").mockRejectedValueOnce(new Error("Offline"));
    render(<App demo source={source} />);
    expect(await screen.findByText(/Machines and Cloudflare: Offline/)).toBeTruthy();
    expect(screen.queryByText(/the Worker docs-old holds it/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/the Worker docs-old holds it/)).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("reads no system diagnostics for a viewer who is no owner, and never says that all is good", async () => {
    window.history.replaceState(null, "", "/#health");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const snapshot = await source.load();
    vi.spyOn(source, "load").mockResolvedValue({
      ...snapshot,
      viewer: "dana" as never,
      admin: false,
      cardHealth: {},
      connections: {},
    });
    const read = vi.spyOn(source.panels, "diagnostics");
    render(<App demo source={source} />);
    expect(await screen.findByText("Only owners see all machines and Cloudflare.")).toBeTruthy();
    expect(screen.queryByText("All good")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["", "#health"])("counts on the Health tab what Fix now lists, opened from /%s", async (hash) => {
    window.history.replaceState(null, "", `/${hash}`);
    renderApp();
    await ready();
    // The tab reads its number before the view opens.
    const tab = await within(nav()).findByRole("button", { name: "Health, 2 need attention" });
    if (hash === "") await userEvent.click(tab);
    const fixNow = within(await screen.findByRole("region", { name: /^Fix now/ }));
    await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
    expect(fixNow.getAllByRole("listitem")).toHaveLength(2);
    expect(within(nav()).getByRole("button", { name: "Health, 2 need attention" })).toBeTruthy();
    // A hidden issue leaves both.
    await userEvent.click(fixNow.getByRole("button", { name: /^pr-88/ }));
    await userEvent.click(fixNow.getByRole("button", { name: /^Ignore/ }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^Only on pr-88/ }));
    await within(nav()).findByRole("button", { name: "Health, 1 need attention" });
    expect(fixNow.getAllByRole("listitem")).toHaveLength(1);
  });

  it("follows Back in the browser between views", async () => {
    renderApp();
    await ready();
    await userEvent.click(within(nav()).getByRole("button", { name: /^Health/ }));
    expect(await screen.findByRole("heading", { name: "Health" })).toBeTruthy();
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Health" })).toBeNull());
  });

  it("shows the waiting count and closes the card panel when opening Inbox", async () => {
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const pending = await source.inbox();
    render(<App demo source={source} />);
    await ready();
    fireEvent.keyDown(screen.getByRole("button", { name: /^riffle/ }), { key: "Enter" });
    await screen.findByRole("dialog", { name: "riffle" });
    const inbox = await within(nav()).findByRole("button", { name: `Inbox, ${pending.length} waiting` });
    await userEvent.click(inbox);
    expect(await screen.findByRole("dialog", { name: "Inbox" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "riffle" })).toBeNull();
    expect(inbox.getAttribute("aria-current")).toBe("page");
    expect(window.location.hash).toBe("#inbox");
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull());
  });
});

describe("Inbox links", () => {
  /** The first request of claude-laptop about riffle. */
  const requestOf = (inbox: HTMLElement) =>
    [...inbox.querySelectorAll<HTMLElement>(".decision")].find((each) =>
      ["claude-laptop", "riffle"].every((name) => within(each).queryByRole("button", { name })),
    );
  const openInbox = async () => {
    await userEvent.click(await within(nav()).findByRole("button", { name: /^Inbox, / }));
    const inbox = await screen.findByRole("dialog", { name: "Inbox" });
    await waitFor(() => expect(requestOf(inbox)).toBeTruthy());
    return requestOf(inbox)!;
  };

  it("leaves the Inbox for Who on the caller, and for the card panel on the target", async () => {
    renderApp();
    await ready();
    await userEvent.click(within(await openInbox()).getByRole("button", { name: "claude-laptop" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull());
    const who = await screen.findByRole("dialog", { name: /^Who/ });
    expect(
      within(within(who).getByRole("listbox", { name: "Members" })).getByRole("option", {
        name: /^claude-laptop/,
        selected: true,
      }),
    ).toBeTruthy();
    expect(window.location.hash).toBe("");

    await userEvent.click(within(await openInbox()).getByRole("button", { name: "riffle" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull());
    expect(await screen.findByRole("dialog", { name: "riffle" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: /^Who/ })).toBeNull();
  });
});
