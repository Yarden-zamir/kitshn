import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import { affected, type Site, type SiteContract, type Read, type Key, type List, type Name } from "./site.js";

// Multiple live adapters can share a QueryClient. Only purge namespaces left by earlier sessions.
const active = new WeakMap<QueryClient, Set<unknown>>();

export function createQueries<C extends SiteContract>(site: Site<C>) {
  // A persisted snapshot can hydrate even after connect(). Never look up another session's keys.
  const root = ["kitshn", "site"] as const;
  const prefix = [...root, crypto.getRandomValues(new Uint32Array(4)).join("-")] as const;
  const pending = new Set<{ key: readonly unknown[]; dirty: boolean }>();
  function options<T>(read: Read<T>) {
    return queryOptions({
      queryKey: [...prefix, ...read.key] as const,
      queryFn: async ({ signal }) => {
        // A router loader has no observer to restart a cancelled request. Re-read in the same promise.
        const request = { key: read.key, dirty: false };
        pending.add(request);
        try {
          for (;;) {
            request.dirty = false;
            const answer = await read.fetch(signal);
            if (!request.dirty || signal.aborted) return answer;
          }
        } finally {
          pending.delete(request);
        }
      },
      refetchOnWindowFocus: false,
      retry: false,
    });
  }
  function connect(client: QueryClient) {
    const namespaces = active.get(client) ?? new Set<unknown>();
    active.set(client, namespaces);
    namespaces.add(prefix[root.length]);
    const stale = (key: readonly unknown[]) => !namespaces.has(key[root.length]);
    const clearMutations = (key: readonly unknown[], startup = false) => {
      const mutations = client.getMutationCache();
      for (const mutation of mutations.findAll({ mutationKey: key }))
        if (!startup || stale(mutation.options.mutationKey!)) mutations.remove(mutation);
    };
    clearMutations(root, true);
    client.removeQueries({
      queryKey: root,
      predicate: (query) => stale(query.queryKey) && !query.getObserversCount(),
    });
    const stop = site.watch((event) => {
      if (event.type === "reset") {
        clearMutations(prefix);
        void client.resetQueries({ queryKey: prefix });
        return;
      }
      const filters = {
        queryKey: prefix,
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          affected(queryKey.slice(prefix.length), event),
      };
      // Invalidation alone reuses a first fetch with no cached value. A late first page could hide the event.
      for (const request of pending) if (affected(request.key, event)) request.dirty = true;
      void client.cancelQueries({ ...filters, type: "active" });
      void client.invalidateQueries(filters);
    });
    return () => {
      stop();
      namespaces.delete(prefix[root.length]);
      clearMutations(prefix);
      // StrictMode can reconnect while the child observer stays mounted.
      client.removeQueries({ queryKey: prefix, predicate: (query) => !query.getObserversCount() });
    };
  }
  const mutation = <I, O>(kind: string, name: string, mutationFn: (input: I) => Promise<O>) =>
    mutationOptions({
      mutationKey: [...prefix, kind, name],
      mutationFn,
      retry: false,
    });
  return {
    connect,
    me: () => options(site.reads.me),
    collection: <N extends Name<C["collections"]>>(name: N, list?: List<C["collections"][N]>) =>
      options(site.reads.list(name, list)),
    row: <N extends Name<C["collections"]>>(name: N, id: string) => options(site.reads.row(name, id)),
    kv: (key: Key<C>, scope?: "me" | "shared") => options(site.reads.kv(key, scope)),
    state: () => options(site.reads.state),
    query: <N extends Name<C["queries"]>>(name: N, params: C["queries"][N]["params"]) =>
      options(site.reads.query(name, params)),
    add: <N extends Name<C["collections"]>>(name: N) =>
      mutation("add", name, (data: C["collections"][N]) => site.collection(name).add(data)),
    hook: <N extends Name<C["hooks"]>>(name: N) =>
      mutation("hook", name, (input: C["hooks"][N]) => site.hook(name, input)),
    op: <N extends Name<C["ops"]>>(name: N) =>
      mutation("op", name, (input: C["ops"][N]) => site.op(name, input)),
  };
}
