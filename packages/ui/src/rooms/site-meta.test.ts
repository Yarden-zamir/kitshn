import { afterEach, describe, expect, it, vi } from "vitest";
import { createSiteMetaStore, decodeSiteMeta, httpFetchMeta, type SiteMeta } from "./site-meta.ts";

const meta = (patch: Partial<SiteMeta> = {}): SiteMeta => ({
  cardId: "trek",
  url: "https://trek.example.com/",
  title: "Trek",
  description: "Seven days on the GR52.",
  ogImage: null,
  faviconUrl: "/api/cards/trek/favicon",
  frameable: true,
  frameReason: null,
  checkedAt: 1,
  ...patch,
});

/** A fetch that answers when the test calls `answer` or `fail`. */
function deferredFetch() {
  const calls: {
    cardId: string;
    refresh: boolean;
    resolve: (m: SiteMeta) => void;
    reject: (e: Error) => void;
  }[] = [];
  const fetchMeta = vi.fn(
    (cardId: string, refresh: boolean) =>
      new Promise<SiteMeta>((resolve, reject) => calls.push({ cardId, refresh, resolve, reject })),
  );
  return { fetchMeta, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe("site meta store", () => {
  it("reads once per (card, address), shares a read in flight, and reads again for a new address", async () => {
    const { fetchMeta, calls } = deferredFetch();
    const store = createSiteMetaStore(fetchMeta);
    store.load("trek", "trek.example.com");
    store.load("trek", "trek.example.com");
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(store.get("trek", "trek.example.com")).toEqual({ status: "loading" });
    calls[0]!.resolve(meta());
    await vi.waitFor(() => expect(store.get("trek", "trek.example.com")?.status).toBe("ready"));
    store.load("trek", "trek.example.com");
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    store.load("trek", "trek.example.org");
    expect(fetchMeta).toHaveBeenCalledTimes(2);
    expect(fetchMeta).toHaveBeenLastCalledWith("trek", false);
  });

  it("keeps a failed first read as failed, without a retry", async () => {
    const store = createSiteMetaStore(() => Promise.reject(new Error("HTTP 404")));
    store.load("x", "x.example.com");
    await vi.waitFor(() =>
      expect(store.get("x", "x.example.com")).toEqual({
        status: "failed",
        message: "HTTP 404",
        refreshing: false,
      }),
    );
  });

  it("refreshes with refresh=true, keeps the answer on screen, and keeps it when the refresh fails", async () => {
    const { fetchMeta, calls } = deferredFetch();
    const store = createSiteMetaStore(fetchMeta);
    const listener = vi.fn();
    store.subscribe(listener);
    store.load("trek", "a");
    calls[0]!.resolve(meta({ title: "Old" }));
    await vi.waitFor(() => expect(store.get("trek", "a")?.status).toBe("ready"));

    const refreshed = store.refresh("trek", "a");
    expect(calls[1]!.refresh).toBe(true);
    expect(store.get("trek", "a")).toMatchObject({
      status: "ready",
      refreshing: true,
      meta: { title: "Old" },
    });
    calls[1]!.resolve(meta({ title: "New" }));
    await refreshed;
    expect(store.get("trek", "a")).toMatchObject({
      status: "ready",
      refreshing: false,
      meta: { title: "New" },
    });

    const refused = store.refresh("trek", "a");
    calls[2]!.reject(new Error("Only a member who controls the card refreshes its metadata."));
    await expect(refused).rejects.toThrow("controls the card");
    expect(store.get("trek", "a")).toMatchObject({
      status: "ready",
      refreshing: false,
      meta: { title: "New" },
    });
    expect(listener).toHaveBeenCalled();
  });
});

describe("meta route", () => {
  it("reads /api/cards/<id>/meta with an encoded id, and ?refresh=1 on refresh", async () => {
    const fetch = vi.fn(async () => Response.json(meta({ cardId: "a/b" })));
    vi.stubGlobal("fetch", fetch);
    await httpFetchMeta("a/b", false);
    await httpFetchMeta("a/b", true);
    expect(fetch.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      "/api/cards/a%2Fb/meta",
      "/api/cards/a%2Fb/meta?refresh=1",
    ]);
  });

  it("refuses an answer that is not a SiteMeta", () => {
    expect(decodeSiteMeta(meta())).toEqual(meta());
    expect(() => decodeSiteMeta({ ...meta(), frameable: "yes" })).toThrow("frameable");
    expect(() => decodeSiteMeta({ ...meta(), title: 3 })).toThrow("title");
    expect(() => decodeSiteMeta([])).toThrow();
  });
});
