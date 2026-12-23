// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { dehydrate, hydrate, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { createSite, type Change, type loadSdk } from "./site.ts";
import { createHooks } from "./react.ts";
import { createQueries } from "./tanstack.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fixture(autoOpen = true) {
  const requests: { path: string; signal: AbortSignal; answer: (body: unknown, status?: number) => void }[] =
    [];
  let principal = "alice";
  const visitor = vi.fn(async (_signal: AbortSignal): Promise<Response> =>
    Response.json({ signedIn: true, principalId: principal, level: "use" }),
  );
  const send = vi.fn(async (): Promise<unknown> => ({ status: "delivered", body: "private" }));
  let listener: (event: Change) => void;
  const close = vi.fn();
  const update = vi.fn(async () => {});
  const stop = vi.fn();
  const submitPatch = vi.fn(async () => ({ status: "committed", id: "note" }));
  const sdk = async () =>
    ({
      watchRelease(offer: (next: unknown) => void, preserve: () => boolean) {
        offer({
          from: "one",
          to: "two",
          update: async () => {
            if (preserve()) await update();
          },
        });
        return { stop, check: async () => {} };
      },
      prepare: async (action: string, name: string) => ({ action, name, id: "saved", expires: 100 }),
      collection: () => ({ submitPatch }),
      onEvent(callback: (event: Change) => void) {
        listener = callback;
        if (autoOpen) queueMicrotask(() => callback({ type: "connected" }));
        return close;
      },
      hook: send,
    }) as unknown as Awaited<ReturnType<typeof loadSdk>>;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit) => {
      if (path === "/_kitshn/me") return visitor(init.signal!);
      const pending = Promise.withResolvers<Response>();
      init.signal?.addEventListener("abort", () => pending.reject(init.signal!.reason), { once: true });
      requests.push({
        path,
        signal: init.signal!,
        answer: (body, status = 200) => pending.resolve(Response.json(body, { status })),
      });
      return pending.promise;
    }),
  );
  const site = createSite({ sdk });
  const hooks = createHooks(site);
  return {
    site,
    visitor,
    send,
    submitPatch,
    stop,
    update,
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

it("never exposes a persisted visitor's answers before or after the first identity check", async () => {
  const prior = new QueryClient();
  const old = createQueries(fixture().site);
  prior.setQueryData(old.kv("draft", "me").queryKey, {
    value: "alice",
    version: 1,
    updatedAt: null,
    updatedBy: null,
  });
  const saved = dehydrate(prior);
  const { site, requests, switchUser, visitor } = fixture();
  switchUser();
  const gate = Promise.withResolvers<Response>();
  visitor.mockReturnValueOnce(gate.promise);
  const api = createQueries(site);
  const client = new QueryClient();
  hydrate(client, saved);
  const stop = api.connect(client);
  const draft = api.kv("draft", "me");
  const observer = new QueryObserver(client, draft);
  const values: unknown[] = [];
  const off = observer.subscribe((result) => values.push(result.data?.value));
  try {
    expect(observer.getCurrentResult().data).toBeUndefined();
    // Persistence can also finish restoring after startup.
    hydrate(client, saved);
    expect(client.getQueryData(draft.queryKey)).toBeUndefined();
    gate.resolve(Response.json({ signedIn: true, principalId: "bob", level: "use" }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(values).not.toContain("alice");
    requests[0]!.answer({ value: "bob" });
    await waitFor(() => expect(observer.getCurrentResult().data?.value).toBe("bob"));
  } finally {
    off();
    stop();
    client.clear();
    prior.clear();
  }
});

it.each(["ensureQueryData", "fetchQuery"] as const)(
  "keeps an unobserved %s alive across open and row events",
  async (method) => {
    const { site, requests, emit } = fixture(false);
    const api = createQueries(site);
    const client = new QueryClient();
    const stop = api.connect(client);
    const list = api.collection("notes");
    try {
      const pending = (
        method === "fetchQuery" ? client.fetchQuery(list) : client.ensureQueryData(list)
      ).catch((error: unknown) => error);
      await Promise.resolve();
      await act(async () => emit({ type: "connected" }));
      await waitFor(() => expect(requests).toHaveLength(1));
      emit({ type: "row", collection: "notes" });
      expect(requests[0]!.signal.aborted).toBe(false);
      requests[0]!.answer({ cursor: "old" });
      await waitFor(() => expect(requests).toHaveLength(2));
      requests[1]!.answer({ cursor: "fresh" });
      await expect(pending).resolves.toEqual({ cursor: "fresh" });
      expect(client.getQueryData(list.queryKey)?.cursor).toBe("fresh");
    } finally {
      stop();
      client.clear();
    }
  },
);

it("last hook cleanup leaves the identity check owned by direct reads and writes running", async () => {
  const { site, hooks, visitor, requests, send } = fixture();
  const gate = Promise.withResolvers<Response>();
  visitor.mockReturnValueOnce(gate.promise);
  const hook = renderHook(() => hooks.useMe());
  const write = site.hook("send", {});
  const read = site
    .collection("notes")
    .list()
    .catch((error: unknown) => error);
  hook.unmount();
  gate.resolve(Response.json({ signedIn: true, principalId: "alice", level: "use" }));
  await expect(write).resolves.toMatchObject({ status: "delivered" });
  expect(send).toHaveBeenCalledOnce();
  await waitFor(() => expect(requests).toHaveLength(1));
  requests[0]!.answer({ cursor: null });
  await expect(read).resolves.toEqual({ cursor: null });
  expect(visitor).toHaveBeenCalledOnce();
});

it("waits for the socket before reading once, ignores ordinary pageshow, and refreshes on restore and reopen", async () => {
  vi.useFakeTimers();
  try {
    const { hooks, requests, visitor, emit } = fixture(false);
    const me = renderHook(() => hooks.useMe());
    await act(async () => {});
    expect(me.result.current.data).toBeDefined();
    renderHook(() => hooks.useCollection("notes"));
    const show = (persisted: boolean) =>
      (globalThis as unknown as EventTarget).dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted }),
      );
    await act(async () => {
      show(false);
    });
    expect(requests).toHaveLength(0);
    await act(async () => emit({ type: "connected" }));
    expect(requests).toHaveLength(1);
    expect(visitor).toHaveBeenCalledOnce();
    await act(async () => {
      show(true);
    });
    expect(requests).toHaveLength(2);
    expect(visitor).toHaveBeenCalledTimes(2);
    await act(async () => emit({ type: "connected" }));
    expect(requests).toHaveLength(3);
    expect(visitor).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("uses one focus refresh path in TanStack", () => {
  const { site } = fixture();
  expect(createQueries(site).collection("notes").refetchOnWindowFocus).toBe(false);
});

it("retains the visitor, data, socket and pending write on a transient identity failure", async () => {
  const { hooks, site, requests, visitor, send, close } = fixture();
  const view = renderHook(() => ({ me: hooks.useMe(), note: hooks.useKv("draft", "me") }));
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]!.answer({ value: "private" }));
  const pending = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(pending.promise);
  const write = site.hook("send", {});
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  visitor.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await act(async () => view.result.current.me.refresh());
  pending.resolve({ status: "delivered" });
  await expect(write).resolves.toMatchObject({ status: "delivered" });
  expect(view.result.current.me.data?.principalId).toBe("alice");
  expect(view.result.current.me.error).toBeDefined();
  expect(view.result.current.note.data?.value).toBe("private");
  expect(close).not.toHaveBeenCalled();
});

it.each([404, 405, 408, 429])("keeps private data and writes on a %i identity check", async (status) => {
  const { hooks, site, requests, visitor, close } = fixture();
  const view = renderHook(() => ({ me: hooks.useMe(), note: hooks.useKv("draft", "me") }));
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]!.answer({ value: "private" }));
  visitor.mockResolvedValueOnce(Response.json({}, { status }));
  const calls = visitor.mock.calls.length;
  act(() => view.result.current.me.refresh());
  await waitFor(() => expect(visitor.mock.calls.length).toBeGreaterThan(calls));
  await act(async () => {});
  expect(view.result.current.note.data?.value).toBe("private");
  expect(close).not.toHaveBeenCalled();
  // The next check answers again and the earlier session goes on, with no reset.
  await expect(site.hook("send", {})).resolves.toMatchObject({ status: "delivered" });
  expect(view.result.current.note.data?.value).toBe("private");
});

