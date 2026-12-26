import { describe, expect, it } from "vitest";
import type { CardId } from "@kitshn/core/client";
import { LOGIN_PASSKEY_PATH } from "@kitshn/core/active-site";
import { ACCESS_KIND } from "../kernel/kinds.ts";
import {
  BACKOFF_BASE_MS,
  reconcile,
  revokeSessionsForExpiredWires,
  type KitshnAppListing,
} from "./engine.ts";
import { ACCESS_NAME_PREFIX, type CloudflaredRule, type Exposure, type PlacedTunnel } from "./plan.ts";
import { FakeCloudflare, HOUR, MemoryStore, T0, ZONE, exposure, plan, wire, world } from "./testkit.ts";

const tunnel = (offline: boolean) =>
  exposure({ kind: "tunnel", tunnelId: "tun-1", service: "http://localhost:8080", offline });

/** One store and one fake Cloudflare across the runs of a test. */
function setup(store = new MemoryStore()) {
  const cf = new FakeCloudflare();
  const run = (
    graph = world([wire("a", { room: "work" }, "alice")]),
    exposures: Exposure[] = [tunnel(false)],
    now = T0,
  ) => reconcile({ desired: plan(graph, exposures, now).objects, store, client: cf, now });
  return { store, cf, run };
}

const applied = (store: MemoryStore, kind: string, key: string) =>
  store.get(kind, key)?.applied as { id: string; aud: string; revoke?: boolean } | undefined;

describe("reconcile: the admin paths that everyone reaches", () => {
  it("makes the Bypass app of /public/op for a public op, and deletes it in a lockdown and when the Wire goes", async () => {
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    const run = (wires: Parameters<typeof world>[0], pauseMode: "off" | "lockdown" = "off") =>
      reconcile({
        desired: plan(world(wires), [], T0, pauseMode, { adminHost: "kit.example.com" }).objects,
        store,
        client: cf,
        now: T0,
      });
    const publicOp = [wire("e", { card: "site" }, "everyone", { level: "use" })];
    await run([]);
    expect(cf.take()).toEqual([]);
    await run(publicOp);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
    expect(store.get("access_app", ":public-op")?.desired).toMatchObject({
      domain: "kit.example.com/public/op",
    });
    await run(publicOp, "lockdown");
    expect(cf.take()).toEqual(["remove access_app", "remove access_policy"]);
    await run(publicOp);
    expect(cf.take()).toHaveLength(2);
    await run([]);
    expect(cf.take()).toEqual(["remove access_app", "remove access_policy"]);
  });
});

describe("reconcile: the passkey login of a private page", () => {
  const host = "site.example.com";
  const domain = host + LOGIN_PASSKEY_PATH;
  const key = `site:${domain}`;
  const page = () => {
    const graph = world([wire("a", { room: "work" }, "alice", { needsPasskey: true })], {
      site: { workload: { driver: "site", hostname: host } },
    });
    const { objects: desired } = plan(graph, [exposure({ kind: "r2" }, host)]);
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    return { store, cf, run: () => reconcile({ desired, store, client: cf, now: T0 }) };
  };

  it("leaves the page guarded and its version confirmed when Cloudflare refuses it", async () => {
    const { store, cf, run } = page();
    cf.fail((call) => call.op === "put" && call.kind === "access_app" && call.key === key, 403);
    const result = await run();
    expect(applied(store, "access_app", `site:${host}`)).toMatchObject({ id: expect.any(String) });
    expect(applied(store, "access_app", key)).toBeNull();
    expect(JSON.parse(store.get("access_app", key)!.error!)).toMatchObject({ effect: "stale" });
    expect(result.routesSettled([host])).toBe(true);
    expect(result).toMatchObject({ settled: false, nextRetryAt: expect.any(Number) });
  });

  it("never takes over an application on that path, and replaces only one of kitshn", async () => {
    for (const [name, ours] of [
      [`${ACCESS_NAME_PREFIX}${domain}`, true],
      ["Somebody else", false],
    ] as const) {
      const { store, cf, run } = page();
      const old = { id: "old", aud: "aud-old", name, domain };
      cf.accessApps = [old];
      const remove = cf.remove.bind(cf);
      cf.remove = async (kind, id) => {
        await remove(kind, id);
        cf.accessApps = cf.accessApps.filter((app) => app.id !== id);
      };
      await run();
      expect(cf.calls.filter((call) => call.op === "remove").map((call) => call.id)).toEqual(
        ours ? ["old"] : [],
      );
      const now = applied(store, "access_app", key);
      if (ours) expect(now?.aud).toMatch(/^aud-\d+$/);
      else expect(now).toBeNull();
    }
  });
});

