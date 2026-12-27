// Cloudflare refuses to change an Access object that no card has: kitshn waits, says so in Health, and Sites go on.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { filesPlugin } from "../src/v3/plugins/files.ts";
import { patchCapabilityConfig, putMember, putRoom, totalChanges } from "../src/v3/db/store.ts";
import { cfWaits, forgetAdminApp, leftoverWaits, reconcileCloudflare } from "../src/v3/kernel/cloudflare.ts";
import { putReturned, type Returned } from "../src/v3/kernel/closed.ts";
import { unconfirmedWaits } from "../src/v3/kernel/release-store.ts";
import { CALLS_PER_RUN, CfApiError } from "../src/v3/reconcile/engine.ts";
import { pruneForgotten } from "../src/v3/kernel/forgotten.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { sqlCards } from "../src/v3/plugins/sql.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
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
const RETURNED: Returned = {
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
};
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
    await inDb(site.object, (sql) => putReturned(sql, RETURNED));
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
  const past = expect.toSatisfy((at) => at !== null && Number(at) <= Date.now()) as unknown;
  /** Starts in one turn, so no alarm runs between them. */
  const starts = (...ids: string[]) =>
    runInDurableObject(stub(site.object), async (instance, state) => {
      const object = instance as unknown as {
        deployment(): object;
        repairAlarm(before: number): Promise<void>;
      };
      const { sql } = state.storage;
      // Not every write: a due alarm gets the time of now, so a later start can store that once more.
      const rows = () =>
        sql
          .exec("SELECT key, value FROM meta WHERE key IN ('alarm_settings','v3_cf_waits') ORDER BY key")
          .toArray();
      /** The settings in the first part, without the times behind them. */
      const kept = () =>
        JSON.stringify(
          rows().map(({ key, value }) => [
            key,
            key === "alarm_settings" ? String(value).split(":")[0] : value,
          ]),
        );
      const writes: boolean[] = [];
      for (const id of ids) {
        vi.spyOn(object, "deployment").mockReturnValue({
          version: "one",
          id,
          host: "kit.example.com",
          zone: null,
        });
        const before = kept();
        await object.repairAlarm(totalChanges(sql));
        writes.push(kept() !== before);
      }
      return { writes, alarm: await state.storage.getAlarm(), wait: cfWaits(sql).admin };
    });
  // The first start of a deployment looks at once, also when it stops before its run. Another start changes neither.
  expect(await starts("a", "a", "a")).toMatchObject({
    writes: [true, false, false],
    alarm: past,
    wait: { retryAt: past },
  });
  await reconcile(site, now + MINUTE, (cf) => cf.fail((call) => keyOf(call) === "kitshn admin people", 403));
  expect((await starts("a")).wait).toMatchObject({ attempts: 2, since: now, retryAt: now + MINUTE + HOUR });
  // The version is the same, only a secret changed.
  expect((await starts("b")).wait).toMatchObject({ attempts: 2, since: now, retryAt: past });
  expect((await reconcile(site, now + 2 * MINUTE)).problems).toEqual([]);
});

/** A copy came back, and `domains` stand in Cloudflare from before it. It refuses to change those that `refused` names. */
async function withOld(site: Site, domains: readonly string[], refused = (_domain: string) => true) {
  await inDb(site.object, (sql) => putReturned(sql, RETURNED));
  return (cf: FakeCloudflare) => {
    const policies = [{ id: "p", decision: "allow" }];
    const old = domains.map((domain) => ({
      id: "old " + domain,
      name: "kitshn old",
      domain,
      aud: "o",
      policies,
    }));
    if (!cf.accessApps.some(({ id }) => id === old[0]!.id))
      cf.accessApps = [...cf.accessApps, ...old] as never;
    cf.fail((call) => !!call.id?.startsWith("old ") && refused(call.id.slice(4)), 403);
  };
}
const waitsOf = (site: Site) =>
  runInDurableObject(stub(site.object), (_, { storage }) => {
    const graph = loadGraph(storage.sql);
    const waits = cfWaits(storage.sql);
    const { leftovers } = waits;
    const old = leftovers ? (leftovers.open ?? null) : [];
    const later = Date.now() + HOUR;
    return {
      live: unconfirmedWaits(storage.sql, graph, later, false, old).get(site.cardId as never)?.text,
      card: leftoverWaits(graph, waits).get(site.cardId)?.text,
    };
  });

