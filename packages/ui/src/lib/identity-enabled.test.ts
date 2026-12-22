import { afterEach, expect, it, vi } from "vitest";
import { noteServerIdentity } from "./identity-enabled.ts";
import { KernelReadError, readJson } from "./kernel.ts";
import { reloadView, resetReload } from "./reload.ts";

afterEach(() => vi.unstubAllGlobals());

const page = (marked: boolean, protocol = "https:") => {
  resetReload();
  vi.stubGlobal("location", { protocol });
  vi.stubGlobal("document", { querySelector: () => (marked ? { getAttribute: () => "1" } : null) });
};
const reasonAfter = (server: string | null) => {
  noteServerIdentity(server);
  return reloadView().reason;
};

it("asks for a reload only when the marker of the page disagrees with the server", () => {
  page(true);
  expect([reasonAfter("on"), reasonAfter(null), reasonAfter("off")]).toEqual([null, null, "rules"]);
  page(false);
  expect([reasonAfter("off"), reasonAfter(null), reasonAfter("on")]).toEqual([null, null, "rules"]);
  // Without HTTPS a page never gets the marker, so a reload would not help.
  page(false, "http:");
  expect(reasonAfter("on")).toBeNull();
});

it("learns it from any answer of the map, also a good one", async () => {
  const answers = (status: number, server: string) =>
    vi.stubGlobal(
      "fetch",
      async () => new Response("{}", { status, headers: { "Kitshn-Identity": server } }),
    );
  page(false);
  answers(403, "on");
  await expect(readJson("/api/state")).rejects.toBeInstanceOf(KernelReadError);
  expect(reloadView().reason).toBe("rules");

  page(false);
  answers(200, "off");
  await readJson("/api/state");
  expect(reloadView().reason).toBeNull();
  answers(200, "on");
  await readJson("/api/state");
  expect(reloadView().reason).toBe("rules");
});
