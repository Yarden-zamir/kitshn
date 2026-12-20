import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { putCard, putCfObject, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { SIGNED_OUT_KEY, type ContentRequest } from "../src/v3/kernel/content.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import type { ContentLogin } from "../src/v3/plugins/cf-access.ts";
import { createSiteCache, serveHost, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

const bindings = env as unknown as V3Env;
const id = "cached-site";
const share = (sql: SqlStorage, who = "everyone") =>
  putWire(sql, {
    id: who,
    targetKind: "card",
    targetId: id,
    who,
    level: "view",
    needsPasskey: false,
    ops: null,
    asks: null,
    endsAt: null,
  });

afterEach(() => vi.restoreAllMocks());

async function fixture(openAssets?: () => Promise<Cache>) {
  stubAccessCerts();
  const hostname = `${crypto.randomUUID()}.example.com`;
  const object = bindings.KITSHN.getByName(hostname);
  const change = (apply: (sql: SqlStorage) => void) =>
    runInDurableObject(object, (_, state) => apply(state.storage.sql));
  await change((sql) => {
    putRoom(sql, { id: "family", name: "Family", parentRoomId: null });
    putMember(sql, {
      id: "partner",
      kind: "leaf",
      verifier: "person",
      externalId: "partner@example.com",
      body: {},
    });
    putCard(
      sql,
      card(id, {
        roomId: "family",
        capabilities: {
          workload: { driver: "site", hostname },
          data: { collections: { tasks: {} } },
        },
      }),
    );
    share(sql);
    share(sql, "partner");
    putCfObject(sql, {
      kind: "access_app",
      key: id + ":" + hostname,
      desired: null,
      applied: { id: "app", aud: "site-aud" },
      error: null,
      retryAt: null,
    });
    sql.exec("INSERT INTO site_heads VALUES(?,?)", id, "first");
    sql.exec(
      "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES('first',?,'owner','test','digest','confirmed',1,?)",
      id,
      JSON.stringify({
        fallback: "shell.html",
        _redirects: "/old/* /new/:splat 301",
        _headers:
          "/file.js\n Cache-Control: public, max-age=31536000, immutable\n Access-Control-Allow-Origin: *\n Content-Disposition: attachment\n Set-Cookie: bad",
      }),
    );
  });
  const bucket = bindings.BUCKET!;
  const put = (path: string, value: string) =>
    bucket.put(`site-releases/${id}/${path}`, value, { httpMetadata: { contentType: "text/plain" } });
  await put("first/index.html", "home");
  await put("first/shell.html", "shell");
  await put("first/file.js", "asset");
  const get = vi.fn((key: string, options?: R2GetOptions) => bucket.get(key, options));
  const head = vi.fn((key: string) => bucket.head(key));
  const site = vi.fn((name: string) => bindings.SITE_DO!.getByName(name));
  const local = {
    ...bindings,
    BUCKET: { get, head } as unknown as R2Bucket,
    SITE_DO: { getByName: site } as unknown as NonNullable<V3Env["SITE_DO"]>,
  };
  const rpc = {
    publicHost: vi.fn(async (host: string) => object.publicHost(host)),
    contentAuth: vi.fn((host: string | null) => object.contentAuth(host)),
    activeSite: vi.fn((host: string, login: ContentLogin | null, service: string | null) =>
      object.activeSite(host, login, service),
    ),
    content: vi.fn((request: ContentRequest, login: ContentLogin | null) => object.content(request, login)),
  };
  const match = vi.spyOn(Cache.prototype, "match");
  const store = vi.spyOn(Cache.prototype, "put");
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: vi.fn((promise: Promise<unknown>) => pending.push(promise)) };
  let now = 0;
  const cache = createSiteCache(() => now, openAssets);
  const request = (path: string, init: RequestInit = {}) =>
    serveHost(
      new Request(`https://${hostname}${path}`, init),
      local,
      rpc as unknown as Parameters<typeof serveHost>[2],
      ctx,
      cache,
    );
  const flush = async () => {
    await Promise.all(pending.splice(0));
  };
  const advance = (ms: number) => {
    now += ms;
  };
  const headers = {
    cookie: "CF_Authorization=" + (await accessToken("site-aud", { email: "partner@example.com" })),
  };
  return { hostname, request, headers, change, put, get, head, site, rpc, match, store, flush, advance, ctx };
}

it("keeps a shared RPC alive and retries a failed initiator in the joining request", async () => {
  const { request, rpc, ctx, flush } = await fixture();
  const failed = Promise.withResolvers<never>();
  rpc.publicHost.mockReturnValueOnce(failed.promise);
  const owner = request("/");
  const joined = request("/");
  expect(rpc.publicHost).toHaveBeenCalledTimes(1);
  expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  const rejection = expect(owner).rejects.toThrow("request ended");
  failed.reject(new Error("request ended"));
  await rejection;
  const recovered = await joined;
  expect(recovered.status).toBe(200);
  expect(await recovered.text()).toBe("home");
  await flush();
  expect(await (await request("/")).text()).toBe("home");
  expect(rpc.publicHost).toHaveBeenCalledTimes(2);
});

it("shares only settled values without a request lifetime", async () => {
  const { host } = createSiteCache(() => 0);
  const slow = Promise.withResolvers<{ kind: "public-site"; prefix: string }>();
  const first = host("site", () => slow.promise);
  const load = vi.fn(async () => ({ kind: "public-site" as const, prefix: "new/" }));
  const second = host("site", load);
  expect(load).toHaveBeenCalledTimes(1);
  expect(await second).toMatchObject({ prefix: "new/" });
  slow.resolve({ kind: "public-site", prefix: "old/" });
  await first;
  expect(await host("site", load)).toMatchObject({ prefix: "new/" });
  expect(load).toHaveBeenCalledTimes(1);
});

it("isolates one-day asset copies from the origin fetch cache in both directions", async () => {
  const { request, store, flush, get, advance } = await fixture();
  expect(await (await request("/")).text()).toBe("home");
  await flush();
  const [key] = store.mock.calls[0]!;
  expect(await caches.default.match(key)).toBeUndefined();
  const assets = await caches.open("kitshn-site-v1");
  const copy = await assets.match(key);
  expect(copy?.headers.get("cache-control")).toBe("public, max-age=86400, immutable");
  expect(copy?.headers.get("x-kitshn-client-cache-control")).toBe("no-cache");
  expect(await copy?.text()).toBe("home");
  await assets.delete(key);
  await caches.default.put(
    key,
    new Response("origin content", {
      headers: { "cache-control": "public, max-age=60", "x-kitshn-client-cache-control": "no-cache" },
    }),
  );
  advance(5_000);
  expect(await (await request("/")).text()).toBe("home");
  await flush();
  expect(get).toHaveBeenCalledTimes(2);
  expect(await (await caches.default.match(key))?.text()).toBe("origin content");
});

it("uses R2 when the named cache cannot open", async () => {
  const { request, match, store, flush } = await fixture(async () => {
    throw new Error("unavailable");
  });
  expect(await (await request("/")).text()).toBe("home");
  await flush();
  expect(match).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it("coalesces a signed-in public burst and serves GET, conditional requests and HEAD from the edge", async () => {
  const { request, headers, rpc, get, head, store, flush, put, advance } = await fixture();
  const paths = Array.from({ length: 41 }, (_, index) => `chunk-${index}.js`);
  await Promise.all(paths.map((path) => put("first/" + path, path)));
  const burst = () => Promise.all(paths.map(async (path) => (await request("/" + path, { headers })).text()));
  expect(await burst()).toEqual(paths);
  await flush();
  expect(get).toHaveBeenCalledTimes(paths.length);
  expect(store).toHaveBeenCalledTimes(paths.length);
  advance(4_999);
  expect(await burst()).toEqual(paths);
  expect(get).toHaveBeenCalledTimes(paths.length);
  for (const path of ["/", "/file.js"]) {
    const fresh = await request(path);
    const tag = fresh.headers.get("etag")!;
    expect(await fresh.text()).toBe(path === "/" ? "home" : "asset");
    await flush();
    const warm = await request(path + "?bust=1", { headers });
    expect(await warm.text()).toBe(path === "/" ? "home" : "asset");
    expect(Object.fromEntries(warm.headers)).toMatchObject({
      "cache-control": path === "/" ? "no-cache" : "public, max-age=31536000, immutable",
      "x-kitshn-release": "first",
      "x-content-type-options": "nosniff",
      "server-timing": 'kitshn;desc="first"',
      etag: tag,
      vary: "Accept, Sec-Fetch-Mode, Sec-Fetch-Dest",
      ...(path === "/" ? {} : { "content-disposition": "attachment", "access-control-allow-origin": "*" }),
    });
    expect(warm.headers.has("x-kitshn-client-cache-control")).toBe(false);
    expect(warm.headers.has("set-cookie")).toBe(false);
    const metadata = await request(path, { method: "HEAD" });
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get("content-length")).toBe(fresh.headers.get("content-length"));
    expect(metadata.body).toBeNull();
    for (const method of ["GET", "HEAD"]) {
      for (const condition of ["*", tag, `"other", W/${tag}`]) {
        const same = await request(path, { method, headers: { "if-none-match": condition } });
        expect(same.status).toBe(304);
        expect(same.body).toBeNull();
        expect(same.headers.get("etag")).toBe(tag);
        expect(same.headers.has("content-length")).toBe(false);
      }
    }
  }
  expect(get).toHaveBeenCalledTimes(paths.length + 2);
  expect(head).not.toHaveBeenCalled();
  expect(rpc.publicHost).toHaveBeenCalledTimes(1);
  expect(rpc.content).not.toHaveBeenCalled();
  expect(rpc.contentAuth).not.toHaveBeenCalled();
});

it("keeps redirect, raw path, navigation and asset rules separate", async () => {
  const { request, get, store, flush } = await fixture();
  const redirect = await request("/old/path");
  expect(redirect.status).toBe(301);
  expect(redirect.headers.get("location")).toBe("/new/path");
  const nav = { headers: { accept: "text/html" } };
  expect(await (await request("/profile", nav)).text()).toBe("shell");
  await flush();
  get.mockClear();
  expect(await (await request("/profile", { headers: { "sec-fetch-mode": "navigate" } })).text()).toBe(
    "shell",
  );
  expect(get).not.toHaveBeenCalled();
  const miss = await request("/profile", { headers: { ...nav.headers, "sec-fetch-dest": "script" } });
  expect(miss.status).toBe(404);
  expect(miss.headers.get("vary")).toBe("Accept, Sec-Fetch-Mode, Sec-Fetch-Dest");
  expect(miss.headers.get("cache-control")).toBe("no-store");
  expect(store).toHaveBeenCalledTimes(1);
  expect(await (await request("/file.js")).text()).toBe("asset");
  await flush();
  const alternate = await request("/%66ile.js");
  expect(alternate.headers.get("cache-control")).toBe("no-cache");
  expect(await alternate.text()).toBe("asset");
  await flush();
});

it("switches release keys, withdraws public access and observes lockdown at the five second boundary", async () => {
  const { request, change, put, match, store, get, flush, advance, rpc } = await fixture();
  const first = await request("/");
  expect(await first.text()).toBe("home");
  await flush();
  await put("second/index.html", "replacement");
  await change((sql) => {
    sql.exec("UPDATE site_heads SET revision='second' WHERE card_id=?", id);
  });
  advance(5_000);
  const next = await request("/", { headers: { "if-none-match": first.headers.get("etag")! } });
  expect(next.headers.get("x-kitshn-release")).toBe("second");
  expect(await next.text()).toBe("replacement");
  await flush();
  expect(await (await request("/")).text()).toBe("replacement");
  expect(get).toHaveBeenCalledTimes(2);
  expect(rpc.publicHost).toHaveBeenCalledTimes(2);
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
  });
  const denied = async () => {
    advance(5_000);
    match.mockClear();
    store.mockClear();
    const response = await request("/");
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(match).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  };
  await denied();
  await change(share);
  expect(await (await request("/")).text()).toBe("replacement");
  await change((sql) => putMeta(sql, PAUSE_MODE_KEY, "lockdown"));
  await denied();
});

