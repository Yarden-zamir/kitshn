import { MEMBER_HEADER } from "@kitshn/core/client";
import { afterEach, expect, it, vi } from "vitest";
import { noteServerIdentity } from "./identity-enabled.ts";
import { KernelReadError, readJson } from "./kernel.ts";
import { reloadView, resetReload, watchPage } from "./reload.ts";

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
  answers(200, "off");
  await readJson("/api/state");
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

it("reloads a page at once that shows nothing yet, and asks when that did not help", () => {
  const load = vi.fn();
  sessionStorage.clear();
  page(false);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { reload: load } }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { querySelector: () => null, hidden: false }));
  const stop = watchPage(load);
  expect(reasonAfter("on")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  resetReload();
  expect(reasonAfter("on")).toBe("rules");
  expect(load).toHaveBeenCalledTimes(1);
  stop();
  sessionStorage.clear();
});

it("takes a page for blank until the map or its request is there, not after any other answer", async () => {
  const reload = vi.fn();
  const reads = async (path: string) => {
    page(false);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { querySelector: () => null }));
    sessionStorage.clear();
    const stop = watchPage(reload);
    vi.stubGlobal("fetch", async () => new Response("{}"));
    await readJson(path);
    noteServerIdentity("on");
    stop();
    return reloadView().reason;
  };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { reload } }));
  expect(await reads("/api/asks/one")).toBe("rules");
  expect(await reads("/api/state")).toBe("rules");
  expect(reload).not.toHaveBeenCalled();
  expect(await reads("/api/asks/pending")).toBeNull();
  expect(await reads("/api/asks/mine")).toBeNull();
  expect(await reads("/api/plugins")).toBeNull();
  expect(reload).toHaveBeenCalledTimes(3);
  sessionStorage.clear();
});

it("knows a login without a Member by its mark, and keeps the words of any other refusal", async () => {
  page(false);
  const read = async (body: string, headers: Record<string, string> = {}) => {
    vi.stubGlobal("fetch", async () => new Response(body, { status: 403, headers }));
    const error = (await readJson("/api/state").catch((reason: unknown) => reason)) as KernelReadError;
    return [error.message, error.noMember];
  };
  const refusal = (message: string) => JSON.stringify({ ok: false, error: { code: "refused", message } });
  expect(await read(refusal("No member holds you."), { [MEMBER_HEADER]: "none" })).toEqual([
    "No member holds you.",
    true,
  ]);
  expect(await read(refusal("Combined approvals are off. Reload the page."))).toEqual([
    "Combined approvals are off. Reload the page.",
    false,
  ]);
  // A page of Cloudflare.
  expect(await read("<html>Blocked</html>")).toEqual(["/api/state: HTTP 403", false]);
});
