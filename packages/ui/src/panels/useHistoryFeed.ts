import type { OpResult } from "@kitshn/core/client";
import type { ChangeDetail, HistoryChangeItem, HistoryQuery, HistoryResponse } from "@kitshn/core/history";
import { useCallback, useMemo, useRef, useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { messageOf, usePanelRead } from "./load.tsx";
import type { PanelsSource } from "./source.ts";

/** A page without an entry that still has a next one: kitshn looked at the newest rows only. */
export const NOTHING_NEW = "Nothing among the newest entries. Older ones can follow.";
export const LOOK_BACK = "Look further back";

type Feed =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "ready";
      readonly page: HistoryResponse;
      /** The search query that `page` answered, so typing never flashes the previous page unfiltered. */
      readonly query: string;
      readonly key: string;
      readonly more: "idle" | "loading";
    };

/** Keep the current page during search. Ignore any later replies to a previous query or refresh. */
export function useHistoryFeed(
  source: PanelsSource,
  baseQuery: HistoryQuery,
  undo: (id: string) => Promise<OpResult<"change.undo">>,
  liveTick = 0,
) {
  const [feed, setFeed] = useState<Feed>({ status: "loading" });
  const [stale, setStale] = useState(false);
  /** How often a first page took the place of the feed. */
  const firsts = useRef(0);
  /** The filter for which somebody loads or loaded a page after the first, so only they start again from the top. */
  const further = useRef<object | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const details = useRef(new Map<string, Promise<ChangeDetail>>());
  const queryKey = JSON.stringify(baseQuery);

  const key = useMemo(() => ({ source, queryKey }), [source, queryKey]);
  const reload = usePanelRead(
    async (current, live) => {
      const waits = () => live && further.current === key;
      if (waits()) return setStale(true);
      details.current.clear();
      setFeed((before) => (before.status === "ready" ? before : { status: "loading" }));
      try {
        const page = await source.history(baseQuery);
        if (!current()) return;
        if (waits()) return setStale(true);
        firsts.current += 1;
        further.current = null;
        setStale(false);
        setFeed({ status: "ready", page, key: queryKey, query: baseQuery.q ?? "", more: "idle" });
      } catch (error) {
        if (!current() || waits()) return;
        firsts.current += 1;
        further.current = null;
        setFeed({ status: "failed", message: messageOf(error) });
      }
    },
    key,
    liveTick,
  );

  const loadMore = async () => {
    if (feed.status !== "ready" || feed.key !== queryKey || feed.more === "loading") return;
    const { page } = feed;
    if (page.next === null) return;
    const first = firsts.current;
    const before = further.current;
    further.current = key;
    setFeed({ ...feed, more: "loading" });
    try {
      const next = await source.history({ ...baseQuery, before: page.next });
      // The filter changed or somebody refreshed while the page loaded: the new first page wins.
      if (first !== firsts.current) return;
      setFeed({
        ...feed,
        // A later page carries no counts: the first page's stay.
        page: { ...next, counts: page.counts, items: [...page.items, ...next.items] },
        more: "idle",
      });
    } catch (error) {
      if (first !== firsts.current) return;
      further.current = before;
      setFeed({ ...feed, more: "idle" });
      setNotice(`Could not load more: ${messageOf(error)}`);
    }
  };

  const loadChange = useCallback(
    (changeId: string) => {
      const cached = details.current.get(changeId);
      if (cached) return cached;
      const read = source.changeDetail(changeId);
      details.current.set(changeId, read);
      read.catch(() => details.current.delete(changeId));
      return read;
    },
    [source],
  );

  const undoOne = async (item: HistoryChangeItem, onDone?: () => void) => {
    try {
      const result = await undo(item.changeId);
      setNotice(resultNotice(result) ?? (result.ok ? "Undid the change." : "kitshn refused the Undo."));
      if (result.ok) {
        onDone?.();
        reload();
      }
    } catch (error) {
      setNotice(messageOf(error));
    }
  };

  return {
    feed,
    stale,
    setStale,
    current: feed.status === "ready" && feed.key === queryKey,
    notice,
    setNotice,
    reload,
    loadMore,
    loadChange,
    undoOne,
  };
}
