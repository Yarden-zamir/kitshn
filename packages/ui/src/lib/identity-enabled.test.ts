import { afterEach, expect, it, vi } from "vitest";
import { noteServerIdentity, pageIsStale, resetStalePage, watchStalePage } from "./identity-enabled.ts";

afterEach(() => {
  resetStalePage();
  vi.unstubAllGlobals();
});

const page = (marked: boolean, protocol = "https:") => {
  resetStalePage();
  vi.stubGlobal("location", { protocol });
  vi.stubGlobal("document", { querySelector: () => (marked ? { getAttribute: () => "1" } : null) });
};
const staleAfter = (server: string | null) => {
  noteServerIdentity(server);
  return pageIsStale();
};

it("marks a page stale only when its marker disagrees with the server, and tells once", () => {
  page(true);
  expect([staleAfter("on"), staleAfter(null), staleAfter("off")]).toEqual([false, false, true]);
  page(false);
  const told = vi.fn();
  const stop = watchStalePage(told);
  expect([staleAfter("off"), staleAfter(null), staleAfter("on"), staleAfter("on")]).toEqual([
    false,
    false,
    true,
    true,
  ]);
  stop();
  expect(told).toHaveBeenCalledOnce();
  // Without HTTPS a page never gets the marker, so a reload would not help.
  page(false, "http:");
  expect(staleAfter("on")).toBe(false);
});
