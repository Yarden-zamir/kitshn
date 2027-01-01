import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
import { getCard, putCard, putCfObject, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { resolveContent, SIGNED_OUT_KEY, type ContentRequest } from "../src/v3/kernel/content.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { control, controlKey, replaceControl } from "../src/v3/page-control.ts";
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
  /** An application for the logins at `path`, which Cloudflare confirmed. */
  const loginApp = (path: string) =>
    change((sql) => {
      const domain = hostname + path;
      putCfObject(sql, {
        kind: "access_app",
        key: id + ":" + domain,
        desired: { domain, policyKeys: ["people-passkey"] },
        applied: {
          id: "step",
          aud: "step-aud",
          revoke: false,
          body: { domain, policies: [{ id: "policy" }] },
        },
        error: null,
        retryAt: null,
      });
    });
  await runInDurableObject(object, (instance) => {
    // Cloudflare says that this login asks for a passkey (`v3-external-projection.test.ts` has what it checks).
    const machineAccess = {
      interval: () => ({ after: 0, before: Infinity, emails: null }),
      recheck: () => {},
      refresh: () => {},
      pending: null,
    };
    Object.assign((instance as unknown as { bridge(): object }).bridge(), { machineAccess });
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
    BUCKET: {
      get: (key: string, options?: R2GetOptions) =>
        key.startsWith("kitshn-public/") ? bucket.get(key, options) : get(key, options),
      head,
    } as unknown as R2Bucket,
    SITE_DO: { getByName: site } as unknown as NonNullable<V3Env["SITE_DO"]>,
  };
  const rpc = {
    publicHost: vi.fn(async (host: string) => object.publicHost(host)),
    contentAuth: vi.fn((host: string | null) => object.contentAuth(host)),
    activeSite: vi.fn((host: string, login: ContentLogin | null, service: string | null, webhook?: boolean) =>
      object.activeSite(host, login, service, webhook),
    ),
    content: vi.fn((request: ContentRequest, login: ContentLogin | null, service: string | null) =>
      object.content(request, login, service),
    ),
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
    cookie: "__Host-kitshn-login-token=" + (await accessToken("site-aud", { email: "partner@example.com" })),
  };
  return {
    hostname,
    request,
    headers,
    change,
    loginApp,
    put,
    get,
    head,
    site,
    rpc,
    match,
    store,
    flush,
    advance,
    ctx,
  };
}

it("keeps a shared RPC alive and retries a failed initiator in the joining request", async () => {
  const { request, rpc, ctx, flush } = await fixture();
  const failed = Promise.withResolvers<never>();
  rpc.publicHost.mockReturnValueOnce(failed.promise);
  const owner = request("/");
  const joined = request("/");
  await vi.waitFor(() => expect(rpc.publicHost).toHaveBeenCalledTimes(1));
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
  // A chat that makes a preview of a shared link takes any type, and curl names none at all.
  for (const headers of [{ accept: "*/*" }, {}])
    expect(await (await request("/profile", { headers })).text()).toBe("shell");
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

it("forwards a signed tunnel burst without auth and keeps Active Site paths separate", async () => {
  const { request, headers, rpc, advance } = await fixture();
  rpc.publicHost.mockResolvedValueOnce(
    await bindings.KITSHN.getByName("empty").publicHost("missing.example.com"),
  );
  const origin = vi.mocked(fetch);
  for (const path of ["/", "/login"]) {
    origin.mockResolvedValueOnce(new Response("origin"));
    expect(await (await request(path, { headers })).text()).toBe("origin");
    advance(2_499);
  }
  expect(rpc.publicHost).toHaveBeenCalledTimes(1);
  expect(rpc.contentAuth).not.toHaveBeenCalled();
  expect(rpc.content).not.toHaveBeenCalled();
  expect(rpc.activeSite).not.toHaveBeenCalled();
  expect(await (await request("/_kitshn/me", { headers })).json()).toMatchObject({ signedIn: true });
  expect(rpc.activeSite).toHaveBeenCalledTimes(1);
  advance(2);
  expect(await (await request("/")).text()).toBe("home");
  expect(rpc.publicHost).toHaveBeenCalledTimes(2);
});

it("rechecks private reads and validators through a warm burst, lockdown, withdrawal and sign-out", async () => {
  const { request, headers, change, match, store, rpc, get, head, advance } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
  });
  const visits = await Promise.all(Array.from({ length: 8 }, () => request("/file.js", { headers })));
  const tag = visits[0]!.headers.get("etag")!;
  for (const visit of visits) {
    expect(visit.headers.get("cache-control")).toBe("private, no-cache");
    expect(await visit.text()).toBe("asset");
  }
  advance(4_999);
  const conditional = () => request("/file.js", { headers: { ...headers, "if-none-match": "W/" + tag } });
  const same = await conditional();
  expect(same.status).toBe(304);
  expect(same.body).toBeNull();
  expect(same.headers.get("etag")).toBe(tag);
  expect(same.headers.get("cache-control")).toBe("private, no-cache");
  expect(get).toHaveBeenCalledTimes(8);
  expect(head).toHaveBeenCalledTimes(1);
  expect(rpc.publicHost).toHaveBeenCalledTimes(1);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(1);
  expect(rpc.content).toHaveBeenCalledTimes(9);
  await change((sql) => putMeta(sql, PAUSE_MODE_KEY, "lockdown"));
  expect((await conditional()).status).toBe(403);
  await change((sql) => {
    putMeta(sql, PAUSE_MODE_KEY, "off");
    sql.exec("DELETE FROM wires WHERE id='partner'");
  });
  expect((await conditional()).status).toBe(403);
  await change((sql) => {
    share(sql, "partner");
    putMeta(sql, SIGNED_OUT_KEY, String(Date.now() + 1));
  });
  expect((await conditional()).status).toBe(403);
  expect(rpc.content).toHaveBeenCalledTimes(12);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(1);
  expect(head).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledTimes(8);
  advance(1);
  expect((await conditional()).status).toBe(403);
  expect(rpc.publicHost).toHaveBeenCalledTimes(2);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(2);
  expect(match).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it("rejects a retired app immediately and does not retain empty audiences", async () => {
  const { request, headers, hostname, change, rpc } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
    sql.exec("DELETE FROM cf_objects");
  });
  const read = () => request("/", { headers });
  expect((await read()).status).toBe(403);
  await change((sql) =>
    putCfObject(sql, {
      kind: "access_app",
      key: id + ":" + hostname,
      desired: null,
      applied: { id: "app", aud: "site-aud" },
      error: null,
      retryAt: null,
    }),
  );
  expect(await (await read()).text()).toBe("home");
  await change((sql) => {
    sql.exec("DELETE FROM cf_objects");
  });
  expect((await read()).status).toBe(403);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(2);
});

it("uses fresh audiences to choose between distinct logins and for Active Site routes", async () => {
  const { request, headers, change, hostname, rpc } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
  });
  expect(await (await request("/", { headers })).text()).toBe("home");
  await change((sql) =>
    putCfObject(sql, {
      kind: "access_app",
      key: id + ":" + hostname + "/_kitshn/login",
      desired: null,
      applied: { id: "app2", aud: "new-aud" },
      error: null,
      retryAt: null,
    }),
  );
  const issuedAt = Math.floor(Date.now() / 1000) + 1;
  const newer = await accessToken("new-aud", { email: "other@example.com" }, { issuedAt });
  expect((await request("/", { headers: { ...headers, "cf-access-jwt-assertion": newer } })).status).toBe(
    403,
  );
  expect(rpc.content.mock.calls.at(-1)![1]?.email).toBe("other@example.com");
  const fresh = await accessToken("new-aud", { email: "partner@example.com" });
  expect(
    await (await request("/_kitshn/me", { headers: { "cf-access-jwt-assertion": fresh } })).json(),
  ).toMatchObject({ signedIn: true });
  expect(rpc.contentAuth).toHaveBeenCalledTimes(3);
});