describe("reconcile", () => {
  it("creates objects in dependency order, then makes no call and no write when nothing changed", async () => {
    const { store, cf, run } = setup();
    const first = await run();
    expect(cf.take()).toEqual(["put access_policy", "put access_app", "put tunnel_ingress", "put dns"]);
    expect(first).toMatchObject({ calls: 4, nextRetryAt: null, settled: true });

    const writes = store.writes;
    // A layout-only edit leaves the graph as it was, so the plan is the same, even at a later time.
    const second = await run(undefined, undefined, T0 + HOUR);
    expect(cf.take()).toEqual([]);
    expect(store.writes).toBe(writes);
    expect(second).toMatchObject({ calls: 0, settled: true });
  });

  it("opens every session host that the kitshn sessions app guards, not only its domain", async () => {
    const { store, cf } = setup();
    const hosts = ["kitshn-s-mac.example.com", "kitshn-s-pi.example.com"];
    const session = (hostname: string) =>
      exposure(
        { kind: "tunnel", tunnelId: "tun-1", service: "unix:/run/kitshn/session.sock", offline: false },
        hostname,
      );
    const sessions = { hostnames: hosts, people: ["alice@example.com"], tokenIds: [] };
    const desired = plan(world([]), hosts.map(session), T0, "off", { sessions }).objects;
    expect(await reconcile({ desired, store, client: cf, now: T0 })).toMatchObject({ settled: true });
    expect(cf.take()).toEqual([
      "put access_policy",
      "put access_app",
      "put tunnel_ingress",
      "put dns",
      "put dns",
    ]);
    for (const host of hosts) expect(applied(store, "dns", host)?.id, host).toEqual(expect.any(String));
  });

  it("updates an adopted v2 Access app in place and keeps its id and AUD", async () => {
    const legacy = {
      id: "app-v2",
      aud: "aud-v2",
      body: {
        name: "kitshn Site",
        domain: "site.example.com",
        policies: [{ id: "circle-policy", precedence: 1 }],
      },
    };
    const { store, cf, run } = setup(
      new MemoryStore([
        {
          kind: ACCESS_KIND,
          key: "app:site:site.example.com",
          desired: legacy,
          applied: legacy,
          error: null,
          retryAt: null,
        },
      ]),
    );
    await run();
    const appCalls = cf.calls.filter((call) => call.op !== "put" || call.kind === "access_app");
    expect(appCalls.map((call) => [call.op, "id" in call ? call.id : null])).toEqual([
      ["put", "app-v2"],
      // The circle policy left the app, so its sessions end (K-409).
      ["revoke", "app-v2"],
    ]);
    expect(cf.calls.some((call) => call.op === "remove")).toBe(false);
    expect(applied(store, "access_app", "site:site.example.com")).toMatchObject({
      id: "app-v2",
      aud: "aud-v2",
    });
    expect(store.get(ACCESS_KIND, "app:site:site.example.com")).toBeNull();
  });

  it("switches the offline route on and off with one call each and leaves ingress alone (K-1108)", async () => {
    const { cf, run } = setup();
    const graph = world([wire("a", { room: "work" }, "alice")]);
    await run(graph, [tunnel(false)]);
    cf.take();
    await run(graph, [tunnel(true)]);
    expect(cf.take()).toEqual(["put worker_route"]);
    await run(graph, [tunnel(false)]);
    expect(cf.take()).toEqual(["remove worker_route"]);
  });

  it("removes a hostname route first, then its app, then its policies (K-410)", async () => {
    const { store, cf, run } = setup();
    await run();
    cf.take();
    await run(undefined, []);
    expect(cf.take()).toEqual([
      "remove tunnel_ingress",
      "remove dns",
      "remove access_app",
      "remove access_policy",
    ]);
    expect(store.rows.size).toBe(0);
  });

  it("limits a failed DNS write to that host and keeps shared failures blocking", async () => {
    const { cf, run } = setup();
    cf.fail((call) => call.op === "put" && call.kind === "dns", 503);
    const failed = await run();
    expect(failed.settled).toBe(false);
    expect(failed.routesSettled(["other.example.com"])).toBe(true);
    expect(failed.routesSettled(["other.example.com", "site.example.com"])).toBe(false);
  });

  describe("an address that another Access application guards", () => {
    const KEY = "site:site.example.com";
    const theirs = { id: "theirs", aud: "aud-theirs", name: "Old portal", domain: "site.example.com" };
    const row = (store: MemoryStore) => store.get("access_app", KEY)!;
    const error = (store: MemoryStore) => JSON.parse(row(store).error ?? "null") as Record<string, unknown>;

    it("stays closed, blocks no other one, and leaves that application alone", async () => {
      const { store, cf, run } = setup();
      cf.accessApps = [theirs];
      const blocked = await run();
      expect(cf.take()).toEqual(["put access_policy", "put access_app", "put tunnel_ingress"]);
      expect(row(store).applied).toBeNull();
      expect(error(store)).toMatchObject({
        message: 'The Access application "Old portal" guards site.example.com, and kitshn did not make it.',
        effect: "down",
        guard: { name: "Old portal", address: "site.example.com", alone: true },
      });
      expect(blocked).toMatchObject({ settled: false, unguarded: [KEY], nextRetryAt: T0 + HOUR });
      expect(blocked.routesSettled(["other.example.com"])).toBe(true);
      expect(blocked.routesSettled(["other.example.com", "site.example.com"])).toBe(false);
      // The same while it waits for the next try.
      const waits = await run(undefined, undefined, T0 + HOUR / 2);
      expect(cf.take()).toEqual([]);
      expect(waits.routesSettled(["other.example.com"])).toBe(true);
      expect(waits.unguarded).toEqual([KEY]);
      // The application goes, and the next try finishes.
      cf.accessApps = [];
      const done = await run(undefined, undefined, T0 + HOUR);
      expect(cf.take()).toEqual(["put access_app", "put tunnel_ingress", "put dns"]);
      expect(done).toMatchObject({ settled: true, unguarded: [] });
    });

    it("gets its guard, its route and its record in this order, once that application is gone", async () => {
      const { cf, run } = setup();
      const edge = [exposure({ kind: "r2" })];
      cf.accessApps = [theirs];
      await run(undefined, edge);
      cf.take();
      cf.accessApps = [];
      expect((await run(undefined, edge, T0 + HOUR)).settled).toBe(true);
      expect(cf.take()).toEqual(["put access_app", "put worker_route", "put dns"]);
    });

    it("never takes over that application, whatever its name is by then", async () => {
      const { store, cf, run } = setup();
      cf.accessApps = [theirs];
      await run();
      cf.accessApps = [{ ...theirs, name: "kitshn site.example.com" }];
      cf.take();
      const next = await run(undefined, undefined, T0 + HOUR);
      expect(cf.take()).toEqual(["put access_app"]);
      expect(row(store).applied).toBeNull();
      expect(error(store)["guard"]).toBeUndefined();
      expect(next.routesSettled(["other.example.com"])).toBe(true);
    });

    it.each([
      ["another domain", { self_hosted_domains: ["site.example.com", "wiki.example.com"] }],
      ["a destination", { destinations: [{ type: "public", uri: "wiki.example.com" }] }],
      ["all Workers", { destinations: [{ type: "all_workers" }] }],
    ])("says that the application also guards %s", async (_, more) => {
      const { store, cf, run } = setup();
      cf.accessApps = [{ ...theirs, ...more } as never];
      await run();
      expect(error(store)["guard"]).toMatchObject({ name: "Old portal", alone: false });
    });

    it.each([0, 1])("names the application that has session host %i", async (at) => {
      const { store, cf } = setup();
      const hosts = ["kitshn-s-mac.example.com", "kitshn-s-pi.example.com"];
      cf.accessApps = [{ ...theirs, domain: hosts[at]! }];
      const sessions = { hostnames: hosts, people: ["alice@example.com"], tokenIds: [] };
      const exposures = hosts.map((host) => exposure(undefined, host));
      const { objects } = plan(world([]), exposures, T0, "off", { sessions });
      const result = await reconcile({ desired: objects, store, client: cf, now: T0 });
      const { guard } = JSON.parse(store.get("access_app", ":sessions")!.error!) as { guard: unknown };
      expect(guard).toEqual({ name: "Old portal", address: hosts[at], alone: true });
      expect(result.unguarded).toEqual([":sessions"]);
    });

    it("says that the page is open when its own application went and another one has the address", async () => {
      const { store, cf, run } = setup();
      const edge = [exposure({ kind: "r2" })];
      await run(undefined, edge);
      cf.accessApps = [theirs];
      cf.fail((call) => call.op === "put" && call.kind === "access_app" && call.id !== null, 404);
      const shorter = world([wire("a", { room: "work" }, "alice", { endsAt: T0 + HOUR })]);
      const result = await run(shorter, edge);
      expect(error(store)).toMatchObject({ effect: "exposed", guard: { name: "Old portal" } });
      expect(result.routesSettled(["other.example.com"])).toBe(false);
    });

    it("forgets a lost answer once somebody else has the address", async () => {
      const { cf, run } = setup();
      cf.fail((call) => call.op === "put" && call.kind === "access_app", 0);
      const lost = await run();
      cf.heal();
      cf.accessApps = [theirs];
      const blocked = await run(undefined, undefined, lost.nextRetryAt!);
      expect(blocked.routesSettled(["other.example.com"])).toBe(true);
    });

    it("keeps what takes access away shared", async () => {
      const { store, cf, run } = setup();
      const other = { ...tunnel(false), cardId: "app" as CardId, hostname: "app.example.com" };
      const both = world([wire("a", { room: "work" }, "alice"), wire("b", { room: "work" }, "bob")], {
        cards: [{ id: "app", capabilities: {} }],
      });
      await run(both, [other]);
      cf.accessApps = [theirs];
      cf.fail((call) => call.op === "revoke", 503);
      // Bob loses the other card, and his session there does not end.
      const alice = world([wire("a", { room: "work" }, "alice")], {
        cards: [{ id: "app", capabilities: {} }],
      });
      const result = await run(alice, [other, tunnel(false)], T0 + 1);
      expect(applied(store, "access_app", "app:app.example.com")?.revoke).toBe(true);
      expect(result.routesSettled(["third.example.com"])).toBe(false);
      expect(result.unguarded).toBeNull();
    });
  });

  it("records a transient failure with a backoff, waits for it, and succeeds on retry", async () => {
    const { store, cf, run } = setup();
    cf.fail((call) => call.op === "put" && call.kind === "access_app", 503);
    const failed = await run();
    expect(failed.routesSettled(["other.example.com"])).toBe(false);
    // The DNS record waits for the app, so the hostname never opens without Access.
    expect(cf.take()).toEqual(["put access_policy", "put access_app", "put tunnel_ingress"]);
    expect(failed).toMatchObject({ nextRetryAt: T0 + BACKOFF_BASE_MS, settled: false });
    const row = store.get("access_app", "site:site.example.com");
    expect(row?.retryAt).toBe(T0 + BACKOFF_BASE_MS);
    expect(row?.error).toContain("fake 503");

    expect((await run(undefined, undefined, T0 + BACKOFF_BASE_MS / 2)).calls).toBe(0);
    const again = await run(undefined, undefined, T0 + BACKOFF_BASE_MS);
    expect(cf.take()).toEqual(["put access_app"]);
    expect(again.nextRetryAt).toBe(T0 + 3 * BACKOFF_BASE_MS);

    cf.heal();
    const healed = await run(undefined, undefined, T0 + 3 * BACKOFF_BASE_MS);
    // The ingress gets its Access check once the app exists (K-603).
    expect(cf.take()).toEqual(["put access_app", "put tunnel_ingress", "put dns"]);
    expect(healed).toMatchObject({ nextRetryAt: null, settled: true });
    expect(store.get("access_app", "site:site.example.com")?.error).toBeNull();
  });

  describe("a write with no clear answer, before the plan goes back to what kitshn knows", () => {
    const alice = wire("a", { room: "work" }, "alice");
    const wider = world([alice, wire("b", { room: "work" }, "bob")]);
    /** A run that wants something else and fails for `match`, then each status of `later` for the plan from before. */
    const lost = async (
      change: (run: ReturnType<typeof setup>["run"]) => Promise<unknown>,
      match: string,
      status: number,
      later: readonly number[] = [],
    ) => {
      const { cf, run } = setup();
      await run();
      cf.fail((call) => call.op !== "revoke" && `${call.op} ${call.kind}` === match, status);
      await change(run);
      cf.heal();
      cf.take();
      let now = T0 + 1000;
      for (const status of later) {
        cf.fail((call) => call.op === "put", status);
        expect((await run(undefined, undefined, now)).settled).toBe(false);
        cf.heal();
        now += 60 * BACKOFF_BASE_MS;
      }
      cf.take();
      const again = await run(undefined, undefined, now);
      expect(again).toMatchObject({ settled: true, nextRetryAt: null });
      const calls = cf.take();
      expect((await run(undefined, undefined, now)).calls).toBe(0);
      return calls;
    };

    it("goes out again, because Cloudflare can hold the body in between", async () => {
      expect(await lost((run) => run(wider), "put access_policy", 503)).toEqual(["put access_policy"]);
      const other = { ...tunnel(false), target: { ...tunnel(false).target, service: "http://localhost:1" } };
      expect(await lost((run) => run(undefined, [other as Exposure]), "put tunnel_ingress", 0)).toEqual([
        "put tunnel_ingress",
      ]);
      expect(await lost((run) => run(undefined, []), "remove dns", 500)).toEqual([
        "put tunnel_ingress",
        "put dns",
      ]);
    });

    it("still goes out when the next try is refused, and not at all after a refusal alone", async () => {
      expect(await lost((run) => run(wider), "put access_policy", 503, [403, 429])).toEqual([
        "put access_policy",
      ]);
      expect(await lost((run) => run(wider), "put access_policy", 403)).toEqual([]);
    });
  });

  it("refuses to change or delete an Access object whose name lacks the kitshn prefix", async () => {
    const foreign = (id: string, domain: string) => ({
      id,
      aud: "aud-x",
      body: { name: "Corporate SSO", domain },
    });
    const { store, cf, run } = setup(
      new MemoryStore([
        {
          kind: "access_app",
          key: "site:site.example.com",
          desired: null,
          applied: foreign("app-x", "site.example.com"),
          error: null,
          retryAt: null,
        },
        {
          kind: "access_app",
          key: "old:old.example.com",
          desired: null,
          applied: foreign("app-y", "old.example.com"),
          error: null,
          retryAt: null,
        },
      ]),
    );
    await run();
    expect(cf.calls.filter((call) => call.op !== "put" || call.kind === "access_app")).toEqual([]);
    expect(store.get("access_app", "site:site.example.com")?.error).toContain("Refused");
    expect(store.get("access_app", "old:old.example.com")?.error).toContain("Refused");
    expect(applied(store, "access_app", "old:old.example.com")?.id).toBe("app-y");
  });

  it("stops at the call budget and asks for another run at once", async () => {
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    const desired = plan(world([wire("a", { room: "work" }, "alice")]), [tunnel(false)]).objects;
    const result = await reconcile({ desired, store, client: cf, now: T0, maxCalls: 2 });
    expect(result).toMatchObject({ calls: 2, nextRetryAt: T0, settled: false });
    expect((await reconcile({ desired, store, client: cf, now: T0 })).settled).toBe(true);
  });
});

