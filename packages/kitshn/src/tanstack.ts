import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import {
  affected,
  recoveryMutations,
  type Handle,
  type Action,
  type QueuedHook,
  type Site,
  type SiteContract,
  type Read,
  type Key,
  type List,
  type Name,
} from "./site.js";

// Multiple live adapters can share a QueryClient. Only purge namespaces left by earlier sessions.
const active = new WeakMap<QueryClient, Set<unknown>>();

export function createQueries<C extends SiteContract>(site: Site<C>) {
  // A persisted snapshot can hydrate even after connect(). Never look up another session's keys.
  const root = ["kitshn", "site"] as const;
  const prefix = [...root, crypto.getRandomValues(new Uint32Array(4)).join("-")] as const;
  const pending = new Set<{ key: readonly unknown[]; refresh: () => void }>();
  const send = recoveryMutations(site);
  function options<T>(read: Read<T>) {
    return queryOptions({
      queryKey: [...prefix, ...read.key] as const,
      queryFn: async ({ signal, client, queryKey }) => {
        // An observer and a loader can share the same promise. Cancel only the inner HTTP read.
        const query = client.getQueryCache().find({ queryKey });
        let dirty = false;
        let attempt: AbortController | undefined;
        const request = {
          key: read.key,
          refresh() {
            dirty = true;
            if (query?.isActive()) attempt?.abort();
          },
        };
        pending.add(request);
        try {
          for (let n = 0; n < 2; n++) {
            dirty = false;
            attempt = new AbortController();
            try {
              const both = eitherSignal(signal, attempt.signal);
              try {
                const value = await read.fetch(both.signal);
                if (!dirty) return value;
              } finally {
                both.dispose();
              }
            } catch (error) {
              if (!attempt.signal.aborted || signal.aborted) throw error;
            }
          }
          // Continuous edits must still let a loader settle. Catch up mounted readers after it settles.
          attempt = undefined;
          dirty = false;
          const value = await read.fetch(signal);
          // Mark the settled answer stale even with no reader mounted, so a later mount with staleTime refetches it.
          if (dirty)
            setTimeout(() => {
              if (!signal.aborted)
                void client.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
            }, 0);
          return value;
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
        if (!event.samePerson) clearMutations(prefix);
        void client.resetQueries({ queryKey: prefix });
        return;
      }
      const filters = {
        queryKey: prefix,
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          affected(queryKey.slice(prefix.length), event),
      };
      // Invalidation alone reuses a first fetch with no cached value. A late first page could hide the event.
      for (const request of pending) if (affected(request.key, event)) request.refresh();
      void client.invalidateQueries(filters, { cancelRefetch: false });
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
    status: <A extends Action>(handle: Handle<A>) => options(site.reads.status(handle)),
    deliveryStatus: (id: string) => options(site.reads.deliveryStatus(id)),
    submitPatch: <N extends Name<C["collections"]>>(name: N) => mutation("patch", name, send.patch(name)),
    submitDelete: <N extends Name<C["collections"]>>(name: N) => mutation("delete", name, send.delete(name)),
    submitUpload: () => mutation("upload", "", send.upload),
    cleanupUpload: () => mutation("cleanup", "", site.cleanupUpload),
    submitHook: <N extends QueuedHook<C>>(name: N) => mutation("submitHook", name, send.hook(name)),
    submitOp: <N extends Name<C["ops"]>>(name: N) => mutation("submitOp", name, send.op(name)),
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

/** `AbortSignal.any` for two signals, for browsers before Safari 17.4. `dispose` drops the listeners. */
function eitherSignal(a: AbortSignal, b: AbortSignal) {
  const controller = new AbortController();
  const abort = (source: AbortSignal) => () => controller.abort(source.reason);
  const onA = abort(a);
  const onB = abort(b);
  if (a.aborted) onA();
  else if (b.aborted) onB();
  else {
    a.addEventListener("abort", onA, { once: true });
    b.addEventListener("abort", onB, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      a.removeEventListener("abort", onA);
      b.removeEventListener("abort", onB);
    },
  };
}