it("checks the current private host app without scanning unrelated Access apps", async () => {
  const { request, change, headers, rpc } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
    for (let i = 0; i < 100; i++)
      sql.exec("INSERT INTO cf_objects(kind,key) VALUES('access_app',?)", "other" + i);
  });
  expect(await (await request("/", { headers })).text()).toBe("home");
  const [target, login] = rpc.content.mock.calls[0]!;
  await change((sql) => {
    const sample = trackSql(sql);
    expect(resolveContent(sample.sql, target, { login, now: Date.now() }).kind).toBe("objects");
    expect(sample.cost().rowsRead).toBeLessThan(30);
  });
});

it("never treats a newly shared plain AUD as a passkey on a warm private site", async () => {
  const { request, change, loginApp, rpc } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
    sql.exec("UPDATE wires SET needs_passkey=1 WHERE id='partner'");
  });
  await loginApp("/_kitshn/login/passkey");
  const token = await accessToken("step-aud", { email: "partner@example.com" });
  const visit = () => request("/", { headers: { cookie: "__Host-kitshn-passkey-token=" + token } });
  expect(await (await visit()).text()).toBe("home");
  await loginApp("/_kitshn/login");
  expect((await visit()).status).toBe(403);
  expect(rpc.contentAuth).toHaveBeenCalledTimes(1);
});

