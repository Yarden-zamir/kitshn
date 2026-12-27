// Cloudflare refuses to change an Access object that no card has: kitshn waits, says so in Health, and Sites go on.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { filesPlugin } from "../src/v3/plugins/files.ts";
import { putMember, putRoom, totalChanges } from "../src/v3/db/store.ts";
import { cfWaits, reconcileCloudflare } from "../src/v3/kernel/cloudflare.ts";
import { putReturned } from "../src/v3/kernel/closed.ts";
import { pruneForgotten } from "../src/v3/kernel/forgotten.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { sqlCards } from "../src/v3/plugins/sql.ts";
import type { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { inDb, stub } from "./kernel.ts";
import { HOST, PAGE, ana, live, op, seed, type Site } from "./site.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
afterEach(() => vi.restoreAllMocks());

/** A Site with an address whose first version is there and not confirmed. */
async function routing() {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const site = await seed();
  await runInDurableObject(stub(site.object), async (instance) => {
    instance.offlineZones = false;
    await instance.stopReconciler();
  });
  await live(site, PAGE);
  return site;
}
const keyOf = (call: FakeCloudflare["calls"][number]) => ("key" in call ? call.key : undefined);
/** Runs the reconciler at `now`, with the applications and policies of the installer in Cloudflare. */
async function reconcile(site: Site, now: number, before: (cf: FakeCloudflare) => void = () => {}) {
  const run = await runInDurableObject(stub(site.object), async (instance, state) => {
    const { sql } = state.storage;
    const { cf, bucket } = instance;
    if (!cf.accessPolicies.length) {
      cf.accessPolicies = [{ id: "fresh", name: "kitshn fresh passkey", include: [] }] as never;
      cf.accessApps = [
        { id: "admin", name: "kitshn admin", domain: "kit.example.com", aud: "a", policies: [] },
      ] as never;
    }
    cf.heal();
    before(cf);
    const calls = cf.calls.length;
    const result = await reconcileCloudflare({
      sql,
      graph: loadGraph(sql),
      registry: createRegistry([filesPlugin({ bucket, cards: sqlCards(sql) })]),
      now,
      expired: [],
      config: {
        client: cf,
        zone: "example.com",
        zoneId: "zone-1",
        adminHost: "kit.example.com",
        edgeScript: "kitshn",
        tunnelOf: () => null,
        teamName: null,
        reservedHosts: new Set(["kit.example.com"]),
      },
    });
    return {
      result,
      calls: cf.calls.slice(calls).map((call) => `${call.op} ${keyOf(call) ?? call.id ?? ""}`),
      state: sql.exec("SELECT state FROM site_releases WHERE card_id=?", site.cardId).one()["state"],
    };
  });
  const { data } = (await op(site.object, ana, "diagnostics.read", {})) as unknown as {
    data: { cloudflare: { problems: Record<string, unknown>[] } };
  };
  const problems = data.cloudflare.problems.map(({ key, effect, error, retryAt, quietUntil }) => ({
    key,
    effect,
    error,
    retryAt,
    quietUntil,
  }));
  return { ...run, problems };
}

it("a refusal of what guards no Site waits an hour, and the Site is confirmed", async () => {
  const site = await routing();
  const now = Date.now();
  const refuse = (cf: FakeCloudflare) =>
    cf.fail((call) => ["kitshn admin people", "kitshn fresh passkey"].includes(keyOf(call) ?? ""), 403);
  const first = await reconcile(site, now, refuse);
  expect(first.state).toBe("confirmed");
  expect(first.calls).toEqual(
    expect.arrayContaining(["put kitshn admin people", "put kitshn fresh passkey"]),
  );
  const problem = { effect: "stale", error: "fake 403", retryAt: now + HOUR, quietUntil: null };
  expect(first.problems).toEqual([
    { key: "kitshn admin people", ...problem },
    { key: "kitshn fresh passkey", ...problem },
  ]);
  expect(first.result).toMatchObject({ settled: true, nextRetryAt: now + HOUR });
  // Nothing asks Cloudflare again before, and somebody new does not wait.
  const later = await reconcile(site, now + 30 * MINUTE, refuse);
  expect([later.calls, later.result.nextRetryAt]).toEqual([[], now + HOUR]);
  await inDb(site.object, (sql) =>
    putMember(sql, { id: "bo", kind: "leaf", verifier: "person", externalId: "bo@example.com", body: {} }),
  );
  const joined = await reconcile(site, now + 31 * MINUTE, refuse);
  expect(joined.calls).toEqual(["put kitshn admin people"]);
  // The hour is over, and Cloudflare takes both.
  const healed = await reconcile(site, now + 2 * HOUR);
  expect(healed.calls).toEqual(
    expect.arrayContaining(["put kitshn admin people", "put kitshn fresh passkey"]),
  );
  expect(healed.problems).toEqual([]);
});

it("a Site waits for an old application on its own address, and no other Site does", async () => {
  for (const [domain, state] of [
    [HOST + "/_kitshn/login/old", "routing"],
    ["elsewhere.example.com", "confirmed"],
    ["*.example.com", "routing"],
  ] as const) {
    const site = await routing();
    const now = Date.now();
    await inDb(site.object, (sql) =>
      putReturned(sql, {
        madeAt: 1,
        returnedAt: 1,
        seal: "s",
        filesGone: false,
        address: "kit.example.com",
        sameAccount: true,
        checked: true,
        before: null,
        ownKeys: false,
        combinedApprovals: "off",
        owners: [],
        named: [],
        leftovers: { closed: [], done: false },
        sitesChecked: true,
        resumedAt: 1,
        settled: false,
      }),
    );
    const old = {
      id: "old",
      name: "kitshn old",
      domain,
      aud: "o",
      policies: [{ id: "p", decision: "allow" }],
    };
    const refuse = (cf: FakeCloudflare) => {
      if (!cf.accessApps.some(({ id }) => id === "old")) cf.accessApps = [...cf.accessApps, old as never];
      cf.fail((call) => call.id === "old", 403);
    };
    const first = await reconcile(site, now, refuse);
    expect(first.state, domain).toBe(state);
    expect(first.result.heldCards.has(site.cardId as never), domain).toBe(domain.startsWith(HOST));
    expect(first.problems).toEqual([
      {
        key: "the applications from before the copy",
        effect: "exposed",
        error: "fake 403",
        retryAt: now + HOUR,
        quietUntil: null,
      },
    ]);
    const later = await reconcile(site, now + MINUTE, refuse);
    expect([later.calls, later.state]).toEqual([[], state]);
    const healed = await reconcile(site, now + 2 * HOUR);
    expect([healed.state, healed.problems], domain).toEqual(["confirmed", []]);
  }
});

it("asks Cloudflare again at once after a start with another token", async () => {
  const site = await routing();
  const now = Date.now();
  await reconcile(site, now, (cf) => cf.fail((call) => keyOf(call) === "kitshn admin people", 403));
  const start = (id: string) =>
    runInDurableObject(stub(site.object), async (instance, state) => {
      const object = instance as unknown as {
        deployment(): object;
        repairAlarm(before: number): Promise<void>;
      };
      vi.spyOn(object, "deployment").mockReturnValue({
        version: "one",
        id,
        host: "kit.example.com",
        zone: null,
      });
      const { sql } = state.storage;
      await object.repairAlarm(totalChanges(sql));
      return { alarm: await state.storage.getAlarm(), wait: cfWaits(sql).admin };
    });
  // The first start of a deployment looks at once, and the next one of the same waits on.
  expect(await start("a")).toMatchObject({
    alarm: expect.toSatisfy((at) => Number(at) <= Date.now()),
    wait: { retryAt: 0 },
  });
  await reconcile(site, now + MINUTE, (cf) => cf.fail((call) => keyOf(call) === "kitshn admin people", 403));
  await runInDurableObject(stub(site.object), (_, state) => state.storage.deleteAlarm());
  const same = await start("a");
  expect(same.wait).toMatchObject({ attempts: 2, since: now, retryAt: now + MINUTE + HOUR });
  // The version is the same, only a secret changed.
  expect((await start("b")).wait).toMatchObject({ attempts: 2, since: now, retryAt: 0 });
  expect((await reconcile(site, now + 2 * MINUTE)).problems).toEqual([]);
});

it("removes what names a card or a call that is gone, once nothing can bring it back", async () => {
  const site = await seed();
  await inDb(site.object, (sql) => {
    const DAY = 24 * HOUR;
    const now = Date.now();
    putRoom(sql, { id: "other", parentRoomId: null, name: "Other" });
    const drop = (id: string, card: string | null, days: number, draft: string | null) =>
      sql.exec(
        "INSERT INTO site_drops(caller,request_id,room,audience,binding,principal,draft,created,card_id) VALUES('ana',?,'team','a','b','p',?,?,?)",
        id,
        draft,
        now - days * DAY,
        card,
      );
    drop("given-up", null, 91, null);
    drop("never-answered", null, 91, "{}");
    drop("deleted", "gone", 91, null);
    drop("page", site.cardId, 400, null);
    drop("undo", "undo", 91, null);
    drop("young", "gone", 89, null);
    sql.exec("INSERT INTO site_heads VALUES('undo','r1')");
    for (const card of [site.cardId, "gone"]) {
      sql.exec("INSERT INTO secrets VALUES(?,'x')", "site-hook-token:" + card);
      sql.exec("INSERT INTO meta VALUES(?,'x')", "site-hook-client:" + card);
    }
    sql.exec("INSERT INTO secrets VALUES('sessions-relay-token-of-gone','x')");
    pruneForgotten(sql, now);
    const names = (query: string) =>
      sql
        .exec<{ n: string }>(query)
        .toArray()
        .map(({ n }) => n);
    expect(names("SELECT request_id AS n FROM site_drops ORDER BY n")).toEqual(["page", "undo", "young"]);
    expect(
      names("SELECT name AS n FROM secrets WHERE name GLOB '*gone' OR name GLOB 'site-hook*' ORDER BY n"),
    ).toEqual(["sessions-relay-token-of-gone", "site-hook-token:" + site.cardId]);
    expect(names("SELECT key AS n FROM meta WHERE key GLOB 'site-hook-client:*'")).toEqual([
      "site-hook-client:" + site.cardId,
    ]);
  });
});