it("many refused old applications hold no Site of another address, and each has its turn", async () => {
  const site = await routing();
  const now = Date.now();
  const domains = Array.from({ length: 6 }, (_, n) => `old${n}.example.com`);
  const before = await withOld(site, domains, (domain) => /^old[0-3]/.test(domain));
  const first = await reconcile(site, now, before);
  expect(first.state).toBe("confirmed");
  // It did not try all of them, so it goes on soon.
  expect(first.result.nextRetryAt).toBe(now + MINUTE);
  const second = await reconcile(site, now + MINUTE, before);
  expect(second.calls.filter((call) => call.startsWith("revoke"))).toEqual([
    "revoke old old4.example.com",
    "revoke old old5.example.com",
  ]);
  // The two that it closed leave room for two of the refused ones. Every run stays far below the calls of one alarm.
  for (const { calls } of [first, second]) expect(calls.length).toBeLessThanOrEqual(CALLS_PER_RUN / 2);
});

it("writes nothing about old applications when there is none", async () => {
  const site = await routing();
  const now = Date.now();
  await reconcile(site, now);
  const writes = await runInDurableObject(stub(site.object), (_, { storage }) =>
    storage.sql.exec("SELECT key, value FROM meta WHERE key IN ('v3_cf_waits','returned_copy')").toArray(),
  );
  expect(writes).toEqual([]);
  await inDb(site.object, (sql) =>
    putReturned(sql, { ...RETURNED, leftovers: { closed: ["a.example.com"], done: true } }),
  );
  const count = () => inDb(site.object, (sql) => totalChanges(sql));
  const from = await count();
  await reconcile(site, now + MINUTE);
  expect(await count()).toBe(from);
});

it("goes on a minute after the list of Cloudflare is back, however long it was away", async () => {
  const site = await routing();
  const before = await withOld(site, ["old.example.com"]);
  const now = Date.now();
  let down = true;
  const list = (cf: FakeCloudflare) => {
    before(cf);
    const plain = FakeCloudflare.prototype.listAccessApps.bind(cf);
    cf.listAccessApps = () => (down ? Promise.reject(new CfApiError(503, "down")) : plain());
  };
  for (const minute of [0, 1, 2, 3, 40]) {
    const run = await reconcile(site, now + minute * MINUTE, list);
    expect([run.state, run.result.nextRetryAt]).toEqual(["routing", now + (minute + 1) * MINUTE]);
  }
  down = false;
  expect((await reconcile(site, now + 41 * MINUTE, list)).state).toBe("confirmed");
});

it("tries at once when the map changes, and when somebody makes the admin application again", async () => {
  const site = await routing();
  const now = Date.now();
  const other = "elsewhere.example.com";
  const before = await withOld(site, [other]);
  await reconcile(site, now, (cf) => {
    before(cf);
    cf.fail((call) => keyOf(call) === "kitshn admin people", 403);
  });
  expect(await inDb(site.object, (sql) => Object.keys(cfWaits(sql)).sort())).toEqual(["admin", "leftovers"]);
  await inDb(site.object, (sql) => {
    patchCapabilityConfig(sql, site.cardId as never, "workload", (config) => ({
      ...config,
      hostnames: [HOST, other],
    }));
    forgetAdminApp(sql);
  });
  // The Card takes the old application over with its own policies.
  const again = await reconcile(site, now + MINUTE);
  expect(again.calls).toContain("put kitshn admin people");
  expect(again.result.heldCards.size).toBe(0);
  const last = await reconcile(site, now + 2 * MINUTE);
  expect([last.result.settled, await inDb(site.object, (sql) => cfWaits(sql))]).toEqual([true, {}]);
});

it("the Card says that an old application holds it, or that kitshn could not rule that out", async () => {
  const next = "It tries again by itself. An owner finds the reason in Health.";
  const holds = `An old Access application still stands at its address, and kitshn could not close it yet. ${next}`;
  const unsure = `An old Access application may still stand at its address. kitshn could not rule that out yet. ${next}`;
  const said = (text: string) => `Its new version is live. ${text}`;
  for (const [domain, live, card] of [
    [HOST + "/path", said(holds), holds],
    ["*.example.com", said(unsure), undefined],
    ["elsewhere.example.com", undefined, undefined],
    // Cloudflare does not give the list.
    [null, said(unsure), undefined],
  ] as const) {
    const site = await routing();
    const before = await withOld(site, [domain ?? "elsewhere.example.com"]);
    await reconcile(site, Date.now(), (cf) => {
      before(cf);
      if (domain === null) cf.listAccessApps = () => Promise.reject(new CfApiError(503, "down"));
    });
    expect(await waitsOf(site), String(domain)).toEqual({ live, card });
  }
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