it("checks the visitor when TanStack connects, so a prefetch from another account never shows", async () => {
  const { site, switchUser, visitor } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const draft = api.kv("draft", "me");
  // A router loader cached alice's entry before the app connected the adapter.
  await site.me();
  client.setQueryData(draft.queryKey, { value: "alice", version: 1, updatedAt: 0, updatedBy: null });
  switchUser();
  const before = visitor.mock.calls.length;
  const stop = api.connect(client);
  const observer = new QueryObserver(client, { ...draft, staleTime: 60_000 });
  const seen: unknown[] = [];
  const off = observer.subscribe((result) => seen.push(result.data?.value));
  await waitFor(() => expect(visitor.mock.calls.length).toBeGreaterThan(before));
  await waitFor(() => expect(client.getQueryData(draft.queryKey)).toBeUndefined());
  expect(seen).not.toContain("alice");
  off();
  stop();
  client.clear();
});

it.each([401, 403])("clears private data on a refused identity check (%i)", async (status) => {
  const { hooks, requests, visitor, close } = fixture();
  const view = renderHook(() => ({ me: hooks.useMe(), note: hooks.useKv("draft", "me") }));
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]!.answer({ value: "private" }));
  visitor.mockResolvedValue(Response.json({}, { status }));
  await act(async () => view.result.current.me.refresh());
  expect(view.result.current.note.data).toBeUndefined();
  expect(view.result.current.me.data).toBeUndefined();
  expect(close).toHaveBeenCalledOnce();
});

