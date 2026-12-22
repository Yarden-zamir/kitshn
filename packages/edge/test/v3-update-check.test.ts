import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { IDENTITY_SCHEMA_VERSION, V3_VERSION_KEY } from "../src/v3/db/schema.ts";
import { putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { DAEMON_TAG, placeTag } from "../src/v3/kernel/connect.ts";
import { seedOwners } from "../src/v3/kernel/owners.ts";
import { replaceControl } from "../src/v3/page-control.ts";
import worker, { CHECK_HEADER, CHECK_PATH, type V3Env } from "../src/v3/worker.ts";

const settings = env as unknown as V3Env;
const KEY = "k".repeat(43);
const PAGE = '<html><script src="/assets/map.js"></script><link href="/assets/map.css"></html>';
const version = settings.CF_VERSION_METADATA!.id;
afterEach(() => vi.restoreAllMocks());

/** The built map, without the files in `lost`: a lost file answers with the page, as the SPA fallback does. */
const assets = (...lost: string[]) =>
  ({
    fetch: async (input: RequestInfo | URL) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      return pathname.startsWith("/assets/") && !lost.includes(pathname)
        ? new Response("file", { headers: { "content-type": "text/javascript" } })
        : new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
  }) as Fetcher;

function kitshn() {
  const stub = settings.KITSHN.getByName(crypto.randomUUID());
  const workerEnv = {
    ...settings,
    ASSETS: assets(),
    KITSHN_CHECK_KEY: KEY,
    KITSHN: { getByName: () => stub } as unknown as V3Env["KITSHN"],
  };
  const ask = (
    key: string | null = KEY,
    changes: Partial<V3Env> = {},
    url = "https://kit.example.com" + CHECK_PATH,
  ) =>
    worker.fetch(new Request(url, key === null ? {} : { headers: { [CHECK_HEADER]: key } }), {
      ...workerEnv,
      ...changes,
    });
  const check = async (changes?: Partial<V3Env>) =>
    (await ask(KEY, changes)).json<Record<string, unknown> & { pages: string[] }>();
  const seed = () =>
    runInDurableObject(stub, (_, { storage }) => {
      seedOwners(storage, ["owner@example.com"], Date.now());
      putCard(storage.sql, card("m0", { capabilities: { place: { kind: "machine" } } }));
      for (const [host, state, until] of [
        ["open.example.com", "live", Infinity],
        ["old.example.com", "live", 0],
        ["closed.example.com", "closed", Infinity],
      ] as const)
        storage.sql.exec(
          "INSERT INTO public_pages(host,card,id,until_ms,state,due) VALUES(?,'m0',?,?,?,?)",
          host,
          host,
          Math.min(until, Date.now() + 86_400_000),
          state,
          Date.now() + 86_400_000,
        );
    });
  return { stub, ask, check, seed };
}

/** The next calls come from another version of the kernel. */
const update = (stub: DurableObjectStub<undefined>, id: string) =>
  runInDurableObject(stub, (instance) => {
    Object.assign(instance, {
      deployment: () => ({ version: "next", id, host: "kit.example.com", zone: "example.com" }),
      startedAt: Date.now(),
    });
  });

it("reports the map, the files, the alarm and the live public pages of the version that runs", async () => {
  const { check, seed, ask } = kitshn();
  await seed();
  expect(await check()).toEqual({
    worker: version,
    kernel: version,
    reads: IDENTITY_SCHEMA_VERSION,
    map: true,
    files: true,
    alarm: true,
    connected: 0,
    reached: 0,
    pages: ["open.example.com"],
  });
  // An update can change the admin host, and the installer asks at the old one.
  expect((await ask(KEY, { KITSHN_HOST: "new.example.com" })).status).toBe(200);
});

it("looks like any unknown address without the key", async () => {
  const { ask, stub } = kitshn();
  const updateCheck = vi.spyOn(stub, "updateCheck");
  const unknown = await ask(null, {}, "https://kit.example.com/deploy/nothing");
  const text = await unknown.text();
  const tries: [string | null, Partial<V3Env>][] = [
    [null, {}],
    ["x".repeat(43), {}],
    [KEY + "k", {}],
    ["", { KITSHN_CHECK_KEY: "" }],
    [KEY, { KITSHN_CHECK_KEY: undefined }],
    ["short", { KITSHN_CHECK_KEY: "short" }],
  ];
  for (const [key, changes] of tries) {
    const answer = await ask(key, changes);
    expect(answer.status).toBe(unknown.status);
    expect([...answer.headers]).toEqual([...unknown.headers]);
    expect(await answer.text()).toBe(text);
  }
  expect(updateCheck).not.toHaveBeenCalled();
});

it("still answers when the kernel cannot read its data", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await runInDurableObject(stub, (_, { storage }) => putMeta(storage.sql, V3_VERSION_KEY, "99"));
  await evictDurableObject(stub);
  expect(await check()).toMatchObject({ worker: version, kernel: null, map: false, files: true, pages: [] });
  expect(log).toHaveBeenCalledWith("v3 update check: kernel", expect.anything());
});

