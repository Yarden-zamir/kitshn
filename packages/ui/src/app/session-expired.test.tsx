import type { MemberId } from "@kitshn/core/client";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelReadError } from "../lib/kernel.ts";
import { holdPage, LOGIN_RELOAD_KEY } from "../lib/reload.ts";
import { SESSION_EXPIRED } from "../lib/op.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { LiveEvent, RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { App } from "./App.tsx";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

/** The demo map behind the Worker source shape: `demo={false}`, with the reads that a test overrides. */
function renderLive(overrides: Partial<RoomsSource>) {
  const base = demoRoomsSource({ latencyMs: 0, live: false });
  const source: RoomsSource = { ...base, ...overrides };
  const reloadPage = vi.fn();
  render(<App demo={false} source={source} reloadPage={reloadPage} />);
  return { reloadPage, source, base };
}

const expired = (path: string) => () => Promise.reject(new KernelReadError(path, 401));
const INBOX_401 = /Could not load the Inbox/;

describe("an expired Access session", () => {
  it("reloads the tab once, then keeps the Sign in again screen instead of looping", async () => {
    const load = vi.fn(expired("/api/state"));
    const { reloadPage } = renderLive({ load, inbox: expired("/api/asks/pending") });
    expect(await screen.findByText("Your session expired. Sign in again to continue.")).toBeTruthy();
    await waitFor(() => expect(reloadPage).toHaveBeenCalledOnce());
    const at = Number(sessionStorage.getItem(LOGIN_RELOAD_KEY));
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(screen.queryByText(/HTTP 401/)).toBeNull();
    expect(screen.queryByText(INBOX_401)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    // Sign in again is a full page load, not another fetch of /api/state.
    await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(reloadPage).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledOnce();
  });

  it("does not reload again within the cooldown", async () => {
    sessionStorage.setItem(LOGIN_RELOAD_KEY, String(Date.now() - 10_000));
    const { reloadPage } = renderLive({ load: expired("/api/state"), inbox: expired("/api/asks/pending") });
    expect(await screen.findByRole("button", { name: "Sign in again" })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("reloads again once the cooldown has passed", async () => {
    sessionStorage.setItem(LOGIN_RELOAD_KEY, String(Date.now() - 61_000));
    const { reloadPage } = renderLive({ load: expired("/api/state") });
    await screen.findByRole("button", { name: "Sign in again" });
    await waitFor(() => expect(reloadPage).toHaveBeenCalledOnce());
  });

  it("waits for a hidden tab to become visible before it reloads", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const listen = vi.spyOn(document, "addEventListener");
    const { reloadPage } = renderLive({ load: expired("/api/state") });
    await screen.findByRole("button", { name: "Sign in again" });
    // The screen can show before React runs the passive effect that registers the listener (a busy CI worker), and
    // `act` does not flush an effect that a render outside it scheduled. Wait for the listener itself.
    await waitFor(() => expect(listen).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
    expect(reloadPage).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(reloadPage).toHaveBeenCalledOnce();
  });

  it("clears the cooldown once the map loads", async () => {
    sessionStorage.setItem(LOGIN_RELOAD_KEY, String(Date.now() - 10_000));
    const { reloadPage } = renderLive({});
    expect(await screen.findByRole("region", { name: "Room Games" })).toBeTruthy();
    await waitFor(() => expect(sessionStorage.getItem(LOGIN_RELOAD_KEY)).toBeNull());
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("skips auto-reload and keeps Sign in again when sessionStorage writes fail", async () => {
    vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const { reloadPage } = renderLive({
      load: expired("/api/state"),
      inbox: expired("/api/asks/pending"),
    });
    expect(await screen.findByText("Your session expired. Sign in again to continue.")).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it("shows one clear notice when a loaded map's Inbox refresh answers 401", async () => {
    let inboxExpired = false;
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    let push: Parameters<RoomsSource["subscribe"]>[0] = () => {};
    const { reloadPage } = renderLive({
      inbox: () => (inboxExpired ? expired("/api/asks/pending")() : base.inbox()),
      subscribe(onEvent, onStatus) {
        push = onEvent;
        return base.subscribe(onEvent, onStatus);
      },
    });
    await screen.findByRole("region", { name: "Room Games" });
    inboxExpired = true;
    act(() => push({ type: "graph.changed" } as Parameters<typeof push>[0]));
    expect(await screen.findByText(SESSION_EXPIRED)).toBeTruthy();
    expect(screen.queryByText(INBOX_401)).toBeNull();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("keeps a loaded map and its draft, and signs in again once the draft is done", async () => {
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    const load = vi.fn(base.load);
    let push: Parameters<RoomsSource["subscribe"]>[0] = () => {};
    const { reloadPage } = renderLive({
      load,
      subscribe(onEvent, onStatus) {
        push = onEvent;
        return base.subscribe(onEvent, onStatus);
      },
    });
    await screen.findByRole("region", { name: "Room Games" });
    let release = () => {};
    act(() => void (release = holdPage()));
    load.mockImplementation(expired("/api/state"));
    act(() => push({ type: "graph.changed", changeId: null }));
    await userEvent.click(await screen.findByRole("button", { name: /Sign in again/ }));
    expect(screen.getByRole("region", { name: "Room Games" })).toBeTruthy();
    expect(screen.getByText(/You have unfinished work here/)).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
    act(release);
    expect(reloadPage).toHaveBeenCalledOnce();
  });
});

describe("another account in the same tab", () => {
  it("does not see the recovery key that the owner before it opened", async () => {
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    const first = await base.load();
    const owner = first.graph.wires.find((wire) => wire.id === "w-owner")!;
    const wires = [
      ...first.graph.wires,
      { ...owner, id: "w-owner-dana" as typeof owner.id, who: "dana" as MemberId },
    ];
    const load = vi.fn(async (): Promise<RoomsSnapshot> => ({ ...first, graph: { ...first.graph, wires } }));
    let push: Parameters<RoomsSource["subscribe"]>[0] = () => {};
    renderLive({
      load,
      subscribe(onEvent, onStatus) {
        push = onEvent;
        return base.subscribe(onEvent, onStatus);
      },
    });
    await screen.findByRole("region", { name: "Room Games" });
    await userEvent.click(screen.getByRole("button", { name: "Menu" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    await userEvent.click(await screen.findByRole("button", { name: "Show" }));
    expect(await screen.findByText(/^demo-only-not-a-real-key/)).toBeTruthy();

    const dana = { ...(await load()), viewer: "dana" as MemberId };
    load.mockResolvedValue(dana);
    act(() => push({ type: "graph.changed", changeId: null }));
    // Dana owns kitshn too, so the section stays.
    await waitFor(() => expect(document.documentElement.outerHTML).not.toContain("demo-only-not-a-real-key"));
    expect(await screen.findByRole("button", { name: "Show" })).toBeTruthy();
  });
});

describe("a map load that fails for another reason", () => {
  it("shows the plain message and Retry, which loads the map again without a page reload", async () => {
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    const load = vi
      .fn<() => Promise<RoomsSnapshot>>()
      .mockRejectedValueOnce(new KernelReadError("/api/state", 500))
      .mockImplementation(() => base.load());
    const { reloadPage } = renderLive({ load, inbox: () => Promise.reject(new Error("offline")) });
    expect(await screen.findByText("Could not load the map: /api/state: HTTP 500")).toBeTruthy();
    expect(screen.queryByText(/Error: /)).toBeNull();
    expect(await screen.findByText("Could not load the Inbox: offline")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("region", { name: "Room Games" })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(LOGIN_RELOAD_KEY)).toBeNull();
  });
});

describe("a 403 while a card is open", () => {
  const open = async (then: KernelReadError) => {
    const base = demoRoomsSource({ latencyMs: 0, live: false });
    const load = vi.fn<() => Promise<RoomsSnapshot>>().mockImplementation(() => base.load());
    let push: (event: LiveEvent) => void = () => {};
    renderLive({
      load,
      subscribe(onEvent, onStatus) {
        push = onEvent;
        return base.subscribe(onEvent, onStatus);
      },
    });
    await userEvent.click(await screen.findByRole("button", { name: /^riffle/ }));
    const notes = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Notes" });
    await userEvent.type(notes, "Half a thought");
    load.mockRejectedValue(then);
    act(() => push({ type: "graph.changed", changeId: null }));
    await waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(1));
    return { load, base, push: () => act(() => push({ type: "graph.changed", changeId: null })) };
  };

  it.each([
    ["approvals are off", "Combined approvals are off. Reload the page."],
    ["a page of Cloudflare", null],
  ])("keeps the map and what somebody typed: %s", async (_, words) => {
    await open(new KernelReadError("/api/state", 403, words));
    const says = `Could not reload the map: ${words ?? "/api/state: HTTP 403"}`;
    expect(await screen.findByText(says)).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Notes" }).value).toContain(
      "Half a thought",
    );
    expect(screen.getByRole("region", { name: "Room Games" })).toBeTruthy();
    expect(screen.queryByText("Nothing is shared with you now.")).toBeNull();
  });

  it("clears the map only when kitshn has no Member for the login, and shows it again after a new share", async () => {
    const { load, base, push } = await open(new KernelReadError("/api/state", 403, "No member.", true));
    expect(await screen.findByText("Nothing is shared with you now.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Notes" })).toBeNull();
    load.mockImplementation(() => base.load());
    push();
    expect(await screen.findByRole("region", { name: "Room Games" })).toBeTruthy();
  });
});
