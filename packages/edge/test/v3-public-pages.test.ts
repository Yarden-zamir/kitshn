import { resolvePublicHost } from "../src/v3/kernel/content.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { runInDurableObject, evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { type MemberId, type CardId } from "@kitshn/core";
import { uploadKey } from "@kitshn/core/active-site";
import { card } from "../src/v3/db/testkit.ts";
import * as store from "../src/v3/db/store.ts";
import { workerMetadata } from "../src/v3/plugins/cf-worker.ts";
import { cardPrefix } from "../src/v3/plugins/files.ts";
import { dropKey } from "../src/v3/plugins/drops.ts";
import { siteFilePrefix } from "../src/v3/kernel/site-file.ts";
import { revisionPrefix, pruneAt } from "../src/v3/kernel/release-store.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import {
  DELETED_SITES_KIND,
  SITE_RETENTION_MS,
  canRestoreSite,
  keepSite,
  nextSitePurge,
  sitesToPurge,
} from "../src/v3/kernel/site-retention.ts";
import { seedOwners } from "../src/v3/kernel/owners.ts";
import { runAlarm } from "./alarm.ts";
import { PageWriter, pagesPending, pageStatus, nextPage } from "../src/v3/kernel/public-pages.ts";
import { pageKey, PUBLIC_ROOT, type Publication } from "../src/v3/public-page.ts";
import { ALARM_RETRY_MS } from "../src/v3/kernel/do.ts";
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
const pick = (from: R2Bucket) => ({ get: from.get.bind(from), put: from.put.bind(from) });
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
    expect(await read()).toMatchObject({ endsAt: until, answer: resolvePublicHost(sql, host, Date.now()) });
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
    await vi.waitFor(async () => expect(await read()).toMatchObject({ answer: null }));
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
    expect(await bucket.head(first.path)).not.toBeNull();
    now += 5000;
    seed(sql, "blocked.example.com", "blocked");
    put.mockRejectedValueOnce(new Error("one broken address"));
    await sync();
    expect(sql.exec("SELECT state FROM public_pages WHERE card='blocked'").one().state).toBe("writing");
    pruneAt(sql, "guide", now);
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

it("serves through an unreadable publication and rechecks a lookup that expired during the asset read", async () => {
  const object = stub();
  await runInDurableObject(object, (_, state) => seed(state.storage.sql));
  await bucket.put("files/guide/index.html", "guide");
  await bucket.put(key, "not JSON");
  let now = 0;
  const cache = createSiteCache(() => now);
  const get = bucket.get.bind(bucket);
  let reads = 0;
  const local = {
    ...settings,
    BUCKET: {
      get: async (name: string) => {
        if (name === key && ++reads === 2) throw new Error("get: internal error (10001)");
        if (name !== key && now === 4995) now += 10;
        return get(name);
      },
    } as unknown as R2Bucket,
  };
  const visit = () => serveHost(new Request("https://" + host), local, object, undefined, cache);
  expect(await (await visit()).text()).toBe("guide");
  now = 4995;
  expect(await (await visit()).text()).toBe("guide");
  expect(reads).toBe(2);
  // The 48-hour publication can also expire during a read. The grant itself is permanent.
  now = 0;
  await bucket.put(
    key,
    JSON.stringify({ answer: { kind: "public-site", prefix: "files/guide/" }, endsAt: 4998 }),
  );
  const lease = createSiteCache(() => now);
  now = 4995;
  expect(
    await (await serveHost(new Request("https://" + host), local, object, undefined, lease)).text(),
  ).toBe("guide");
  await runInDurableObject(object, (_, state) => store.deleteWire(state.storage.sql, "guide"));
  now += 5000;
  expect((await visit()).status).toBe(403);
});

it("backs off a plan that cannot run", async () => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    storage.sql.exec(
      "CREATE TRIGGER fail_plan BEFORE INSERT ON public_pages BEGIN SELECT RAISE(ABORT,'failed plan'); END",
    );
    seed(storage.sql);
    for (let i = 0; i < 4; i++) {
      await storage.deleteAlarm();
      await instance.alarm();
      expect((await storage.getAlarm())! - Date.now()).toBeGreaterThan(50_000);
    }
  });
});