it("shares only pending private auth lookups and refuses the same signed token after sign-out", async () => {
  const { request, headers, change, match, store, rpc } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
  });
  const visits = await Promise.all(Array.from({ length: 8 }, () => request("/file.js", { headers })));
  expect(rpc.publicHost).toHaveBeenCalledTimes(1);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(1);
  expect(rpc.content).toHaveBeenCalledTimes(8);
  for (const visit of visits) {
    expect(visit.headers.get("cache-control")).toBe("private, no-store");
    expect(await visit.text()).toBe("asset");
  }
  await change((sql) => putMeta(sql, SIGNED_OUT_KEY, String(Date.now() + 1)));
  expect((await request("/file.js", { headers })).status).toBe(403);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(2);
  expect(match).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it("rechecks sign-out when a shared auth reply predates revocation", async () => {
  const { request, headers, change, rpc } = await fixture();
  const me = () => request("/_kitshn/me", { headers }).then((response) => response.json());
  expect(await me()).toMatchObject({ signedIn: true });
  const pending = rpc.contentAuth.mock.results[0]!.value;
  await change((sql) => putMeta(sql, SIGNED_OUT_KEY, String(Date.now() + 1)));
  rpc.contentAuth.mockReturnValueOnce(pending);
  expect(await me()).toMatchObject({ signedIn: false });
});

