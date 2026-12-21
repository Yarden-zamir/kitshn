import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelReadError } from "../lib/kernel.ts";
import { SESSION_EXPIRED } from "../lib/op.ts";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSnapshot, RoomsSource } from "../rooms/source.ts";
import { App, AUTH_RELOAD_KEY } from "./App.tsx";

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
    const at = Number(sessionStorage.getItem(AUTH_RELOAD_KEY));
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
    sessionStorage.setItem(AUTH_RELOAD_KEY, String(Date.now() - 10_000));
    const { reloadPage } = renderLive({ load: expired("/api/state"), inbox: expired("/api/asks/pending") });
    expect(await screen.findByRole("button", { name: "Sign in again" })).toBeTruthy();
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("reloads again once the cooldown has passed", async () => {
    sessionStorage.setItem(AUTH_RELOAD_KEY, String(Date.now() - 61_000));
    const { reloadPage } = renderLive({ load: expired("/api/state") });
    await screen.findByRole("button", { name: "Sign in again" });
    await waitFor(() => expect(reloadPage).toHaveBeenCalledOnce());
  });

  it("waits for a hidden tab to become visible before it reloads", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { reloadPage } = renderLive({ load: expired("/api/state") });
    await screen.findByRole("button", { name: "Sign in again" });
    // The Sign in again screen commits in the same render that flips `authExpired`, but the useEffect that registers
    // `visibilitychange` is passive. Under `bun test --parallel=4` CPU contention `findByRole` can resolve on the DOM
    // before React flushes that effect, so an immediate `dispatchEvent` fires with no listener attached. Flush any
    // pending passive effects before the dispatch so the listener is there, and keep the assertion in `waitFor` so
    // it also tolerates a late attach.
    await act(async () => {});
    expect(reloadPage).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(reloadPage).toHaveBeenCalledOnce());
  });

  it("clears the cooldown once the map loads", async () => {
    sessionStorage.setItem(AUTH_RELOAD_KEY, String(Date.now() - 10_000));
    const { reloadPage } = renderLive({});
    expect(await screen.findByRole("region", { name: "Room Games" })).toBeTruthy();
    await waitFor(() => expect(sessionStorage.getItem(AUTH_RELOAD_KEY)).toBeNull());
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
    expect(sessionStorage.getItem(AUTH_RELOAD_KEY)).toBeNull();
  });
});
