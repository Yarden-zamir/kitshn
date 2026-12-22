// The view nav of the topbar: each view opens over the map and lands in the address, and a card link in a view
// goes back to the map with the card panel open.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  it("keeps the full counts in the accessible names when the badges reach 99+", () => {
    render(<ViewNav current="map" onSelect={vi.fn()} inbox={100} health={1200} disabled={false} />);
    for (const name of ["Inbox, 100 waiting", "Health, 1200 need attention"])
      expect(within(within(nav()).getByRole("button", { name })).getByText("99+")).toBeTruthy();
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
    expect(document.querySelector("[data-card=riffle] iframe")).toBeNull();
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
    expect(document.querySelector("[data-card=riffle] iframe")).toBeTruthy();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  });
  it("returns to the map from a deep link with the Kitshn title", async () => {
    window.history.replaceState(null, "", "/#releases/riffle");
    renderApp();
    await screen.findByRole("region", { name: "Release detail" });
    await userEvent.click(screen.getByRole("button", { name: "Kitshn map" }));
    await ready();
    expect(window.location.hash).toBe("");
    expect(within(nav()).getByRole("button", { name: "Map" }).getAttribute("aria-current")).toBe("page");
  });
  it("opens Releases over the map, records it in the hash, and goes back to the map", async () => {
    renderApp();
    await ready();
    await userEvent.click(within(nav()).getByRole("button", { name: "Releases" }));
    expect(await screen.findByRole("heading", { name: "Releases" })).toBeTruthy();
    expect(window.location.hash).toBe("#releases");
    expect(within(nav()).getByRole("button", { name: "Releases" }).getAttribute("aria-current")).toBe("page");
    await userEvent.click(await screen.findByRole("button", { name: "Releases of riffle" }));
    expect(window.location.hash).toBe("#releases/riffle");
    const detail = screen.getByRole("region", { name: "Release detail" });
    await userEvent.click(within(detail).getByRole("button", { name: "Open card on map" }));
    expect(await screen.findByRole("dialog", { name: "riffle" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Releases" })).toBeNull();
    expect(window.location.hash).toBe("");
  });

  it("starts on the view of the hash, and Activity scopes to the card of a release", async () => {
    window.history.replaceState(null, "", "/#releases/riffle");
    renderApp();
    const detail = await screen.findByRole("region", { name: "Release detail" });
    await userEvent.click(within(detail).getByRole("button", { name: "Activity of this app" }));
    expect(await screen.findByRole("heading", { name: "Activity" })).toBeTruthy();
    expect(window.location.hash).toBe("#activity/riffle");
    expect(await screen.findByRole("button", { name: "All cards" })).toBeTruthy();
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
    await userEvent.click(await screen.findByText("Load 50 more"));
    await userEvent.click(screen.getByText("Deploys"));
    const empty = "Nothing happened here yet.";
    expect(await screen.findByText(empty)).toBeTruthy();
    await act(async () => late.resolve(first));
    expect(screen.getByText(empty)).toBeTruthy();
  });

  it("shows Site route recovery for the exact revision without machine deploy controls", async () => {
    window.history.replaceState(null, "", "/#releases/trek-site");
    const source = demoRoomsSource({ latencyMs: 0, live: false });
    const jobs = vi.spyOn(source.jobs, "list");
    render(<App demo source={source} />);
    const detail = within(await screen.findByRole("region", { name: "Release detail" }));
    const revision = (await source.load()).siteReleases["trek-site"]!.revision;
    expect(detail.getByText("Routing")).toBeTruthy();
    expect(
      detail.getByText(`kitshn op release.activate '{"cardId":"trek-site","revision":"${revision}"}'`),
    ).toBeTruthy();
    expect(jobs).not.toHaveBeenCalledWith("trek-site");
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
  const openInbox = async () => {
    await userEvent.click(await within(nav()).findByRole("button", { name: /^Inbox, / }));
    return screen.findByRole("dialog", { name: "Inbox" });
  };

  it("leaves the Inbox for Who on the caller, and for the card panel on the target", async () => {
    renderApp();
    await ready();
    const inbox = await openInbox();
    const route = within(inbox.querySelector(".decision") as HTMLElement);
    await userEvent.click(route.getByRole("button", { name: "claude-laptop" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull());
    const who = await screen.findByRole("dialog", { name: /^Who/ });
    expect(
      within(within(who).getByRole("listbox", { name: "Members" })).getByRole("option", {
        name: /^claude-laptop/,
        selected: true,
      }),
    ).toBeTruthy();
    expect(window.location.hash).toBe("");

    const again = await openInbox();
    await userEvent.click(
      within(again.querySelector(".decision") as HTMLElement).getByRole("button", { name: "riffle" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull());
    expect(await screen.findByRole("dialog", { name: "riffle" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: /^Who/ })).toBeNull();
  });
});