describe("revokeSessionsForExpiredWires (K-409)", () => {
  const timed = wire("t", { card: "site" }, "bob", { endsAt: T0 + HOUR });
  const graph = world([wire("a", { room: "work" }, "alice"), timed]);

  it("removes the expired person from the policy, then ends the app's sessions", async () => {
    const { store, cf } = setup();
    const before = plan(graph, [tunnel(false)], T0).objects;
    await reconcile({ desired: before, store, client: cf, now: T0 });
    const appPut = cf.calls.find((call) => call.op === "put" && call.kind === "access_app");
    expect(appPut?.op === "put" ? appPut.body : null).toMatchObject({ session_duration: "1h" });
    cf.take();

    const now = T0 + HOUR;
    const desired = plan(graph, [tunnel(false)], now).objects;
    await revokeSessionsForExpiredWires({ graph, expired: [timed], desired, store, client: cf, now });
    const appId = applied(store, "access_app", "site:site.example.com")?.id;
    expect(
      cf.calls.map((call) => (call.op === "revoke" ? `revoke ${call.id}` : `${call.op} ${call.kind}`)),
    ).toEqual(["put access_policy", "put access_app", `revoke ${appId}`]);
    expect(applied(store, "access_app", "site:site.example.com")?.revoke).toBe(false);
  });

  it("throws while the revoke fails, so the alarm keeps the Wire and tries again", async () => {
    const { store, cf } = setup();
    await reconcile({ desired: plan(graph, [tunnel(false)], T0).objects, store, client: cf, now: T0 });
    const now = T0 + HOUR;
    const input = {
      graph,
      expired: [timed],
      desired: plan(graph, [tunnel(false)], now).objects,
      store,
      client: cf,
    };
    cf.fail((call) => call.op === "revoke", 0);
    await expect(revokeSessionsForExpiredWires({ ...input, now })).rejects.toThrow(/K-409/);
    cf.heal();
    cf.take();
    await revokeSessionsForExpiredWires({ ...input, now: now + BACKOFF_BASE_MS });
    expect(cf.take()).toEqual(["revoke"]);
  });

  it("revokes nothing for an expired ops-scoped or asks Wire", async () => {
    const { store, cf } = setup();
    const scoped = wire("s", { card: "site" }, "bob", { ops: ["compose.logs"], endsAt: T0 + HOUR });
    const scopedGraph = world([wire("a", { room: "work" }, "alice"), scoped]);
    await reconcile({ desired: plan(scopedGraph, [tunnel(false)], T0).objects, store, client: cf, now: T0 });
    cf.take();
    const now = T0 + HOUR;
    const desired = plan(scopedGraph, [tunnel(false)], now).objects;
    await revokeSessionsForExpiredWires({
      graph: scopedGraph,
      expired: [scoped],
      desired,
      store,
      client: cf,
      now,
    });
    expect(cf.take()).toEqual([]);
  });
});

