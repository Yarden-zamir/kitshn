// `visitorLimits`: how much people who are no Members can write to a Site, with a login or without one. All through the
// production Worker.
import { runInDurableObject } from "cloudflare:test";
import { DEFAULT_VISITOR_LIMITS, visitorLimitText } from "@kitshn/core/client";
import type { ActiveConfig } from "@kitshn/core/active-site";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_DAY_VISITORS, type SiteData } from "../src/v3/shared/site-data.ts";
import type { SiteDO } from "../src/v3/site/do.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { object, site, sqlOf } from "./site-files.ts";
import { kernel, op, person, v3Env, wire } from "./worker.ts";

beforeEach(() => stubAccessCerts());
afterEach(() => void vi.restoreAllMocks());

const HERE = "192.0.2.1";
const THERE = "192.0.2.2";
const rules = { read: "view", create: "use", update: "none", delete: "none" } as const;
const ACTIVE: ActiveConfig = { state: true, kv: true, collections: { asks: { rules } } };

/** A public Site. `who`: an address of the network, or the email of a login. */
async function open(name: string, more: Partial<ActiveConfig> = {}) {
  const active = { ...ACTIVE, ...more };
  const { host, cardId } = await site(name, active);
  await wire(cardId, "everyone", "use");
  const aud = `aud-${host}`;
  await runInDurableObject(kernel(), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  const call = async (who: string, path: string, method = "GET", body?: unknown) => {
    const answer = await worker.fetch(
      new Request(`https://${host}/_kitshn/${path}`, {
        method,
        redirect: "manual",
        headers: {
          ...(who.includes("@")
            ? { cookie: `__Host-kitshn-login-token=${await accessToken(aud, { email: who })}` }
            : { "cf-connecting-ip": who }),
          origin: `https://${host}`,
          "x-kitshn-requested": "1",
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      v3Env,
    );
    const text = await answer.text();
    const error = text.startsWith("{")
      ? (JSON.parse(text) as { error?: { message: string } }).error
      : undefined;
    return {
      status: answer.status,
      message: error?.message,
      retry: Number(answer.headers.get("retry-after")),
    };
  };
  const add = (who: string) => call(who, "data/asks", "POST", { a: 1 });
  /** The status of each of `n` rows in turn. */
  const adds = async (who: string, n: number) => {
    const seen: number[] = [];
    for (let i = 0; i < n; i++) seen.push((await add(who)).status);
    return seen;
  };
  const day = () =>
    sqlOf(cardId, (sql) =>
      sql
        .exec<{ writes: number; people: string }>(
          "SELECT writes, people, secret FROM site_receipts_signed_in",
        )
        .one(),
    );
  return { host, cardId, active, call, add, adds, day };
}

describe("the limits of a Site for visitors", () => {
  it("hold for a visitor without a login when the Site sets none, and name the setting", async () => {
    const { add, call, cardId } = await open("visitors-default");
    expect((await add(HERE)).status).toBe(201);
    // The Site counts a minute in its memory. `add` made one of them.
    await runInDurableObject(object(cardId), (instance: SiteDO) => {
      const { data } = instance as unknown as { data: SiteData };
      for (let i = 2; i < 30; i++)
        expect(data.rateLimit([{ key: `!visitor:data\nip:${HERE}`, max: 30 }], 60)).toBe(true);
    });
    expect((await add(HERE)).status).toBe(201);
    expect(await add(HERE)).toEqual({ status: 429, message: visitorLimitText("perMinute", 30), retry: 60 });
    // Another address, another kind of write, and a read go on.
    expect((await add(THERE)).status).toBe(201);
    expect((await call(HERE, "kv/x", "PUT", 1)).status).toBe(200);
    expect((await call(HERE, "data/asks")).status).toBe(200);
  });

  it("are the values of the Site", async () => {
    const { adds, add, call, cardId } = await open("visitors-own", {
      visitorLimits: { perMinute: 5, perVisitorPerDay: 2, perDay: 3 },
    });
    expect(await adds(HERE, 3)).toEqual([201, 201, 429]);
    const own = await add(HERE);
    expect(own.message).toBe(visitorLimitText("perVisitorPerDay", 2));
    expect(own.retry).toBeGreaterThan(0);
    // On another route too.
    expect((await call(HERE, "state", "PUT", 1)).status).toBe(429);
    expect(await adds(THERE, 2)).toEqual([201, 429]);
    const all = await add("192.0.2.3");
    expect([all.status, all.message]).toEqual([429, visitorLimitText("perDay", 3)]);
    // A Member writes on, and everybody reads and signs out.
    const member = "member@visitors-own.example.com";
    await wire(cardId, await person(member), "use");
    expect(await adds(member, 6)).toEqual([201, 201, 201, 201, 201, 201]);
    expect((await call(HERE, "data/asks")).status).toBe(200);
    expect((await call(HERE, "logout", "POST")).status).not.toBe(429);
    expect((await op("site.visitors", { cardId })).data).toMatchObject({ visitors: [], today: 3 });
  });

  it("can each be off, and the Site still counts the day", async () => {
    const { adds, day } = await open("visitors-off", {
      visitorLimits: { perMinute: false, perVisitorPerDay: false, perDay: false },
    });
    expect(new Set(await adds(HERE, 32))).toEqual(new Set([201]));
    expect((await day()).writes).toBe(32);
  });

  it("change with the settings at once", async () => {
    const { adds, active, cardId } = await open("visitors-change", { visitorLimits: { perDay: 1 } });
    expect(await adds(HERE, 2)).toEqual([201, 429]);
    const next = { ...active, visitorLimits: { perDay: 2 } };
    expect((await op("site.configure", { cardId, active: next })).ok).toBe(true);
    expect(await adds(HERE, 2)).toEqual([201, 429]);
  });

  it("give way for a minute to a limit of the collection, and not to one that is off", async () => {
    const collection = (createRateLimit: false | { max: number; windowSec: number }) => ({
      collections: { asks: { rules, createRateLimit } },
      visitorLimits: { perMinute: 2 },
    });
    const off = await open("visitors-create-off", collection(false));
    expect(await off.adds(HERE, 3)).toEqual([201, 201, 429]);
    const own = await open("visitors-create-own", collection({ max: 3, windowSec: 60 }));
    expect(await own.adds(HERE, 4)).toEqual([201, 201, 201, 429]);
    // The day counts these too.
    expect((await own.day()).writes).toBe(3);
  });

  it("hold for a minute for each visitor alone, whatever the others write", async () => {
    const { adds } = await open("visitors-alone", { visitorLimits: { perMinute: 1 } });
    for (let i = 1; i <= 15; i++) expect(await adds(`198.51.100.${i}`, 1), String(i)).toEqual([201]);
    expect(await adds("198.51.100.1", 1)).toEqual([429]);
  });
});

describe("the count of a day", () => {
  it("keeps no address, and the next day names a visitor in another way", async () => {
    const { add, day, cardId } = await open("visitors-address");
    await add(HERE);
    await add(HERE);
    const first = await day();
    const [name, ...others] = Object.keys(JSON.parse(first.people));
    expect([name, others]).toEqual([expect.stringMatching(/^ip-[\w-]{16}$/), []]);
    expect(JSON.stringify(first)).not.toContain(HERE);
    await sqlOf(cardId, (sql) => sql.exec("UPDATE site_receipts_signed_in SET day = '2020-01-01'").toArray());
    await add(HERE);
    const next = await day();
    expect(next.writes).toBe(1);
    expect(Object.keys(JSON.parse(next.people))).not.toEqual([name]);
  });

  it("stays one small row however many visitors come", async () => {
    const { add, day, cardId } = await open("visitors-many", { visitorLimits: { perDay: false } });
    await add(HERE);
    // As long as the ID of a login, which is the longest name.
    const many = Object.fromEntries(
      Array.from({ length: MAX_DAY_VISITORS }, (_, i) => [`visitor-${String(i).padStart(40, "0")}`, 100]),
    );
    await sqlOf(cardId, (sql) =>
      sql.exec("UPDATE site_receipts_signed_in SET people = ?", JSON.stringify(many)).toArray(),
    );
    expect((await add(THERE)).status).toBe(201);
    const { writes, people } = await day();
    expect([writes, Object.keys(JSON.parse(people)).length]).toEqual([2, MAX_DAY_VISITORS]);
    expect(people.length).toBeLessThan(300_000);
  });

  it("costs one written row for each write, and a refused one costs none", async () => {
    const { cardId, call } = await open("visitors-cost");
    // The day exists, so this is a write like most of them.
    await call(HERE, "kv/x", "PUT", 0);
    const cost = await runInDurableObject(object(cardId), (instance: SiteDO, state) => {
      const { data } = instance as unknown as { data: SiteData };
      const { sql } = state.storage;
      const exec = sql.exec.bind(sql);
      let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      vi.spyOn(sql, "exec").mockImplementation(((query: string, ...values: SqlStorageValue[]) => {
        const cursor = exec(query, ...values);
        cursors.push(cursor);
        return cursor;
      }) as typeof sql.exec);
      const rowsOf = (work: () => unknown) => {
        cursors = [];
        work();
        const sum = (which: "rowsRead" | "rowsWritten") =>
          cursors.reduce((rows, cursor) => rows + cursor[which], 0);
        return { read: sum("rowsRead"), written: sum("rowsWritten") };
      };
      const guard = {
        caller: { level: "use", principalId: null },
        allow: "use",
        read: "view",
      } as const;
      return {
        look: rowsOf(() => data.visitorDay(`ip:${HERE}`)),
        count: rowsOf(() => data.countVisitorWrite(`ip:${HERE}`)),
        key: rowsOf(() =>
          data.write({
            scope: "shared",
            key: "x",
            change: { kind: "put", value: 1 },
            ifMatch: null,
            by: null,
          }),
        ),
        row: rowsOf(() =>
          data.writeRow({
            collection: "asks",
            change: { kind: "create", id: null, data: { a: 1 } },
            ifMatch: null,
            guard,
            indexes: [],
          }),
        ),
      };
    });
    expect(cost.look).toEqual({ read: 1, written: 0 });
    expect(cost.count.written).toBe(1);
    expect(cost.count.read).toBeLessThanOrEqual(2);
    expect(cost.key.written).toBeGreaterThanOrEqual(cost.count.written);
    // The counter costs less than the write that it protects, and a full day less than a quarter of the free plan.
    expect(cost.row.written).toBeGreaterThan(cost.count.written);
    const day = (cost.row.written + cost.count.written) * (DEFAULT_VISITOR_LIMITS.perDay as number);
    expect(day).toBeLessThanOrEqual(25_000);
  });
});

describe("the day of a Site", () => {
  it("counts an upload that breaks off, because it writes rows", async () => {
    const { host, cardId } = await open("visitors-uploads", {
      uploads: { enabled: true, rules: { create: "use" } } as never,
      visitorLimits: { perMinute: false, perVisitorPerDay: 5 },
    });
    const base = { origin: `https://${host}`, "x-kitshn-requested": "1", "cf-connecting-ip": HERE };
    const prepared = await worker.fetch(
      new Request(`https://${host}/_kitshn/recovery/prepare`, {
        method: "POST",
        headers: { ...base, "content-type": "application/json" },
        body: JSON.stringify({ action: "upload", name: "" }),
      }),
      v3Env,
    );
    const { id } = (await prepared.json()) as { id: string };
    const cookie = prepared.headers.get("set-cookie")!.split(";")[0]!;
    const written = async (work: () => Promise<unknown>) => {
      let cursors: { rowsWritten: number }[] = [];
      await runInDurableObject(object(cardId), (_: SiteDO, state) => {
        const { sql } = state.storage;
        const exec = sql.exec.bind(sql);
        vi.spyOn(sql, "exec").mockImplementation(((q: string, ...v: SqlStorageValue[]) => {
          const cursor = exec(q, ...v);
          cursors.push(cursor);
          return cursor;
        }) as typeof sql.exec);
      });
      await work();
      return runInDurableObject(object(cardId), () => cursors.reduce((n, c) => n + c.rowsWritten, 0));
    };
    const seen: number[] = [];
    const rows = await written(async () => {
      for (let i = 0; i < 12; i++) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(3));
            c.close();
          },
        });
        const answer = await worker.fetch(
          new Request(`https://${host}/_kitshn/recovery/upload`, {
            method: "POST",
            headers: {
              ...base,
              cookie,
              "x-kitshn-request-id": id,
              "content-type": "text/plain",
              "content-length": "10",
            },
            body,
          }),
          v3Env,
        );
        seen.push(answer.status);
      }
    });
    // Two for each attempt, and one for its count.
    expect(rows).toBeLessThanOrEqual(5 * 3 + 1);
    expect(seen).toEqual([...Array.from({ length: 5 }, () => 400), ...Array.from({ length: 7 }, () => 429)]);
  });

  it("goes on with the row of the day from before", async () => {
    const { add, day, cardId } = await open("visitors-day", { visitorLimits: { perDay: 9 } });
    const today = new Date().toISOString().slice(0, 10);
    await add(HERE);
    await sqlOf(cardId, (sql) =>
      sql
        .exec(
          "UPDATE site_receipts_signed_in SET day=?, writes=8, secret=NULL, people=?",
          today,
          JSON.stringify({ [`visitor-${"a".repeat(40)}`]: 8 }),
        )
        .toArray(),
    );
    expect((await add(HERE)).status).toBe(201);
    expect((await add(THERE)).status).toBe(429);
    const now = await day();
    expect(now.writes).toBe(9);
    expect(Object.keys(JSON.parse(now.people))).toHaveLength(2);
  });
});