it("never caches mutable sites or single files, even with Access cookies", async () => {
  const { request, headers, match, store, rpc, hostname, change, advance } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM site_heads WHERE card_id=?", id);
  });
  for (const single of [false, true]) {
    if (single) {
      advance(5_000);
      await change((sql) =>
        putCard(
          sql,
          card(id, {
            roomId: "family",
            capabilities: { workload: { driver: "site", hostname, file: "asset.txt" } },
          }),
        ),
      );
    }
    const root = "files/" + id + "/" + (single ? "asset.txt" : "index.html");
    for (const value of ["before", "after"]) {
      await bindings.BUCKET!.put(root, value, { httpMetadata: { contentType: "text/plain" } });
      expect(await (await request("/", { headers })).text()).toBe(value);
    }
  }
  expect(rpc.publicHost).toHaveBeenCalledTimes(2);
  expect(rpc.contentAuth).not.toHaveBeenCalled();
  expect(match).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it("bypasses Range, large media and cold HEAD and survives a failed cache", async () => {
  const { request, get, head, match, store, flush } = await fixture();
  expect(await (await request("/", { headers: { range: "bytes=0-2" } })).text()).toBe("home");
  expect(match).not.toHaveBeenCalled();
  expect((await request("/", { method: "HEAD" })).body).toBeNull();
  expect(head).toHaveBeenCalledTimes(1);
  await bindings.BUCKET!.put(`site-releases/${id}/first/movie`, new Uint8Array(10 * 1024 * 1024 + 1));
  const large = await request("/movie");
  expect(large.status).toBe(200);
  await large.body!.cancel();
  expect(store).not.toHaveBeenCalled();
  match.mockRejectedValueOnce(new Error("unavailable"));
  store.mockRejectedValueOnce(new Error("unavailable"));
  expect(await (await request("/")).text()).toBe("home");
  await flush();
  expect(get).toHaveBeenCalledTimes(3);
});