describe("reconcile tunnel ingress (K-603, #348)", () => {
  const graph = world([wire("a", { room: "work" }, "alice")], {
    cards: [
      { id: "money", capabilities: { workload: { driver: "compose" } } },
      { id: "tick3d", public: true, capabilities: { workload: { driver: "compose" } } },
    ],
  });
  const at = (cardId: string, hostname: string): Exposure => ({
    cardId: cardId as CardId,
    hostname,
    zoneId: ZONE,
    target: { kind: "tunnel", tunnelId: "tun-1", service: `unix:/s/${cardId}.sock`, offline: false },
  });
  const exposures = [
    at("money", "money.example.com"),
    at("tick3d", "tick3d.example.com"),
    at("site", "dev.example.com"),
  ];
  const putIngress = (cf: FakeCloudflare) =>
    cf.calls.flatMap((call) => (call.op === "put" && call.kind === "tunnel_ingress" ? [call.body] : []));

  it("checks the AUD of each private app that Cloudflare holds, and never a public one", async () => {
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    const result = await reconcile({ desired: plan(graph, exposures).objects, store, client: cf, now: T0 });
    const aud = (key: string) => applied(store, "access_app", key)?.aud ?? "";
    const check = (key: string) => ({ access: { required: true, teamName: "team", audTag: [aud(key)] } });
    expect(aud("money:money.example.com")).not.toBe("");
    expect(putIngress(cf)).toEqual([
      {
        tunnelId: "tun-1",
        ingress: [
          {
            hostname: "dev.example.com",
            service: "unix:/s/site.sock",
            originRequest: check("site:dev.example.com"),
          },
          {
            hostname: "money.example.com",
            service: "unix:/s/money.sock",
            originRequest: check("money:money.example.com"),
          },
          { hostname: "tick3d.example.com", service: "unix:/s/tick3d.sock" },
        ],
      },
    ]);
    expect(result.settled).toBe(true);
    cf.calls.length = 0;
    expect(
      (await reconcile({ desired: plan(graph, exposures).objects, store, client: cf, now: T0 })).calls,
    ).toBe(0);
  });

  it("writes no check without a team name", async () => {
    const cf = new FakeCloudflare();
    const desired = plan(graph, exposures, T0, "off", { teamName: null }).objects;
    await reconcile({ desired, store: new MemoryStore(), client: cf, now: T0 });
    expect(putIngress(cf)[0]).toMatchObject({
      ingress: [
        { hostname: "dev.example.com" },
        { hostname: "money.example.com" },
        { hostname: "tick3d.example.com" },
      ],
    });
    expect(JSON.stringify(putIngress(cf))).not.toContain("audTag");
  });

  it("neither writes nor deletes a held tunnel, which an unheld plan would wipe", async () => {
    const before = {
      tunnelId: "tun-1",
      ingress: [{ hostname: "groceries.example.com", service: "unix:/g.sock" }],
    };
    const row = {
      kind: "tunnel_ingress",
      key: "tun-1",
      desired: null,
      applied: { id: "tun-1", aud: "", body: before },
      error: null,
      retryAt: null,
    };
    const held = plan(graph, [], T0, "off", {
      tunnels: new Map([
        ["tun-1", { placed: new Map([["groceries.example.com", "money" as CardId]]), applied: null }],
      ]),
    });
    expect(held.heldTunnels.map((each) => each.tunnelId)).toEqual(["tun-1"]);
    const store = new MemoryStore([row]);
    const cf = new FakeCloudflare();
    const result = await reconcile({
      desired: held.objects,
      store,
      client: cf,
      now: T0,
      heldTunnels: held.heldTunnels.map((each) => each.tunnelId),
    });
    // The kept hostname gets its Access application at once, so it fails closed.
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
    expect(store.get("tunnel_ingress", "tun-1")).toEqual(row);
    expect(result.settled).toBe(true);

    await reconcile({ desired: plan(graph, []).objects, store, client: cf, now: T0 });
    expect(cf.take()).toEqual(["remove tunnel_ingress", "remove access_app", "remove access_policy"]);
  });

  it("keeps the DNS record of a placed card whose kept rule serves it, and deletes it once nothing keeps it", async () => {
    const ingress = {
      tunnelId: "tun-1",
      ingress: [{ hostname: "groceries.example.com", service: "unix:/g.sock" }],
    };
    const dns = {
      kind: "dns",
      key: "groceries.example.com",
      desired: null,
      applied: { id: "dns-1", aud: "", body: { zoneId: ZONE, name: "groceries.example.com" } },
      error: null,
      retryAt: null,
    };
    const store = new MemoryStore([
      { ...dns, kind: "tunnel_ingress", key: "tun-1", applied: { id: "tun-1", aud: "", body: ingress } },
      dns,
    ]);
    const kept = plan(graph, [], T0, "off", {
      tunnels: new Map([
        [
          "tun-1",
          { placed: new Map([["groceries.example.com", "money" as CardId]]), applied: ingress.ingress },
        ],
      ]),
    });
    expect(kept.keptHostnames).toEqual(["groceries.example.com"]);
    const cf = new FakeCloudflare();
    const run = { store, client: cf, now: T0 };
    await reconcile({ ...run, desired: kept.objects, keptHostnames: kept.keptHostnames });
    // The kept host rule takes the check of the new app of its card.
    expect(cf.take()).toEqual(["put access_policy", "put access_app", "put tunnel_ingress"]);
    expect(store.get("dns", "groceries.example.com")).toEqual(dns);

    await reconcile({ ...run, desired: plan(graph, []).objects });
    expect(cf.take()).toEqual([
      "remove tunnel_ingress",
      "remove dns",
      "remove access_app",
      "remove access_policy",
    ]);
  });
});