it("shows a withdrawn address to viewers of its Card while another publication is in flight", async () => {
  await runInDurableObject(stub(), async (_, state) => {
    const { storage } = state,
      { sql } = storage;
    const writer = new PageWriter(),
      sync = () => writer.sync(storage, bucket, () => {});
    seed(sql);
    for (const id of ["reader", "other"])
      store.putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: id + "@example.com",
        body: {},
      });
    store.putWire(sql, { ...store.recordedWire(sql, "guide")!, id: "reader", who: "reader" });
    await sync();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const put = bucket.put.bind(bucket);
    vi.spyOn(bucket, "put").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return put(...args);
    });
    seed(sql, "other.example.com", "other-card");
    const writing = sync();
    await entered.promise;
    store.deleteWire(sql, "guide");
    const status = (viewer: string) =>
      readState(sql, loadGraph(sql), viewer as MemberId, Date.now()).pageClosures;
    try {
      expect(status("reader")).toEqual([{ host, closed: false }]);
      expect(status("other")).toEqual([]);
    } finally {
      release.resolve();
      await writing;
    }
    expect(status("other")).toEqual([]);
  });
});

it("shows owners how a page closes whose Card is gone, and nobody else", async () => {
  await runInDurableObject(stub(), async (_, { storage }) => {
    const { sql } = storage;
    const writer = new PageWriter();
    const sync = () => writer.sync(storage, bucket, () => {});
    store.putMeta(sql, "pages_known", "1");
    seedOwners(storage, ["owner@example.com"], Date.now());
    store.putMember(sql, {
      id: "reader",
      kind: "leaf",
      verifier: "person",
      externalId: "reader@example.com",
      body: {},
    });
    seed(sql);
    store.putWire(sql, { ...store.recordedWire(sql, "guide")!, id: "reader", who: "reader" });
    await sync();
    const seen = (viewer: string) =>
      readState(sql, loadGraph(sql), viewer as MemberId, Date.now()).pageClosures;
    const owner = [...loadGraph(sql).members.values()].find(
      (member) => member.kind === "leaf" && member.externalId === "owner@example.com",
    )!.id;
    for (const id of ["guide", "reader"]) store.deleteWire(sql, id);
    store.deleteCard(sql, "guide");
    expect(seen(owner)).toEqual([{ host, closed: false }]);
    await sync();
    expect(seen(owner)).toEqual([{ host, closed: false }]);
    expect(seen("reader")).toEqual([]);
  });
});

it("closes again when the kernel answered a visitor between two changes", async () => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sql } = storage;
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    seed(sql);
    await instance.alarm();
    const wire = store.recordedWire(sql, "guide")!;
    store.deleteWire(sql, "guide");
    await instance.alarm();
    now += 5000;
    await instance.alarm();
    expect(pageStatus(sql)).toEqual([{ host, closed: true }]);
    // Another page is on its way to R2 while somebody shares this one again and takes it back.
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const put = bucket.put.bind(bucket);
    vi.spyOn(Object.getPrototypeOf(bucket) as R2Bucket, "put").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return put(...(args as Parameters<typeof put>));
    });
    seed(sql, "other.example.com", "other");
    const writing = instance.alarm();
    await entered.promise;
    store.putWire(sql, wire);
    expect(instance.publicHost(host).kind).toBe("public-site");
    now += 1000;
    store.deleteWire(sql, "guide");
    expect(pageStatus(sql)).toEqual([{ host, closed: false }]);
    release.resolve();
    await writing;
    expect(pageStatus(sql)).toEqual([{ host, closed: false }]);
    now += 3999;
    await instance.alarm();
    expect(pageStatus(sql)).toEqual([{ host, closed: false }]);
    now++;
    await instance.alarm();
    expect(pageStatus(sql)).toEqual([{ host, closed: true }]);
  });
});

it("does not say Closed when the kernel was unloaded after its last public answer", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const object = stub();
  const wake = () =>
    runInDurableObject(object, async (instance, { storage: { sql } }) => {
      await instance.alarm();
      return pageStatus(sql);
    });
  await runInDurableObject(object, async (instance, { storage: { sql } }) => {
    seed(sql);
    await instance.alarm();
    const wire = store.recordedWire(sql, "guide")!;
    store.deleteWire(sql, "guide");
    await instance.alarm();
    now += 5000;
    await instance.alarm();
    expect(pageStatus(sql)).toEqual([{ host, closed: true }]);
    store.putWire(sql, wire);
    expect(instance.publicHost(host).kind).toBe("public-site");
    now += 500;
    store.deleteWire(sql, "guide");
  });
  await evictDurableObject(object);
  // A Worker may still repeat the answer that this kernel no longer remembers.
  expect(await wake()).toEqual([{ host, closed: false }]);
  now += 5000;
  expect(await wake()).toEqual([{ host, closed: true }]);
  // A start alone opens nothing again. Otherwise each closed page would wake the kernel for ever.
  await evictDurableObject(object);
  now += 60_000;
  expect(await wake()).toEqual([]);
});