it("reuses anonymous Active Site routing while fetching each page from SiteDO", async () => {
  const { request, headers, match, store, rpc, site, advance, change } = await fixture();
  const data = "/_kitshn/data/tasks";
  const sdk = "/_kitshn/sdk.js";
  const visits = await Promise.all([request(data), request(data), request(sdk)]);
  for (const response of visits) expect(response.status).toBe(200);
  expect((await request(sdk, { method: "HEAD" })).status).toBe(200);
  expect(site).toHaveBeenCalledTimes(2);
  expect(rpc.activeSite).toHaveBeenCalledTimes(1);
  for (const init of [
    { headers },
    { headers: { cookie: "other=1" } },
    { headers: { authorization: "Bearer x" } },
    { method: "POST" },
    { method: "PUT" },
    { method: "DELETE" },
  ]) {
    await request(data, init);
  }
  expect(rpc.activeSite).toHaveBeenCalledTimes(7);
  expect(rpc.activeSite.mock.calls[1]![1]?.email).toBe("partner@example.com");
  expect(rpc.contentAuth).toHaveBeenCalledTimes(1);
  expect((await request(data)).status).toBe(200);
  expect(rpc.activeSite).toHaveBeenCalledTimes(7);
  advance(5_000);
  await change((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
  for (let i = 0; i < 2; i++) expect((await request(data)).status).toBe(200);
  expect(rpc.activeSite).toHaveBeenCalledTimes(9);
  await change((sql) => {
    putMeta(sql, PAUSE_MODE_KEY, "off");
    sql.exec("DELETE FROM wires WHERE id='everyone'");
  });
  for (let i = 0; i < 2; i++) expect((await request(data)).ok).toBe(false);
  expect(rpc.activeSite).toHaveBeenCalledTimes(11);
  expect(match).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it("bounds in-flight and settled hosts, expires from lookup start and retries failures", async () => {
  let now = 0;
  const { host } = createSiteCache(() => now);
  const ctx = { waitUntil: () => {} };
  const load = vi.fn(async () => ({ kind: "public-site" as const, prefix: "current/" }));
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof load>>>();
  const first = host("first", () => slow.promise, ctx);
  now = 5_000;
  await host("first", load);
  slow.resolve({ kind: "public-site", prefix: "old/" });
  await first;
  expect(await host("first", load)).toMatchObject({ prefix: "current/" });
  expect(load).toHaveBeenCalledTimes(1);
  const wait = Promise.withResolvers<Awaited<ReturnType<typeof load>>>();
  const pending = Array.from({ length: 256 }, (_, i) => host(String(i), () => wait.promise, ctx));
  await host("first", load);
  expect(load).toHaveBeenCalledTimes(2);
  wait.resolve({ kind: "public-site", prefix: "done/" });
  await Promise.all(pending);
  await host("0", load);
  expect(load).toHaveBeenCalledTimes(3);
  await expect(
    host("failed", async () => {
      throw new Error("RPC failed");
    }),
  ).rejects.toThrow("RPC failed");
  await host("failed", load);
  expect(load).toHaveBeenCalledTimes(4);
});
