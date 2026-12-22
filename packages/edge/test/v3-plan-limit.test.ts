import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { REQUEST_HEADER } from "@kitshn/core";
import { card } from "../src/v3/db/testkit.ts";
import { getValue, putCard } from "../src/v3/db/store.ts";
import { DAEMON_TAG, placeTag } from "../src/v3/kernel/connect.ts";
import { planReset, parseReset, PLAN_LIMIT_CLOSE } from "@kitshn/core/usage";
import { dailyLimit, limitResponse } from "../src/v3/plan-limit.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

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
  await runInDurableObject(stub(), (_, state) => exhaust(state.storage, /SELECT \* FROM asks WHERE id/));
  for (const response of [await call("/op/ask.read", input), await call("/mcp", mcp)]) {
    expect(response.status, await response.text()).toBe(503);
    expect(planReset(response)).not.toBeNull();
  }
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
    exhaust(state.storage, /^UPDATE command_receipts SET outcome = 'committed'/);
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
      deserializeAttachment: () => ({ phase: "v3", placeId: "m1", protocol: "4.6.0", generation: "g1" }),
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