it.each(["page", "owner list"])("tries one %s once in a run, also when R2 is slow", async (what) => {
  await runInDurableObject(stub(), async (_, { storage }) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    store.putMeta(storage.sql, "pages_known", "1");
    if (what === "page") seed(storage.sql);
    else seedOwners(storage, ["owner@example.com"], now);
    const put = vi.spyOn(bucket, "put").mockImplementation(async () => {
      now += 45_000;
      throw new Error("R2 is slow");
    });
    await new PageWriter().sync(storage, bucket, () => {});
    expect(put).toHaveBeenCalledTimes(1);
    expect(nextPage(storage.sql)).toBeLessThanOrEqual(now);
  });
});

it("removes no release before the first scan has read what the stored answers name", async () => {
  await runInDurableObject(stub(), async (_, { storage }) => {
    const { sql } = storage;
    seedOwners(storage, ["owner@example.com"], Date.now());
    store.deleteMeta(sql, "pages_known");
    store.putMeta(sql, "pages_dirty", "1");
    expect(pagesPending(sql, "guide", Date.now())).toBe(true);
    const failing = { ...pick(bucket), list: () => Promise.reject(new Error("R2 cannot list")) };
    await expect(new PageWriter().sync(storage, failing, () => {})).rejects.toThrow("cannot list");
    expect(pagesPending(sql, "guide", Date.now())).toBe(true);
    await new PageWriter().sync(storage, bucket, () => {});
    expect(pagesPending(sql, "guide", Date.now())).toBe(false);
  });
});

it("finds a published host missing after a state import", async () => {
  const object = stub();
  await bucket.put(
    key,
    JSON.stringify({
      id: crypto.randomUUID(),
      answer: { kind: "public-site", prefix: "files/guide/" },
      endsAt: Date.now() + DAY,
    }),
  );
  await runInDurableObject(object, (_, state) => {
    const sql = state.storage.sql;
    store.putMember(sql, {
      id: "owner",
      kind: "leaf",
      verifier: "person",
      externalId: "owner@example.com",
      body: {},
    });
    store.deleteMeta(sql, "pages_known");
  });
  await evictDurableObject(object);
  await object.publicHost(host);
  await vi.waitFor(async () => expect(await read()).toMatchObject({ answer: null }));
});

it("allows kernel reads while the startup writer waits for R2", async () => {
  const object = stub();
  await runInDurableObject(object, (_, state) => seed(state.storage.sql));
  await evictDurableObject(object);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const original = bucket.get.bind(bucket);
  const get = vi
    .spyOn(Object.getPrototypeOf(bucket) as R2Bucket, "get")
    .mockImplementationOnce(async (name, options) => {
      entered.resolve();
      await release.promise;
      return original(name, options);
    });
  const response = object.publicHost(host);
  try {
    await entered.promise;
    let ready = false;
    const read = response.then((answer) => {
      ready = answer.kind === "public-site";
    });
    await vi.waitFor(() => expect(ready).toBe(true));
    await read;
  } finally {
    get.mockRestore();
    release.resolve();
  }
});

it("asks the public pages only for a deleted Site whose Undo window ended, and never purges one that a page names", async () => {
  await runInDurableObject(stub(), async (instance, { storage }) => {
    const { sql } = storage;
    const now = Date.now();
    store.putMeta(sql, "pages_known", "1");
    store.deleteMeta(sql, "pages_dirty");
    const page = (at: number, cardId: string, state: string) =>
      sql.exec(
        "INSERT OR REPLACE INTO public_pages(host,card,id,until_ms,state) VALUES(?,?,'x',?,?)",
        `h${at}.example.com`,
        cardId,
        now + 30 * DAY,
        state,
      );
    for (let i = 0; i < 60; i++) page(i, `app${i}`, "live");
    const deleted = (cardId: string, deletedAt: number) =>
      store.putPluginKv(
        sql,
        DELETED_SITES_KIND,
        cardId,
        new TextEncoder().encode(JSON.stringify({ deletedAt, hadLive: false })).buffer,
      );
    for (let i = 0; i < 15; i++) deleted(`gone${i}`, now);
    const meter = trackSql(sql);
    Object.defineProperty(storage, "sql", { value: meter.sql, configurable: true });
    expect(await instance.purgeDeletedSites(now + DAY)).toEqual([]);
    Object.defineProperty(storage, "sql", { value: sql, configurable: true });
    // It was 900 more: each of the 15 read all 60 pages.
    expect(meter.cost().rowsRead).toBeLessThan(40);

    deleted("old", now - SITE_RETENTION_MS);
    page(60, "old", "closing");
    expect(await instance.purgeDeletedSites(now)).toEqual([]);
    // Nothing began, so Undo still brings it back.
    expect(canRestoreSite(sql, "old")).toBe(true);
    page(60, "old", "closed");
    expect(await instance.purgeDeletedSites(now)).toEqual(["old"]);
  });
});

