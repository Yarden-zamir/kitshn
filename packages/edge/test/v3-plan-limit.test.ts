import * as store from "../src/v3/db/store.ts";
import { seedOwners } from "../src/v3/kernel/owners.ts";
import { PageWriter } from "../src/v3/kernel/public-pages.ts";
import { controlKey } from "../src/v3/page-control.ts";
import { pageKey } from "../src/v3/public-page.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { REQUEST_HEADER } from "@kitshn/core";
import { card } from "../src/v3/db/testkit.ts";
import { getValue, putCard } from "../src/v3/db/store.ts";
import { DAEMON_TAG, placeTag } from "../src/v3/kernel/connect.ts";
import { planReset, parseReset, PLAN_LIMIT_CLOSE } from "@kitshn/core/usage";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { dailyLimit, limitResponse, noteRefusal, refusedSince } from "../src/v3/plan-limit.ts";
import worker, { serveHost, createSiteCache, ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { testClock } from "./clock.ts";
import { strangerKeys, accessToken, stubAccessCerts } from "./access.ts";

const message = "Exceeded allowed rows read in Durable Objects free tier.";
const now = Date.parse("2026-12-31T23:59:59.500Z");

it("recognizes the four free-tier errors irrespective of transport flags", () => {
  for (const resource of ["rows read", "rows written", "volume of requests", "duration"])
    for (const prefix of ["", "Error: ", "SqlError: "]) {
      const error = new Error(`${prefix}Exceeded allowed ${resource} in Durable Objects free tier.`);
      expect(dailyLimit(error)).toBe(true);
      expect(dailyLimit(Object.assign(error, { remote: true, overloaded: true, retryable: true }))).toBe(
        true,
      );
    }
  for (const text of [
    "Error 1101",
    "Exceeded the account's spending cap for Durable Objects.",
    "Durable Object is overloaded. Too many requests queued.",
    "Daily limit exceeded",
    "Exceeded the daily limit for Durable Objects rows read.",
    "Exceeded allowed rows read in D1 free tier.",
    "Application said: " + message,
    message + " Other failure.",
  ])
    expect(dailyLimit(new Error(text))).toBe(false);
});

it("rounds Retry-After up to the next UTC day, including New Year", async () => {
  const response = limitResponse(new Request("https://kit.example.com/connect"), now);
  expect(response.headers.get("retry-after")).toBe("1");
  expect(planReset(response)).toBe(now + 500);
  expect(await response.json()).toMatchObject({
    error: { code: "daily-limit", resetAt: "2027-01-01T00:00:00.000Z" },
  });
});

const settings = env as unknown as V3Env;
const stub = () => settings.KITSHN.getByName("kitshn");

let restore: (() => void) | undefined;
afterEach(async () => {
  await runInDurableObject(stub(), () => {
    restore?.();
    restore = undefined;
  });
});
function exhaust(storage: DurableObjectStorage, matches: RegExp) {
  const sql = storage.sql;
  restore = () => {
    Object.defineProperty(storage, "sql", { value: sql, configurable: true });
  };
  Object.defineProperty(storage, "sql", {
    configurable: true,
    value: new Proxy(sql, {
      get(target, key) {
        if (key !== "exec") return Reflect.get(target, key, target);
        return (statement: string, ...args: SqlStorageValue[]) => {
          if (matches.test(statement)) throw new Error("SqlError: " + message);
          return target.exec(statement, ...args);
        };
      },
    }),
  });
}

it("lets SQL exhaustion escape a cold start", async () => {
  await runInDurableObject(stub(), (_, state) => {
    exhaust(state.storage, /.*/);
    expect(() => new ProductionKitshnV3(state, settings)).toThrow(message);
  });
});

it("returns the reset when SQL fails inside dispatch on an already running object", async () => {
  stubAccessCerts();
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  const call = (path: string, body: object) =>
    worker.fetch(
      new Request("https://kit.example.com" + path, {
        method: "POST",
        headers: { "cf-access-jwt-assertion": token, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      settings,
    );
  const input = { askId: "missing" };
  const mcp = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask.read", arguments: input } };
  expect((await call("/op/ask.read", input)).status).toBe(404);
  expect((await call("/mcp", mcp)).status).toBe(200);
  await runInDurableObject(stub(), (_, state) => exhaust(state.storage, /request_operation_refs/));
  for (const response of [await call("/op/ask.read", input), await call("/mcp", mcp)]) {
    expect(response.status, await response.text()).toBe(503);
    expect(planReset(response)).not.toBeNull();
  }
  // Health says it later, if an owner had named the paid plan.
  await vi.waitFor(async () => expect(await refusedSince(settings.BUCKET!, 0)).not.toBeNull());
});

it("keeps the unknown receipt when SQL runs out after the handler committed", async () => {
  stubAccessCerts();
  const token = await accessToken("admin-aud", { email: "owner@example.com" });
  const requestId = "after-commit";
  const send = (name: string, body: object) =>
    worker.fetch(
      new Request("https://kit.example.com/op/" + name, {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": token,
          "content-type": "application/json",
          [REQUEST_HEADER]: requestId,
        },
        body: JSON.stringify(body),
      }),
      settings,
    );
  expect((await send("state.read", {})).status).toBe(200);
  await runInDurableObject(stub(), (_, state) => {
    putCard(state.storage.sql, card("vault", { capabilities: { values_meta: { allowInPreviews: false } } }));
    exhaust(state.storage, /^UPDATE command_receipts SET outcome=/);
  });
  const result = await send("values.set", { cardId: "vault", key: "LIMIT", value: "12", preview: false });
  expect(result.status, await result.text()).toBe(503);
  expect(
    await runInDurableObject(stub(), (_, state) => getValue(state.storage.sql, "vault", "LIMIT")?.value),
  ).toBe("12");
  expect(await (await send("command.status", { requestId })).json()).toMatchObject({
    ok: true,
    data: { op: "values.set", outcome: "unknown" },
  });
});

it("sends a reset on a machine socket that already upgraded", async () => {
  await runInDurableObject(stub(), async (app, state) => {
    const closes: [number, string][] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => ({
        phase: "v3",
        placeId: "m1",
        protocol: V3_PROTOCOL,
        generation: "g1",
        plugins: [],
      }),
      close: (code: number, reason: string) => closes.push([code, reason]),
    } as unknown as WebSocket;
    Object.defineProperty(state, "getTags", { configurable: true, value: () => [DAEMON_TAG] });
    Object.defineProperty(state, "getWebSockets", {
      configurable: true,
      value: (tag: string) => (tag === placeTag("m1") ? [socket] : []),
    });
    try {
      exhaust(state.storage, /.*/);
      await app.webSocketMessage(
        socket,
        JSON.stringify({ type: "session-health", sample: { observedAt: Date.now(), state: "ready" } }),
      );
      expect(closes[0]?.[0]).toBe(PLAN_LIMIT_CLOSE);
      expect(parseReset(closes[0]![1])).toBeGreaterThan(Date.now());
    } finally {
      Reflect.deleteProperty(state, "getWebSockets");
      Reflect.deleteProperty(state, "getTags");
    }
  });
});

it("never includes the caller, host, card or raw SQL error on the public notice", async () => {
  await runInDurableObject(stub(), (_, state) => exhaust(state.storage, /.*/));
  const page = await worker.fetch(
    new Request("https://private-host.example.com/private-card", {
      headers: { accept: "text/html" },
    }),
    settings,
  );
  expect(page.status).toBe(503);
  expect(page.headers.get("cache-control")).toBe("no-store");
  const html = await page.text();
  expect(html).toContain("Daily limit reached");
  expect(html).not.toMatch(/private-|example\.com|rows read/);
});

it("serves public releases and files through SQL exhaustion, including rules and the exact expiry", async () => {
  const bucket = settings.BUCKET!;
  const host = crypto.randomUUID() + ".example.com";
  const file = "file." + host;
  const prefix = "site-releases/guide/first/";
  await bucket.put(prefix + "index.html", "home");
  await bucket.put(prefix + "shell.html", "fallback");
  await bucket.put("files/menu/menu.txt", "menu");
  const endsAt = Date.now() + 60_000;
  for (const [hostname, answer] of [
    [
      host,
      {
        kind: "public-site",
        prefix,
        revision: "first",
        fallbackKey: prefix + "shell.html",
        headersFile: "/\n Access-Control-Allow-Origin: *",
        redirectsFile: "/old /new 301",
      },
    ],
    [file, { kind: "public-file", key: "files/menu/menu.txt", fileName: "menu.txt" }],
  ] as const)
    await bucket.put(
      "kitshn-public/hosts/" + hostname,
      JSON.stringify({ id: crypto.randomUUID(), answer, endsAt }),
    );
  await runInDurableObject(stub(), (_, state) => exhaust(state.storage, /.*/));
  const visit = (hostname: string, path = "/") =>
    worker.fetch(new Request("https://" + hostname + path, { headers: { accept: "text/html" } }), settings);
  expect(planReset(await visit("private." + host))).not.toBeNull();
  const page = await visit(host);
  expect(page.status).toBe(200);
  expect(await page.text()).toBe("home");
  expect(page.headers.get("access-control-allow-origin")).toBe("*");
  expect((await visit(host, "/old")).status).toBe(301);
  expect(await (await visit(host, "/guide")).text()).toBe("fallback");
  expect(await (await visit(file)).text()).toBe("menu");
  const clock = vi.spyOn(Date, "now").mockReturnValue(endsAt - 1);
  try {
    expect((await visit(file)).status).toBe(200);
    clock.mockReturnValue(endsAt);
    expect(planReset(await visit(file))).not.toBeNull();
  } finally {
    clock.mockRestore();
  }
});

it("an owner stops even warm pages without the kernel, and resume rebuilds only current grants", async () => {
  stubAccessCerts();
  // Cloudflare confirms the passkey login.
  const login = ProductionKitshnV3.prototype as unknown as { passkeyProblem(): Promise<null> };
  vi.spyOn(login, "passkeyProblem").mockResolvedValue(null);
  const clock = testClock();
  const owner = "owner@example.com";
  const token = await accessToken("admin-aud", { email: owner });
  const origin = "https://kit.example.com";
  const stop = (path = "/stop", auth = token, from = origin) =>
    worker.fetch(
      new Request(origin + path, {
        method: path === "/stop" ? "GET" : "POST",
        headers: { origin: from, "cf-access-jwt-assertion": auth },
      }),
      settings,
    );
  const form = async (response: Response) => {
    const html = await response.text();
    expect(response.status, html).toBe(200);
    expect(html).not.toContain("<script");
    return html.match(/action="([^"]+)"/)![1]!;
  };
  const reader = await accessToken("admin-aud", { email: "reader@example.com" });
  const map = async (auth = token) => {
    const response = await worker.fetch(
      new Request(origin + "/api/state", { headers: { "cf-access-jwt-assertion": auth } }),
      settings,
    );
    return response.json<{ pageStop?: { id: string; canRestart: boolean } }>();
  };
  const restart = (id: string, auth = token, passkey = false) =>
    worker.fetch(
      new Request(origin + (passkey ? "/op/passkey/" : "/op/") + "pause.set", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": auth,
          "content-type": "application/json",
          [REQUEST_HEADER]: crypto.randomUUID(),
        },
        body: JSON.stringify({ paused: false, restartPages: id }),
      }),
      { ...settings, ACCESS_PASSKEY_AUD: "passkey-aud" },
    );
  const hosts = ["stay", "leave", "online"].map((id) => id + "-" + crypto.randomUUID() + ".example.com");
  const visit = (index: number, path = "/") =>
    worker.fetch(new Request("https://" + hosts[index] + path), settings);
  const bucket = settings.BUCKET!;
  await runInDurableObject(stub(), async (_, state) => {
    const { storage } = state,
      { sql } = storage;
    if (!store.holdsMembers(sql)) seedOwners(storage, [owner, "second@example.com"], Date.now());
    sql.exec("UPDATE wires SET needs_passkey=1 WHERE who='owners'");
    store.putMember(sql, {
      id: "reader",
      kind: "leaf",
      verifier: "person",
      externalId: "reader@example.com",
      body: {},
    });
    for (const [i, hostname] of hosts.entries()) {
      const id = "page" + i;
      putCard(
        sql,
        card(id, {
          capabilities: {
            workload: { driver: "site", hostname },
            ...(i === 2 ? { data: { collections: { notes: {} } } } : {}),
          },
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
        endsAt: null,
      });
      await bucket.put("files/" + id + "/index.html", "hello");
    }
    await new PageWriter().sync(storage, bucket, () => {});
  });
  const old = await bucket.head(pageKey(hosts[0]!));
  expect(old).not.toBeNull();
  expect(await bucket.head(pageKey(hosts[2]!))).toBeNull();
  for (const i of [0, 1, 2]) expect((await visit(i)).status).toBe(200);
  await runInDurableObject(stub(), (_, state) => exhaust(state.storage, /.*/));
  const action = await form(await stop());
  expect(action).toMatch(/^\/stop\?stop=/);
  for (const other of [
    "",
    await accessToken("admin-aud", { email: "reader@example.com" }),
    await accessToken("agent-aud", { email: owner }),
    await accessToken("admin-aud", { common_name: "bot" }),
    await accessToken("admin-aud", { email: owner }, { key: strangerKeys.privateKey }),
    await accessToken("admin-aud", { email: owner }, { expiresAt: Math.floor(Date.now() / 1000) - 1 }),
  ]) {
    expect((await stop(action, other)).status).toBe(403);
  }
  expect((await stop(action, token, "https://elsewhere.example.com")).status).toBe(403);
  expect((await visit(0)).status).toBe(200);
  const stopped = await (await stop(action)).text();
  expect(stopped).toContain("five seconds");
  expect(stopped).toContain("Open map");
  expect(stopped).toContain("Public apps on machines stay open");
  expect(stopped).not.toContain("<form");
  expect((await stop(action)).status).toBe(409);
  const fresh = () =>
    serveHost(new Request("https://" + hosts[0] + "/"), settings, stub(), undefined, createSiteCache());
  const gets = vi.spyOn(Object.getPrototypeOf(bucket) as R2Bucket, "get");
  expect((await fresh()).status).toBe(503);
  expect(gets.mock.calls.filter(([name]) => name.startsWith("files/"))).toEqual([]);
  gets.mockRestore();
  // Two Workers remember the stop first, and three seconds later an app that becomes private next.
  const warm = (index: number, path: string) => {
    const memory = createSiteCache();
    return (at = index) =>
      serveHost(
        new Request("https://" + hosts[at] + (at === index ? path : "/")),
        settings,
        stub(),
        undefined,
        memory,
      );
  };
  const page = warm(1, "/"),
    notes = warm(2, "/_kitshn/data/notes");
  for (const read of [page, notes]) expect((await read(0)).status).toBe(503);
  clock.passes(3000);
  await runInDurableObject(stub(), () => {
    restore?.();
    restore = undefined;
  });
  for (const read of [page, notes]) expect((await read()).status).toBe(503);
  for (const path of ["/", "/_kitshn/me"]) {
    const response = await serveHost(
      new Request("https://" + hosts[2] + path),
      settings,
      stub(),
      undefined,
      createSiteCache(),
    );
    expect(response.status).toBe(503);
  }
  await runInDurableObject(stub(), (_, state) => {
    for (const id of ["page1", "page2"]) store.deleteWire(state.storage.sql, id);
  });
  const id = (await map()).pageStop!.id;
  expect((await map(reader)).pageStop).toMatchObject({ canRestart: false });
  expect((await restart(id, reader)).ok).toBe(false);
  expect(await (await restart(id)).json()).toMatchObject({ ok: false, error: { code: "passkey" } });
  const confirmed = await accessToken("passkey-aud", { email: owner });
  const put = bucket.put.bind(bucket);
  const failure = vi
    .spyOn(Object.getPrototypeOf(bucket) as R2Bucket, "put")
    .mockImplementation(async (name, value, options) => {
      if (name === controlKey) throw new Error("storage offline");
      return put(name, value, options);
    });
  try {
    expect(await (await restart(id, confirmed, true)).json()).toMatchObject({
      ok: false,
      error: { code: "offline" },
    });
    expect((await map()).pageStop?.id).toBe(id);
  } finally {
    failure.mockRestore();
  }
  expect(await (await restart(id, confirmed, true)).json()).toMatchObject({ ok: true });
  expect((await map()).pageStop).toBeUndefined();
  clock.passes(2000);
  expect((await page()).status).toBe(403);
  expect((await notes()).status).toBe(401);
  expect((await bucket.head(pageKey(hosts[0]!)))?.etag).not.toBe(old?.etag);
  expect((await fresh()).status).toBe(200);
  expect(
    (await serveHost(new Request("https://" + hosts[1]), settings, stub(), undefined, createSiteCache()))
      .status,
  ).toBe(403);
  await runInDurableObject(stub(), (_, state) => {
    expect(
      state.storage.sql.exec("SELECT 1 FROM changes WHERE summary='pause.set restart-pages'").toArray(),
    ).toHaveLength(1);
  });

  // The last known owner can still stop during the outage. Only the live rule can restart.
  const last = await form(await stop());
  await runInDurableObject(stub(), (_, state) => {
    state.storage.sql.exec(
      "DELETE FROM member_edges WHERE set_id='owners' AND member_id IN (SELECT id FROM members WHERE external_id=?)",
      owner,
    );
    exhaust(state.storage, /.*/);
  });
  expect((await stop(last)).status).toBe(200);
  await runInDurableObject(stub(), () => {
    restore?.();
    restore = undefined;
  });
  const second = await accessToken("admin-aud", { email: "second@example.com" });
  const current = (await map(second)).pageStop!.id;
  expect((await restart(current, confirmed, true)).ok).toBe(false);
  const secondProof = await accessToken("passkey-aud", { email: "second@example.com" });
  expect(await (await restart(current, secondProof, true)).json()).toMatchObject({ ok: true });
  expect((await stop()).status).toBe(403);
  expect((await fresh()).status).toBe(200);
  await bucket.delete(controlKey);
  expect(await (await stop("/stop", second)).text()).toContain("Owner list not ready");
});

