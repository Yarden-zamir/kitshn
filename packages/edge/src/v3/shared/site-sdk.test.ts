import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SDK_SOURCE } from "./site-sdk.ts";

type Sdk = Record<string, (...args: unknown[]) => Promise<Record<string, unknown>> | (() => void)> & {
  default: Record<string, unknown>;
};

/** One fake socket per `new WebSocket`, so a test can open, message and close it. */
class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {
    this.closed = true;
    this.onclose?.();
  }
}

const events = new EventTarget();
let sdk: Sdk;
const calls: { url: string; init: RequestInit }[] = [];
let answer: (url: string) => Response | Promise<Response> = () => Response.json({});

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitshn-sdk-"));
  const file = join(dir, "sdk.mjs");
  writeFileSync(file, SDK_SOURCE);
  vi.stubGlobal("location", {
    protocol: "https:",
    host: "board.example.com",
    pathname: "/",
    search: "",
    hash: "",
  });
  vi.stubGlobal("addEventListener", events.addEventListener.bind(events));
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(url);
  });
  sdk = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as Sdk;
});

afterEach(() => {
  calls.length = 0;
  answer = () => Response.json({});
});

const headersOf = (index: number) => calls[index]!.init.headers as Record<string, string>;

describe("the Active Site client module", () => {
  it("keeps recovery IDs out of URLs and uses a dedicated endpoint that older servers refuse", async () => {
    const collection = sdk.default.collection as (name: string) => {
      prepareAdd(): Promise<{ id: string }>;
      submit(data: object, action: { id: string }, opts?: { id: string }): Promise<unknown>;
      addStatus(id: string): Promise<unknown>;
    };
    const tasks = collection("tasks");
    answer = () => Response.json({ id: "action", expires: 1 });
    const action = await tasks.prepareAdd();
    answer = () => Response.json({ status: "committed", id: "row" });
    await tasks.submit({ title: "hello" }, action, { id: "row" });
    expect(await tasks.addStatus(action.id)).toEqual({ status: "committed", id: "row" });
    expect(calls.map((c) => c.url)).toEqual([
      "/_kitshn/recovery/init",
      "/_kitshn/recovery/create/tasks?id=row",
      "/_kitshn/recovery/status",
    ]);
    expect(headersOf(1)["x-kitshn-request-id"]).toBe("action");
    expect(calls[2]!.init.body).toBe(JSON.stringify({ collection: "tasks", id: "action" }));
  });
  it("keeps handles on dedicated routes and binds edits to the original revision", async () => {
    const handle = { action: "patch", id: "action", name: "tasks", expires: 123 };
    answer = () => Response.json(handle);
    expect(await sdk.prepare!("patch", "tasks")).toEqual(handle);
    const collection = sdk.default.collection as (
      name: string,
    ) => Record<string, (...args: unknown[]) => unknown>;
    const tasks = collection("tasks"),
      ifRevision = "r" + "1".repeat(32);
    await tasks.submitPatch!("row", {}, handle, { ifRevision });
    await tasks.submitDelete!("row", { ...handle, action: "delete" }, { ifRevision });
    await sdk.status!(handle);
    await sdk.submitUpload!(
      new Blob(["bytes"]),
      { ...handle, action: "upload", name: "" },
      { filename: "test" },
    );
    await sdk.cleanupUpload!("file");
    await sdk.submitOp!("restart", {}, { ...handle, action: "op", name: "restart" });
    await sdk.submitHook!("send", {}, { ...handle, action: "hook", name: "send" });
    await sdk.deliveryStatus!("one");
    expect(() => tasks.submitDelete!("row", handle, { ifRevision })).toThrow("Prepare");
    expect(calls.map(({ url }) => url.slice("/_kitshn/".length))).toEqual([
      "recovery/prepare",
      "recovery/edit/tasks/row",
      "recovery/edit/tasks/row",
      "recovery/check",
      "recovery/upload",
      "recovery/cleanup/file",
      "recovery/op/restart",
      "recovery/hook/send",
      "delivery/one",
    ]);
    for (const i of [1, 2, 4, 6, 7]) expect(headersOf(i)["x-kitshn-request-id"]).toBe(handle.id);
    for (const i of [1, 2]) expect(headersOf(i)["if-match"]).toBe(JSON.stringify(ifRevision));
    expect(calls[3]?.init.body).toBe(JSON.stringify(handle));
  });
  it("runs the documented lost-reply example across a refusal, uncertainty and retry", async () => {
    const guide = readFileSync(join(import.meta.dirname, "../../../../../docs/user/active-sites.md"), "utf8");
    const example = guide
      .split("#### Check a submission after a lost reply")[1]!
      .split("\x60\x60\x60js")[1]!
      .split("\x60\x60\x60")[0]!;
    const file = join(mkdtempSync(join(tmpdir(), "kitshn-retry-")), "example.mjs");
    writeFileSync(
      file,
      "export function setup(kitshn,sessionStorage){const todos=kitshn.collection('todos');\n" +
        example +
        "\nreturn {submitTask,checkSubmission};}",
    );
    const { setup } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    const values = new Map<string, string>();
    const { submitTask, checkSubmission } = setup(sdk.default, {
      getItem: values.get.bind(values),
      setItem: values.set.bind(values),
      removeItem: values.delete.bind(values),
    });
    const data = { title: "private" };
    const refuse = () => Response.json({ error: { code: "rate-limited" } }, { status: 429 });
    const init = () => Response.json({ id: "handle" });
    answer = (url) => (url.endsWith("init") ? init() : refuse());
    await expect(submitTask(data)).rejects.toMatchObject({ status: 429 });
    expect(values.size).toBe(0);
    answer = (url) => {
      if (url.endsWith("init")) return init();
      throw Error("lost");
    };
    const first = submitTask(data);
    await expect(submitTask(data)).rejects.toThrow("Already sending");
    await expect(first).rejects.toThrow("lost");
    expect([...values.values()]).toEqual([JSON.stringify({ id: "handle" })]);
    answer = () => Response.json({ status: "unknown" });
    expect(await checkSubmission()).toEqual({ status: "unknown" });
    answer = refuse;
    await expect(submitTask(data, true)).rejects.toMatchObject({ status: 429 });
    expect(values.size).toBe(1);
    answer = () => Response.json({ status: "committed", id: "row" });
    expect(await submitTask(data, true)).toBe("row");
    expect(values.size).toBe(0);
    expect(calls.filter((c) => c.url.endsWith("init"))).toHaveLength(2);
  });
  it("preserves sync hook clipping and rejects a failed delivery", async () => {
    const hook = sdk.default.hook as (name: string) => Promise<unknown>;
    for (const flags of [{}, { truncated: true }]) {
      const result = { status: "delivered", body: "{}", upstreamStatus: 200, ...flags };
      answer = () => Response.json(result);
      expect(await hook("calculate")).toStrictEqual(result);
    }
    answer = () => Response.json({ status: "failed" }, { status: 502 });
    await expect(hook("calculate")).rejects.toMatchObject({ status: 502 });
  });
  it("requests a collection total only when selected", async () => {
    const collection = sdk.default.collection as (name: string) => { list(opts?: object): Promise<unknown> };
    const tasks = collection("tasks");
    await tasks.list();
    expect(calls[0]!.url).toBe("/_kitshn/data/tasks");
    answer = () => Response.json({ rows: [], cursor: null, total: 3 });
    expect(await tasks.list({ cursor: "next", includeTotal: true })).toMatchObject({ total: 3 });
    expect(calls[1]!.url).toBe("/_kitshn/data/tasks?cursor=next&includeTotal=true");
  });

  it("probes for a new release on window focus and failed chunks, at most every 30 s otherwise", async () => {
    answer = () => new Response(null, { headers: { "x-kitshn-release": "one" } });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const probes = () => calls.filter((call) => call.init.method === "HEAD").length;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    // A captured event from an element keeps that element as its target.
    const send = (type: string, target?: object, extra: object = {}) => {
      const event = Object.assign(new Event(type), extra);
      if (target) Object.defineProperty(event, "target", { value: target });
      events.dispatchEvent(event);
    };
    try {
      const watch = (sdk.default["watchRelease"] as (offer: () => void) => { check(e?: unknown): unknown })(
        () => {},
      );
      await settle();
      expect(probes()).toBe(1);
      // A page without a file of its own answers 200 only to a call that asks for HTML.
      expect(calls.at(-1)!.init).toMatchObject({ mode: "same-origin", headers: { accept: "text/html" } });
      send("focus", { tagName: "INPUT" });
      send("error", { tagName: "IMG" });
      send("error");
      send("focus");
      send("pageshow");
      send("unhandledrejection");
      await settle();
      expect(probes()).toBe(1);
      now.mockReturnValue(1_031_000);
      send("focus");
      await settle();
      expect(probes()).toBe(2);
      for (const [type, target, extra] of [
        ["error", { tagName: "SCRIPT" }],
        ["error", { tagName: "LINK" }],
        ["vite:preloadError"],
        ["pageshow", undefined, { persisted: true }],
      ] as const) {
        send(type, target, extra);
        await settle();
      }
      expect(probes()).toBe(6);
      // `button.onclick = watch.check` passes the click, and still probes at once.
      await watch.check(Object.assign(new Event("click"), { persisted: false }));
      expect(probes()).toBe(7);
    } finally {
      now.mockRestore();
    }
  });

  it("stays small: at most 5200 bytes gzipped", () => {
    expect(gzipSync(SDK_SOURCE).byteLength).toBeLessThanOrEqual(5200);
  });

  it("exports every helper on its default object", () => {
    for (const name of [
      "watchRelease",
      "submitOp",
      "submitHook",
      "deliveryStatus",
      "submitUpload",
      "cleanupUpload",
      "prepare",
      "status",
      "me",
      "login",
      "state",
      "kv",
      "collection",
      "query",
      "upload",
      "deleteUpload",
      "hook",
      "op",
      "askStatus",
      "notify",
      "onEvent",
      "onPresence",
    ])
      expect(typeof sdk.default[name], name).toBe("function");
  });

  it("sends the CSRF header on every write and none on reads, below /_kitshn/", async () => {
    await (sdk.default["me"] as () => Promise<unknown>)();
    const kv = sdk.default["kv"] as (
      key: string,
      opts?: unknown,
    ) => Record<string, (...a: unknown[]) => unknown>;
    await kv("a b").set!({ n: 1 }, { ifVersion: 3 });
    await kv("x", { scope: "me" }).patch!({ n: 2 });
    await (sdk.default["notify"] as (m: unknown) => Promise<unknown>)({ title: "Hi" });
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", "/_kitshn/me"],
      ["PUT", "/_kitshn/kv/a%20b"],
      ["PATCH", "/_kitshn/kv/me/x"],
      ["POST", "/_kitshn/notify"],
    ]);
    expect(headersOf(0)["x-kitshn-requested"]).toBeUndefined();
    expect(headersOf(1)).toMatchObject({
      "x-kitshn-requested": "1",
      "if-match": '"v3"',
      "content-type": "application/json",
    });
    expect(calls[1]!.init.body).toBe('{"n":1}');
    expect(headersOf(3)["x-kitshn-requested"]).toBe("1");
  });

  it("throws a KitshnError with the code of a refusal, and reads a missing key as version 0", async () => {
    answer = () => Response.json({ error: { code: "refused", message: "No." } }, { status: 403 });
    await expect((sdk.default["op"] as (n: string) => Promise<unknown>)("restart")).rejects.toMatchObject({
      status: 403,
      code: "refused",
      message: "No.",
    });
    answer = () => Response.json({ error: { code: "not-found", message: "No key." } }, { status: 404 });
    const kv = sdk.default["kv"] as (key: string) => Record<string, () => Promise<unknown>>;
    expect(await kv("gone").get!()).toEqual({ value: null, version: 0, updatedAt: null, updatedBy: null });
  });

  it("waits on an Ask of an op until it is no longer pending", async () => {
    let reads = 0;
    answer = (url) =>
      url.startsWith("/_kitshn/op/")
        ? Response.json(
            { status: "ask", askId: "a1", url: "https://kit.example.com/ask/a1" },
            { status: 202 },
          )
        : Response.json({ status: reads++ === 0 ? "pending" : "approved" });
    const result = (await (sdk.default["op"] as (n: string, i: unknown) => Promise<Record<string, unknown>>)(
      "deploy",
      { tag: "v1" },
    )) as { status: string; wait: (ms: number) => Promise<string> };
    expect(result.status).toBe("ask");
    expect(await result.wait(1)).toBe("approved");
    expect(calls.map((call) => call.url)).toEqual([
      "/_kitshn/op/deploy",
      "/_kitshn/ask/a1",
      "/_kitshn/ask/a1",
    ]);
  });

  it("shares one live socket, reconnects with backoff, and stops after the last listener", async () => {
    vi.useFakeTimers();
    try {
      FakeSocket.all = [];
      const seen: unknown[] = [];
      const presence: unknown[] = [];
      const stopEvents = (sdk.default["onEvent"] as (cb: (m: unknown) => void) => () => void)((m) =>
        seen.push(m),
      );
      const stopPresence = (sdk.default["onPresence"] as (cb: (m: unknown) => void) => () => void)((m) =>
        presence.push(m),
      );
      expect(FakeSocket.all).toHaveLength(1);
      const first = FakeSocket.all[0]!;
      expect(first.url).toBe("wss://board.example.com/_kitshn/live");
      first.onopen?.();
      first.onmessage?.({ data: JSON.stringify({ type: "presence", members: [], anonymous: 1 }) });
      first.onmessage?.({ data: "pong" });
      expect(seen).toEqual([{ type: "connected" }, { type: "presence", members: [], anonymous: 1 }]);
      expect(presence).toHaveLength(1);
      first.onclose?.();
      expect(FakeSocket.all).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeSocket.all).toHaveLength(2);
      FakeSocket.all[1]!.onclose?.();
      await vi.advanceTimersByTimeAsync(999);
      expect(FakeSocket.all).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeSocket.all).toHaveLength(3);
      stopEvents();
      stopPresence();
      expect(FakeSocket.all[2]!.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeSocket.all).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a waiting reconnect when the last listener leaves while no socket is open", async () => {
    vi.useFakeTimers();
    try {
      FakeSocket.all = [];
      const stop = (sdk.default["onEvent"] as (cb: (m: unknown) => void) => () => void)(() => {});
      FakeSocket.all[0]!.onopen?.();
      FakeSocket.all[0]!.onclose?.();
      expect(vi.getTimerCount()).toBe(1);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers an initial read to a late subscribe on an already-open socket", async () => {
    FakeSocket.all = [];
    answer = (url) =>
      url === "/_kitshn/kv/late"
        ? Response.json({ value: { ok: true }, version: 2, updatedAt: 1, updatedBy: null })
        : Response.json({});
    const stopFirst = (sdk.default["onEvent"] as (cb: (m: unknown) => void) => () => void)(() => {});
    expect(FakeSocket.all).toHaveLength(1);
    FakeSocket.all[0]!.onopen?.();
    const received: unknown[] = [];
    const kv = sdk.default["kv"] as (
      key: string,
    ) => Record<string, (cb: (value: unknown) => void) => () => void>;
    const stopLate = kv("late").subscribe!((value) => received.push(value));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toEqual([{ value: { ok: true }, version: 2, updatedAt: 1, updatedBy: null }]);
    stopLate();
    stopFirst();
  });

  it.each(["kv", "state"])(
    "never goes back to an older value of %s when a read answers late",
    async (what) => {
      FakeSocket.all = [];
      const waits: ((value: number) => void)[] = [];
      answer = () =>
        new Promise((resolve) =>
          waits.push((version) =>
            resolve(Response.json({ value: version, version, updatedAt: 1, updatedBy: null })),
          ),
        );
      const entry = (
        sdk.default[what] as (key?: string) => Record<string, (cb: (e: unknown) => void) => () => void>
      )("score");
      const seen: number[] = [];
      const stop = entry.subscribe!((value) => seen.push((value as { version: number }).version));
      const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
      const socket = FakeSocket.all[0]!;
      const live = (version: number, key = what === "kv" ? "score" : "state") =>
        socket.onmessage?.({
          data: JSON.stringify({ type: "kv", scope: "shared", key, value: version, version }),
        });
      socket.onopen?.();
      // Another key says nothing about this one.
      live(99, "other");
      live(8);
      waits[0]!(7);
      await settled();
      expect(seen).toEqual([8]);
      // Two reads: the answer of the first one comes last.
      socket.onopen?.();
      socket.onopen?.();
      waits[2]!(10);
      await settled();
      waits[1]!(9);
      await settled();
      expect(seen).toEqual([8, 10]);
      // The answers come in order, so both count.
      socket.onopen?.();
      socket.onopen?.();
      waits[3]!(11);
      await settled();
      waits[4]!(12);
      await settled();
      live(13);
      expect(seen).toEqual([8, 10, 11, 12, 13]);
      socket.onopen?.();
      stop();
      waits[5]!(14);
      await settled();
      expect(seen).toHaveLength(5);
    },
  );

  it("sends a revision without falling back to an unconditional edit", async () => {
    const state = (sdk.default.state as () => { set: (value: unknown, opts: object) => Promise<unknown> })();
    const ifRevision = "r" + "1".repeat(32);
    await state.set({}, { ifRevision });
    expect(headersOf(0)["if-match"]).toBe(JSON.stringify(ifRevision));
    await expect(state.set({}, { ifRevision, ifVersion: 1 })).rejects.toThrow("revision");
    await expect(state.set({}, { ifRevision: undefined })).rejects.toThrow("revision");
    await expect(state.set({}, { ifRevision: "*" })).rejects.toThrow("revision");
    expect(calls).toHaveLength(1);
  });
  function editor() {
    return (
      sdk.default.kv as (
        key: string,
        opts: object,
      ) => {
        get: () => Promise<unknown>;
        set: (v: unknown, o?: object) => Promise<unknown>;
        patch: (v: unknown, o?: object) => Promise<unknown>;
        delete: () => Promise<unknown>;
        flush: () => Promise<unknown>;
        cancel: () => number;
      }
    )("draft", { debounceMs: 5000 });
  }
  const initial = "r" + "1".repeat(32);
  const next = "r" + "2".repeat(32);
  it.each([{ ifRevision: initial }, { ifVersion: 1 }, { ifVersion: 0 }])(
    "chains same-window patch conditions %j through the returned revision",
    async (opts) => {
      vi.useFakeTimers();
      try {
        let expected = opts.ifRevision
          ? JSON.stringify(opts.ifRevision)
          : JSON.stringify("v" + opts.ifVersion);
        answer = (url) => {
          if (url.endsWith("/me")) return Response.json({ saveScope: "leaf" });
          if (headersOf(calls.length - 1)["if-match"] !== expected) return Response.json({}, { status: 409 });
          expected = JSON.stringify(next);
          return Response.json({ revision: next });
        };
        const key = editor();
        const writes = [key.patch({ nested: null }, opts), key.patch({ nested: { fresh: true } }, opts)];
        if (opts.ifVersion === 0) await vi.advanceTimersByTimeAsync(5000);
        else await key.flush();
        await Promise.all(writes);
        expect(calls.slice(1).map((c) => c.init.body)).toEqual([
          '{"nested":null}',
          '{"nested":{"fresh":true}}',
        ]);
        expect(headersOf(2)["if-match"]).toBe(JSON.stringify(next));
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("keeps a concurrent change between sibling patches", async () => {
    answer = (url) =>
      url.endsWith("/me")
        ? Response.json({ saveScope: "leaf" })
        : calls.length === 2
          ? Response.json({ revision: next })
          : Response.json({}, { status: 409 });
    const key = editor(),
      opts = { ifRevision: initial };
    const first = key.patch({ title: "first" }, opts),
      second = key.patch({ body: "later" }, opts);
    await Promise.all([
      first,
      expect(second).rejects.toMatchObject({ status: 409 }),
      expect(key.flush()).rejects.toMatchObject({ status: 409 }),
    ]);
    expect(headersOf(2)["if-match"]).toBe(JSON.stringify(next));
  });
  it("supersedes all pending patches with one conditional PUT", async () => {
    answer = (url) => Response.json(url.endsWith("/me") ? { saveScope: "leaf" } : { revision: next });
    const key = editor(),
      opts = { ifRevision: initial };
    const writes = [
      key.patch({ a: 1 }, opts),
      key.patch({ b: 2 }, opts),
      key.set({ final: true }, opts),
      key.flush(),
    ];
    expect(await Promise.all(writes)).toEqual(Array(4).fill({ revision: next }));
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "PUT"]);
    expect(headersOf(1)["if-match"]).toBe(JSON.stringify(initial));
    expect(calls[1]!.init.body).toBe('{"final":true}');
  });
  it.each([404, 409])("checks v0 when deleting a missing draft (%i)", async (status) => {
    answer = (url) =>
      url.endsWith("/me")
        ? Response.json({ saveScope: "leaf" })
        : calls.length === 2
          ? Response.json({ error: { code: "missing-key" } }, { status: 404 })
          : Response.json({}, { status });
    const key = editor();
    if (status === 409) expect(await key.get()).toMatchObject({ version: 0 });
    await expect(key.delete()).rejects.toMatchObject({ status });
    expect(headersOf(2)["if-match"]).toBe('"v0"');
  });
  it("does not treat a rolled back route as a missing key", async () => {
    answer = (url) =>
      url.endsWith("/me")
        ? Response.json({ saveScope: "leaf" })
        : Response.json({ error: { code: "not-found" } }, { status: 404 });
    await expect(editor().get()).rejects.toMatchObject({ status: 404 });
  });
  it("preserves the canceled edit condition while identity lookup is pending", async () => {
    const identity = Promise.withResolvers<Response>();
    answer = (url) => (url.endsWith("/me") ? identity.promise : Response.json({}, { status: 409 }));
    const key = editor();
    const save = key.set("edit", { ifRevision: initial }),
      flush = key.flush(),
      remove = key.delete();
    identity.resolve(Response.json({ saveScope: "leaf" }));
    await Promise.all([
      expect(save).rejects.toMatchObject({ name: "AbortError" }),
      expect(flush).rejects.toMatchObject({ name: "AbortError" }),
      expect(remove).rejects.toMatchObject({ status: 409 }),
    ]);
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "DELETE"]);
    expect(headersOf(1)["if-match"]).toBe(JSON.stringify(initial));
  });
  it("cancels a delete awaiting its preliminary read", async () => {
    const read = Promise.withResolvers<Response>(),
      started = Promise.withResolvers<void>();
    answer = (url) => {
      if (url.endsWith("/me")) return Response.json({ saveScope: "leaf" });
      started.resolve();
      return read.promise;
    };
    const key = editor(),
      remove = key.delete();
    await started.promise;
    key.cancel();
    read.resolve(Response.json({ revision: next }));
    await expect(remove).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "GET"]);
  });
  it.each(["login", "logout"])("cancels pending edits at %s", async (method) => {
    answer = () => Response.json({ saveScope: "leaf" });
    const pending = editor().set(1);
    (sdk.default[method] as () => void)();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
  });
  it("serializes removal then recreation of a nested value and snapshots input", async () => {
    answer = () => Response.json({ saveScope: "leaf" });
    const key = editor();
    const patch = { nested: { new: true } };
    const a = key.patch({ nested: null }),
      b = key.patch(patch);
    patch.nested.new = false;
    await key.flush();
    await Promise.all([a, b]);
    expect(calls.slice(1).map((c) => c.init.body)).toEqual(['{"nested":null}', '{"nested":{"new":true}}']);
    expect(headersOf(1)["x-kitshn-scope"]).toBe("leaf");
  });
  it.each([true, false])(
    "serializes timer saves when the second timer fires before the reply: %s",
    async (early) => {
      vi.useFakeTimers();
      try {
        const reply = Promise.withResolvers<Response>();
        answer = (url) =>
          url.endsWith("/me")
            ? Response.json({ saveScope: "leaf" })
            : calls.length === 2
              ? reply.promise
              : Response.json({ revision: next });
        const key = editor();
        const first = key.set(1);
        await vi.advanceTimersByTimeAsync(5000);
        const second = key.set(2);
        if (early) await vi.advanceTimersByTimeAsync(5000);
        expect(calls).toHaveLength(2);
        reply.resolve(Response.json({ revision: initial }));
        await first;
        if (!early) {
          expect(calls).toHaveLength(2);
          await vi.advanceTimersByTimeAsync(5000);
        }
        await second;
        expect(calls.slice(1).map((c) => c.init.body)).toEqual(["1", "2"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("cancels unsent waiters and conditionally deletes after an in-flight save", async () => {
    const reply = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    answer = (url) => {
      if (url.endsWith("/me")) return Response.json({ saveScope: "leaf" });
      if (calls.length === 2) {
        started.resolve();
        return reply.promise;
      }
      return new Response(null, { status: 204 });
    };
    const key = editor();
    const first = key.set(1);
    const flushed = key.flush();
    await started.promise;
    const waiting = key.set(2);
    const removed = key.delete();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(2);
    const revision = "r" + "a".repeat(32);
    reply.resolve(Response.json({ revision }));
    await Promise.all([first, flushed, removed]);
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "PUT", "DELETE"]);
    expect(headersOf(2)["if-match"]).toBe(JSON.stringify(revision));
    await expect(key.set(3)).rejects.toThrow("closed");
  });
  it("deletes only the revision observed by the editor, even if the key has been replaced", async () => {
    const revision = "r" + "c".repeat(32);
    answer = (url) =>
      url.endsWith("/me")
        ? Response.json({ saveScope: "leaf" })
        : calls.length === 2
          ? Response.json({ revision })
          : Response.json({ error: { code: "conflict" } }, { status: 409 });
    const key = editor();
    await key.get();
    await expect(key.delete()).rejects.toMatchObject({ status: 409 });
    expect(headersOf(2)["if-match"]).toBe(JSON.stringify(revision));
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "GET", "DELETE"]);
  });
  it("keeps the unsent draft condition on delete and rejects every canceled waiter", async () => {
    answer = (url) =>
      url.endsWith("/me") ? Response.json({ saveScope: "leaf" }) : new Response(null, { status: 204 });
    const key = editor();
    const ifRevision = "r" + "2".repeat(32);
    const saves = [key.set(1, { ifRevision }), key.set(2, { ifRevision })];
    const result = key.delete();
    await Promise.all(saves.map((s) => expect(s).rejects.toMatchObject({ name: "AbortError" })));
    await result;
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "DELETE"]);
    expect(headersOf(1)["if-match"]).toBe(JSON.stringify(ifRevision));
  });
  it("drops pending drafts on page exit and refuses an older host without account binding", async () => {
    answer = () => Response.json({ saveScope: "leaf" });
    const first = editor();
    const pending = first.set("private");
    events.dispatchEvent(new Event("pagehide"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await first.flush();
    answer = () => Response.json({});
    const old = editor();
    const write = old.set("private");
    await Promise.all([
      expect(write).rejects.toThrow("account"),
      expect(old.flush()).rejects.toThrow("account"),
    ]);
    expect(calls.map((c) => c.url)).toEqual(["/_kitshn/me", "/_kitshn/me"]);
  });
  it("propagates uncertainty to a delete queued during the save", async () => {
    const reply = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    answer = (url) => {
      if (url.endsWith("/me")) return Response.json({ saveScope: "leaf" });
      started.resolve();
      return reply.promise;
    };
    const key = editor();
    const save = key.set(1),
      flush = key.flush();
    await started.promise;
    const drop = key.delete();
    reply.reject(Error("lost"));
    await Promise.all([save, flush, drop].map((p) => expect(p).rejects.toThrow("lost")));
    expect(calls).toHaveLength(2);
  });
  it("never deletes after a lost save reply or sends an explicitly canceled draft", async () => {
    answer = (url) => {
      if (url.endsWith("/me")) return Response.json({ saveScope: "leaf" });
      throw Error("lost");
    };
    const key = editor();
    const draft = key.set("cancel");
    expect(key.cancel()).toBe(1);
    await expect(draft).rejects.toMatchObject({ name: "AbortError" });
    const save = key.set("lost");
    await Promise.all([expect(save).rejects.toThrow("lost"), expect(key.flush()).rejects.toThrow("lost")]);
    await expect(key.delete()).rejects.toThrow("lost");
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "PUT"]);
  });
  it("rejects an undefined revision before it can join or poison a debounced save", async () => {
    vi.useFakeTimers();
    answer = () => Response.json({ saveScope: "leaf" });
    try {
      const state = (
        sdk.default.state as (o: object) => { set: (v: number, o?: object) => Promise<unknown> }
      )({ debounceMs: 50 });
      const invalid = () => state.set(9, { ifRevision: undefined });
      await expect(invalid()).rejects.toThrow("revision");
      const first = state.set(1);
      await expect(invalid()).rejects.toThrow("revision");
      await vi.advanceTimersByTimeAsync(50);
      await first;
      expect(calls.slice(1).map((c) => c.init.body)).toEqual(["1"]);
      const original = "r" + "1".repeat(32);
      const options = { ifRevision: original };
      const guarded = state.set(2, options);
      options.ifRevision = "r" + "2".repeat(32);
      await expect(state.set(3, options)).rejects.toThrow("different conditional");
      await vi.advanceTimersByTimeAsync(50);
      await guarded;
      expect(headersOf(2)["if-match"]).toBe(JSON.stringify(original));
      expect(calls[2]!.init.body).toBe("2");
    } finally {
      vi.useRealTimers();
    }
  });
  it("debounces state writes into one call", async () => {
    vi.useFakeTimers();
    answer = () => Response.json({ saveScope: "leaf" });
    try {
      const state = (
        sdk.default["state"] as (o: unknown) => Record<string, (v: unknown) => Promise<unknown>>
      )({
        debounceMs: 50,
      });
      const writes = [state.set!({ a: 1, b: 1 }), state.patch!({ b: null, c: 3 }), state.patch!({ d: 4 })];
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all(writes);
      expect(calls.map((call) => [call.init.method, call.url, call.init.body])).toEqual([
        ["GET", "/_kitshn/me", undefined],
        ["PUT", "/_kitshn/autosave/state", '{"a":1,"c":3,"d":4}'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
