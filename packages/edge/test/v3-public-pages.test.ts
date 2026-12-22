import { runInDurableObject, evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { type CardId } from "@kitshn/core";
import { uploadKey } from "@kitshn/core/active-site";
import { card } from "../src/v3/db/testkit.ts";
import * as store from "../src/v3/db/store.ts";
import { workerMetadata } from "../src/v3/plugins/cf-worker.ts";
import { cardPrefix } from "../src/v3/plugins/files.ts";
import { dropKey } from "../src/v3/plugins/drops.ts";
import { siteFilePrefix } from "../src/v3/kernel/site-file.ts";
import { revisionPrefix, pruneAt } from "../src/v3/kernel/release-store.ts";
import { PageWriter, pageStatus, nextPage } from "../src/v3/kernel/public-pages.ts";
import { pageKey, PUBLIC_ROOT, type Publication } from "../src/v3/public-page.ts";
import { createSiteCache, serveHost, type V3Env } from "../src/v3/worker.ts";

const settings = env as unknown as V3Env;
const bucket = settings.BUCKET!;
const DAY = 86_400_000;
const host = "guide.example.com";
const key = pageKey(host);
const read = async () => (await bucket.get(key))?.json<Publication>();
const stub = () => settings.KITSHN.getByName(crypto.randomUUID());
function seed(sql: SqlStorage, hostname = host, id = "guide", endsAt: number | null = null, active = false) {
  store.putCard(
    sql,
    card(id, {
      capabilities: { workload: { driver: "site", hostname }, ...(active ? { data: { state: true } } : {}) },
    }),
  );
  store.putWire(sql, {
    id,
    who: "everyone",
    targetKind: "card",
    targetId: id,
    level: "view",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt,
  });
}
afterEach(() => vi.restoreAllMocks());

it("renews 40 unchanged pages once in a day, skips unrelated edits and leaves Active and protected pages to the kernel", async () => {
  await runInDurableObject(stub(), async (_, state) => {
    const { storage } = state,
      { sql } = storage;
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (let i = 0; i < 40; i++) seed(sql, "page" + i + ".example.com", "site" + i);
    seed(sql, "active.example.com", "active", null, true);
    seed(sql, "locked.example.com", "locked");
    sql.exec("UPDATE wires SET needs_passkey=1 WHERE id='locked'");
    const writer = new PageWriter();
    const put = vi.spyOn(bucket, "put");
    const sync = () => writer.sync(storage, bucket, () => {});
    await sync();
    expect(put).toHaveBeenCalledTimes(40);
    expect(nextPage(sql)).toBe(now + DAY);
    put.mockClear();
    store.putRoom(sql, { id: "team", name: "Team", parentRoomId: null });
    await sync();
    expect(put).not.toHaveBeenCalled();
    now += DAY;
    await Promise.all([sync(), sync()]);
    await sync();
    expect(put).toHaveBeenCalledTimes(40);
    expect(await bucket.head(pageKey("active.example.com"))).toBeNull();
    expect(await bucket.head(pageKey("locked.example.com"))).toBeNull();
  });
});

it("bounds offline access by the last unconditional grant", async () => {
  await runInDurableObject(stub(), async (_, state) => {
    const { storage } = state,
      { sql } = storage;
    const until = Date.now() + 9000;
    seed(sql, host, "guide", until);
    await new PageWriter().sync(storage, bucket, () => {});
    expect(await read()).toMatchObject({ endsAt: until });
    expect(nextPage(sql)).toBe(until);
  });
});

it.each(["withdraw", "lockdown"])(
  "recovers %s after the commit, drains warm isolates, and fences an interrupted renewal",
  async (how) => {
    const object = stub();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const cache = createSiteCache(() => now);
    const visit = (local = cache) =>
      serveHost(new Request("https://" + host), settings, object, undefined, local);
    await bucket.put("files/guide/index.html", "guide");
    await runInDurableObject(object, async (_, state) => {
      const { storage } = state;
      seed(storage.sql);
      await new PageWriter().sync(storage, bucket, () => {});
    });
    const renewal = (await bucket.get(key))!;
    expect(await renewal.json()).toMatchObject({ endsAt: now + 2 * DAY });
    expect((await visit()).status).toBe(200);
    await runInDurableObject(object, (_, state) => {
      const { sql } = state.storage;
      if (how === "withdraw") store.deleteWire(sql, "guide");
      else store.putMeta(sql, "pause_mode", "lockdown");
    });
    await evictDurableObject(object);
    const status = () => runInDurableObject(object, (_, state) => pageStatus(state.storage.sql));
    expect(await status()).toEqual([{ host, closed: false }]);
    expect(await read()).toMatchObject({ answer: null });
    expect((await visit(createSiteCache())).status).toBe(403);
    now += 4999;
    expect((await visit()).status).toBe(200);
    expect(await status()).toEqual([{ host, closed: false }]);
    now++;
    await runInDurableObject(object, async (instance) => {
      await instance.alarm();
      await instance.alarm();
    });
    expect(await status()).toEqual([{ host, closed: true }]);
    for (const onlyIf of [{ etagMatches: renewal.etag }, { etagDoesNotMatch: "*" }])
      expect(await bucket.put(key, "late", { onlyIf })).toBeNull();
    for (const local of [cache, createSiteCache()]) expect((await visit(local)).status).toBe(403);
  },
);

it("keeps the named files across two releases and a failed write, then catches up", async () => {
  await runInDurableObject(stub(), async (instance, state) => {
    const { storage } = state,
      { sql } = storage;
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    seed(sql);
    const release = async (i: number) => {
      const revision = "2026010100000000" + i + "-" + "1".repeat(22);
      sql.exec("UPDATE site_releases SET current=0");
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES(?,'guide','owner',?,'{}','confirmed',1,'{}')",
        revision,
        revision,
      );
      sql.exec("INSERT OR REPLACE INTO site_heads VALUES('guide',?)", revision);
      const path = revisionPrefix("guide", revision) + "index.html";
      await bucket.put(path, String(i));
      return { path, revision };
    };
    const writer = new PageWriter();
    const sync = () => writer.sync(storage, bucket, () => {});
    const first = await release(1);
    await sync();
    expect(await read()).toMatchObject({ answer: { revision: first.revision } });
    await release(2);
    const third = await release(3);
    const put = vi.spyOn(bucket, "put").mockRejectedValueOnce(new Error("offline"));
    await sync();
    expect(put).toHaveBeenCalledOnce();
    pruneAt(sql, "guide", 0);
    await instance.pruneReleases(now);
    expect(await bucket.head(first.path)).not.toBeNull();
    now += 30_000;
    await sync();
    expect(await read()).toMatchObject({ answer: { revision: third.revision } });
    await instance.pruneReleases(now);
    expect(await bucket.head(first.path)).toBeNull();
  });
});

