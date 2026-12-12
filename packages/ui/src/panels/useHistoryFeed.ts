import type { OpResult } from "@kitshn/core/client";
import type { ChangeDetail, HistoryChangeItem, HistoryQuery, HistoryResponse } from "@kitshn/core/history";
import { useCallback, useEffect, useRef, useState } from "react";
import { resultNotice } from "../lib/plugin-op.ts";
import { messageOf } from "./load.tsx";
import type { PanelsSource } from "./source.ts";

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
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const details = useRef(new Map<string, Promise<ChangeDetail>>());
  const queryKey = JSON.stringify(baseQuery);

  /** The number of the newest first-page read: an answer of an older read (another filter) is dropped. */
  const reads = useRef(0);
  useEffect(() => {
    const read = ++reads.current;
    details.current.clear();
    const loadedQuery = baseQuery.q ?? "";
    setFeed((before) => (before.status === "ready" ? before : { status: "loading" }));
    source.history(baseQuery).then(
      (page) => {
        if (read !== reads.current) return;
        setStale(false);
        setFeed({ status: "ready", page, key: queryKey, query: loadedQuery, more: "idle" });
      },
      (error: unknown) => read === reads.current && setFeed({ status: "failed", message: messageOf(error) }),
    );
    return () => {
      // A filter change or an unmount makes this read stale.
      if (read === reads.current) reads.current += 1;
    };
    // `baseQuery` is a new object each render; its JSON is the key.
  }, [queryKey, version, source, liveTick]);

  const reload = () => {
    setVersion((each) => each + 1);
  };

  const loadMore = async () => {
    if (feed.status !== "ready" || feed.key !== queryKey || feed.more === "loading") return;
    const { page } = feed;
    if (page.next === null) return;
    const read = reads.current;
    setFeed({ ...feed, more: "loading" });
    try {
      const next = await source.history({ ...baseQuery, before: page.next });
      // The filter changed while the page loaded: the new first page wins.
      if (read !== reads.current) return;
      setFeed({
        ...feed,
        // A later page carries no counts: the first page's stay.
        page: { ...next, counts: page.counts, items: [...page.items, ...next.items] },

        more: "idle",
      });
    } catch (error) {
      if (read !== reads.current) return;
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
