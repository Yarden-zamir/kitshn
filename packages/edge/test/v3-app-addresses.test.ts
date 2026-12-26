// The addresses for connected apps in Cloudflare Access: the real Worker, Durable Object, alarm and API client, against
// an account in memory.
import { Buffer } from "node:buffer";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { BLOCKED_RETRY_MS, LOOK_AGAIN_MS } from "../src/v3/oauth/addresses.ts";
import { forgetAppsState } from "../src/v3/oauth/http.ts";
import { MCP_ACCESS_PATHS } from "../src/v3/shared/mcp-paths.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";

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
  const at = { answer: null as null | ((write: string) => Response | null) };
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
    if (url.pathname.endsWith("/identity_providers")) return page([{ id: "pin", type: "onetimepin" }], 50);
    if (kind === undefined) return page([], 50);
    const list = rows[kind as "apps" | "policies"];
    if (method === "GET") return id ? ok(list.find((row) => row.id === id)) : page(list, 1000);
    const body: Partial<Row> = method === "DELETE" ? {} : await request.json<Row>();
    const write = `${method} ${kind} ${list.find((row) => row.id === id)?.name ?? body.name}`;
    const instead = at.answer?.(write) ?? null;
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
    /** What changed at the objects of the addresses for apps since the last look. */
    take: () => writes.splice(0).filter(ours),
    names: () => [...rows.apps, ...rows.policies].map(({ name }) => name).filter(ours),
  };
}

async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  const cloudflare = account();
  let offset = 0;
  const clock = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + offset);
  const { sql } = state.storage;
  const map = new ProductionKitshnV3(state, settings);
  for (const id of ["owner", "dana"])
    putMember(sql, {
      kind: "leaf",
      id,
      verifier: "person",
      externalId: id + "@example.com",
      body: { name: id },
    });
  const wire = { targetKind: "room", ops: null, needsPasskey: false, asks: null, endsAt: null } as const;
  putWire(sql, { ...wire, id: "w", targetId: KITSHN_ROOM_ID, who: "owner", level: "control" });
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  const op = async (name: string, input: unknown = {}, who = "owner") => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const times = { issuedAt, expiresAt: issuedAt + 300 };
    const answer = await worker.fetch(
      new Request(`https://${host}/op/passkey/${name}`, {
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
  /** Runs the alarm as often as it is due within the next two minutes. */
  const settle = async () => {
    for (let run = 0; run < 12; run++) {
      // The platform takes an alarm away before it runs.
      await state.storage.deleteAlarm();
      await map.alarm();
      const at = await state.storage.getAlarm();
      if (at === null || at > Date.now() + 2 * 60_000) break;
      offset += Math.max(0, at - Date.now());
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
    advance: (ms: number) => void (offset += ms),
  };
}
const scenario = (name: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) =>
  it(name, () =>
    runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (object, state) => {
        Object.assign(object, { alarm: async () => {} });
        await run(await fixture(state));
      },
    ),
  );
const both = ["kitshn mcp oauth", "kitshn mcp oauth bypass"];

beforeEach(forgetAppsState);
afterEach(() => vi.restoreAllMocks());

scenario("touches nothing until an owner turns it on, and then opens exactly six addresses", async (f) => {
  await f.settle();
  expect(f.take()).toEqual([]);
  await f.set(true);
  expect(f.take()).toEqual(["POST policies kitshn mcp oauth bypass", "POST apps kitshn mcp oauth"]);
  const app = f.rows.apps.find(({ name }) => name === "kitshn mcp oauth")!;
  expect(app.destinations).toEqual(MCP_ACCESS_PATHS.map((path) => ({ type: "public", uri: host + path })));
  expect(await f.waits()).toBeNull();
  // The next runs of the alarm leave it as it is.
  await f.settle();
  expect(f.take()).toEqual([]);
});

scenario("waits for its own login application, and never takes it for one of somebody else", async (f) => {
  // A new kitshn: the switch comes before the first run of the alarm, which looks for that application.
  const admin = f.rows.apps.filter(({ name }) => name === "kitshn admin");
  f.rows.apps = f.rows.apps.filter((app) => !admin.includes(app));
  expect(await f.op("oauth.set", { enabled: true })).toMatchObject({ ok: true });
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
  // kitshn looks at Cloudflare again within the hour.
  f.rows.apps.push(...admin);
  f.advance(60 * 60_000);
  await f.settle();
  expect(f.names()).toEqual(both);
});

scenario("opens the addresses of a new kitshn with the second run of the alarm", async (f) => {
  expect(await f.op("oauth.set", { enabled: true })).toMatchObject({ ok: true });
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
  await f.set(true);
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
  await f.set(true);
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
    f.advance(BLOCKED_RETRY_MS);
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
  f.advance(BLOCKED_RETRY_MS * 6);
  await f.settle();
  expect(f.names()).toEqual([]);
  f.at.answer = null;
  f.advance(BLOCKED_RETRY_MS * 6);
  await f.settle();
  expect(f.names()).toEqual(both);
  expect(await f.waits()).toBeNull();
});

// ── Each write fails once in each way, on the way on and on the way off ─────
const steps = {
  on: ["POST policies kitshn mcp oauth bypass", "POST apps kitshn mcp oauth"],
  off: ["DELETE apps kitshn mcp oauth", "DELETE policies kitshn mcp oauth bypass"],
} as const;
const HOUR = 60 * 60_000;
for (const way of ["on", "off"] as const)
  for (const step of steps[way])
    for (const mode of ["refused", "broken", "lost before", "lost after"] as const)
      for (const then of ["same", "opposite"] as const)
        scenario(`settles or says why: turn ${way}, ${step} ${mode}, then the ${then}`, async (f) => {
          vi.spyOn(console, "error").mockImplementation(() => {});
          vi.spyOn(console, "warn").mockImplementation(() => {});
          await f.settle();
          if (way === "off") await f.set(true);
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
