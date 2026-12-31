// The addresses for connected apps in Cloudflare Access: the real Worker, Durable Object, alarm and API client, against
// an account in memory.
import { Buffer } from "node:buffer";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlScope, type SqlScope } from "../src/v3/db/cost.ts";
import { putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { distrustCloudflare } from "../src/v3/kernel/return.ts";
import { LOOK_AGAIN_MS } from "../src/v3/oauth/addresses.ts";
import { forgetAppsState } from "../src/v3/oauth/http.ts";
import { MCP_ACCESS_PATHS } from "../src/v3/shared/mcp-paths.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { testClock } from "./clock.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { turnOn } from "./changed-over.ts";

const host = "home.example.com";
const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: host,
  KITSHN_ZONE: "example.com",
  KITSHN_ZONES: "",
  CLOUDFLARE_ZONE_ID: "zone",
  CLOUDFLARE_ACCOUNT_ID: "account",
  CLOUDFLARE_API_TOKEN: "sample",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
  KITSHN_STORES_KEY: Buffer.alloc(32, 7).toString("base64"),
  KITSHN_V3_RECONCILE: "1",
};
type Row = { id: string; name: string } & Record<string, any>;

/** The Access applications and policies of an account, as its API answers. */
function account() {
  const rows = {
    apps: [
      { id: "admin", name: "kitshn admin", type: "self_hosted", domain: host, aud: "a", policies: [] },
      { id: "wiki", name: "Wiki", type: "self_hosted", domain: "wiki.example.com", aud: "w", policies: [] },
    ] as Row[],
    policies: [{ id: "staff", name: "Staff", decision: "allow", include: [] }] as Row[],
  };
  /** Each write, such as `POST apps kitshn mcp oauth`. */
  const writes: string[] = [];
  /** `lists`: what a list answers, in place of it. */
  const at = {
    answer: null as null | ((write: string) => Response | Promise<Response> | null),
    lists: null as null | ((search: string) => Response | null),
  };
  /** Each call of the API. */
  const calls: string[] = [];
  let next = 0;
  const ok = (result: unknown, more = {}) => Response.json({ success: true, result, ...more });
  const page = (list: readonly unknown[], per_page: number) => {
    const { length: count } = list;
    return ok(list, { result_info: { page: 1, per_page, count, total_count: count, total_pages: 1 } });
  };
  const certs = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init as RequestInit);
    const url = new URL(request.url);
    if (url.hostname !== "api.cloudflare.com") return certs(input as RequestInfo, init as RequestInit);
    const [, kind, id] = /\/access\/(apps|policies)(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
    const { method } = request;
    calls.push(`${method} ${kind ?? url.pathname}${url.search}`);
    if (url.pathname.endsWith("/identity_providers")) return page([{ id: "pin", type: "onetimepin" }], 50);
    if (url.pathname.endsWith("/access/organizations")) return ok({ name: "team" });
    if (kind === undefined) return page([], 50);
    const list = rows[kind as "apps" | "policies"];
    const listed = method === "GET" && !id ? (at.lists?.(url.search) ?? null) : null;
    if (listed) return listed;
    if (method === "GET") return id ? ok(list.find((row) => row.id === id)) : page(list, 1000);
    const body: Partial<Row> = method === "DELETE" ? {} : await request.json<Row>();
    const write = `${method} ${kind} ${list.find((row) => row.id === id)?.name ?? body.name}`;
    const instead = (await at.answer?.(write)) ?? null;
    if (instead) return instead;
    writes.push(write);
    if (method === "DELETE") {
      list.splice(
        list.findIndex((row) => row.id === id),
        1,
      );
      return ok({ id });
    }
    const row = { ...body, id: id ?? `new-${++next}`, ...(kind === "apps" && { aud: `aud-${next}` }) } as Row;
    const found = list.findIndex((each) => each.id === id);
    if (found < 0) list.push(row);
    else list[found] = row;
    return ok(row);
  });
  const ours = (write: string) => write.includes("mcp oauth");
  return {
    rows,
    at,
    calls,
    /** What changed at the objects of the addresses for apps since the last look. */
    take: () => writes.splice(0).filter(ours),
    names: () => [...rows.apps, ...rows.policies].map(({ name }) => name).filter(ours),
  };
}