it("looks every minute at a deleted Site that is due while a page names it, and purges it soon after the page is gone", async () => {
  const object = stub();
  const look = () =>
    runInDurableObject(object, async (_, { storage }) => ({
      waits: store.getPluginKv(storage.sql, DELETED_SITES_KIND, "old") !== null,
      wait: ((await storage.getAlarm()) ?? Infinity) - Date.now(),
    }));
  await runInDurableObject(object, async (_, { storage }) => {
    const { sql } = storage;
    seedOwners(storage, ["owner@example.com"], Date.now());
    await new PageWriter().sync(storage, bucket, () => {});
    store.putPluginKv(
      sql,
      DELETED_SITES_KIND,
      "old",
      new TextEncoder().encode(
        JSON.stringify({ deletedAt: Date.now() - SITE_RETENTION_MS - DAY, hadLive: false }),
      ).buffer,
    );
    // Its own next step comes only tomorrow, so nothing but the Site itself asks for an alarm.
    sql.exec(
      "INSERT INTO public_pages(host,card,id,until_ms,state,due) VALUES('old.example.com','old','x',0,'closing',?)",
      Date.now() + DAY,
    );
    await storage.setAlarm(Date.now() + DAY);
  });
  for (let minute = 0; minute < 2; minute++) {
    await runAlarm(object);
    const { waits, wait } = await look();
    expect(waits).toBe(true);
    expect(wait).toBeLessThanOrEqual(ALARM_RETRY_MS);
  }
  await runInDurableObject(object, (_, { storage: { sql } }) => {
    sql.exec("UPDATE public_pages SET state='closed'");
  });
  await runAlarm(object);
  expect(await look()).toMatchObject({ waits: false });
});

it("finds the deleted Sites that go next, and reads only those before them", async () => {
  await runInDurableObject(stub(), (_, { storage: { sql } }) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = Date.now();
    const mark = (cardId: string, marker: unknown) =>
      store.putPluginKv(
        sql,
        DELETED_SITES_KIND,
        cardId,
        new TextEncoder().encode(typeof marker === "string" ? marker : JSON.stringify(marker)).buffer,
      );
    const gone = (ago: number, more: object = {}) => ({ deletedAt: now - ago, hadLive: false, ...more });
    for (let i = 0; i < 40; i++) mark(`young${i}`, gone(i));
    const next = now - 39 + SITE_RETENTION_MS;
    const cost = (run: (sql: SqlStorage) => unknown) => {
      const meter = trackSql(sql);
      return [run(meter.sql), meter.cost().rowsRead];
    };
    const [at, read] = cost(nextSitePurge);
    expect(at).toBe(next);
    expect(read).toBeLessThanOrEqual(3);
    const [none, looked] = cost((sql) => sitesToPurge(sql, now));
    expect(none).toEqual([]);
    expect(looked).toBeLessThanOrEqual(3);
    // Neither look leaves a statement open. With one, SQLite drops nothing and its log only grows.
    sql.exec("CREATE INDEX probe ON plugin_kv(scope_key)");
    sql.exec("DROP INDEX probe");

    // Nobody can read these, so they hold up nothing and stay.
    mark("no json", "{");
    mark("no time", { hadLive: true });
    mark("no number", { deletedAt: "yesterday" });
    mark("another form", { goesAt: now });
    mark("a word for the next try", gone(9 * DAY, { retryAt: "soon" }));
    mark("one try", gone(9 * DAY, { retryAt: true }));
    // An older copy of kitshn needs it, whenever it was due.
    mark("kept", gone(9 * DAY));
    keepSite(sql, "kept", null, "copy");
    expect(nextSitePurge(sql)).toBe(next);
    expect(sitesToPurge(sql, now)).toEqual([]);

    mark("due", gone(SITE_RETENTION_MS));
    // A purge that began goes on at its own time, also for one that a copy needs.
    mark("began", gone(8 * DAY, { retryAt: now - 5 }));
    keepSite(sql, "began", null, "copy");
    mark("began later", gone(8 * DAY, { retryAt: now + 60_000 }));
    const ids = (at: number) => sitesToPurge(sql, at).map(({ cardId }) => cardId);
    expect(ids(now)).toEqual(["began", "due"]);
    expect(nextSitePurge(sql)).toBe(now - 5);
    expect(ids(now + 60_000)).toEqual(["began", "due", "began later"]);
    expect(ids(next - 1)).toHaveLength(3);
    expect(ids(next)).toEqual(["began", "due", "began later", "young39"]);
  });
});
