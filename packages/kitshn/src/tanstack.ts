import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import { affected, type Site, type SiteContract, type Read, type Key, type List, type Name } from "./site.js";

export function createQueries<C extends SiteContract>(site: Site<C>) {
  const prefix = ["kitshn", "site"] as const;
  function options<T>(read: Read<T>) {
    return queryOptions({
      queryKey: [...prefix, ...read.key] as const,
      queryFn: ({ signal }) => read.fetch(signal),
      retry: false,
    });
  }
  function connect(client: QueryClient) {
    const clearMutations = () => {
      const mutations = client.getMutationCache();
      for (const mutation of mutations.findAll({ mutationKey: prefix })) mutations.remove(mutation);
    };
    const stop = site.watch((event) => {
      if (event.type === "reset") {
        clearMutations();
        void client.resetQueries({ queryKey: prefix });
        return;
      }
      const filters = {
        queryKey: prefix,
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          affected(queryKey.slice(prefix.length), event),
      };
      // Invalidation alone reuses a first fetch with no cached value. A late first page could hide the event.
      void client.cancelQueries(filters);
      void client.invalidateQueries(filters);
    });
    return () => {
      stop();
      clearMutations();
      client.removeQueries({ queryKey: prefix });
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
