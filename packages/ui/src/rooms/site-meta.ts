// The metadata of each card's web address (`GET /api/cards/<cardId>/meta`): title, description, social image, favicon
// and whether the site loads in a frame. One in-memory cache per source, read lazily by the tiles and the card panel.
import { isRecord, VIEW_HEADER, type MemberId } from "@kitshn/core/client";
import type { SiteMeta } from "@kitshn/edge/reads";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { getJson, KernelReadError } from "../lib/kernel.ts";

export type { SiteMeta };

export type MetaState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly meta: SiteMeta; readonly refreshing: boolean }
  | { readonly status: "failed"; readonly message: string; readonly refreshing: boolean };

/**
 * Reads the metadata of one card. `refresh` asks the Worker to fetch the site again instead of its cache. `view`: the view
 * that wants to show it (`access/view`).
 */
export type FetchMeta = (cardId: string, refresh: boolean, view?: MemberId) => Promise<SiteMeta>;

export interface SiteMetaSeed {
  readonly cardId: string;
  readonly address: string;
  readonly meta: SiteMeta;
}

export interface SiteMetaStore {
  /** The state of `(cardId, address)`, or undefined before the first `load`. */
  readonly get: (cardId: string, address: string) => MetaState | undefined;
  /** Starts the first read of `(cardId, address)`. A second call while one runs or after it ends does nothing. */
  readonly load: (cardId: string, address: string, view?: MemberId) => void;
  /**
   * Populates warm cached entries (for example from `GET /api/state`) without clobbering an active fetch or a
   * fresher ready entry.
   */
  readonly seed: (entries: readonly SiteMetaSeed[]) => void;
  /**
   * Reads `(cardId, address)` again with `?refresh=1`, and keeps the old answer on screen until the new one comes. It
   * rejects when the read fails (the Worker refuses a viewer who does not control the card).
   */
  readonly refresh: (cardId: string, address: string) => Promise<void>;
  /** Reads each address again whose last read failed, once for each call. Not one that kitshn does not have (404). */
  readonly retry?: () => void;
  readonly subscribe: (onChange: () => void) => () => void;
  /** Subscribes to changes of one `(cardId, address)` entry so unrelated cards do not re-render. */
  readonly subscribeKey?: (cardId: string, address: string, onChange: () => void) => () => void;
}

const nullableText = (value: unknown, field: string): string | null => {
  if (value === null || typeof value === "string") return value;
  throw new Error(`site meta: ${field} is not a string or null`);
};
const text = (value: unknown, field: string): string => {
  if (typeof value === "string") return value;
  throw new Error(`site meta: ${field} is not a string`);
};

/** Checks the answer of the meta route. The UI bundle carries no `effect`, so this repeats `SiteMeta` by hand. */
export function decodeSiteMeta(body: unknown): SiteMeta {
  if (!isRecord(body)) throw new Error("site meta: the answer is not an object");
  if (typeof body.frameable !== "boolean") throw new Error("site meta: frameable is not a boolean");
  if (typeof body.checkedAt !== "number") throw new Error("site meta: checkedAt is not a number");
  return {
    cardId: text(body.cardId, "cardId"),
    url: text(body.url, "url"),
    title: nullableText(body.title, "title"),
    description: nullableText(body.description, "description"),
    ogImage: nullableText(body.ogImage, "ogImage"),
    faviconUrl: nullableText(body.faviconUrl, "faviconUrl"),
    ...(body.faviconSource === "site" || body.faviconSource === "fallback"
      ? { faviconSource: body.faviconSource }
      : {}),
    frameable: body.frameable,
    frameReason: nullableText(body.frameReason, "frameReason"),
    checkedAt: body.checkedAt,
  };
}

export const metaPath = (cardId: string, refresh: boolean) =>
  `/api/cards/${encodeURIComponent(cardId)}/meta${refresh ? "?refresh=1" : ""}`;

export const httpFetchMeta: FetchMeta = async (cardId, refresh, view) =>
  decodeSiteMeta(
    await getJson(
      metaPath(cardId, refresh),
      view === undefined ? undefined : { headers: { [VIEW_HEADER]: view } },
    ),
  );

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** An answer after a failure waits at least this long, so a person who changes tabs often asks no more. */
const RETRY_PAUSE_MS = 30_000;

/** Maximum concurrent background `load` fetches so a large map does not saturate connections on first paint. */
const MAX_CONCURRENT_LOADS = 6;

/**
 * A cache keyed by `(cardId, address)`, so a new address reads again. Uses per-key subscriptions so a metadata
 * update wakes only the card that owns it, and caps concurrent background loads (explicit `refresh` runs at once).
 * A failed read starts again with `retry`, when somebody comes back to the page. Limit: other entries stay for the life of the
 * page. Revisit if a long-open map shows stale previews.
 */
