// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { createSite, type Change, type loadSdk } from "./site.ts";
import { createHooks } from "./react.ts";
import { createQueries } from "./tanstack.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fixture() {
  const requests: { path: string; signal: AbortSignal; answer: (body: unknown, status?: number) => void }[] =
    [];
  let principal = "alice";
  let listener: (event: Change) => void;
  const close = vi.fn();
  const sdk = async () =>
    ({
      onEvent(callback: (event: Change) => void) {
        listener = callback;
        return close;
      },
      hook: async () => ({ status: "delivered", body: "private" }),
    }) as unknown as Awaited<ReturnType<typeof loadSdk>>;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path === "/_kitshn/me")
      return Response.json({ signedIn: true, principalId: principal, level: "use" });
    const pending = Promise.withResolvers<Response>();
    requests.push({
      path,
      signal: init.signal!,
      answer: (body, status = 200) => pending.resolve(Response.json(body, { status })),
    });
    return pending.promise;
  });
  const site = createSite({ sdk });
  const hooks = createHooks(site);
  return {
    site,
    hooks,
    requests,
    close,
    switchUser: () => {
      principal = "bob";
    },
    emit: (event: Change) => listener(event),
  };
}

it("shares equivalent pages, ignores late answers and aborts only after the last reader leaves", async () => {
  const { hooks, requests, emit, close } = fixture();
  const a = renderHook(() => hooks.useCollection("notes", { limit: 3, where: { a: 1, b: 2 } }));
  const b = renderHook(() => hooks.useCollection("notes", { where: { b: 2, a: 1 }, limit: 3 }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(a.result.current.loading).toBe(true);
  await act(async () => emit({ type: "row", collection: "other" }));
  expect(requests).toHaveLength(1);
  await act(async () => emit({ type: "row", collection: "notes" }));
  expect(requests[0]!.signal.aborted).toBe(true);
  await act(async () => requests[1]!.answer({ rows: [], cursor: "next" }));
  await act(async () => requests[0]!.answer({ rows: [], cursor: "old" }));
  expect(a.result.current.data?.cursor).toBe("next");
  expect(b.result.current.data?.cursor).toBe("next");
  await act(async () => emit({ type: "connected" }));
  expect(requests).toHaveLength(3);
  a.unmount();
  expect(requests[2]!.signal.aborted).toBe(false);
  b.unmount();
  expect(requests[2]!.signal.aborted).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});

it("distinguishes pages, clears a failed read and retries on reconnect", async () => {
  const { hooks, requests, emit } = fixture();
  const page = renderHook((cursor: string | null) => hooks.useCollection("notes", { cursor }), {
    initialProps: null as string | null,
  });
  await waitFor(() => expect(requests).toHaveLength(1));
  page.rerender("two /");
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]!.path).toContain("cursor=two+%2F");
  await act(async () => requests[1]!.answer({ error: { code: "invalid", message: "Bad cursor" } }, 400));
  expect(page.result.current.error?.message).toBe("Bad cursor");
  await act(async () => emit({ type: "connected" }));
  await act(async () => requests[2]!.answer({ rows: [], cursor: null }));
  expect(page.result.current.error).toBeNull();
  expect(page.result.current.data?.rows).toEqual([]);
});

it("drops all private snapshots and replaces the socket before publishing a changed principal", async () => {
  const { hooks, requests, emit, switchUser, close } = fixture();
  const page = renderHook(() => ({
    me: hooks.useMe(),
    note: hooks.useKv("draft", "me"),
    row: hooks.useRow("notes", "one"),
    query: hooks.useQuery("mine", {}),
    presence: hooks.usePresence(),
    send: hooks.useHook("send"),
  }));
  await waitFor(() => expect(requests).toHaveLength(3));
  await act(async () => {
    for (const req of requests) req.answer({ value: "alice" });
    emit({ type: "presence", anonymous: 0, members: [] });
    await page.result.current.send.mutate({});
  });
  expect(page.result.current.note.data?.value).toBe("alice");
  expect(page.result.current.send.data).toBeDefined();
  expect(page.result.current.presence.data).toBeDefined();
  switchUser();
  await act(async () => page.result.current.me.refresh());
  expect(page.result.current.me.data?.principalId).toBe("bob");
  for (const key of ["note", "row", "query", "presence", "send"] as const)
    expect(page.result.current[key].data).toBeUndefined();
  expect(close).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(6);
  await act(async () => requests.findLast((req) => req.path.includes("kv/me"))!.answer({ value: "bob" }));
  expect(page.result.current.note.data?.value).toBe("bob");
});

it("invalidates matching TanStack queries, purges inactive private answers and preserves unrelated app data", async () => {
  const { site, requests, emit, switchUser } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const stop = api.connect(client);
  const list = api.collection("notes", { limit: 2 });
  const observer = new QueryObserver(client, list);
  const unsubscribe = observer.subscribe(() => {});
  await waitFor(() => expect(requests).toHaveLength(1));
  emit({ type: "row", collection: "notes" });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]!.signal.aborted).toBe(true);
  requests[1]!.answer({ rows: [], cursor: "next" });
  await waitFor(() =>
    expect(client.getQueryData(api.collection("notes", { limit: 2 }).queryKey)?.cursor).toBe("next"),
  );
  client.setQueryData(["app"], "other");
  const privateKey = api.kv("draft", "me").queryKey;
  client.setQueryData(privateKey, { value: "alice", version: 1, updatedBy: null, updatedAt: null });
  switchUser();
  await site.me();
  expect(client.getQueryData(privateKey)).toBeUndefined();
  expect(client.getQueryData(list.queryKey)).toBeUndefined();
  expect(client.getQueryData(["app"])).toBe("other");
  unsubscribe();
  stop();
  client.clear();
});

it("checks the identity before sending a mutation and refuses an old account's draft", async () => {
  const { site, switchUser } = fixture();
  await site.me();
  switchUser();
  await expect(site.hook("send", { draft: "alice" })).rejects.toThrow("before sending");
});

it("clears inactive TanStack data on return even without a mounted me query", async () => {
  const { site, switchUser, emit } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const stop = api.connect(client);
  await site.me();
  const key = api.kv("mine", "me").queryKey;
  client.setQueryData(key, { value: "private", version: 1, updatedAt: 0, updatedBy: null });
  switchUser();
  emit({ type: "connected" });
  await waitFor(() => expect(client.getQueryData(key)).toBeUndefined());
  stop();
  client.clear();
});
