// The pages behind the addresses of cards: the frame reads them and puts them into the state of a view (`facts.pages`),
// and a view of kitshn reads them there through the same store that the panels use.
import type { Graph, ViewAsk, ViewFacts, ViewPage } from "@kitshn/core/client";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cardFace } from "../rooms/face.ts";
import { checksAddress } from "../rooms/site-face.ts";
import type { MetaState, SiteMetaStore } from "../rooms/site-meta.ts";
import type { RoomsSnapshot } from "../rooms/source.ts";

type Pages = ViewFacts["pages"];
const NO_PAGES: Pages = {};

/** The address of each card that a view may show and load now. */
export function pageAddresses(
  graph: Graph,
  releases: RoomsSnapshot["siteReleases"],
  emptySites: readonly string[] | undefined,
) {
  const empty = new Set(emptySites);
  return new Map(
    [...graph.cards.values()].flatMap((card) => {
      const { address } = cardFace(card);
      const held = address === null || empty.has(card.id) || checksAddress(releases[card.id]);
      return held ? [] : [[card.id, address] as const];
    }),
  );
}

const pageOf = (address: string, state: MetaState): ViewPage => ({
  address,
  state: state.status,
  about: state.status === "ready" ? state.meta : null,
});

/** What the store of the page knows about them, as data. The same record until one of them changes. */
export function useKnownPages(store: SiteMetaStore, addresses: ReadonlyMap<string, string>): Pages {
  const held = useRef<{ readonly states: ReadonlyMap<string, MetaState>; readonly pages: Pages }>({
    states: new Map(),
    pages: NO_PAGES,
  });
  const read = useCallback(() => {
    const states = new Map<string, MetaState>();
    for (const [cardId, address] of addresses) {
      const state = store.get(cardId, address);
      if (state !== undefined) states.set(cardId, state);
    }
    const { states: before, pages } = held.current;
    if (states.size === before.size && [...states].every(([cardId, state]) => before.get(cardId) === state))
      return pages;
    const next = Object.fromEntries(
      [...states].map(([cardId, state]) => {
        const old = pages[cardId];
        const same = old !== undefined && before.get(cardId) === state;
        return [cardId, same ? old : pageOf(addresses.get(cardId)!, state)];
      }),
    );
    held.current = { states, pages: next };
    return next;
  }, [store, addresses]);
  return useSyncExternalStore(store.subscribe, read);
}

const stateOf = (page: ViewPage | undefined): MetaState | undefined =>
  page === undefined
    ? undefined
    : page.state === "ready" && page.about !== null
      ? { status: "ready", meta: page.about, refreshing: false }
      : page.state === "loading"
        ? { status: "loading" }
        : { status: "failed", message: "This page did not load.", refreshing: false };

/** The store of a view: it reads `facts.pages` and asks the frame for the rest. A tile hears only of its own page. */
export function usePagesStore(pages: Pages, ask: (request: ViewAsk) => void): SiteMetaStore {
  const [held] = useState(() => {
    let now = pages;
    /** The same object until the page changes, as `useSyncExternalStore` wants it. */
    const states = new WeakMap<ViewPage, { readonly state: MetaState | undefined }>();
    const listeners = new Map<string, Set<() => void>>();
    let wanted: string[] = [];
    let send = ask;
    const get = (cardId: string, address: string) => {
      const page = Object.hasOwn(now, cardId) ? now[cardId] : undefined;
      if (page === undefined || page.address !== address) return undefined;
      const known = states.get(page) ?? { state: stateOf(page) };
      states.set(page, known);
      return known.state;
    };
    const subscribeKey = (cardId: string, _address: string, onChange: () => void) => {
      const own = listeners.get(cardId) ?? new Set();
      listeners.set(cardId, own.add(onChange));
      return () => void own.delete(onChange);
    };
    const store: SiteMetaStore = {
      get,
      subscribeKey,
      subscribe: (onChange) => subscribeKey("", "", onChange),
      load(cardId, address) {
        if (get(cardId, address) !== undefined) return;
        // The tiles of one render ask for their pages together.
        if (wanted.length === 0)
          queueMicrotask(() => {
            const cardIds = wanted as never[];
            wanted = [];
            send({ ask: "read-pages", cardIds });
          });
        wanted.push(cardId);
      },
      seed: () => {},
      refresh: async () => {},
    };
    return {
      store,
      set(next: Pages, asks: typeof ask) {
        send = asks;
        const before = now;
        now = next;
        if (before === next) return;
        for (const [cardId, own] of listeners)
          if (before[cardId] !== next[cardId]) for (const notify of own) notify();
      },
    };
  });
  useLayoutEffect(() => held.set(pages, ask));
  return useMemo(() => held.store, [held]);
}
