import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  affected,
  SiteError,
  recoveryMutations,
  type Handle,
  type Action,
  type QueuedHook,
  type Preserve,
  type ReleaseOffer,
  type ReleaseWatch,
  type Site,
  type SiteContract,
  type Read,
  type Change,
  type Key,
  type List,
  type Name,
  type Presence,
} from "./site.js";

export interface Snapshot<T> {
  data: T | undefined;
  loading: boolean;
  error: Error | null;
}
const empty = { data: undefined, loading: true, error: null };
function failed(error: unknown) {
  return {
    data: undefined,
    loading: false,
    error: error instanceof Error ? error : new Error(String(error)),
  };
}
function stableKey(key: readonly unknown[]) {
  return JSON.stringify(key, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
interface Store {
  snapshot: Snapshot<unknown>;
  listeners: Set<() => void>;
  request?: AbortController;
  update: (event: Change) => void;
}

export function createHooks<C extends SiteContract>(site: Site<C>) {
  const send = recoveryMutations(site);
  const stores = new Map<string, Store>();
  let stop: (() => void) | undefined;
  let presence: Presence | undefined;
  function receive(event: Change) {
    if (event.type === "reset") presence = undefined;
    if (event.type === "presence") presence = event;
    for (const store of stores.values()) store.update(event);
  }
  function useRead<T>(read: Read<T> | { key: ["presence"]; fetch?: never }) {
    const key = stableKey(read.key);
    // Only committed subscribers own stores. Abandoned renders allocate no sockets, requests or cache entries.
    const access = useMemo(() => {
      const subscribe = (listener: () => void) => {
        let record = stores.get(key);
        if (!record) {
          const notify = (snapshot: Snapshot<unknown>) => {
            store.snapshot = snapshot;
            for (const current of store.listeners) current();
          };
          let restarts = 0;
          let catchUp = false;
          const store: Store = {
            listeners: new Set(),
            snapshot: empty,
            update(event) {
              if (!read.fetch) {
                if (!site.live || event.type === "unavailable")
                  notify(failed("Live updates are unavailable."));
                else if (presence) notify({ data: presence, error: null, loading: false });
                else if (event.type === "reset") notify(empty);
                return;
              }
              if (!affected(read.key, event)) return;
              // Let a busy collection publish a page after two superseded requests.
              if (!store.request || event.type === "reset" || event.type === "connected") restarts = 0;
              else if (restarts++ >= 2) {
                catchUp = true;
                return;
              }
              catchUp = false;
              store.request?.abort();
              const request = (store.request = new AbortController());
              notify(event.type === "reset" ? empty : { ...store.snapshot, error: null, loading: true });
              void read
                .fetch(request.signal)
                .then(
                  (data) => {
                    if (!request.signal.aborted) notify({ data, error: null, loading: false });
                  },
                  (error) => {
                    if (request.signal.aborted) return;
                    // A failed refresh can be retried without throwing away a form or an existing snapshot.
                    const keep = !(error instanceof SiteError) || error.status >= 500;
                    notify({ ...failed(error), data: keep ? store.snapshot.data : undefined });
                  },
                )
                .finally(() => {
                  if (request.signal.aborted) return;
                  delete store.request;
                  if (catchUp) store.update({ type: "connected" });
                });
            },
          };
          stores.set(key, store);
          record = store;
          stop ??= site.watch(receive);
          store.update({ type: "connected" });
        }
        record.listeners.add(listener);
        return () => {
          record.listeners.delete(listener);
          if (record.listeners.size) return;
          record.request?.abort();
          stores.delete(key);
          if (!stores.size) {
            stop?.();
            stop = undefined;
            presence = undefined;
          }
        };
      };
      const snapshot = () => (stores.get(key)?.snapshot ?? empty) as Snapshot<T>;
      return { subscribe, snapshot, refresh: () => stores.get(key)?.update({ type: "connected" }) };
    }, [key]);
    return {
      ...useSyncExternalStore(access.subscribe, access.snapshot, () => empty),
      refresh: access.refresh,
    };
  }
  function useMutation<I, O>(send: (input: I) => Promise<O>) {
    const [state, set] = useState<Snapshot<O>>({ ...empty, loading: false });
    const revision = useRef(0);
    useEffect(() => {
      const off = site.watch((event) => {
        if (event.type === "reset" && !event.samePerson) {
          revision.current++;
          set({ ...empty, loading: false });
        }
      });
      return () => {
        revision.current++;
        off();
      };
    }, []);
    async function mutate(input: I) {
      const id = ++revision.current;
      set(empty);
      try {
        const data = await send(input);
        if (id === revision.current) set({ data, error: null, loading: false });
        return data;
      } catch (error) {
        if (id === revision.current) set(failed(error));
        throw error;
      }
    }
    return { ...state, mutate };
  }
  function useRelease(preserve: Preserve) {
    const current = useRef(preserve);
    useEffect(() => {
      current.current = preserve;
    }, [preserve]);
    const [offer, setOffer] = useState<ReleaseOffer>();
    const [error, setError] = useState<unknown>();
    const watch = useRef<ReleaseWatch | undefined>(undefined);
    useEffect(() => {
      let stopped = false;
      void site
        .watchRelease(
          (next) => {
            if (!stopped) setOffer(next);
          },
          () => current.current(),
        )
        .then(
          (next) => {
            if (stopped) next.stop();
            else watch.current = next;
          },
          (reason) => {
            if (!stopped) setError(reason);
          },
        );
      return () => {
        stopped = true;
        watch.current?.stop();
        watch.current = undefined;
      };
    }, []);
    return { offer, error, check: () => watch.current?.check() };
  }
  return {
    useRelease,
    useStatus: <A extends Action>(handle: Handle<A>) => useRead(site.reads.status(handle)),
    useDeliveryStatus: (id: string) => useRead(site.reads.deliveryStatus(id)),
    useSubmitPatch: <N extends Name<C["collections"]>>(name: N) => useMutation(send.patch(name)),
    useSubmitDelete: <N extends Name<C["collections"]>>(name: N) => useMutation(send.delete(name)),
    useSubmitUpload: () => useMutation(send.upload),
    useCleanupUpload: () => useMutation(site.cleanupUpload),
    useSubmitHook: <N extends QueuedHook<C>>(name: N) => useMutation(send.hook(name)),
    useSubmitOp: <N extends Name<C["ops"]>>(name: N) => useMutation(send.op(name)),
    useMe: () => useRead(site.reads.me),
    useCollection: <N extends Name<C["collections"]>>(name: N, options?: List<C["collections"][N]>) =>
      useRead(site.reads.list(name, options)),
    useRow: <N extends Name<C["collections"]>>(name: N, id: string) => useRead(site.reads.row(name, id)),
    useKv: (key: Key<C>, scope?: "me" | "shared") => useRead(site.reads.kv(key, scope)),
    useSiteState: () => useRead(site.reads.state),
    useQuery: <N extends Name<C["queries"]>>(name: N, params: C["queries"][N]["params"]) =>
      useRead(site.reads.query(name, params)),
    usePresence: () => useRead<Presence>({ key: ["presence"] }),
    useHook: <N extends Name<C["hooks"]>>(name: N) =>
      useMutation((value: C["hooks"][N]) => site.hook(name, value)),
    useOp: <N extends Name<C["ops"]>>(name: N) => useMutation((value: C["ops"][N]) => site.op(name, value)),
    useMutation,
  };
}