it("aborts an identity request once all its readers have left", () => {
  const { hooks, visitor } = fixture();
  const gate = Promise.withResolvers<Response>();
  visitor.mockReturnValueOnce(gate.promise);
  const me = renderHook(() => hooks.useMe());
  const page = renderHook(() => hooks.useCollection("notes"));
  const signal = visitor.mock.calls[0]![0];
  me.unmount();
  expect(signal.aborted).toBe(false);
  page.unmount();
  expect(signal.aborted).toBe(true);
  gate.resolve(Response.json({ signedIn: true }));
});

it("gives a replaced identity request its own time window, within an overall cap", async () => {
  const { site, visitor } = fixture();
  vi.useFakeTimers();
  try {
    // Every identity request hangs until it is aborted.
    visitor.mockImplementation(
      (signal) =>
        new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
    );
    const outcome = site.me().then(
      () => "answered",
      (error: DOMException) => error.name,
    );
    await vi.advanceTimersByTimeAsync(9_000);
    // A focus replaces the request at 9 s; it must not die at 10 s with the first one's timer.
    (globalThis as unknown as EventTarget).dispatchEvent(new Event("focus"));
    const unwatch = site.watch(() => {});
    (globalThis as unknown as EventTarget).dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe("pending");
    // The shared check still ends: at most 30 s in all.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await outcome).toBe("TimeoutError");
    unwatch();
  } finally {
    vi.useRealTimers();
  }
});

it("still settles an identity check when a listener throws during the reset", async () => {
  const { site, hooks, visitor } = fixture();
  const view = renderHook(() => hooks.useKv("draft", "me"));
  await act(async () => {});
  const unwatch = site.watch((event) => {
    if (event.type === "reset") throw new Error("broken listener");
  });
  const thrown: unknown[] = [];
  const report = (error: unknown) => thrown.push(error);
  process.on("uncaughtException", report);
  try {
    await site.me();
    visitor.mockResolvedValue(Response.json({}, { status: 401 }));
    await expect(site.me()).rejects.toMatchObject({ status: 401 });
    await act(async () => {});
    expect(view.result.current.data).toBeUndefined();
    await waitFor(() => expect(thrown).toHaveLength(1));
  } finally {
    unwatch();
    process.off("uncaughtException", report);
  }
});