export function createSiteMetaStore(fetchMeta: FetchMeta): SiteMetaStore {
  const states = new Map<string, MetaState>();
  const running = new Map<string, Promise<void>>();
  const allListeners = new Set<() => void>();
  const keyListeners = new Map<string, Set<() => void>>();
  const queued = new Map<
    string,
    { readonly cardId: string; readonly address: string; readonly view: MemberId | undefined }
  >();
  /** The failed reads, for `retry`. */
  const failed = new Map<
    string,
    { readonly cardId: string; readonly address: string; readonly view: MemberId | undefined }
  >();
  let activeLoads = 0;
  let retriedAt = 0;

  const keyOf = (cardId: string, address: string) => `${cardId}\n${address}`;
  const put = (key: string, state: MetaState) => {
    states.set(key, state);
    const scoped = keyListeners.get(key);
    if (scoped) for (const listener of scoped) listener();
    for (const listener of allListeners) listener();
  };
  const drain = () => {
    while (activeLoads < MAX_CONCURRENT_LOADS && queued.size > 0) {
      const next = queued.entries().next().value;
      if (!next) break;
      const [key, item] = next;
      queued.delete(key);
      if (running.has(key)) continue;
      read(item.cardId, item.address, false, item.view).catch(() => {});
    }
  };
  const read = (cardId: string, address: string, refresh: boolean, view?: MemberId) => {
    const key = keyOf(cardId, address);
    queued.delete(key);
    const pending = running.get(key);
    if (pending) return pending;
    const before = states.get(key);
    if (before === undefined) put(key, { status: "loading" });
    else if (before.status !== "loading") put(key, { ...before, refreshing: true });
    if (!refresh) activeLoads += 1;
    const done = fetchMeta(cardId, refresh, view)
      .then(
        (meta) => {
          failed.delete(key);
          put(key, { status: "ready", meta, refreshing: false });
        },
        (error: unknown) => {
          // A refused or failed refresh keeps the last answer on screen.
          if (before?.status === "ready") put(key, { ...before, refreshing: false });
          else {
            if (!(error instanceof KernelReadError && error.status === 404))
              failed.set(key, { cardId, address, view });
            put(key, { status: "failed", message: message(error), refreshing: false });
          }
          throw error;
        },
      )
      .finally(() => {
        running.delete(key);
        if (!refresh) {
          activeLoads -= 1;
          drain();
        }
      });
    running.set(key, done);
    return done;
  };
  return {
    get: (cardId, address) => states.get(keyOf(cardId, address)),
    load(cardId, address, view) {
      const key = keyOf(cardId, address);
      if (states.has(key) || running.has(key) || queued.has(key)) return;
      if (activeLoads < MAX_CONCURRENT_LOADS) {
        // The state holds a failure, so the first read swallows it.
        read(cardId, address, false, view).catch(() => {});
      } else {
        queued.set(key, { cardId, address, view });
        put(key, { status: "loading" });
      }
    },
    seed(entries) {
      for (const { cardId, address, meta } of entries) {
        const key = keyOf(cardId, address);
        if (running.has(key)) continue;
        const current = states.get(key);
        if (current?.status === "ready" && current.meta.checkedAt >= meta.checkedAt) continue;
        queued.delete(key);
        failed.delete(key);
        put(key, { status: "ready", meta, refreshing: false });
      }
    },
    refresh: (cardId, address) => read(cardId, address, true),
    retry() {
      if (failed.size === 0 || Date.now() - retriedAt < RETRY_PAUSE_MS) return;
      retriedAt = Date.now();
      for (const [key, item] of failed) if (!running.has(key)) queued.set(key, item);
      drain();
    },
    subscribe(onChange) {
      allListeners.add(onChange);
      return () => allListeners.delete(onChange);
    },
    subscribeKey(cardId, address, onChange) {
      const key = keyOf(cardId, address);
      let set = keyListeners.get(key);
      if (set === undefined) {
        set = new Set<() => void>();
        keyListeners.set(key, set);
      }
      set.add(onChange);
      return () => {
        set.delete(onChange);
        if (set.size === 0) keyListeners.delete(key);
      };
    },
  };
}

/** The metadata of a card with a web address, read on first use. `address: null` (a card with no site) reads nothing. */
export function useSiteMeta(
  store: SiteMetaStore,
  cardId: string,
  address: string | null,
): { readonly state: MetaState | null; readonly refresh: () => Promise<void> } {
  const subscribe = useCallback(
    (onChange: () => void) =>
      address === null
        ? () => {}
        : store.subscribeKey
          ? store.subscribeKey(cardId, address, onChange)
          : store.subscribe(onChange),
    [store, cardId, address],
  );
  const getSnapshot = useCallback(
    () => (address === null ? null : (store.get(cardId, address) ?? null)),
    [store, cardId, address],
  );
  const state = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => {
    if (address !== null) store.load(cardId, address);
  }, [store, cardId, address]);
  const refresh = useCallback(async () => {
    if (address !== null) await store.refresh(cardId, address);
  }, [store, cardId, address]);
  return { state, refresh };
}

/** The metadata when it is ready, else null: a loading or failed read shows the plain card. */
export const readyMeta = (state: MetaState | null): SiteMeta | null =>
  state?.status === "ready" ? state.meta : null;