it("opens a private Site without visitor data to a passkey share, after one passkey login (#1067)", async () => {
  const { request, change, loginApp, hostname, headers } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
    putCard(sql, card(id, { roomId: "family", capabilities: { workload: { driver: "site", hostname } } }));
  });
  const at = (response: Response) => [response.status, response.headers.get("location")];
  const passkeyPath = "/_kitshn/login/passkey";
  // An ordinary share opens it with the login of the host, and nothing sends the person on.
  expect(await (await request("/", { headers })).text()).toBe("home");
  expect(at(await request("/_kitshn/login?next=/a", { headers }))).toEqual([302, "/a"]);

  await change((sql) => sql.exec("UPDATE wires SET needs_passkey=1 WHERE id='partner'"));
  expect(at(await request("/a?b=1", { headers }))).toEqual([302, `${passkeyPath}?next=%2Fa%3Fb%3D1`]);
  expect(at(await request("/_kitshn/login?next=/a", { headers }))).toEqual([302, `${passkeyPath}?next=%2Fa`]);
  // Until its application is there, the path has only the login of the host. It must not send the person round.
  expect(at(await request(`${passkeyPath}?next=/a`, { headers }))).toEqual([403, null]);
  await loginApp(passkeyPath);
  const proved = (email: string) => accessToken("step-aud", { email });
  const login = async (email: string, path = `${passkeyPath}?next=/a`) =>
    request(path, { headers: { cookie: "__Host-kitshn-login-token=" + (await proved(email)) } });
  const back = await login("partner@example.com");
  expect(at(back)).toEqual([302, "/a"]);
  const cookie = back.headers.get("set-cookie")!;
  expect(cookie).toMatch(
    /^__Host-kitshn-passkey-token=[^;]+; Max-Age=\d+; Path=\/; Secure; HttpOnly; SameSite=Lax$/,
  );
  // A browser sends the login of the host too.
  const visit = { headers: { cookie: `${headers.cookie}; ${cookie.split(";")[0]!}` } };
  expect(await (await request("/", visit)).text()).toBe("home");
  // A passkey of somebody without a share opens nothing, and gets no cookie.
  const stranger = await login("eve@example.com");
  expect([...at(stranger), stranger.headers.get("set-cookie")]).toEqual([403, null, null]);
  for (const bad of ["//evil.com", "https://evil.com"])
    expect(
      (await login("partner@example.com", `${passkeyPath}?next=${encodeURIComponent(bad)}`)).status,
    ).toBe(400);
  const out = await request("/_kitshn/logout", visit);
  expect(at(out)).toEqual([302, "/cdn-cgi/access/logout"]);
  expect(out.headers.getSetCookie().join()).toContain("__Host-kitshn-passkey-token=; Max-Age=0");
  // Another account: Access comes back to the page, and to nothing outside this Site.
  const returnTo = encodeURIComponent(`https://${hostname}/a?b=1`);
  expect(at(await request("/_kitshn/logout?next=%2Fa%3Fb%3D1", visit))).toEqual([
    302,
    `/cdn-cgi/access/logout?returnTo=${returnTo}`,
  ]);
  const outside = ["https://evil.com/a", "//evil.com", "/\\evil.com", "/..//evil.com", "/%2e//evil.com"];
  for (const bad of outside)
    for (const path of ["/_kitshn/login", "/_kitshn/logout"])
      expect(at(await request(`${path}?next=${encodeURIComponent(bad)}`, visit)), path + bad).toEqual([
        400,
        null,
      ]);

  // A public Site without a feature has none of these addresses.
  await change((sql) => share(sql));
  for (const path of ["/_kitshn/login", passkeyPath, "/_kitshn/logout"])
    expect((await request(path)).status, path).toBe(404);
});