it("falls back to HTTP while the first socket stalls and refreshes on late open", async () => {
  const { hooks, requests, emit } = fixture(false);
  vi.useFakeTimers();
  try {
    renderHook(() => hooks.useCollection("notes"));
    await act(async () => vi.advanceTimersByTimeAsync(1000).then(() => {}));
    expect(requests).toHaveLength(1);
    await act(async () => emit({ type: "connected" }));
    expect(requests).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps an observer and a loader started before connect live across reconnects", async () => {
  const { site, requests, emit } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const list = api.collection("notes");
  const other = createQueries(site);
  const draft = api.kv("draft", "me");
  client.setQueryData(draft.queryKey, { value: "fresh", version: 1, updatedBy: null, updatedAt: null });
  const observer = new QueryObserver(client, list);
  const off = observer.subscribe(() => {});
  const cache = client.getMutationCache();
  const own = cache.build(client, { mutationKey: api.add("notes").mutationKey });
  cache.build(client, { mutationKey: other.add("notes").mutationKey });
  let stop = api.connect(client);
  try {
    expect(cache.getAll()).toEqual([own]);
    expect(client.getQueryData(draft.queryKey)?.value).toBe("fresh");
    await waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.answer({ cursor: "first" });
    await waitFor(() => expect(observer.getCurrentResult().data?.cursor).toBe("first"));
    stop();
    stop = api.connect(client);
    const end = other.connect(client);
    await act(async () => {});
    try {
      emit({ type: "row", collection: "notes" });
      await waitFor(() => expect(requests).toHaveLength(2));
      requests[1]!.answer({ cursor: "second" });
      await waitFor(() => expect(observer.getCurrentResult().data?.cursor).toBe("second"));
    } finally {
      end();
    }
  } finally {
    off();
    stop();
    client.clear();
  }
});

it.each(["redirect", "login", "invalid JSON", "missing visitor"])(
  "drops private snapshots on a restored %s response and reconnects on login",
  async (kind) => {
    const { hooks, site, requests, visitor, close } = fixture();
    const view = renderHook(() => ({ me: hooks.useMe(), note: hooks.useKv("draft", "me") }));
    await waitFor(() => expect(requests).toHaveLength(1));
    await act(async () => requests[0]!.answer({ value: "private" }));
    const expired = new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } });
    if (kind === "redirect") Object.defineProperty(expired, "type", { value: "opaqueredirect" });
    visitor.mockResolvedValueOnce(
      kind === "missing visitor"
        ? Response.json({})
        : kind === "invalid JSON"
          ? new Response("{", { headers: { "content-type": "application/json" } })
          : expired,
    );
    await act(async () => {
      (globalThis as unknown as EventTarget).dispatchEvent(
        Object.assign(new Event("pageshow"), { persisted: true }),
      );
    });
    expect(view.result.current.note.data).toBeUndefined();
    expect(view.result.current.me.data).toBeUndefined();
    expect(vi.mocked(fetch).mock.calls.find(([path]) => path === "/_kitshn/me")?.[1]?.redirect).toBe(
      "manual",
    );
    const before = close.mock.calls.length;
    await act(async () => {
      await site.me();
    });
    expect(close.mock.calls.length).toBeGreaterThan(before);
  },
);

