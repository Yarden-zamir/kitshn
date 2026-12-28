// Back closes what lies over the map, and every press of Back does something.
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBackCloses } from "./back.ts";

/** A browser history with states only. happy-dom keeps none. */
let entries: unknown[];
let at: number;
beforeEach(() => {
  [entries, at] = [[null], 0];
  vi.spyOn(window.history, "state", "get").mockImplementation(() => entries[at]);
  vi.spyOn(window.history, "pushState").mockImplementation((state) => {
    entries = [...entries.slice(0, at + 1), state];
    at += 1;
  });
  vi.spyOn(window.history, "back").mockImplementation(() => void setTimeout(() => go(-1)));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const go = (by: number) => {
  if (entries[at + by] === undefined) throw new Error("This press would leave kitshn.");
  at += by;
  window.dispatchEvent(new Event("popstate"));
};
const page = () => {
  const close = vi.fn();
  const { rerender } = renderHook(({ open }) => useBackCloses(open, close), {
    initialProps: { open: false },
  });
  return { close, set: (open: boolean) => rerender({ open }) };
};
const settled = () => new Promise((done) => setTimeout(done, 5));

describe("useBackCloses", () => {
  it("closes the panel on Back and stays on the page", () => {
    const { close, set } = page();
    set(true);
    expect(entries).toHaveLength(2);
    go(-1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(at).toBe(0);
  });

  it("leaves no dead press after the panel closed by its own button", async () => {
    const { close, set } = page();
    set(true);
    set(false);
    await waitFor(() => expect(at).toBe(0));
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps one entry while one panel follows another, and for one that opens while the last one leaves", async () => {
    const { set } = page();
    set(true);
    set(true);
    expect(entries).toHaveLength(2);
    set(false);
    set(true);
    await settled();
    expect([entries.length, at]).toEqual([2, 1]);
  });

  it("passes over the entry of a closed panel, on the way back from another view", async () => {
    const { set } = page();
    set(true);
    window.history.pushState("activity", "");
    set(false);
    go(-1);
    await waitFor(() => expect(at).toBe(0));
  });
});