const wire = { targetKind: "room", ops: null, needsPasskey: false, asks: null, endsAt: null } as const;
async function fixture(state: DurableObjectState, more: Partial<V3Env> = {}) {
  stubAccessCerts();
  const cloudflare = account();
  // Noon in UTC. Else the nightly run at 03:00 can fall into a test and give the reconciler more tries.
  const day = 24 * 60 * 60_000;
  const clock = testClock((now) => now + ((day * 1.5 - (now % day)) % day));
  const { sql } = state.storage;
  turnOn(state.storage);
  let map = new ProductionKitshnV3(state, { ...settings, ...more });
  for (const id of ["owner", "dana"])
    putMember(sql, {
      kind: "leaf",
      id,
      verifier: "person",
      externalId: id + "@example.com",
      body: { name: id },
    });
  putWire(sql, { ...wire, id: "w", targetId: KITSHN_ROOM_ID, who: "owner", level: "control" });
  const KITSHN = { getByName: () => map } as unknown as V3Env["KITSHN"];
  let bindings = { ...settings, ...more, KITSHN };
  const op = async (name: string, input: unknown = {}, who = "owner") => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const times = { issuedAt, expiresAt: issuedAt + 300 };
    const answer = await worker.fetch(
      new Request(`https://${bindings.KITSHN_HOST}/op/passkey/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": await accessToken("step", { email: who + "@example.com" }, times),
        },
        body: JSON.stringify(input),
      }),
      bindings,
    );
    return answer.json<{ ok: boolean; data: any }>();
  };
  /**
   * Runs the alarm as often as it is due within the next two minutes, or until `seen`. What kitshn repairs by itself needs
   * `seen`: how far it is after two minutes depends on what else wakes it. `pause`: at least so long between two runs.
   */
  const settle = async (seen?: () => Promise<boolean>, pause = 0) => {
    for (let run = 0; run < 12; run++) {
      // The platform takes an alarm away before it runs.
      await state.storage.deleteAlarm();
      await map.alarm();
      if (await seen?.()) break;
      const at = await state.storage.getAlarm();
      if (at === null || at > Date.now() + 2 * 60_000) break;
      clock.passes(Math.max(pause, at - Date.now()));
    }
  };
  const set = async (enabled: boolean) => {
    expect(await op("oauth.set", { enabled })).toMatchObject({ ok: true });
    forgetAppsState();
    await settle();
  };
  const waits = async () => (await op("oauth.list")).data.waits as string | null;
  return {
    ...cloudflare,
    state,
    op,
    set,
    settle,
    waits,
    alarm: () => map.alarm(),
    /** The same data in a kitshn with other settings, as after an update. */
    restart: (changes: Partial<V3Env> = {}) => {
      bindings = { ...settings, ...more, ...changes, KITSHN };
      map = new ProductionKitshnV3(state, { ...settings, ...more, ...changes });
    },
    advance: clock.passes,
  };
}
const scenario = (
  name: string,
  run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  more?: Partial<V3Env>,
) =>
  it(name, () =>
    runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (object, state) => {
        Object.assign(object, { alarm: async () => {} });
        await run(await fixture(state, more));
      },
    ),
  );
const HOUR = 60 * 60_000;
const both = ["kitshn mcp oauth", "kitshn mcp oauth bypass"];

beforeEach(forgetAppsState);
afterEach(() => vi.restoreAllMocks());

scenario("opens exactly six addresses by itself, and looks at them once a day", async (f) => {
  await f.settle();
  expect(f.take()).toEqual(["POST policies kitshn mcp oauth bypass", "POST apps kitshn mcp oauth"]);
  const app = f.rows.apps.find(({ name }) => name === "kitshn mcp oauth")!;
  expect(app.destinations).toEqual(MCP_ACCESS_PATHS.map((path) => ({ type: "public", uri: host + path })));
  expect(await f.waits()).toBeNull();
  // The next runs of the alarm leave it as it is.
  await f.settle();
  expect(f.take()).toEqual([]);
});

/** What the addresses cost: the same time with them and without them. */
const costs = async (f: Awaited<ReturnType<typeof fixture>>, work: () => Promise<void>) => {
  const scope: SqlScope = { cursors: [] };
  const before = f.calls.length;
  await sqlScope.run(scope, work);
  const sum = (of: (cursor: (typeof scope.cursors)[number]) => number) =>
    scope.cursors.reduce((all, cursor) => all + of(cursor), 0);
  return {
    calls: f.calls.length - before,
    read: sum((cursor) => cursor.rowsRead),
    written: sum((cursor) => cursor.rowsWritten),
  };
};
it("costs little at the first start, and two calls on a quiet day", async () => {
  const measured = { on: {}, off: {} } as Record<"on" | "off", Record<"start" | "day", Cost>>;
  type Cost = Awaited<ReturnType<typeof costs>>;
  for (const way of ["on", "off"] as const)
    await runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (object, state) => {
        Object.assign(object, { alarm: async () => {} });
        const f = await fixture(state);
        if (way === "off") {
          await f.op("oauth.set", { enabled: false });
          // It has looked already, so it does nothing for the addresses.
          const looked = { want: "", done: true, retryAt: null, reason: null };
          putMeta(state.storage.sql, "v3_cf_apps", JSON.stringify(looked));
        }
        const start = await costs(f, f.settle);
        const day = await costs(f, async () => {
          for (let hour = 0; hour < 25; hour++) {
            f.advance(HOUR);
            await f.settle();
          }
        });
        measured[way] = { start, day };
        vi.restoreAllMocks();
      },
    );
  const more = (when: "start" | "day") => ({
    calls: measured.on[when].calls - measured.off[when].calls,
    read: measured.on[when].read - measured.off[when].read,
    written: measured.on[when].written - measured.off[when].written,
  });
  const [start, day] = [more("start"), more("day")];
  expect(start.calls).toBeLessThanOrEqual(7);
  expect(start.read).toBeLessThan(210);
  expect(start.written).toBeLessThan(40);
  expect(day.calls).toBe(2);
  expect(day.read).toBeLessThan(300);
  expect(day.written).toBeLessThan(10);
});

/** Only this check asks page by page. */
const isLook = (call: string) => call.startsWith("GET policies?page=");
scenario("lets every other change of Access go first, but not for ever", async (f) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const share = { ...wire, id: "w2", targetId: KITSHN_ROOM_ID, who: "dana", level: "control" } as const;
  putWire(f.state.storage.sql, { ...share, endsAt: Date.now() + HOUR });
  await f.set(false);
  f.take();
  // Without the list of Cloudflare, the reconciler cannot end the share, so each wake has work for it.
  const down = Response.json({ success: false, errors: [] }, { status: 503 });
  f.at.lists = (search) => (search.startsWith("?page=") ? null : down.clone());
  f.advance(HOUR + 1);
  await f.op("oauth.set", { enabled: true });
  const wake = async () => {
    const before = f.calls.length;
    await f.state.storage.deleteAlarm();
    await f.alarm();
    const calls = f.calls.slice(before);
    return { reconciler: calls.includes("GET policies?per_page=1000"), apps: calls.some(isLook) };
  };
  expect(await wake()).toEqual({ reconciler: true, apps: false });
  // It comes back at once for the addresses, and then never sooner than for any other retry.
  expect(await f.state.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
  // What just failed waits its minute, and the addresses still let it go first.
  expect(await wake()).toEqual({ reconciler: false, apps: false });
  expect(await f.state.storage.getAlarm()).toBeGreaterThan(Date.now() + 1000);
  f.advance(61_000);
  expect(await wake()).toEqual({ reconciler: false, apps: true });
  for (let minute = 0; minute < 5; minute++) {
    f.advance(61_000);
    await wake();
  }
  expect(f.names()).toEqual(both);
});

scenario("opens none after an update in a lockdown, if an owner turns it off before Resume", async (f) => {
  await f.op("pause.set", { paused: true, lockdown: true });
  await f.settle();
  await f.set(false);
  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: true });
  await f.settle();
  expect(f.take()).toEqual([]);
  expect(f.names()).toEqual([]);
});

/** The hosts whose six addresses are open. */
const openHosts = (f: Awaited<ReturnType<typeof fixture>>) => {
  const uris: { uri: string }[] = f.rows.apps.find(({ name }) => name === both[0])?.destinations ?? [];
  return [...new Set(uris.map(({ uri }) => uri.split("/")[0]))];
};
const movedTo = "new.example.com";
const newLogin = { id: "admin-new", name: "kitshn admin", type: "self_hosted", aud: "n", policies: [] };
/** Until 2026-12-27, kitshn kept the ID of its login application without the host. */
const withoutHost = (sql: SqlStorage) =>
  sql.exec("UPDATE meta SET value = json_remove(value, '$.host') WHERE key = 'v3_cf_admin'");
for (const before of ["open", "from before connected apps"] as const)
  scenario(`moves to a new host with the addresses ${before}`, async (f) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    if (before !== "open") await f.op("oauth.set", { enabled: false });
    await f.settle();
    expect(openHosts(f)).toEqual(before === "open" ? [host] : []);
    const { sql } = f.state.storage;
    if (before !== "open") sql.exec("DELETE FROM meta WHERE key IN ('oauth_apps', 'v3_cf_apps')");
    withoutHost(sql);
    // The installer makes the login application of the new host beside the old one (docs/operations/host-move.md).
    f.rows.apps.push({ ...newLogin, domain: movedTo });
    f.restart({ KITSHN_HOST: movedTo, KITSHN_OLD_HOST: host });
    const seen: (string | null)[] = [];
    for (let run = 0; run < 4; run++) {
      await f.state.storage.deleteAlarm();
      await f.alarm();
      seen.push(await f.waits());
      if (before !== "open") expect(openHosts(f)).not.toContain(host);
      f.advance(61_000);
    }
    await f.settle();
    expect(openHosts(f)).toEqual([movedTo]);
    expect(await f.waits()).toBeNull();
    // Later the old host goes.
    f.rows.apps.splice(0, 1);
    f.restart({ KITSHN_HOST: movedTo });
    await f.settle();
    f.advance(LOOK_AGAIN_MS);
    await f.settle();
    expect(openHosts(f)).toEqual([movedTo]);
    expect([...seen, await f.waits()].join()).not.toMatch(/remove|delete|Another/i);
  });

for (const [when, pause] of [
  ["", 0],
  [", also with a minute between its runs", 61_000],
] as const)
  scenario(`finds its own login application when somebody made it again${when}`, async (f) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await f.set(false);
    f.rows.apps[0] = { ...newLogin, domain: host };
    expect(await f.op("oauth.set", { enabled: true })).toMatchObject({ ok: true });
    // It says so only until its next run of the reconciler finds the application.
    const says = async () => /has not found its own login application/.test((await f.waits()) ?? "");
    await f.settle(says, pause);
    expect([await says(), f.names()]).toEqual([true, []]);
    for (let hour = 0; hour < 2; hour++) {
      f.advance(HOUR);
      await f.settle(undefined, pause);
    }
    expect([await f.waits(), f.names()]).toEqual([null, both]);
  });

for (const [name, answer] of [
  ["nothing", () => Promise.reject(new TypeError("connection lost"))],
  ["a 500", () => Response.json({ success: false, errors: [] }, { status: 500 })],
] as const)
  scenario(`tries less and less often when Cloudflare answers ${name}`, async (f) => {
    for (const method of ["error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    let tries = 0;
    f.at.answer = (write) => (write === "POST policies kitshn mcp oauth bypass" ? (tries++, answer()) : null);
    const { sql } = f.state.storage;
    const written = () => sql.exec<{ n: number }>("SELECT total_changes() n").one().n;
    const day = async () => {
      const [had, rows, end] = [tries, written(), Date.now() + 24 * HOUR];
      while (Date.now() < end) {
        await f.state.storage.deleteAlarm();
        await f.alarm();
        f.advance(Math.max(0, (await f.state.storage.getAlarm())! - Date.now()));
      }
      return { tries: tries - had, rows: written() - rows };
    };
    expect((await day()).tries).toBeLessThan(13);
    await day();
    const third = await day();
    expect(third.tries).toBeLessThanOrEqual(2);
    expect(third.rows).toBeLessThan(400);
  });

for (const how of ["off", "a lockdown", "a return while it is off"] as const)
  scenario(`names an application that it does not know after ${how}`, async (f) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { sql } = f.state.storage;
    if (how === "a return while it is off") await f.set(false);
    await f.settle();
    // Cloudflare has the two, and this kitshn has no row of them: a copy from before them came back.
    if (f.names().length === 0) {
      f.rows.policies.push({ id: "lost-policy", name: both[1]! });
      f.rows.apps.push({ id: "lost-app", name: both[0]!, domain: host + MCP_ACCESS_PATHS[0], policies: [] });
    }
    sql.exec("DELETE FROM cf_objects WHERE key LIKE ':mcp-oauth%'");
    sql.exec("DELETE FROM meta WHERE key = 'v3_cf_apps'");
    if (how === "off") await f.set(false);
    else if (how === "a lockdown") await f.op("pause.set", { paused: true, lockdown: true });
    else f.restart();
    await f.settle();
    expect(await f.waits()).toContain("this kitshn does not know it");
    // Once somebody deletes them, the sentence goes, and nothing looks again.
    f.rows.apps.splice(2);
    f.rows.policies.splice(
      0,
      f.rows.policies.length,
      ...f.rows.policies.filter(({ name }) => !both.includes(name)),
    );
    f.advance(LOOK_AGAIN_MS);
    await f.settle();
    expect(await f.waits()).toBeNull();
    const looks = f.calls.filter(isLook).length;
    f.advance(LOOK_AGAIN_MS);
    await f.settle();
    expect(f.calls.filter(isLook).length).toBe(looks);
  });

scenario("opens them in a Pause, and in a lockdown only after Resume", async (f) => {
  await f.op("pause.set", { paused: true, lockdown: true });
  await f.settle();
  expect(f.take()).toEqual([]);
  await f.op("pause.set", { paused: true, lockdown: false });
  await f.settle();
  expect(f.names()).toEqual(both);
});

/** Health says nothing, because nobody asked for these addresses. */
const quiet = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const { problems } = (await f.op("diagnostics.read")).data.cloudflare;
  expect(problems.filter(({ key }: { key: string }) => key.startsWith(":mcp-oauth"))).toEqual([]);
};
for (const [what, stop, says] of [
  [
    "a token without the right",
    (f) =>
      void (f.at.lists = () =>
        Response.json(
          { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
          { status: 403 },
        )),
    "could not read the Access applications",
  ],
  [
    "a full account",
    (f) =>
      void (f.at.answer = (write) =>
        write.includes("apps kitshn mcp")
          ? Response.json(
              { success: false, errors: [{ code: 12130, message: "too many applications" }] },
              { status: 400 },
            )
          : null),
    "too many applications",
  ],
  [
    "another application",
    (f) =>
      void f.rows.apps.push({
        id: "theirs",
        name: "API",
        type: "self_hosted",
        aud: "t",
        policies: [],
        domain: `${host}/oauth`,
      }),
    "Another Access application",
  ],
] as const satisfies readonly (readonly [string, (f: Awaited<ReturnType<typeof fixture>>) => void, string])[])
  scenario(`stays quiet with ${what}, and tries less and less often`, async (f) => {
    for (const method of ["error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    await f.set(false);
    stop(f);
    await f.set(true);
    expect(await f.waits()).toContain(says);
    expect((await f.op("oauth.list", {}, "dana")).data).toMatchObject({ address: null, waits: null });
    await quiet(f);
    const tries: number[] = [];
    for (let day = 0; day < 3; day++) {
      const before = f.calls.filter(isLook).length;
      for (let hour = 0; hour < 24; hour++) {
        f.advance(HOUR);
        await f.settle();
      }
      tries.push(f.calls.filter(isLook).length - before);
    }
    expect(tries[0]).toBeLessThan(12);
    expect(tries[2]).toBeLessThanOrEqual(1);
    await quiet(f);
  });

scenario(
  "opens nothing without the key that seals a token, and says so to an owner",
  async (f) => {
    await f.settle();
    expect(f.take()).toEqual([]);
    expect(await f.waits()).toContain("KITSHN_STORES_KEY");
    expect((await f.op("oauth.list", {}, "dana")).data).toMatchObject({ address: null, waits: null });
  },
  { KITSHN_STORES_KEY: "" },
);

scenario("a list that Cloudflare does not give closes nothing", async (f) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await f.settle();
  f.at.lists = () => new Response("", { status: 500 });
  f.advance(LOOK_AGAIN_MS);
  await f.settle();
  expect([f.names(), await f.waits()]).toEqual([both, null]);
});

scenario("knows its two objects again after a copy came back into an empty kitshn", async (f) => {
  await f.settle();
  f.take();
  distrustCloudflare(f.state.storage.sql, Date.now());
  f.state.storage.sql.exec("DELETE FROM meta WHERE key='v3_cf_apps'");
  await f.op("pause.set", { paused: true, lockdown: true });
  await f.settle();
  expect(f.names()).toEqual([]);
  await f.op("pause.set", { paused: false });
  await f.settle();
  expect([f.names(), await f.waits()]).toEqual([both, null]);
});

scenario("waits for its own login application, and never takes it for one of somebody else", async (f) => {
  // The first run of the alarm looks for that application.
  const admin = f.rows.apps.filter(({ name }) => name === "kitshn admin");
  f.rows.apps = f.rows.apps.filter((app) => !admin.includes(app));
  const wake = async () => {
    await f.state.storage.deleteAlarm();
    await f.alarm();
  };
  await wake();
  expect(f.take()).toEqual([]);
  expect(await f.waits()).toContain("kitshn is changing Cloudflare Access");
  // It is really missing.
  await wake();
  expect(f.take()).toEqual([]);
  expect(await f.waits()).toContain("has not found its own login application");
  // kitshn looks at Cloudflare again within the hour, and tries this again within the next one.
  f.rows.apps.push(...admin);
  for (let i = 0; i < 2; i++) {
    f.advance(HOUR);
    await f.settle();
  }
  expect(f.names()).toEqual(both);
});

scenario("opens the addresses of a new kitshn with the second run of the alarm", async (f) => {
  for (let runs = 0; runs < 2; runs++) {
    await f.state.storage.deleteAlarm();
    await f.alarm();
    // The next one comes at once.
    expect((await f.state.storage.getAlarm())! - Date.now()).toBeLessThan(2000);
    expect(await f.waits()).not.toContain("installer");
  }
  await f.settle();
  expect(f.names()).toEqual(both);
});

scenario("makes them again within a day when somebody deleted them in Cloudflare", async (f) => {
  await f.settle();
  f.rows.apps = f.rows.apps.filter(({ name }) => !both.includes(name));
  f.rows.policies = f.rows.policies.filter(({ name }) => !both.includes(name));
  expect(f.names()).toEqual([]);
  f.advance(LOOK_AGAIN_MS);
  await f.settle();
  expect(f.names()).toEqual(both);
  expect(await f.waits()).toBeNull();
});

scenario("turning it off, and a lockdown, take exactly those two away again", async (f) => {
  const before = structuredClone(f.rows);
  await f.settle();
  await f.op("pause.set", { paused: true, lockdown: true });
  await f.settle();
  expect(f.names()).toEqual([]);
  await f.op("pause.set", { paused: false });
  await f.settle();
  expect(f.names()).toEqual(both);
  // An ordinary Pause closes nothing: an app may still sign out.
  await f.op("pause.set", { paused: true });
  await f.settle();
  expect(f.names()).toEqual(both);
  await f.op("pause.set", { paused: false });
  await f.set(false);
  expect(f.names()).toEqual([]);
  expect(await f.waits()).toBeNull();
  const strangers = (rows: Row[]) => rows.filter(({ name }) => !name.startsWith("kitshn"));
  expect(strangers(f.rows.apps)).toEqual(strangers(before.apps));
  expect(strangers(f.rows.policies)).toEqual(strangers(before.policies));
});

scenario("leaves the application of somebody else alone, says so, and goes on once it is gone", async (f) => {
  const theirs = { type: "self_hosted", aud: "t", policies: [], id: "theirs" };
  for (const stranger of [
    { ...theirs, name: "API", domain: `${host}/oauth` },
    { ...theirs, name: "kitshn mcp oauth", domain: "other.example.com/oauth/mcp" },
  ]) {
    f.rows.apps.push(stranger);
    await f.set(true);
    expect(f.take()).toEqual([]);
    expect(await f.waits()).toMatch(/Another Access application|does not know it/);
    // Only whoever can turn it on reads about the account.
    expect((await f.op("oauth.list", {}, "dana")).data.waits).toBeNull();
    expect(f.rows.apps.at(-1)).toBe(stranger);
    f.rows.apps.pop();
    f.advance(HOUR);
    await f.settle();
    expect(f.names()).toEqual(both);
    expect(await f.waits()).toBeNull();
    await f.set(false);
    f.take();
  }
});

scenario("comes back after a refusal and after an answer that never came", async (f) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  f.at.answer = (write) =>
    write.startsWith("POST policies kitshn mcp")
      ? Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 403 })
      : null;
  await f.set(true);
  expect(f.names()).toEqual([]);
  expect(await f.waits()).not.toBeNull();
  f.at.answer = (write) => {
    if (write.startsWith("POST policies kitshn mcp")) throw new TypeError("connection lost");
    return null;
  };
  f.advance(HOUR);
  await f.settle();
  expect(f.names()).toEqual([]);
  f.at.answer = null;
  f.advance(HOUR);
  await f.settle();
  expect(f.names()).toEqual(both);
  expect(await f.waits()).toBeNull();
});

// ── Each write fails once in each way, on the way on and on the way off ─────
const steps = {
  on: ["POST policies kitshn mcp oauth bypass", "POST apps kitshn mcp oauth"],
  off: ["DELETE apps kitshn mcp oauth", "DELETE policies kitshn mcp oauth bypass"],
} as const;
for (const way of ["on", "off"] as const)
  for (const step of steps[way])
    for (const mode of ["refused", "broken", "lost before", "lost after"] as const)
      for (const then of ["same", "opposite"] as const)
        scenario(`settles or says why: turn ${way}, ${step} ${mode}, then the ${then}`, async (f) => {
          vi.spyOn(console, "error").mockImplementation(() => {});
          vi.spyOn(console, "warn").mockImplementation(() => {});
          await f.settle();
          if (way === "on") await f.set(false);
          const foreign = structuredClone(f.rows.apps.filter(({ name }) => name === "Wiki"));
          let failed = 0;
          f.at.answer = (write) => {
            if (write !== step || failed > 0) return null;
            failed += 1;
            if (mode === "refused")
              return Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 403 });
            if (mode === "broken") return Response.json({ success: false, errors: [] }, { status: 500 });
            if (mode === "lost after") {
              const kind = write.split(" ")[1] as "apps" | "policies";
              const name = write.split(" ").slice(2).join(" ");
              if (write.startsWith("DELETE")) f.rows[kind] = f.rows[kind].filter((row) => row.name !== name);
              else
                f.rows[kind].push(
                  (kind === "apps"
                    ? {
                        id: "ghost",
                        name,
                        type: "self_hosted",
                        domain: host + MCP_ACCESS_PATHS[0],
                        aud: "g",
                        destinations: MCP_ACCESS_PATHS.map((path) => ({ type: "public", uri: host + path })),
                        policies: [
                          { id: f.rows.policies.find((row) => row.name.endsWith("bypass"))?.id ?? "?" },
                        ],
                      }
                    : { id: "ghost", name, decision: "bypass", include: [{ everyone: {} }] }) as Row,
                );
            }
            throw new TypeError("connection lost");
          };
          await f.set(way === "on");
          expect(failed).toBe(1);
          const want = then === "same" ? way === "on" : way !== "on";
          if (then === "opposite") await f.set(want);
          for (let i = 0; i < 4; i++) {
            f.advance(HOUR);
            await f.settle();
          }
          const names = f.names();
          const waits = await f.waits();
          const good = JSON.stringify(names) === JSON.stringify(want ? both : []);
          // Cloudflare made it and never said so. Another kitshn could have made it, so only the owner can delete it.
          if (step.startsWith("POST") && mode === "lost after") {
            expect(waits).toContain("and this kitshn does not know it");
            f.rows.apps = f.rows.apps.filter(({ id }) => id !== "ghost");
            f.rows.policies = f.rows.policies.filter(({ id }) => id !== "ghost");
            for (let i = 0; i < 3; i++) {
              f.advance(HOUR);
              await f.settle();
            }
            expect([f.names(), await f.waits()]).toEqual([want ? both : [], null]);
            return;
          }
          // Not what the owner wants is allowed only with a reason that they can read.
          if (!good || waits !== null) expect.soft(`${names.join("+") || "none"} / ${waits}`).toBe("settled");
          expect(f.rows.apps.filter(({ name }) => name === "Wiki")).toEqual(foreign);
        });