it("reads one stop decision for a burst and retains it when storage fails", async () => {
  const bucket = settings.BUCKET!;
  let now = 0,
    reads = 0,
    broken = false;
  const wrapped = {
    get: async (key: string) => {
      if (key === controlKey) {
        reads++;
        if (broken) throw new Error("offline");
      }
      return bucket.get(key);
    },
  } as R2Bucket;
  const cache = createSiteCache(() => now);
  broken = true;
  for (let i = 0; i < 20; i++) expect(await cache.stopped(wrapped)).toBe(false);
  expect(reads).toBe(1);
  broken = false;
  const write = (stopped: boolean) =>
    bucket.put(controlKey, JSON.stringify({ id: crypto.randomUUID(), owners: [], signedOutAt: 0, stopped }));
  await write(true);
  now = 4999;
  expect(await cache.stopped(wrapped)).toBe(false);
  now++;
  expect(await cache.stopped(wrapped)).toBe(true);
  now += 5000;
  await bucket.put(controlKey, "{}");
  expect(await cache.stopped(wrapped)).toBe(true);
  now += 5000;
  broken = true;
  expect(await cache.stopped(wrapped)).toBe(true);
  now += 5000;
  broken = false;
  await write(false);
  expect(await cache.stopped(wrapped)).toBe(false);
  await bucket.delete(controlKey);
});