it.each(["focus", "pageshow", "connected"])(
  "replaces a pre-%s check before releasing a pending write",
  async (event) => {
    const { site, emit, visitor, send, switchUser } = fixture();
    const stop = site.watch(() => {});
    try {
      await site.me();
      const old = Promise.withResolvers<Response>();
      visitor.mockReturnValueOnce(old.promise);
      const result = site.hook("send", {}).catch((error: unknown) => error);
      // The check of the write is on its way, after the load of the SDK.
      await vi.waitFor(() => expect(visitor).toHaveBeenCalledTimes(2));
      switchUser();
      if (event === "connected") emit({ type: "connected" });
      else
        (globalThis as unknown as EventTarget).dispatchEvent(
          Object.assign(new Event(event), { persisted: true }),
        );
      old.resolve(Response.json({ signedIn: true, principalId: "alice", level: "use" }));
      expect(await result).toMatchObject({ message: expect.stringContaining("before sending") });
      expect(send).not.toHaveBeenCalled();
      expect(visitor.mock.calls[1]![0].aborted).toBe(true);
      expect(visitor).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  },
);

it("keeps a pending write until the replacement check confirms the same visitor", async () => {
  const { site, emit, visitor, send } = fixture();
  const stop = site.watch(() => {});
  try {
    await site.me();
    const old = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    visitor.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const result = site.hook("send", {});
    await vi.waitFor(() => expect(visitor).toHaveBeenCalledTimes(2));
    emit({ type: "connected" });
    old.resolve(Response.json({ signedIn: true, principalId: "alice", level: "use" }));
    await act(async () => {});
    expect(send).not.toHaveBeenCalled();
    fresh.resolve(Response.json({ signedIn: true, principalId: "alice", level: "use" }));
    await expect(result).resolves.toMatchObject({ status: "delivered" });
    expect(send).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it("times out a stalled visitor check and allows a fresh check", async () => {
  vi.useFakeTimers();
  try {
    const { site, visitor, send } = fixture();
    visitor.mockReturnValueOnce(new Promise(() => {}));
    const result = site.hook("send", {}).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(visitor.mock.calls[0]![0].aborted).toBe(true);
    expect(await result).toMatchObject({ name: "TimeoutError" });
    expect(send).not.toHaveBeenCalled();
    await expect(site.me()).resolves.toMatchObject({ principalId: "alice" });
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("settles fetchQuery under continuous events with observer=%s", async (observed) => {
  const { site, requests, emit } = fixture();
  const api = createQueries(site);
  const client = new QueryClient();
  const stop = api.connect(client);
  const list = api.collection("notes");
  const off = observed ? new QueryObserver(client, list).subscribe(() => {}) : undefined;
  try {
    const result = vi.fn();
    const loader = client.fetchQuery(list).then(result, result);
    for (let n = 0; n < 3 && !result.mock.calls.length; n++) {
      await waitFor(() => expect(requests[n]).toBeDefined());
      await act(async () => {
        emit({ type: "row", collection: "notes" });
        requests[n]!.answer({ cursor: String(n) });
      });
    }
    expect(result).toHaveBeenCalledWith({ cursor: "2" });
    await loader;
    // Edits arrived after the last read: the cached answer is stale even when no reader is mounted.
    if (!observed) await waitFor(() => expect(client.getQueryState(list.queryKey)?.isInvalidated).toBe(true));
  } finally {
    off?.();
    stop();
    client.clear();
  }
});

it("shows progress during continuous live edits and catches up after the burst", async () => {
  const { hooks, requests, emit } = fixture();
  const view = renderHook(() => hooks.useCollection("notes"));
  await waitFor(() => expect(requests).toHaveLength(1));
  for (let n = 0; n < 3; n++) {
    await act(async () => {
      emit({ type: "row", collection: "notes" });
      requests[n]!.answer({ cursor: String(n) });
    });
  }
  expect(view.result.current.data?.cursor).toBe("2");
  await waitFor(() => expect(requests[3]).toBeDefined());
  await act(async () => requests[3]!.answer({ cursor: "latest" }));
  expect(view.result.current.data?.cursor).toBe("latest");
});

it("delivers a reset missed while nothing watched once TanStack connects", async () => {
  const { site, switchUser, visitor } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const draft = api.kv("draft", "me");
  await site.me();
  client.setQueryData(draft.queryKey, { value: "alice", version: 1, updatedAt: 0, updatedBy: null });
  switchUser();
  // Another unwatched check sees bob first, so the reset happens with no listener.
  await site.me();
  const calls = visitor.mock.calls.length;
  const stop = api.connect(client);
  const observer = new QueryObserver(client, { ...draft, staleTime: 60_000 });
  const off = observer.subscribe(() => {});
  await waitFor(() => expect(client.getQueryData(draft.queryKey)).toBeUndefined());
  expect(visitor.mock.calls.length - calls).toBeLessThanOrEqual(1);
  off();
  stop();
  client.clear();
});

it("keeps the connect check alive when the reader that started it leaves", async () => {
  const { site, switchUser, visitor } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const draft = api.kv("draft", "me");
  await site.me();
  client.setQueryData(draft.queryKey, { value: "alice", version: 1, updatedAt: 0, updatedBy: null });
  switchUser();
  const gate = Promise.withResolvers<Response>();
  visitor.mockImplementationOnce(() => gate.promise);
  const reader = new AbortController();
  const pending = site.me(reader.signal).catch(() => {});
  const stop = api.connect(client);
  reader.abort();
  gate.resolve(Response.json({ signedIn: true, principalId: "bob", level: "use" }));
  await pending;
  const off = new QueryObserver(client, { ...draft, staleTime: 60_000 }).subscribe(() => {});
  await waitFor(() => expect(client.getQueryData(draft.queryKey)).toBeUndefined());
  off();
  stop();
  client.clear();
});

it("recovers a lost reply, refreshes on submission and clears private status on identity change", async () => {
  const { site, hooks, requests, submitPatch, switchUser } = fixture();
  const handle = await site.prepare("patch", "notes");
  const { result } = renderHook(() => ({
    read: hooks.useStatus(handle),
    write: hooks.useSubmitPatch("notes"),
  }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.path).toBe("/_kitshn/recovery/check");
  await act(async () => requests[0]!.answer({ status: "unknown" }));
  submitPatch.mockRejectedValueOnce(new Error("lost reply"));
  await act(async () => {
    await expect(
      result.current.write.mutate({ handle, patch: { title: "first" }, id: "note", ifRevision: "rev" }),
    ).rejects.toThrow("lost reply");
  });
  expect(submitPatch).toHaveBeenCalledWith("note", { title: "first" }, handle, { ifRevision: "rev" });
  await act(async () => requests[1]!.answer({ status: "committed", id: "note" }));
  expect(result.current.read.data).toEqual({ status: "committed", id: "note" });
  switchUser();
  await act(async () => {
    await site.me();
  });
  expect(result.current.read.data).toBeUndefined();
});

it("tracks the selected delivery in TanStack and cancels superseded status reads", async () => {
  const { site, requests, emit } = fixture();
  const api = createQueries(site);
  const client = new QueryClient();
  const stop = api.connect(client);
  const opts = api.deliveryStatus("one");
  const unsubscribe = new QueryObserver(client, opts).subscribe(() => {});
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.path).toBe("/_kitshn/delivery/one");
  emit({ type: "hook", delivery: { id: "two" } });
  expect(requests[0]!.signal.aborted).toBe(false);
  emit({ type: "hook", delivery: { id: "one" } });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]!.signal.aborted).toBe(true);
  requests[1]!.answer({ status: "completed" });
  await waitFor(() => expect(client.getQueryData(opts.queryKey)?.status).toBe("completed"));
  expect(api.submitOp("restart").retry).toBe(false);
  unsubscribe();
  stop();
  client.clear();
});

it("keeps a release prompt through renders and stops watching on unmount", async () => {
  const { hooks, stop, update } = fixture();
  const view = renderHook((safe: boolean) => hooks.useRelease(() => safe), { initialProps: false });
  await waitFor(() => expect(view.result.current.offer?.to).toBe("two"));
  await view.result.current.offer!.update();
  expect(update).not.toHaveBeenCalled();
  view.rerender(true);
  await view.result.current.offer!.update();
  expect(update).toHaveBeenCalledOnce();
  view.unmount();
  expect(stop).toHaveBeenCalledOnce();
});

// Compile the same client and adapter calls an app makes with its generated declarations.
export async function typedRecovery() {
  const site = createSite<{
    collections: { notes: { title: string }; tasks: { title: string } };
    queries: {};
    keys: never;
    hooks: { send: string; ping: string };
    queuedHooks: "send";
    ops: { restart: { delay: number } };
  }>();
  const api = createQueries(site);
  const h = await site.prepare("patch", "notes");
  const p = await site.status(h);
  if (p.status === "committed") p.id satisfies string;
  // @ts-expect-error A patch must keep its original revision.
  await site.collection("notes").submitPatch("row", {}, h, {});
  // @ts-expect-error A receipt belongs to one collection.
  await site.collection("tasks").submitPatch("row", {}, h, { ifRevision: "revision" });
  // @ts-expect-error Only queue hooks have recoverable deliveries.
  await site.prepare("hook", "ping");
  // @ts-expect-error TanStack also excludes synchronous hooks.
  api.submitHook("ping");
  // @ts-expect-error An op cannot reuse a patch handle.
  await site.submitOp("restart", { delay: 1 }, h);
  const queued = await site.prepare("hook", "send");
  (await site.submitHook("send", "hello", queued)).saved satisfies true;
  const op = await site.prepare("op", "restart");
  const result = await site.submitOp("restart", { delay: 1 }, op);
  if (result.status === "pending") result.url satisfies string;
  const upload = await site.prepare("upload");
  const saved = await site.status(upload);
  if (saved.status === "committed") saved.attachment satisfies "attached" | "unattached";
}

const visitorIs = (principalId: string | null, level = "use") =>
  Response.json({ signedIn: principalId !== null, principalId, level });
const REVIEW = "Account changed. Review the action before sending.";

/** Every write of a Site, over an SDK that records what goes out. */
function writes() {
  const sent: string[] = [];
  const record = (path: string): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => (key === "then" ? undefined : record(path + "." + String(key))),
      apply: () => {
        // `state`, `kv` and `collection` only name what a write goes to.
        if (/\.(state|kv|collection)$/.test(path)) return record(path);
        sent.push(path.slice(1));
        return Promise.resolve({});
      },
    });
  const { visitor } = fixture();
  let loading: Promise<void> | undefined;
  const site = createSite({
    live: false,
    sdk: async () => {
      await loading;
      return record("") as Awaited<ReturnType<typeof loadSdk>>;
    },
  });
  /** Holds the SDK back until the answer is called. */
  const holdSdk = () => {
    const held = Promise.withResolvers<void>();
    loading = held.promise;
    return held.resolve;
  };
  const handle = { action: "patch", name: "notes", id: "h", expires: 1 } as never;
  const revision = { ifRevision: "r1" };
  const all: Record<string, () => Promise<unknown>> = {
    "collection.add": () => site.collection("notes").add({}),
    "collection.patch": () => site.collection("notes").patch("one", {}),
    "collection.delete": () => site.collection("notes").delete("one"),
    "collection.submitPatch": () => site.collection("notes").submitPatch("one", {}, handle, revision),
    "collection.submitDelete": () => site.collection("notes").submitDelete("one", handle, revision),
    "state.set": () => site.state().set(1),
    "kv.patch": () => site.kv("draft", "me").patch({}),
    "kv.delete": () => site.kv("draft").delete(),
    prepare: () => site.prepare("upload"),
    submitUpload: () => site.submitUpload(new Blob([]), handle),
    cleanupUpload: () => site.cleanupUpload("one"),
    hook: () => site.hook("send", {}),
    submitHook: () => site.submitHook("send", {}, handle),
    op: () => site.op("restart", {}),
    submitOp: () => site.submitOp("restart", {}, handle),
  };
  return { site, visitor, sent, all, holdSdk };
}

it.each([
  ["a lost session", () => Response.json({}, { status: 401 })],
  ["a public Site without a session", () => visitorIs(null, "view")],
])(
  "sends every first save of the same person after %s, and none of another person (#803)",
  async (_, out) => {
    const { site, visitor, sent, all } = writes();
    let now = () => visitorIs("alice");
    visitor.mockImplementation(async () => now());
    for (const [name, write] of Object.entries(all)) {
      now = () => visitorIs("alice");
      await site.me();
      now = out;
      await site.me().catch(() => {});
      // Signed in again, and pressed before the check of the visitor is done.
      now = () => visitorIs("alice", "control");
      await write();
      expect(sent.splice(0)).toEqual([name]);
      now = out;
      await site.me().catch(() => {});
      now = () => visitorIs("bob");
      await expect(write(), name).rejects.toThrow(REVIEW);
      expect(sent).toEqual([]);
    }
  },
);

it("never sends a write without its author, or after somebody else was there in between", async () => {
  const { site, visitor, sent, all } = writes();
  visitor.mockImplementation(async () => visitorIs("alice"));
  await site.me();
  visitor.mockImplementation(async () => visitorIs(null, "view"));
  await expect(all["collection.add"]!()).rejects.toMatchObject({ status: 401, code: "sign-in" });
  expect(sent).toEqual([]);
  // Whoever writes without a session from the start may do so.
  await all["collection.add"]!();
  expect(sent.splice(0)).toEqual(["collection.add"]);

  visitor.mockImplementation(async () => visitorIs("alice"));
  const stop = site.watch((event) => {
    // As soon as bob is there, alice comes back, before the write goes on.
    if (event.type === "reset" && !event.samePerson) {
      visitor.mockImplementation(async () => visitorIs("alice"));
      void site.me().catch(() => {});
    }
  });
  await site.me();
  visitor.mockImplementation(async () => visitorIs("bob"));
  await expect(all["collection.add"]!()).rejects.toThrow(REVIEW);
  expect(sent).toEqual([]);
  stop();
});

it.each([
  ["another person signed in", () => visitorIs("bob"), { message: REVIEW }],
  ["the session ended", () => Response.json({}, { status: 401 }), { status: 401 }],
  ["the session of a public Site ended", () => visitorIs(null, "view"), { status: 401, code: "sign-in" }],
])("sends no write when %s while the SDK still loads", async (_, then, refusal) => {
  const { site, visitor, sent, all, holdSdk } = writes();
  visitor.mockImplementation(async () => visitorIs("alice"));
  await site.me();
  for (const [name, write] of Object.entries(all)) {
    const load = holdSdk();
    const waits = write();
    waits.catch(() => {});
    // Long enough for a check of alice that does not wait for the SDK.
    await new Promise((resolve) => setTimeout(resolve, 5));
    visitor.mockImplementation(async () => then());
    load();
    await expect(waits, name).rejects.toMatchObject(refusal);
    expect(sent, name).toEqual([]);
    visitor.mockImplementation(async () => visitorIs("alice"));
    await site.me();
  }
});

it("keeps the write, its result and a read when only the level changes, and drops them for another person", async () => {
  const { hooks, site, requests, visitor, send, switchUser } = fixture();
  const view = renderHook(() => ({ me: hooks.useMe(), save: hooks.useHook("send") }));
  await waitFor(() => expect(view.result.current.me.data?.principalId).toBe("alice"));
  const answer = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(answer.promise);
  let saved!: Promise<unknown>;
  act(() => void (saved = view.result.current.save.mutate({})));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const list = site.collection("notes").list();
  await waitFor(() => expect(requests).toHaveLength(1));

  visitor.mockImplementation(async () => visitorIs("alice", "control"));
  await act(async () => view.result.current.me.refresh());
  await act(async () => answer.resolve({ status: "delivered" }));
  await expect(saved).resolves.toMatchObject({ status: "delivered" });
  expect(view.result.current.save.data).toMatchObject({ status: "delivered" });
  // The answer for the old level never shows: the same person gets a fresh one.
  requests[0]!.answer({ rows: ["old"] });
  await waitFor(() => expect(requests).toHaveLength(2));
  requests[1]!.answer({ rows: ["new"] });
  await expect(list).resolves.toMatchObject({ rows: ["new"] });

  const late = site.collection("notes").list();
  await waitFor(() => expect(requests).toHaveLength(3));
  const uncertain = Promise.withResolvers<unknown>();
  send.mockReturnValueOnce(uncertain.promise);
  const lost = site.hook("send", {});
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  switchUser();
  visitor.mockImplementation(async () => visitorIs("bob"));
  await act(async () => view.result.current.me.refresh());
  requests[2]!.answer({ rows: ["alice"] });
  await expect(late).rejects.toThrow("Account changed");
  uncertain.resolve({ status: "delivered" });
  await expect(lost).rejects.toThrow("Account changed. Check the result before retrying.");
  expect(view.result.current.save.data).toBeUndefined();
});

it("keeps a TanStack write of the same person through a new session, and drops it for another person", async () => {
  const { site, visitor, emit } = fixture();
  const client = new QueryClient();
  const api = createQueries(site);
  const stop = api.connect(client);
  await site.me();
  const count = () => client.getMutationCache().getAll().length;
  await client.getMutationCache().build(client, api.hook("send")).execute({});
  visitor.mockImplementation(async () => visitorIs("alice", "control"));
  emit({ type: "connected" });
  await site.me();
  expect(count()).toBe(1);
  visitor.mockImplementation(async () => visitorIs("bob"));
  emit({ type: "connected" });
  await waitFor(() => expect(count()).toBe(0));
  stop();
  client.clear();
});