/**
 * The live wipe after a daemon restart: the T3 app on `mac` had not reconnected to the plugin socket, so the daemon
 * reported no exposure. Card bodies name both hostnames.
 */
describe("reconcile placed plugin cards that no daemon reports (#348)", () => {
  const T3 = "t3-mac.example.com";
  const PROXY = "claude-proxy-mac.example.com";
  const withCards = world([wire("a", { room: "work" }, "alice")], {
    cards: [
      { id: "t3", capabilities: { "external:t3": { type: "t3-app" } } },
      { id: "proxy", capabilities: { "external:claude-proxy": { type: "claude-proxy-endpoint" } } },
    ],
  });
  const withoutCards = world([wire("a", { room: "work" }, "alice")]);
  const at = (cardId: string, hostname: string, port: number): Exposure => ({
    cardId: cardId as CardId,
    hostname,
    zoneId: ZONE,
    target: { kind: "tunnel", tunnelId: "tun-1", service: `http://localhost:${port}`, offline: false },
  });
  const reported = [at("t3", T3, 3773), at("proxy", PROXY, 8787)];
  /** K-1623: a T3 path application that kitshn did not make. */
  const accessApps = [{ name: "T3 MCP", domain: `${T3}/mcp`, aud: "aud-mcp" }];
  const placed = { [T3]: "t3" as CardId, [PROXY]: "proxy" as CardId };
  const appliedIngress = (store: MemoryStore) =>
    (store.get("tunnel_ingress", "tun-1")?.applied as { body: { ingress: CloudflaredRule[] } } | undefined)
      ?.body.ingress ?? null;
  const run = async (
    store: MemoryStore,
    cf: FakeCloudflare,
    graph: typeof withCards,
    exposures: Exposure[],
    hosts: Record<string, CardId> | null,
    kitshnApps: KitshnAppListing[] = [],
  ) => {
    const tunnels = new Map<string, PlacedTunnel>(
      hosts === null
        ? []
        : [["tun-1", { placed: new Map(Object.entries(hosts)), applied: appliedIngress(store) }]],
    );
    const result = plan(graph, exposures, T0, "off", { accessApps, tunnels });
    await reconcile({
      desired: result.objects,
      store,
      client: cf,
      now: T0,
      heldTunnels: result.heldTunnels.map((held) => held.tunnelId),
      keptHostnames: result.keptHostnames,
      kitshnApps,
    });
    return result;
  };
  /** What Cloudflare holds, by row; the stored plan of a row may change without a call. */
  const appliedRows = (store: MemoryStore) =>
    [...store.rows.values()].map((row) => [row.kind, row.key, row.applied]);
  /** The state of a machine whose daemon reported both hostnames. */
  async function live() {
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    await run(store, cf, withCards, reported, placed);
    expect(appliedIngress(store)?.map((rule) => [rule.hostname, rule.path ?? null])).toEqual([
      [PROXY, null],
      [T3, "^/mcp(/|$)"],
      [T3, null],
    ]);
    cf.calls.length = 0;
    return { store, cf };
  }

  it("keeps the tunnel rules, DNS records, Access applications and policies while the daemon reports nothing", async () => {
    const { store, cf } = await live();
    const before = [...store.rows.values()];
    const result = await run(store, cf, withCards, [], placed);
    expect(result.keptHostnames).toEqual([PROXY, T3].sort());
    expect(result.heldTunnels).toEqual([]);
    expect(cf.take()).toEqual([]);
    expect([...store.rows.values()]).toEqual(before);
    expect(
      appliedIngress(store)?.find((rule) => rule.path !== undefined)?.originRequest?.access?.audTag,
    ).toEqual(["aud-mcp"]);
    expect(applied(store, "access_app", `t3:${T3}`)).toBeDefined();
  });

  it("holds the tunnel when no card body names a hostname, and never writes a tunnel with no route", async () => {
    const { store, cf } = await live();
    const before = appliedRows(store);
    const result = await run(store, cf, withCards, [], {});
    expect(result.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
    // The held tunnel keeps its DNS records, and still routes the hostnames of the Access apps, so nothing changes.
    expect(cf.take()).toEqual([]);
    expect(appliedRows(store)).toEqual(before);
  });

  /** The ingress that `cf_objects` holds for the tunnel, which can be older than the tunnel. */
  const setApplied = (store: MemoryStore, ingress: CloudflaredRule[]) => {
    const row = store.get("tunnel_ingress", "tun-1")!;
    store.put({ ...row, applied: { id: "tun-1", aud: "", body: { tunnelId: "tun-1", ingress } } });
  };

  it("holds the tunnel when the known ingress is empty, and never writes a tunnel with no route", async () => {
    for (const hosts of [placed, {}]) {
      const { store, cf } = await live();
      setApplied(store, []);
      const before = appliedRows(store);
      const result = await run(store, cf, withCards, [], hosts);
      expect(result.heldTunnels.map((held) => held.tunnelId)).toEqual(["tun-1"]);
      expect(cf.take()).toEqual([]);
      expect(appliedRows(store)).toEqual(before);
    }
  });

  it("holds the tunnel when the known ingress lacks one of two unreported placed hostnames", async () => {
    const { store, cf } = await live();
    setApplied(
      store,
      appliedIngress(store)!.filter((rule) => rule.hostname === T3),
    );
    const before = [...store.rows.values()];
    const result = await run(store, cf, withCards, [], placed);
    expect(result.heldTunnels[0]?.reason).toContain(PROXY);
    expect(cf.take()).toEqual([]);
    expect([...store.rows.values()]).toEqual(before);
  });

  it("adopts a kitshn Access app that Cloudflare holds with no row, also under a legacy v2 kitshn name", async () => {
    const store = new MemoryStore();
    const cf = new FakeCloudflare();
    const listed = [{ id: "app-live", aud: "aud-live", name: `${ACCESS_NAME_PREFIX}legacy-t3`, domain: T3 }];
    await run(store, cf, withCards, reported, placed, listed);
    const puts = cf.calls.flatMap((call) => (call.op === "put" ? [call] : []));
    expect(puts.find((call) => call.key === `t3:${T3}`)?.id).toBe("app-live");
    expect(applied(store, "access_app", `t3:${T3}`)).toMatchObject({
      id: "app-live",
      aud: "aud-live",
      body: { name: `${ACCESS_NAME_PREFIX}${T3}` },
    });
    const ingress = puts.find((call) => call.kind === "tunnel_ingress")?.body as {
      ingress: CloudflaredRule[];
    };
    expect(
      ingress.ingress.find((rule) => rule.hostname === T3 && rule.path === undefined)?.originRequest,
    ).toEqual({
      access: { required: true, teamName: "team", audTag: ["aud-live"] },
    });
  });

  it("moves a kept host rule to the AUD of an app that a person made again, and keeps path rules", async () => {
    const { store, cf } = await live();
    store.remove("access_app", `t3:${T3}`);
    const listed = [{ id: "app-new", aud: "aud-new", name: `${ACCESS_NAME_PREFIX}${T3}`, domain: T3 }];
    await run(store, cf, withCards, [], placed, listed);
    expect(cf.take()).toEqual(["put access_app", "put tunnel_ingress"]);
    expect(
      appliedIngress(store)
        ?.filter((rule) => rule.hostname === T3)
        .map((rule) => [rule.path ?? null, rule.originRequest?.access?.audTag]),
    ).toEqual([
      ["^/mcp(/|$)", ["aud-mcp"]],
      [null, ["aud-new"]],
    ]);
  });

  it("updates stored AUD and tunnel audTag when a 404 recreates an Access app", async () => {
    const { store, cf } = await live();
    const row = store.get("access_app", `t3:${T3}`)!;
    const oldApplied = row.applied as { id: string; aud: string; body: Record<string, unknown> };
    // Simulate an Access app body change (card gains a second policy) whose Cloudflare id was deleted externally (404 on PUT → POST).
    cf.fail((call) => call.op === "put" && call.kind === "access_app" && call.id === oldApplied.id, 404);
    const updatedGraph = world(
      [
        wire("a", { room: "work" }, "alice"),
        wire("b", { card: "t3" }, "bob", { level: "view", needsPasskey: true }),
      ],
      {
        cards: [
          { id: "t3", capabilities: { "external:t3": { type: "t3-app" } } },
          { id: "proxy", capabilities: { "external:claude-proxy": { type: "claude-proxy-endpoint" } } },
        ],
      },
    );
    await run(store, cf, updatedGraph, reported, placed);
    const after = applied(store, "access_app", `t3:${T3}`) as { id: string; aud: string };
    expect(after.id).not.toBe(oldApplied.id);
    expect(after.aud).not.toBe(oldApplied.aud);
    expect(
      appliedIngress(store)?.find((rule) => rule.hostname === T3 && rule.path === undefined)?.originRequest
        ?.access?.audTag,
    ).toEqual([after.aud]);
  });

  it("takes over the application that somebody made in place of a lost one, because two on one domain fail", async () => {
    const { store, cf } = await live();
    const row = store.get("access_app", `t3:${T3}`)!;
    const { id } = row.applied as { id: string };
    store.put({ ...row, error: JSON.stringify({ message: "again", attempts: 0, unclear: true }) });
    cf.fail((call) => call.op === "put" && call.kind === "access_app" && call.id === id, 404);
    const listed = [{ id: "app-new", aud: "aud-new", name: `${ACCESS_NAME_PREFIX}${T3}`, domain: T3 }];
    await run(store, cf, withCards, reported, placed, listed);
    expect((applied(store, "access_app", `t3:${T3}`) as { id: string }).id).toBe("app-new");
  });

  it("self-heals a stale access_app AUD from kitshnApps and updates tunnel audTag", async () => {
    const { store, cf } = await live();
    const row = store.get("access_app", `t3:${T3}`)!;
    const current = row.applied as {
      id: string;
      aud: string;
      body: Record<string, string>;
      revoke: boolean;
    };
    store.put({ ...row, applied: { ...current, aud: "aud-stale" } });
    const listed = [{ id: current.id, aud: "aud-healed", name: `${ACCESS_NAME_PREFIX}${T3}`, domain: T3 }];
    await run(store, cf, withCards, reported, placed, listed);
    expect((applied(store, "access_app", `t3:${T3}`) as { aud: string }).aud).toBe("aud-healed");
    expect(
      appliedIngress(store)?.find((rule) => rule.hostname === T3 && rule.path === undefined)?.originRequest
        ?.access?.audTag,
    ).toEqual(["aud-healed"]);
  });

  it("removes the rules, records and Access of the cards once they leave the machine", async () => {
    const { store, cf } = await live();
    await run(store, cf, withoutCards, [], null);
    expect(cf.take().sort()).toEqual(
      [
        "remove tunnel_ingress",
        "remove dns",
        "remove dns",
        "remove access_app",
        "remove access_app",
        "remove access_policy",
        "remove access_policy",
      ].sort(),
    );
    expect(store.rows.size).toBe(0);
  });
});

it("requires a new plan before a checkpointed update can fall back to creation", async () => {
  const { store, cf } = setup();
  await expect(
    reconcile({ store, client: cf, desired: [], now: T0, maxCalls: 2, beforeCreate: () => {} }),
  ).rejects.toThrow("single-call budget");
  expect(cf.calls).toEqual([]);
  expect(store.writes).toBe(0);
});