it("keeps all card and upload keys outside the control root", async () => {
  const id = "kitshn-public" as CardId;
  const stop = PUBLIC_ROOT + "stop";
  const versions = async () =>
    Promise.all([key, stop].map(async (target) => (await bucket.head(target))?.version));
  const before = await versions();
  // An app can call a binding BUCKET, but cannot ask for the Worker's R2 binding.
  const app = workerMetadata(
    { main: "worker.js", compatibilityDate: "2026-10-20", kv: ["BUCKET"], vars: { PREFIX: PUBLIC_ROOT } },
    {
      kv: new Map([["BUCKET", "kitshn"]]),
      secrets: {},
      assets: null,
      access: { teamDomain: "", audiences: [] },
    },
  );
  expect(app).toMatchObject({
    metadata: {
      bindings: expect.arrayContaining([{ name: "BUCKET", type: "kv_namespace", namespace_id: "kitshn" }]),
    },
  });
  expect(JSON.stringify(app)).not.toContain("r2_bucket");
  for (const path of [key, stop, "../" + stop]) {
    for (const target of [
      cardPrefix(id) + path,
      siteFilePrefix(id) + path,
      revisionPrefix(id, "v1") + path,
      uploadKey(id, "id", path),
      dropKey(id, path),
    ]) {
      expect(target.startsWith(PUBLIC_ROOT)).toBe(false);
      await bucket.put(target, "data");
    }
  }
  expect(await versions()).toEqual(before);
});

it("serializes a renewal, two graph commits and a lost close reply without reopening", async () => {
  await runInDurableObject(stub(), async (_, state) => {
    const { storage } = state,
      { sql } = storage;
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    seed(sql);
    const writer = new PageWriter();
    const sync = () => writer.sync(storage, bucket, () => {});
    await sync();
    now += DAY;
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const original = bucket.put.bind(bucket);
    const put = vi
      .spyOn(bucket, "put")
      .mockImplementationOnce(async (name, value, options) => {
        entered.resolve();
        await resume.promise;
        return original(name, value, options);
      })
      .mockImplementationOnce(async (name, value, options) => {
        await original(name, value, options);
        throw new Error("lost reply");
      });
    const renewal = sync();
    await entered.promise;
    store.putMeta(sql, "pause_mode", "lockdown");
    const lockdown = sync();
    store.deleteWire(sql, "guide");
    store.putMeta(sql, "pause_mode", "off");
    resume.resolve();
    await Promise.all([renewal, lockdown, sync()]);
    expect(pageStatus(sql)).toEqual([{ host, closed: false }]);
    expect(await read()).toMatchObject({ answer: null });
    now += 30_000;
    await new PageWriter().sync(storage, bucket, () => {});
    expect(put).toHaveBeenCalledTimes(2);
    now += 5000;
    await sync();
    expect(pageStatus(sql)).toEqual([{ host, closed: true }]);
  });
});