it("revalidates private file replacements without using the Cache API", async () => {
  const { request, hostname, change, headers, get, match, store } = await fixture();
  await change((sql) => {
    sql.exec("DELETE FROM wires WHERE id='everyone'");
    putCard(
      sql,
      card(id, {
        roomId: "family",
        capabilities: { workload: { driver: "site", hostname, file: "report.txt" } },
      }),
    );
  });
  const key = "files/" + id + "/report.txt";
  await bindings.BUCKET!.put(key, "first", { httpMetadata: { contentType: "text/plain" } });
  const first = await request("/", { headers });
  expect(await first.text()).toBe("first");
  const check = (method: string) =>
    request("/", { method, headers: { ...headers, "if-none-match": first.headers.get("etag")! } });
  for (const method of ["GET", "HEAD"]) expect((await check(method)).status).toBe(304);
  expect(get).toHaveBeenCalledTimes(1);
  await bindings.BUCKET!.put(key, "second", { httpMetadata: { contentType: "text/plain" } });
  expect(await (await check("GET")).text()).toBe("second");
  expect(match).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it("retries failed auth in the joining request and retains only settled metadata", async () => {
  const { auth } = createSiteCache(() => 0);
  const ctx = { waitUntil: vi.fn() };
  const failed = Promise.withResolvers<never>();
  const load = vi.fn(async () => ({ audiences: { login: ["app"], passkey: [] }, signedOutAt: 0 }));
  const owner = auth("site", () => failed.promise, ctx);
  const joined = auth("site", load, ctx);
  expect(load).not.toHaveBeenCalled();
  expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  const rejection = expect(owner).rejects.toThrow("ended");
  failed.reject(new Error("ended"));
  await rejection;
  const value = await joined;
  expect(await auth("site", load)).toEqual(value);
  expect(load).toHaveBeenCalledTimes(1);
  const slow = Promise.withResolvers<typeof value>();
  const unprotected = auth("other", () => slow.promise);
  expect(await auth("other", load)).toEqual(value);
  slow.resolve({ ...value, signedOutAt: 10 });
  await unprotected;
  expect(await auth("other", load)).toEqual(value);
  expect(load).toHaveBeenCalledTimes(2);
});

it("compares weak cached ETags with strong and weak validators", async () => {
  const { request, match, get } = await fixture();
  for (const tag of ['"rev"', 'W/"rev"', '"different"']) {
    match.mockResolvedValueOnce(
      new Response("asset", {
        headers: {
          etag: 'W/"rev"',
          "x-kitshn-client-cache-control": "no-cache",
          "content-length": "5",
        },
      }),
    );
    const response = await request("/file.js", { headers: { "if-none-match": tag } });
    expect(response.headers.get("etag")).toBe('W/"rev"');
    if (tag === '"different"') expect(await response.text()).toBe("asset");
    else {
      expect(response.status).toBe(304);
      expect(response.body).toBeNull();
      expect(response.headers.has("content-length")).toBe(false);
    }
  }
  expect(get).not.toHaveBeenCalled();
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
  const cookies = "__Host-kitshn-recovery=" + "a".repeat(32) + "; __cf_bm=bot";
  for (const path of [data, sdk])
    expect((await request(path, { headers: { cookie: cookies } })).status).toBe(200);
  expect(rpc.activeSite).toHaveBeenCalledTimes(1);
  const bypass: RequestInit[] = [
    { headers },
    { headers: { cookie: cookies + "; __Host-kitshn-login-token=invalid" } },
    { headers: { cookie: "__Host-kitshn-passkey-token=invalid" } },
    { headers: { "cf-access-jwt-assertion": "invalid" } },
    { headers: { "cf-access-client-id": "client" } },
    { headers: { "cf-access-client-secret": "secret" } },
    { headers: { authorization: "Bearer x" } },
    { method: "POST" },
    { method: "PUT" },
    { method: "DELETE" },
  ];
  for (const init of bypass) {
    const before = rpc.activeSite.mock.calls.length;
    await request(data, init);
    expect(rpc.activeSite).toHaveBeenCalledTimes(before + 1);
  }
  expect(rpc.activeSite.mock.calls[1]![1]?.email).toBe("partner@example.com");
  expect((await request(data)).status).toBe(200);
  expect(rpc.activeSite).toHaveBeenCalledTimes(1 + bypass.length);
  advance(5_000);
  await change((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
  for (let i = 0; i < 2; i++) expect((await request(data)).status).toBe(200);
  expect(rpc.activeSite).toHaveBeenCalledTimes(3 + bypass.length);
  await change((sql) => {
    putMeta(sql, PAUSE_MODE_KEY, "off");
    sql.exec("DELETE FROM wires WHERE id='everyone'");
  });
  for (let i = 0; i < 2; i++) expect((await request(data)).ok).toBe(false);
  expect(rpc.activeSite).toHaveBeenCalledTimes(5 + bypass.length);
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

it("says that no file arrived, and tells only a publisher how", async () => {
  const { hostname, request, headers, change } = await fixture();
  await change((sql) => sql.exec("UPDATE site_heads SET revision='' WHERE card_id=?", id));
  const read = async (init?: RequestInit) => {
    const response = await request("/", init);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return response.text();
  };
  expect(await read()).toBe("No file has arrived yet.");
  expect(await read({ headers })).toBe("No file has arrived yet.");
  await change((sql) => sql.exec("UPDATE wires SET level='control' WHERE id='partner'"));
  expect(await read({ headers })).toBe(
    `No file has arrived yet.\nPublish one with: kitshn publish <file or folder> --to ${hostname}`,
  );
  expect(await read()).toBe("No file has arrived yet.");
});

it("gives a person a page and a program the short text, with the same status", async () => {
  const { hostname, request, headers, change } = await fixture();
  const browser = { accept: "text/html,*/*;q=0.8" };
  const both = async (path: string, init: Record<string, string> = {}) => {
    const page = await request(path, { headers: { ...init, ...browser } });
    const plain = await request(path, { headers: init });
    expect(page.status).toBe(plain.status);
    expect(plain.headers.get("content-type") ?? "").not.toContain("html");
    return [page.status, page.headers.get("x-kitshn-page"), await page.text()] as const;
  };
  // Only who may publish there reads how: not a visitor, and not a person who may only look.
  await change((sql) => sql.exec("UPDATE site_heads SET revision='' WHERE card_id=?", id));
  for (const who of [{}, headers])
    expect(await both("/", who)).toEqual([404, "empty", expect.not.stringContaining("kitshn publish")]);
  await change((sql) => sql.exec("UPDATE wires SET level='control' WHERE id='partner'"));
  expect(await both("/")).toEqual([404, "empty", expect.not.stringContaining("kitshn publish")]);
  expect(await both("/", headers)).toEqual([404, "empty", expect.stringContaining("kitshn publish")]);

  await change((sql) => sql.exec("DELETE FROM wires WHERE id IN ('everyone','partner')"));
  const [status, kind, html] = await both("/a?b=1", headers);
  expect([status, kind]).toEqual([403, "private"]);
  expect(html).toContain("Signed in as <b>partner@example.com</b>");
  expect(html).toContain("/_kitshn/logout?next=%2Fa%3Fb%3D1");
  // Nobody else, no Room and no card.
  expect(html.match(/[\w.]+@[\w.]+/g)).toEqual(["partner@example.com"]);
  const said = html.slice(html.indexOf("<main>")).replaceAll(hostname, "");
  expect(said).not.toMatch(new RegExp(`family|${id}`));
  expect((await both("/"))[2]).not.toContain("Signed in as");
});

it("says the same to everybody while a Pause or a Lockdown closes a private address", async () => {
  const { request, headers, change } = await fixture();
  const page = async (who: Record<string, string>) => {
    const answer = await request("/", { headers: { ...who, accept: "text/html" } });
    return [answer.status, answer.headers.get("x-kitshn-page"), await answer.text()] as const;
  };
  await change((sql) => sql.exec("DELETE FROM wires WHERE id='everyone'"));
  expect((await page(headers))[0]).toBe(200);
  for (const mode of ["pause", "lockdown"] as const) {
    await change((sql) => {
      share(sql, "partner");
      putMeta(sql, PAUSE_MODE_KEY, mode);
    });
    const withAccess = await page(headers);
    expect(withAccess.slice(0, 2), mode).toEqual([403, "not-now"]);
    expect(withAccess[2]).not.toMatch(/pause|lockdown|logout|Signed in as/i);
    await change((sql) => sql.exec("DELETE FROM wires WHERE id='partner'"));
    expect(await page(headers)).toEqual(withAccess);
    expect(await page({})).toEqual(withAccess);
  }
});

it("says it only to who may open the address now, also around a stop of public pages", async () => {
  const { request, headers, change, advance } = await fixture();
  const bucket = bindings.BUCKET!;
  const switchPages = async (stopped: boolean) => {
    const next = { owners: [], ownersId: "none", signedOutAt: 0, stopped };
    expect(await replaceControl(bucket, await control(bucket), next)).not.toBeNull();
    advance(5_000);
  };
  const read = async (init?: RequestInit) => {
    const response = await request("/", init);
    return [response.status, await response.text()];
  };
  const none = [404, "No file has arrived yet."];
  const denied = [403, expect.stringContaining("This address is private.")];
  await change((sql) => sql.exec("UPDATE site_heads SET revision='' WHERE card_id=?", id));
  expect(await read()).toEqual(none);
  const ends = (at: number | null) =>
    change((sql) => sql.exec("UPDATE wires SET ends_at=? WHERE id='everyone'", at));
  await ends(1);
  expect(await read()).toEqual(denied);
  await ends(null);
  expect(await read()).toEqual(none);
  try {
    await switchPages(true);
    for (const init of [{}, { headers }]) expect((await read(init))[0]).toBe(503);
    // Its viewer still opens the address when it is private.
    await change((sql) => sql.exec("DELETE FROM wires WHERE id='everyone'"));
    expect(await read({ headers })).toEqual(none);
    await switchPages(false);
    expect(await read()).toEqual(denied);
  } finally {
    await bucket.delete(controlKey);
  }
});

it("holds the page of a view to its own address and the websites that it names, in a frame only", async () => {
  const { request, change, headers, advance, flush } = await fixture();
  const frame = { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" };
  const tab = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
  const policy = async (more: Record<string, string>, path = "/") => {
    const response = await request(path, { headers: more });
    await response.body?.cancel();
    return response.headers.get("content-security-policy");
  };
  // A Site that is no view keeps its answers as they are.
  expect(await policy(frame)).toBeNull();
  const view = (config: object) => {
    advance(5001);
    return change((sql) =>
      putCard(
        sql,
        card(id, {
          roomId: "family",
          capabilities: {
            workload: getCard(sql, id)!.capabilities.workload!.config,
            view: config,
          } as never,
        }),
      ),
    );
  };
  await view({ name: "Table", loads: ["cdn.example.com"] });
  const said = await policy(frame);
  expect(said).toContain("default-src 'self' https://cdn.example.com;");
  expect(said).toContain("form-action 'none'");
  // Each page of the Site has the rule, because the view can go to any of them. A tab has it on none.
  expect(await policy(frame, "/profile")).toBe(said);
  expect(await policy(tab)).toBeNull();
  // From the cache of the edge, and for a browser that has the page already.
  await flush();
  const warm = await request("/", { headers: frame });
  expect(warm.headers.get("content-security-policy")).toBe(said);
  expect(warm.headers.get("vary")).toContain("Sec-Fetch-Dest");
  const etag = warm.headers.get("etag")!;
  await warm.body?.cancel();
  const same = await request("/", { headers: { ...frame, "if-none-match": etag } });
  expect([same.status, same.headers.get("content-security-policy")]).toEqual([304, said]);
  // A private Site has it too.
  await change((sql) => sql.exec("DELETE FROM wires WHERE who='everyone'"));
  advance(5001);
  expect(await policy({ ...frame, ...headers })).toBe(said);
});
