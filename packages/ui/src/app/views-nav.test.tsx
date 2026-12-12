// The view nav of the topbar: each view opens over the map and lands in the address, and a card link in a view
// goes back to the map with the card panel open.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import { App } from "./App.tsx";

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => window.history.replaceState(null, "", "/"));

const renderApp = () => render(<App demo source={demoRoomsSource({ latencyMs: 0, live: false })} />);
const nav = () => screen.getByRole("navigation", { name: "Views" });
const ready = () => screen.findByRole("region", { name: "Room Games" });

describe("view nav", () => {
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

  it("follows Back in the browser between views", async () => {
    renderApp();
    await ready();
    await userEvent.click(within(nav()).getByRole("button", { name: /^Health/ }));
    expect(await screen.findByRole("heading", { name: "Health" })).toBeTruthy();
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Health" })).toBeNull());
  });

  it("names the Inbox with its count, and opens it over the map", async () => {
    renderApp();
    await ready();
    const inbox = within(nav()).getByRole("button", { name: /^Inbox/ });
    await userEvent.click(inbox);
    expect(await screen.findByRole("dialog", { name: "Inbox" })).toBeTruthy();
    expect(inbox.getAttribute("aria-current")).toBe("page");
  });
});
