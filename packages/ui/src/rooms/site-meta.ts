// The metadata of each card's web address (`GET /api/cards/<cardId>/meta`): title, description, social image, favicon
// and whether the site loads in a frame. One in-memory cache per source, read lazily by the tiles and the card panel.
import type { SiteMeta } from "@kitshn/edge/reads";
import { useEffect, useSyncExternalStore } from "react";
import { getJson, isRecord } from "../lib/kernel.ts";

export type { SiteMeta };

export type MetaState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly meta: SiteMeta; readonly refreshing: boolean }
  | { readonly status: "failed"; readonly message: string; readonly refreshing: boolean };

/** Reads the metadata of one card. `refresh` asks the Worker to fetch the site again instead of its cache. */
export type FetchMeta = (cardId: string, refresh: boolean) => Promise<SiteMeta>;

export interface SiteMetaStore {
  /** The state of `(cardId, address)`, or undefined before the first `load`. */
  readonly get: (cardId: string, address: string) => MetaState | undefined;
  /** Starts the first read of `(cardId, address)`. A second call while one runs or after it ends does nothing. */
  readonly load: (cardId: string, address: string) => void;
  /**
   * Reads `(cardId, address)` again with `?refresh=1`, and keeps the old answer on screen until the new one comes. It
   * rejects when the read fails (the Worker refuses a viewer who does not control the card).
   */
  readonly refresh: (cardId: string, address: string) => Promise<void>;
  readonly subscribe: (onChange: () => void) => () => void;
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
    frameable: body.frameable,
    frameReason: nullableText(body.frameReason, "frameReason"),
    checkedAt: body.checkedAt,
  };
}

export const metaPath = (cardId: string, refresh: boolean) =>
  `/api/cards/${encodeURIComponent(cardId)}/meta${refresh ? "?refresh=1" : ""}`;

export const httpFetchMeta: FetchMeta = async (cardId, refresh) =>
  decodeSiteMeta(await getJson(metaPath(cardId, refresh)));

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A cache keyed by `(cardId, address)`, so a new address reads again. Limit: entries stay for the life of the page and
 * a failed read is not retried until `refresh`. Revisit if a long-open map shows stale previews.
 */
export function createSiteMetaStore(fetchMeta: FetchMeta): SiteMetaStore {
  const states = new Map<string, MetaState>();
  const running = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  const keyOf = (cardId: string, address: string) => `${cardId}\n${address}`;
  const put = (key: string, state: MetaState) => {
    states.set(key, state);
    for (const listener of listeners) listener();
  };
  const read = (cardId: string, address: string, refresh: boolean) => {
    const key = keyOf(cardId, address);
    const pending = running.get(key);
    if (pending) return pending;
    const before = states.get(key);
    if (before === undefined || before.status === "loading") put(key, { status: "loading" });
    else put(key, { ...before, refreshing: true });
    const done = fetchMeta(cardId, refresh)
      .then(
        (meta) => put(key, { status: "ready", meta, refreshing: false }),
        (error: unknown) => {
          // A refused or failed refresh keeps the last answer on screen.
          if (before?.status === "ready") put(key, { ...before, refreshing: false });
          else put(key, { status: "failed", message: message(error), refreshing: false });
          throw error;
        },
      )
      .finally(() => running.delete(key));
    running.set(key, done);
    return done;
  };
  return {
    get: (cardId, address) => states.get(keyOf(cardId, address)),
    load(cardId, address) {
      // The state holds a failure, so the first read swallows it.
      if (!states.has(keyOf(cardId, address))) read(cardId, address, false).catch(() => {});
    },
    refresh: (cardId, address) => read(cardId, address, true),
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
}

/** The metadata of a card with a web address, read on first use. `address: null` (a card with no site) reads nothing. */
export function useSiteMeta(
  store: SiteMetaStore,
  cardId: string,
  address: string | null,
): { readonly state: MetaState | null; readonly refresh: () => Promise<void> } {
  const state = useSyncExternalStore(store.subscribe, () =>
    address === null ? null : (store.get(cardId, address) ?? null),
  );
  useEffect(() => {
    if (address !== null) store.load(cardId, address);
  }, [store, cardId, address]);
  return {
    state,
    refresh: async () => {
      if (address !== null) await store.refresh(cardId, address);
    },
  };
}

/** The metadata when it is ready, else null: a loading or failed read shows the plain card. */
export const readyMeta = (state: MetaState | null): SiteMeta | null =>
  state?.status === "ready" ? state.meta : null;