it("fails when the map of an owner does not load, although the graph does", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await runInDurableObject(stub, (instance) => {
    Object.assign(instance, {
      mapResponse: () => {
        throw new Error("broken view");
      },
    });
  });
  expect(await check()).toMatchObject({ map: false });
});

it("sees a script of the map that is lost", async () => {
  const { check } = kitshn();
  expect(await check({ ASSETS: assets("/assets/map.js") })).toMatchObject({ files: false, map: true });
  expect(await check({ ASSETS: undefined })).toMatchObject({ files: false });
});

it("sees that due work has no alarm", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  expect(await check()).toMatchObject({ alarm: true });
  await runInDurableObject(stub, (_, { storage }) => storage.deleteAlarm());
  expect(await check()).toMatchObject({ alarm: false });
});

it("counts a machine that connected to this version and left for its own update, but not one of an older version", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  const connect = () =>
    runInDurableObject(stub, (_, state) => {
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      state.acceptWebSocket(server, [DAEMON_TAG, placeTag("m0" as never)]);
      server.serializeAttachment({
        placeId: "m0",
        phase: "v3",
        plugins: [],
        version: "dev",
        lastSeen: Date.now(),
      });
      client.accept();
      return client;
    });
  const leave = async (socket: WebSocket) => {
    await runInDurableObject(stub, () => socket.close(1000));
    await vi.waitFor(async () => expect(await check()).toMatchObject({ connected: 0 }));
  };
  const first = await connect();
  expect(await check()).toMatchObject({ connected: 1, reached: 1 });
  await leave(first);
  expect(await check()).toMatchObject({ connected: 0, reached: 1 });

  await new Promise((resolve) => setTimeout(resolve, 5));
  await update(stub, "next");
  expect(await check()).toMatchObject({ kernel: "next", connected: 0, reached: 0 });
  await leave(await connect());
  expect(await check()).toMatchObject({ connected: 0, reached: 1 });
});

it("names no page while an owner has stopped all pages", async () => {
  const { check, seed } = kitshn();
  await seed();
  const bucket = settings.BUCKET!;
  await replaceControl(bucket, null, { owners: [], ownersId: "o", signedOutAt: 0, stopped: true });
  expect((await check()).pages).toEqual([]);
});

it("costs no more than one start of the kernel with one look at the map", async () => {
  const { stub, seed } = kitshn();
  await seed();
  const cost = (
    run: (instance: { fetch: unknown; updateCheck: () => Promise<unknown> }) => Promise<unknown>,
  ) =>
    runInDurableObject(stub, async (instance, state) => {
      const meter = trackSql(state.storage.sql);
      const { storage } = state;
      const ctx = new Proxy(state, {
        get: (target, name) => {
          if (name !== "storage") {
            const value = Reflect.get(target, name, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return new Proxy(storage, {
            get: (_, part) => {
              if (part === "sql") return meter.sql;
              const value = Reflect.get(storage, part, storage);
              return typeof value === "function" ? value.bind(storage) : value;
            },
          });
        },
      });
      const original = (instance as unknown as { ctx: unknown }).ctx;
      Object.assign(instance, { ctx });
      try {
        await run(instance as never);
      } finally {
        Object.assign(instance, { ctx: original });
      }
      return meter.cost();
    });
  const first = await cost((instance) => instance.updateCheck());
  const next = await cost((instance) => instance.updateCheck());
  console.log("update check", { first, next });
  expect(next.rowsWritten).toBe(0);
});
