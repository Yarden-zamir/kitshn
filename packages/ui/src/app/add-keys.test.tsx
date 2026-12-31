// The link of a deploy that lacks keys: `#card/<id>?add=STRIPE_KEY,SITE_URL:plain`.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { MemberId } from "@kitshn/core/client";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { demoRoomsSource } from "../rooms/demo.ts";
import type { RoomsSource } from "../rooms/source.ts";
import { App } from "./App.tsx";

const LINK = "/#card/wiki?add=STRIPE_KEY,SITE_URL:plain";
/** happy-dom also sends `hashchange` for a changed entry of the history. A browser sends it only for a visit. */
let visiting = false;
const onlyVisits = (event: Event) => visiting || event.stopImmediatePropagation();
beforeEach(() => {
  window.addEventListener("hashchange", onlyVisits);
  window.history.replaceState(null, "", LINK);
});
afterEach(() => {
  window.removeEventListener("hashchange", onlyVisits);
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

async function open(change: (source: RoomsSource) => unknown = () => {}) {
  const source = demoRoomsSource({ latencyMs: 0, live: false });
  await change(source);
  const set = vi.spyOn(source.stores, "set");
  const list = vi.spyOn(source.stores, "list");
  render(<App demo source={source} />);
  await screen.findByRole("region", { name: "Room Games" });
  return { set, list };
}
const store = () => screen.findByRole("region", { name: "Secrets & values of wiki" });
const field = (name: string) =>
  within(screen.getByRole("form", { name: "Add a key" })).getByLabelText(name) as HTMLInputElement;
const visit = (path: string) => {
  window.history.pushState(null, "", path);
  visiting = true;
  fireEvent(window, new Event("hashchange"));
  visiting = false;
};

it("opens the card at the form for the first key, and leaves the plain address behind", async () => {
  const before = window.history.length;
  const { set } = await open();
  await store();
  await waitFor(() => expect(document.activeElement).toBe(field("Value")));
  expect([field("Key").value, field("Value").type]).toEqual(["STRIPE_KEY", "password"]);
  expect(window.location.hash).toBe("#card/wiki");
  // The entry of the open panel alone, so Back closes it. The link itself adds none.
  expect(window.history.length).toBe(before + 1);
  expect(set).not.toHaveBeenCalled();
  await userEvent.type(field("Value"), "sk{Enter}");
  await waitFor(() => expect([field("Key").value, field("Value").type]).toEqual(["SITE_URL", "text"]));

  // The panel starts over only with the link.
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.keyDown(document.querySelector("[data-card=wiki]")!, { key: "Enter" });
  const closed = await store();
  expect(within(closed).queryByRole("form")).toBeNull();
  visit(LINK);
  await waitFor(() => expect(field("Key").value).toBe("SITE_URL"));
});

it("keeps the draft in the open card", async () => {
  await open();
  await store();
  await waitFor(() => expect(field("Key").value).toBe("STRIPE_KEY"));
  await userEvent.type(field("Value"), "draft");
  visit("/#card/wiki?add=OTHER");
  await screen.findByText(/^Your draft stays\. .*OTHER\.$/);
  expect([field("Key").value, field("Value").value]).toEqual(["STRIPE_KEY", "draft"]);
  expect(window.location.hash).toBe("#card/wiki");
});

it("shows only the card on the map to somebody who may add no key", async () => {
  const { list } = await open(async (source) => {
    const snapshot = await source.load();
    vi.spyOn(source, "load").mockResolvedValue({ ...snapshot, viewer: "dana" as MemberId, admin: false });
  });
  await waitFor(() => expect(window.location.hash).toBe("#card/wiki"));
  expect(document.querySelector(".tile.selected")?.getAttribute("data-card")).toBe("wiki");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText(/^This link asks for keys on wiki\. Only somebody with control/i)).toBeTruthy();
  expect(list).not.toHaveBeenCalled();
});

it("fills nothing while kitshn does not list the keys", async () => {
  await open((source) => vi.spyOn(source.stores, "list").mockRejectedValue(new Error("no Wire")));
  await screen.findByText(/Could not list the keys/);
  expect(field("Key").value).toBe("");
});
