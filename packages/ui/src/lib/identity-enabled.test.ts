import { afterEach, expect, it, vi } from "vitest";
import { stalePage } from "./identity-enabled.ts";

afterEach(() => vi.unstubAllGlobals());

const page = (marked: boolean, protocol = "https:") => {
  vi.stubGlobal("location", { protocol });
  vi.stubGlobal("document", { querySelector: () => (marked ? { getAttribute: () => "1" } : null) });
};

it("asks for a new page only when the marker of this one disagrees with the server", () => {
  page(true);
  expect([stalePage("off"), stalePage("on"), stalePage(null)]).toEqual([true, false, false]);
  page(false);
  expect([stalePage("off"), stalePage("on"), stalePage(null)]).toEqual([false, true, false]);
  // Without HTTPS a page never gets the marker, so a reload would loop.
  page(false, "http:");
  expect(stalePage("on")).toBe(false);
});
