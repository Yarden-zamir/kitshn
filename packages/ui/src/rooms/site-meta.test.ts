import { afterEach, describe, expect, it, vi } from "vitest";
import { KernelReadError } from "../lib/kernel.ts";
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
    expect(fetchMeta).toHaveBeenLastCalledWith("trek", false, undefined);
  });

  it("reads a failed address again when somebody comes back, once in a while, and never one that is not there", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    try {
      const fails = new Map<string, Error>([
        ["trek", new TypeError("Failed to fetch")],
        ["gone", new KernelReadError("/meta", 404)],
      ]);
      const fetchMeta = vi.fn((cardId: string) => {
        const error = fails.get(cardId);
        return error ? Promise.reject(error) : Promise.resolve(meta({ cardId }));
      });
      const store = createSiteMetaStore(fetchMeta);
      const status = (cardId: string) => store.get(cardId, cardId)?.status;
      for (const cardId of ["trek", "gone", "good"]) store.load(cardId, cardId);
      await vi.waitFor(() =>
        expect(["trek", "gone", "good"].map(status)).toEqual(["failed", "failed", "ready"]),
      );
      store.retry!();
      await vi.waitFor(() => expect(fetchMeta).toHaveBeenCalledTimes(4));
      expect(fetchMeta).toHaveBeenLastCalledWith("trek", false, undefined);
      await vi.waitFor(() => expect(status("trek")).toBe("failed"));
      fails.clear();
      // Somebody who changes tabs often asks no more.
      store.retry!();
      expect(fetchMeta).toHaveBeenCalledTimes(4);
      vi.setSystemTime(1_031_000);
      store.retry!();
      await vi.waitFor(() => expect(status("trek")).toBe("ready"));
      vi.setSystemTime(1_100_000);
      store.retry!();
      expect(fetchMeta).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed first read as failed, without a retry by itself", async () => {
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

  it("notifies only the matching (cardId, address) subscriber via subscribeKey", async () => {
    const { fetchMeta, calls } = deferredFetch();
    const store = createSiteMetaStore(fetchMeta);
    const trekListener = vi.fn();
    const otherListener = vi.fn();
    store.subscribeKey?.("trek", "trek.example.com", trekListener);
    store.subscribeKey?.("other", "other.example.com", otherListener);

    store.load("trek", "trek.example.com");
    expect(trekListener).toHaveBeenCalledTimes(1);
    expect(otherListener).toHaveBeenCalledTimes(0);

    calls[0]!.resolve(meta());
    await vi.waitFor(() => expect(store.get("trek", "trek.example.com")?.status).toBe("ready"));
    expect(trekListener).toHaveBeenCalledTimes(2);
    expect(otherListener).toHaveBeenCalledTimes(0);
  });

  it("caps concurrent background loads at 6 and drains queued cards as earlier fetches settle", async () => {
    const { fetchMeta, calls } = deferredFetch();
    const store = createSiteMetaStore(fetchMeta);
    for (let i = 0; i < 9; i += 1) store.load(`c${i}`, `c${i}.example.com`);
    expect(fetchMeta).toHaveBeenCalledTimes(6);
    expect(store.get("c8", "c8.example.com")).toEqual({ status: "loading" });

    // Explicit refresh bypasses the background queue.
    const refreshed = store.refresh("urgent", "urgent.example.com");
    expect(fetchMeta).toHaveBeenCalledTimes(7);
    expect(calls[6]!.cardId).toBe("urgent");
    calls[6]!.resolve(meta({ cardId: "urgent" }));
    await refreshed;

    // Settling the first 3 background loads (including a rejection) drains the remaining 3 queued cards.
    calls[0]!.reject(new Error("HTTP 502"));
    calls[1]!.resolve(meta({ cardId: "c1" }));
    calls[2]!.resolve(meta({ cardId: "c2" }));
    await vi.waitFor(() => expect(fetchMeta).toHaveBeenCalledTimes(10));
    expect(calls.slice(7).map((call) => call.cardId)).toEqual(["c6", "c7", "c8"]);
    expect(store.get("c0", "c0.example.com")).toMatchObject({ status: "failed", message: "HTTP 502" });
  });

  it("seeds warm entries without fetching, ignores stale seeds, and does not clobber an active refresh", async () => {
    const { fetchMeta, calls } = deferredFetch();
    const store = createSiteMetaStore(fetchMeta);
    const listener = vi.fn();
    store.subscribeKey?.("trek", "trek.example.com", listener);

    store.seed([
      { cardId: "trek", address: "trek.example.com", meta: meta({ title: "Warm", checkedAt: 10 }) },
    ]);
    expect(store.get("trek", "trek.example.com")).toEqual({
      status: "ready",
      meta: meta({ title: "Warm", checkedAt: 10 }),
      refreshing: false,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // Loading a seeded key fires zero network fetches.
    store.load("trek", "trek.example.com");
    expect(fetchMeta).toHaveBeenCalledTimes(0);

    // Equal or older checkedAt is a silent no-op.
    store.seed([
      { cardId: "trek", address: "trek.example.com", meta: meta({ title: "Old", checkedAt: 10 }) },
    ]);
    store.seed([
      { cardId: "trek", address: "trek.example.com", meta: meta({ title: "Older", checkedAt: 5 }) },
    ]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get("trek", "trek.example.com")).toMatchObject({ meta: { title: "Warm" } });

    // Newer checkedAt updates and notifies.
    store.seed([
      { cardId: "trek", address: "trek.example.com", meta: meta({ title: "Fresher", checkedAt: 20 }) },
    ]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.get("trek", "trek.example.com")).toMatchObject({ meta: { title: "Fresher" } });

    // An in-flight refresh is not overwritten by a concurrent seed.
    const refreshed = store.refresh("trek", "trek.example.com");
    store.seed([
      { cardId: "trek", address: "trek.example.com", meta: meta({ title: "Seeded", checkedAt: 30 }) },
    ]);
    expect(store.get("trek", "trek.example.com")).toMatchObject({
      status: "ready",
      refreshing: true,
      meta: { title: "Fresher" },
    });
    calls[0]!.resolve(meta({ title: "Refreshed", checkedAt: 40 }));
    await refreshed;
    expect(store.get("trek", "trek.example.com")).toMatchObject({
      status: "ready",
      refreshing: false,
      meta: { title: "Refreshed" },
    });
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
