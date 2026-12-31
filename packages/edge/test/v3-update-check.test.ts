import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { NEEDS_READER, READS_DATA, V3_BASE_SCHEMA_VERSION, V3_VERSION_KEY } from "../src/v3/db/schema.ts";
import { getMeta, putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { DAEMON_TAG, placeTag } from "../src/v3/kernel/connect.ts";
import { moveDue } from "../src/v3/kernel/identity-move.ts";
import { seedOwners } from "../src/v3/kernel/owners.ts";
import { control, replaceControl } from "../src/v3/page-control.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { turnOn } from "./changed-over.ts";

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
    url = "https://kit.example.com/deploy/check",
  ) =>
    worker.fetch(new Request(url, key === null ? {} : { headers: { "x-kitshn-check-key": key } }), {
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
        ["renewed.example.com", "writing", Infinity],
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
    const { env } = instance as unknown as { env: V3Env };
    Object.assign(instance, { env: { ...env, CF_VERSION_METADATA: { id } }, connectOnce: undefined });
  });

it("reports the map, the files, the alarm and the live public pages of the version that runs", async () => {
  const { check, seed, ask } = kitshn();
  await seed();
  expect(await check()).toEqual({
    worker: version,
    kernel: version,
    reads: READS_DATA,
    map: true,
    files: true,
    alarm: true,
    connected: 0,
    reached: 0,
    pages: ["open.example.com", "renewed.example.com"],
    changedOver: false,
  });
  // An update can change the admin host, and the installer asks at the old one.
  expect((await ask(KEY, { KITSHN_HOST: "new.example.com" })).status).toBe(200);
});

it("says whether kitshn has changed over to combined approvals", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  expect(await check()).toMatchObject({ changedOver: false });
  await runInDurableObject(stub, (_, { storage }) => turnOn(storage));
  expect(await check()).toMatchObject({ changedOver: true });
  // A start that waits for the machines is not there yet.
  await runInDurableObject(stub, (_, { storage }) =>
    putMeta(
      storage.sql,
      IDENTITY_SWITCH_KEY,
      JSON.stringify({ state: "starting", by: "kitshn", readyAt: 0 }),
    ),
  );
  expect(await check()).toMatchObject({ changedOver: false });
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
    [KEY, { KITSHN_CHECK_KEY: undefined as never }],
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
  expect(await check()).toMatchObject({
    worker: version,
    kernel: null,
    map: false,
    files: true,
    pages: [],
    changedOver: null,
  });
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
  expect(await check({ ASSETS: undefined as never })).toMatchObject({ files: false });
});

it("runs no alarm at once while nobody is in it", async () => {
  const { stub } = kitshn();
  await runInDurableObject(stub, async (_, { storage }) => {
    expect(moveDue(storage.sql)).toBeNull();
    // The one that every start plans for other work comes a minute later.
    expect(await storage.getAlarm()).toBeGreaterThan(Date.now() + 30_000);
    seedOwners(storage, ["owner@example.com"], Date.now());
    expect(moveDue(storage.sql)).toBeLessThan(Date.now());
  });
});

it("sees that due work has no alarm", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  expect(await check()).toMatchObject({ alarm: true });
  await runInDurableObject(stub, (_, { storage }) => storage.deleteAlarm());
  expect(await check()).toMatchObject({ alarm: false });
});

it("counts an alarm that runs right now", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  let end = () => {};
  await runInDurableObject(stub, async (instance, { storage }) => {
    const started = new Promise<void>((begun) => {
      Object.assign(instance, {
        syncPages: () =>
          new Promise<void>((resolve) => {
            end = resolve;
            begun();
          }),
      });
    });
    await storage.setAlarm(Date.now());
    await started;
    // The storage names no alarm until the run sets the next one.
    expect(await storage.getAlarm()).toBeNull();
  });
  expect(await check()).toMatchObject({ alarm: true });
  await runInDurableObject(stub, () => end());
});

it("counts a machine that this version heard and that left for its own update, also after a sleep", async () => {
  const { stub, check, seed } = kitshn();
  await seed();
  /** A machine that is past its challenge, reports its status and leaves. */
  const visit = async () => {
    const socket = await runInDurableObject(stub, (_, state) => {
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      state.acceptWebSocket(server, [DAEMON_TAG, placeTag("m0" as never)]);
      server.serializeAttachment({ placeId: "m0", phase: "v3", plugins: [], version: "dev" });
      client.accept();
      client.send(JSON.stringify({ type: "status", version: "dev", os: "linux x64", plugins: [] }));
      return client;
    });
    await vi.waitFor(async () =>
      expect(
        await runInDurableObject(stub, (_, state) => state.getWebSockets()[0]?.deserializeAttachment()),
      ).toHaveProperty("lastSeen"),
    );
    expect(await check()).toMatchObject({ connected: 1, reached: 1 });
    await runInDurableObject(stub, () => socket.close(1000));
    await vi.waitFor(async () => expect(await check()).toMatchObject({ connected: 0 }));
  };
  await visit();
  await evictDurableObject(stub);
  expect(await check()).toMatchObject({ kernel: version, connected: 0, reached: 1 });

  // The next version has not heard it yet.
  await update(stub, "next");
  expect(await check()).toMatchObject({ kernel: "next", connected: 0, reached: 0 });
  await visit();
  expect(await check()).toMatchObject({ kernel: "next", connected: 0, reached: 1 });
});

it("raises NEEDS_READER with a start that writes a newer schema", async () => {
  // An older Worker refuses a schema that it does not know. The installer reads NEEDS_READER to say so in advance.
  const { stub, check } = kitshn();
  const stored = () =>
    runInDurableObject(stub, (_, { storage }) => Number(getMeta(storage.sql, V3_VERSION_KEY)));
  await runInDurableObject(stub, (_, { storage }) => {
    putMeta(storage.sql, V3_VERSION_KEY, String(V3_BASE_SCHEMA_VERSION));
  });
  await evictDurableObject(stub);
  expect(await check()).toMatchObject({ map: true });
  expect(await stored()).toBeLessThanOrEqual(NEEDS_READER);
});

it("names no page while an owner has stopped all pages", async () => {
  const { check, seed } = kitshn();
  await seed();
  const bucket = settings.BUCKET!;
  // The kernel of another test can have written it already.
  const stop = { owners: [], ownersId: "o", signedOutAt: 0, stopped: true };
  expect(await replaceControl(bucket, await control(bucket), stop)).not.toBeNull();
  expect((await check()).pages).toEqual([]);
});