it("wakes kitshn once a day, and again in a minute while Cloudflare still refuses", async () => {
  const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  const daily = (wake: () => Promise<void>) =>
    worker.scheduled(
      {} as ScheduledController,
      {
        KITSHN: { getByName: () => ({ wakeAfterLimit: wake }) },
      } as unknown as V3Env,
    );
  const refused = new Error("Exceeded allowed rows written in Durable Objects free tier.");
  const later = vi.fn<() => Promise<void>>().mockRejectedValueOnce(refused).mockResolvedValue(undefined);
  await daily(later);
  expect(later).toHaveBeenCalledTimes(2);
  expect(wait.mock.calls).toEqual([[60_000]]);
  // It does not go on for the whole day, and another error is no reason to wait.
  const never = vi.fn(() => Promise.reject(refused));
  await expect(daily(never)).rejects.toThrow(refused);
  expect(never).toHaveBeenCalledTimes(5);
  const broken = vi.fn(() => Promise.reject(new Error("broken")));
  await expect(daily(broken)).rejects.toThrow("broken");
  expect(broken).toHaveBeenCalledTimes(1);
  wait.mockRestore();
});

it("notes a refusal in R2, once an hour, and compares its age with what an owner said", async () => {
  // Later than what the tests above noted.
  const at = Date.now() + 365 * 24 * 60 * 60_000;
  const notes = new Map<string, Date>();
  let puts = 0;
  let now = at;
  const bucket = {
    put: async (key: string) => {
      puts += 1;
      notes.set(key, new Date(now));
    },
    head: async (key: string) => (notes.has(key) ? { uploaded: notes.get(key)! } : null),
  };
  expect(await refusedSince(bucket, 0)).toBeNull();
  for (const minutes of [0, 1, 59, 60]) await noteRefusal(bucket, (now = at + minutes * 60_000));
  expect(puts).toBe(2);
  expect(await refusedSince(bucket, at)).toBe(at + 60 * 60_000);
  expect(await refusedSince(bucket, at + 60 * 60_000)).toBeNull();
  // Without R2, or while it fails, kitshn answers as before.
  const broken = {
    put: () => Promise.reject(new Error("no R2")),
    head: () => Promise.reject(new Error("no R2")),
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await noteRefusal(broken, now + 60 * 60_000);
  expect(await refusedSince(broken, 0)).toBeNull();
  expect(errors).toHaveBeenCalledTimes(2);
  errors.mockRestore();
  expect(await refusedSince(null, 0)).toBeNull();
});
