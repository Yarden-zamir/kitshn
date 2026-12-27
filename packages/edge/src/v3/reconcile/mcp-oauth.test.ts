import { describe, expect, it } from "vitest";
import { reconcile } from "./engine.ts";
import {
  mcpAccessReconciler,
  NO_ADMIN,
  partitionMcpStore,
  planMcpOAuth,
  retireMissingMcpRows,
} from "./mcp-oauth.ts";
import { FakeCloudflare, MemoryStore, T0, plan, wire, world } from "./testkit.ts";

const host = "kitshn.example.com";
const admin = (domain = host) => ({
  id: "admin",
  name: "kitshn admin",
  domain,
  policies: [{ id: "people" }],
});
const foreign = { id: "other", name: "external", domain: "other.example.com", policies: null };
const empty = { app: null, policy: null };
const inventory = (apps: unknown[], policies: unknown[] = []) => ({
  fresh: true,
  complete: true,
  listing: { apps, policies },
});
const input = {
  adminHost: host,
  adminId: "admin",
  ownerEnabled: true,
  pauseMode: "off" as const,
  applied: empty,
  inventory: inventory([admin()]),
};
const paths = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
  "/oauth/mcp",
];
const destinations = (domain: string) => paths.map((path) => ({ type: "public", uri: domain + path }));
const policy = { id: "policy", name: "kitshn mcp oauth bypass" };
const app = {
  id: "app",
  name: "kitshn mcp oauth",
  domain: host + paths[0],
  destinations: destinations(host),
  policies: [{ id: policy.id }],
};
const applied = { app: app.id, policy: policy.id };

describe("MCP OAuth Access simulation", () => {
  it("names what it does not know also when nothing is to be open", () => {
    for (const closed of [{ ownerEnabled: false }, { pauseMode: "lockdown" as const }]) {
      const at = (listing: typeof input.inventory | null) =>
        planMcpOAuth({ ...input, ...closed, inventory: listing });
      expect(at(inventory([foreign]))).toEqual({ status: "planned", objects: [] });
      expect(at(inventory([app]))).toMatchObject({ reason: "unconfirmed Access ownership" });
      expect(at(inventory([], [policy]))).toMatchObject({ reason: "unconfirmed Access ownership" });
      expect(at(null)).toMatchObject({ reason: "incomplete Access inventory" });
    }
    expect(planMcpOAuth({ ...input, pauseMode: "pause" })).toEqual(planMcpOAuth(input));
  });

  it.each([
    "",
    "*.example.com",
    "host",
    "workers.dev",
    "account.workers.dev",
    "preview-kit.kitshn.account.workers.dev",
    "preview-kit.account.workers.dev",
    "https://kitshn.example.com",
    "kitshn.example.com/oauth",
    "kitshn.example.com:443",
  ])("rejects %s", (domain) => {
    expect(planMcpOAuth({ ...input, adminHost: domain, inventory: inventory([admin(domain)]) }).status).toBe(
      "blocked",
    );
  });

  it("holds on absent, filtered, stale or unreadable inventory, including during cleanup", () => {
    for (const listing of [
      null,
      { ...input.inventory, fresh: false },
      { ...input.inventory, complete: false },
      inventory([admin(), { ...foreign, destinations: [{}] }]),
      inventory([admin(), { ...foreign, policies: undefined }]),
      inventory([admin()], [{}]),
    ]) {
      expect(planMcpOAuth({ ...input, inventory: listing }).status).toBe("blocked");
      expect(planMcpOAuth({ ...input, applied, ownerEnabled: false, inventory: listing }).status).toBe(
        "blocked",
      );
    }
  });

  it("checks every representation of overlapping hosts, wildcards, ancestors and children", () => {
    for (const uri of [
      host,
      host.toUpperCase() + "/oauth",
      "*.example.com/oauth/*",
      "*/.well-known",
      host + "/oauth/m*",
      host + "/oauth/token/child",
      host + "/.well-known/oauth-protected-resource/oauth/mcp",
      ...paths.map((path) => host + path),
    ]) {
      for (const fields of [{ domain: uri }, { self_hosted_domains: [uri] }, { destinations: [{ uri }] }]) {
        expect(
          planMcpOAuth({ ...input, inventory: inventory([admin(), { ...foreign, ...fields }]) }),
          uri,
        ).toEqual({ status: "blocked", reason: "Access destination conflict" });
      }
    }
  });

  it("requires the known admin and never adopts another installation by name or prefix", () => {
    for (const apps of [
      [],
      [{ ...admin(), id: "different" }],
      [admin(), { ...admin(), name: "kitshn other", id: "other" }],
      [admin(), app],
      [admin(), { ...app, domain: "elsewhere.example.com", destinations: [] }],
    ]) {
      expect(planMcpOAuth({ ...input, inventory: inventory(apps) }).status).toBe("blocked");
    }
    expect(planMcpOAuth({ ...input, inventory: inventory([admin()], [policy]) }).status).toBe("blocked");
  });

  it("never calls a login application of kitshn the one of somebody else", () => {
    for (const own of [
      { ...admin(), id: "made-again" },
      { ...admin(), self_hosted_domains: [host, "old.example.com"] },
      { ...admin(), domain: "*.example.com" },
    ])
      expect(planMcpOAuth({ ...input, inventory: inventory([own]) })).toEqual({
        status: "blocked",
        reason: NO_ADMIN,
      });
  });

  it("holds both rows on ownership drift or a policy shared with another application", () => {
    for (const listing of [
      inventory([admin(), { ...app, name: "renamed" }], [policy]),
      inventory([admin(), app], [{ ...policy, id: "replacement" }]),
      inventory([admin(), app, { ...app, id: "duplicate" }], [policy]),
      inventory([admin(), app, { ...foreign, policies: [policy] }], [policy]),
      inventory([admin(), { ...app, policies: [] }], [policy]),
      inventory([admin(), { ...app, domain: host }], [policy]),
      inventory([admin(), { ...app, destinations: app.destinations.slice(1, 4) }], [policy]),
    ]) {
      for (const ownerEnabled of [true, false]) {
        expect(planMcpOAuth({ ...input, ownerEnabled, applied, inventory: listing }).status).toBe("blocked");
      }
    }
  });

  it("holds after a lost reply and allows lockdown cleanup of confirmed rows despite a foreign conflict", () => {
    const listing = inventory([admin(), app, { ...foreign, domain: host }], [policy]);
    const current = { ...input, inventory: listing, applied };
    expect(planMcpOAuth(current).status).toBe("blocked");
    expect(planMcpOAuth({ ...current, applied: "unknown", ownerEnabled: false }).status).toBe("blocked");
    expect(planMcpOAuth({ ...current, pauseMode: "lockdown" })).toEqual({ status: "planned", objects: [] });
  });

  it.each([host, "kitshn.account.workers.dev"])(
    "reconciles only the six destinations on %s and resumes interrupted removal",
    async (domain) => {
      const client = new FakeCloudflare();
      const store = new MemoryStore();
      const base = plan(world([wire("e", { card: "site" }, "everyone", { level: "use" })]), [], T0, "off", {
        adminHost: domain,
      }).objects;
      const run = async (options: Parameters<typeof planMcpOAuth>[0], maxCalls = 40) => {
        const result = planMcpOAuth(options);
        if (result.status === "blocked") throw new Error(result.reason);
        return reconcile({ desired: [...base, ...result.objects], client, store, now: T0, maxCalls });
      };
      const disabled = { ...input, adminHost: domain, ownerEnabled: false };
      await run(disabled);
      expect(client.take()).toEqual(["put access_policy", "put access_app"]);
      await run(disabled);
      expect(client.take()).toEqual([]);
      expect([client.lists, client.policyLists]).toEqual([0, 0]);
      const original = [...store.rows.values()];
      const peers = [
        admin(domain),
        foreign,
        { ...foreign, id: "public", name: "kitshn public op", domain: domain + "/public/op" },
        { ...foreign, id: "t3", domain: "t3-machine-mcp.example.com/oauth/mcp" },
        { ...foreign, id: "private", domain: domain + "/oauth/authorize" },
      ];
      const enable = { ...input, adminHost: domain, inventory: inventory(peers) };
      expect((await run(enable)).settled).toBe(true);
      const id = (kind: string, key: string) => (store.get(kind, key)!.applied as { id: string }).id;
      const ids = { app: id("access_app", ":mcp-oauth"), policy: id("access_policy", ":mcp-oauth:bypass") };
      expect(client.calls).toEqual([
        {
          op: "put",
          kind: "access_policy",
          key: ":mcp-oauth:bypass",
          id: null,
          body: {
            name: policy.name,
            decision: "bypass",
            include: [{ everyone: {} }],
            require: [],
            exclude: [],
          },
        },
        {
          op: "put",
          kind: "access_app",
          key: ":mcp-oauth",
          id: null,
          body: {
            name: app.name,
            type: "self_hosted",
            domain: domain + paths[0],
            destinations: destinations(domain),
            session_duration: "720h",
            same_site_cookie_attribute: "lax",
            eager_redirect_cookie_setting: false,
            policies: [{ id: ids.policy, precedence: 1 }],
          },
        },
      ]);
      client.take();
      const policies = [{ ...policy, id: ids.policy }];
      const current = {
        ...enable,
        applied: ids,
        inventory: inventory(
          [
            ...peers,
            { ...app, id: ids.app, domain: domain + paths[0], destinations: destinations(domain), policies },
          ],
          policies,
        ),
      };
      expect((await run(current)).settled).toBe(true);
      expect(client.take()).toEqual([]);
      expect((await run({ ...current, ownerEnabled: false }, 1)).settled).toBe(false);
      expect(client.calls).toEqual([{ op: "remove", kind: "access_app", id: ids.app }]);
      client.take();
      expect(
        (
          await run({
            ...current,
            ownerEnabled: false,
            applied: { ...ids, app: null },
            inventory: inventory(peers, policies),
          })
        ).settled,
      ).toBe(true);
      expect(client.calls).toEqual([{ op: "remove", kind: "access_policy", id: ids.policy }]);
      expect([...store.rows.values()]).toEqual(original);
    },
  );
});

it("holds managed rows during ordinary cleanup and preserves unrelated rows on OAuth removal", async () => {
  const client = new FakeCloudflare();
  const store = new MemoryStore();
  const { ordinary, oauth } = partitionMcpStore(store);
  const result = planMcpOAuth(input);
  if (result.status === "blocked") throw new Error(result.reason);
  await reconcile({ desired: result.objects, client, store: oauth, now: T0 });
  const managed = [...store.rows.values()];
  expect(managed).toHaveLength(2);
  client.take();
  await reconcile({ desired: [], client, store: ordinary, now: T0 });
  expect(client.take()).toEqual([]);
  expect([...store.rows.values()]).toEqual(managed);
  const peer = { ...managed[0]!, key: ":public-op" };
  ordinary.put(peer);
  expect(oauth.get(peer.kind, peer.key)).toBeNull();
  expect(() => oauth.remove(peer.kind, peer.key)).toThrow("scope");
  expect(() => ordinary.put(managed[0]!)).toThrow("scope");
  await reconcile({ desired: [], client, store: oauth, now: T0 });
  expect([...store.rows.values()]).toEqual([peer]);
});

it("handles mixed Access accounts without skipping public destinations or policy links", () => {
  const peers = [
    { id: "warp", type: "warp" },
    { id: "bookmark", type: "bookmark", domain: "https://docs.example.org" },
    { id: "private", type: "infra", destinations: [{ type: "private", hostname: "internal" }] },
    { id: "saas", type: "saas" },
    { ...foreign, domain: "other.example.org:8443" },
  ];
  const listing = (extra: unknown[] = []) =>
    inventory(
      [
        admin(host.toUpperCase()),
        { ...app, domain: host.toUpperCase() + paths[0], destinations: destinations(host.toUpperCase()) },
        ...peers,
        ...extra,
      ],
      [policy],
    );
  for (const ownerEnabled of [true, false]) {
    const request = { ...input, ownerEnabled, applied };
    expect(planMcpOAuth({ ...request, inventory: listing() }).status).toBe("planned");
    expect(
      planMcpOAuth({ ...request, inventory: listing([{ type: "warp", id: "peer", policies: [policy] }]) })
        .status,
    ).toBe("blocked");
  }
  for (const uri of ["https://" + host + "/oauth", host + ":443/oauth/token"])
    expect(
      planMcpOAuth({
        ...input,
        applied,
        inventory: listing([{ id: "peer", type: "infra", destinations: [{ type: "public", uri }] }]),
      }).status,
    ).toBe("blocked");
});

it("accepts the recorded previous host only and never accepts mixed or unrecorded destinations", () => {
  const next = "kitshn.account.workers.dev";
  const move = {
    ...input,
    adminHost: next,
    applied: { ...applied, host },
    inventory: inventory([admin(next), app], [policy]),
  };
  expect(planMcpOAuth(move)).toEqual(
    planMcpOAuth({ ...input, adminHost: next, inventory: inventory([admin(next)]) }),
  );
  expect(planMcpOAuth({ ...move, pauseMode: "lockdown" })).toEqual({ status: "planned", objects: [] });
  expect(planMcpOAuth({ ...move, applied }).status).toBe("blocked");
  expect(
    planMcpOAuth({
      ...move,
      inventory: inventory([admin(next), { ...app, domain: next + paths[0] }], [policy]),
    }).status,
  ).toBe("blocked");
});
it("identifies only confirmed missing rows after an interrupted delete", () => {
  for (const ownerEnabled of [true, false]) {
    const request = { ...input, ownerEnabled, applied };
    expect(planMcpOAuth({ ...request, inventory: inventory([admin()], [policy]) })).toMatchObject({
      status: "planned",
      absent: { app: "app" },
    });
    expect(planMcpOAuth({ ...request, inventory: inventory([admin()]) })).toMatchObject({
      status: "planned",
      absent: applied,
    });
    expect(
      planMcpOAuth({ ...request, inventory: inventory([admin(), { ...app, id: "replacement" }], [policy]) })
        .status,
    ).toBe("blocked");
  }
});

it("recovers a missing workers.dev app without deleting it or touching a newer policy", async () => {
  const domain = "kitshn.account.workers.dev";
  const request = { ...input, adminHost: domain, inventory: inventory([admin(domain)]) };
  const raw = new MemoryStore();
  const { ordinary, oauth } = partitionMcpStore(raw);
  ordinary.get = () => null;
  ordinary.list = () => [];
  const client = new FakeCloudflare();
  const first = planMcpOAuth(request);
  if (first.status === "blocked") throw new Error(first.reason);
  await reconcile({ desired: first.objects, store: oauth, client, now: T0 });
  client.take();
  const id = (kind: string) => (oauth.list(kind)[0]!.applied as { id: string }).id;
  const ids = { app: id("access_app"), policy: id("access_policy") };
  const stale = planMcpOAuth({ ...request, applied: { ...ids, policy: "old" } });
  if (stale.status === "blocked") throw new Error(stale.reason);
  expect(retireMissingMcpRows(oauth, stale)).toBe(false);
  expect(id("access_app")).toBe(ids.app);
  const retry = planMcpOAuth({
    ...request,
    applied: ids,
    inventory: inventory([admin(domain)], [{ ...policy, id: ids.policy }]),
  });
  if (retry.status === "blocked") throw new Error(retry.reason);
  expect(retireMissingMcpRows(oauth, retry)).toBe(true);
  await reconcile({ desired: retry.objects, store: oauth, client, now: T0 });
  expect(client.calls).toEqual([expect.objectContaining({ op: "put", kind: "access_app", id: null })]);
  expect(id("access_policy")).toBe(ids.policy);
});

it("requires policy evidence for self-hosted apps even with private destinations", () => {
  for (const destinations of [[], [{ type: "private", hostname: "internal" }]]) {
    const listing = inventory(
      [
        admin(),
        app,
        { id: foreign.id, name: foreign.name, domain: foreign.domain, type: "self_hosted", destinations },
      ],
      [policy],
    );
    for (const ownerEnabled of [true, false])
      expect(planMcpOAuth({ ...input, ownerEnabled, applied, inventory: listing })).toEqual({
        status: "blocked",
        reason: "incomplete Access inventory",
      });
  }
});
it.each([null, "preview.kitshn.account.workers.dev"])(
  "allows only verified cleanup when the current host is %s",
  (adminHost) => {
    for (const mode of [{ ownerEnabled: false }, { pauseMode: "lockdown" as const }]) {
      const req = { ...input, ...mode, adminHost, inventory: inventory([app], [policy]) };
      expect(planMcpOAuth({ ...req, applied: { ...applied, host } })).toEqual({
        status: "planned",
        objects: [],
      });
      expect(planMcpOAuth({ ...req, applied }).status).toBe("blocked");
      expect(
        planMcpOAuth({
          ...req,
          applied: { app: null, policy: policy.id },
          inventory: inventory([], [policy]),
        }),
      ).toEqual({ status: "planned", objects: [] });
    }
    expect(
      planMcpOAuth({
        ...input,
        adminHost,
        applied: { ...applied, host },
        inventory: inventory([app], [policy]),
      }).status,
    ).toBe("blocked");
  },
);
it("holds malformed saved IDs before planning creation or removal", () => {
  for (const id of ["", "  "])
    for (const row of [
      { app: id, policy: null },
      { app: null, policy: id },
    ])
      for (const ownerEnabled of [true, false])
        expect(planMcpOAuth({ ...input, ownerEnabled, applied: row })).toEqual({
          status: "blocked",
          reason: "unknown applied state",
        });
});
it("finishes disable after a lost app delete reply by removing only the policy", async () => {
  const store = partitionMcpStore(new MemoryStore()).oauth;
  const client = new FakeCloudflare();
  const first = planMcpOAuth(input);
  if (first.status === "blocked") throw new Error(first.reason);
  await reconcile({ desired: first.objects, store, client, now: T0 });
  client.take();
  const id = (kind: string) => (store.list(kind)[0]!.applied as { id: string }).id;
  const ids = { app: id("access_app"), policy: id("access_policy") };
  const cleanup = planMcpOAuth({
    ...input,
    ownerEnabled: false,
    adminHost: null,
    applied: ids,
    inventory: inventory([], [{ ...policy, id: ids.policy }]),
  });
  if (cleanup.status === "blocked") throw new Error(cleanup.reason);
  expect(retireMissingMcpRows(store, cleanup)).toBe(true);
  await reconcile({ desired: cleanup.objects, store, client, now: T0 });
  expect(client.calls).toEqual([{ op: "remove", kind: "access_policy", id: ids.policy }]);
  expect(store.list("access_policy")).toEqual([]);
  expect(store.list("access_app")).toEqual([]);
});

function lifecycle() {
  const store = new MemoryStore();
  const client = new FakeCloudflare();
  const settings = { adminHost: host, adminId: "admin", ownerEnabled: true, pauseMode: "off" as const };
  let listing = inventory([admin()]);
  const reconcileMcpAccess = mcpAccessReconciler(store);
  const run = (budget = 40, onList = () => {}, now = T0) =>
    reconcileMcpAccess({
      client,
      now,
      budget,
      settings: () => settings,
      inventory: async (limit) => {
        if (limit < 2) return { inventory: null, calls: 0 };
        onList();
        return { inventory: listing, calls: 2 };
      },
    });
  return {
    run,
    store,
    client,
    settings,
    list: (apps: unknown[], policies: unknown[]) => {
      listing = inventory(apps, policies);
    },
  };
}
it("shares the call budget, converges and finishes cleanup after a lost deletion reply", async () => {
  const { run, settings, client, store, list } = lifecycle();
  settings.ownerEnabled = false;
  expect(await run()).toMatchObject({ calls: 2, settled: true });
  settings.ownerEnabled = true;
  expect(await run(3)).toMatchObject({ calls: 3, settled: false });
  expect(client.take()).toEqual(["put access_policy"]);
  const savedPolicy = { ...policy, id: "access_policy-1" };
  list([admin()], [savedPolicy]);
  expect(await run(3)).toMatchObject({ calls: 3, settled: true });
  expect(client.take()).toEqual(["put access_app"]);
  list([admin(), { ...app, id: "access_app-2", policies: [savedPolicy] }], [savedPolicy]);
  const writes = store.writes;
  expect(await run()).toMatchObject({ calls: 2, settled: true });
  expect(store.writes).toBe(writes);
  settings.ownerEnabled = false;
  client.fail((call) => call.op === "remove", 0);
  expect(await run()).toMatchObject({ calls: 3, settled: false });
  expect(client.take()).toEqual(["remove access_app"]);
  client.heal();
  list([], [savedPolicy]);
  expect(await run(40, undefined, T0 + 60000)).toMatchObject({ calls: 3, settled: true });
  expect(client.take()).toEqual(["remove access_policy"]);
  expect(store.rows.size).toBe(0);
});
it.each([0, 408, 499, 500])(
  "holds after an unanswered create (%i) until a full list lacks it",
  async (status) => {
    for (const kind of ["access_policy", "access_app"]) {
      const { run, settings, client, store, list } = lifecycle();
      if (kind === "access_app") {
        expect(await run()).toMatchObject({ calls: 3, settled: false });
        list([admin()], [{ ...policy, id: "access_policy-1" }]);
      }
      client.fail((call) => call.op === "put" && call.kind === kind, status);
      expect(await run()).toMatchObject({ settled: false });
      client.heal();
      client.take();
      const writes = store.writes;
      // It exists after all. Nobody can say that kitshn made this one, so it stays as it is.
      const made = { id: "arrived", name: kind === "access_app" ? "kitshn mcp oauth" : policy.name };
      const policies = kind === "access_app" ? [{ ...policy, id: "access_policy-1" }] : [];
      if (kind === "access_app")
        list([admin(), { ...admin(), ...made, domain: "other.example.com" }], policies);
      else list([admin()], [made]);
      for (const enabled of [true, false]) {
        settings.ownerEnabled = enabled;
        expect(await run()).toMatchObject({ status: "blocked", reason: "unconfirmed Access ownership" });
      }
      expect(client.take()).toEqual([]);
      expect(store.writes).toBe(writes);
      list([admin()], policies);
      expect(await run()).toMatchObject({ status: "reconciled", settled: false });
      expect(
        store.get(kind as "access_app", kind === "access_app" ? ":mcp-oauth" : ":mcp-oauth:bypass"),
      ).toBeNull();
      expect(client.take()).toEqual([]);
    }
  },
);
it("drops stale plans when settings or stored rows change during a listing", async () => {
  const { run, settings, store, client } = lifecycle();
  expect(
    await run(40, () => {
      settings.ownerEnabled = false;
    }),
  ).toMatchObject({ status: "blocked", calls: 2 });
  settings.ownerEnabled = true;
  expect(
    await run(40, () =>
      store.put({
        kind: "access_app",
        key: ":mcp-oauth",
        desired: null,
        applied: { id: "unknown" },
        error: null,
        retryAt: null,
      }),
    ),
  ).toMatchObject({ status: "blocked", calls: 2 });
  expect(await run()).toMatchObject({ status: "blocked", calls: 0 });
  expect(client.take()).toEqual([]);
});

it("respects retry time after a definitive refusal and retries with fresh ownership evidence", async () => {
  const { run, client } = lifecycle();
  client.fail((call) => call.op === "put", 403);
  expect(await run()).toMatchObject({ calls: 3, settled: false });
  client.heal();
  client.take();
  expect(await run()).toMatchObject({ calls: 0, settled: false });
  expect(client.take()).toEqual([]);
  expect(await run(40, undefined, T0 + 3600000)).toMatchObject({ calls: 3, settled: false });
  expect(client.take()).toEqual(["put access_policy"]);
});

it("holds without enough inventory budget and spends no effects on a listing-only run", async () => {
  const { run, client, store } = lifecycle();
  for (const limit of [-1, NaN, 0, 1])
    expect(await run(limit)).toMatchObject({ status: "blocked", calls: 0 });
  expect(store.writes).toBe(0);
  expect(await run(2)).toMatchObject({ calls: 2, settled: false, nextRetryAt: T0 + 60000 });
  expect(client.calls).toEqual([]);
});
it.each([-1, NaN, 3])("holds before effects on invalid inventory accounting %s", async (calls) => {
  const { store, client, settings } = lifecycle();
  const result = await mcpAccessReconciler(store)({
    client,
    settings: () => settings,
    now: T0,
    budget: 2,
    inventory: async () => ({ inventory: inventory([admin()]), calls }),
  });
  expect(result.status).toBe("blocked");
  expect(store.writes).toBe(0);
  expect(client.calls).toEqual([]);
});

it.each(["access_policy", "access_app"])(
  "leaves a durable hold if the Worker stops during %s creation",
  async (kind) => {
    const { store, client, run, settings, list } = lifecycle();
    if (kind === "access_app") {
      await run(3);
      list([admin()], [{ ...policy, id: "access_policy-1" }]);
    }
    client.put = async () => {
      throw new Error("simulated Worker shutdown");
    };
    await expect(run()).rejects.toThrow("simulated Worker shutdown");
    const restarted = new MemoryStore([...store.rows.values()]);
    const fresh = new FakeCloudflare();
    settings.ownerEnabled = false;
    const result = await mcpAccessReconciler(restarted)({
      client: fresh,
      now: T0 + 3600000,
      budget: 40,
      settings: () => settings,
      // A list that is not whole proves nothing.
      inventory: async () => ({ calls: 1, inventory: null }),
    });
    expect(result).toMatchObject({ status: "blocked", reason: "incomplete Access inventory" });
    expect(restarted.writes).toBe(0);
    expect(fresh.calls).toEqual([]);
  },
);

it("replans after disable during policy creation, without making an application", async () => {
  const { client, settings, list, run } = lifecycle();
  const put = client.put.bind(client);
  client.put = async (req, id) => {
    settings.ownerEnabled = false;
    return put(req, id);
  };
  expect(await run()).toMatchObject({ settled: false, calls: 3, nextRetryAt: T0 });
  expect(client.take()).toEqual(["put access_policy"]);
  list([], [{ ...policy, id: "access_policy-1" }]);
  expect(await run()).toMatchObject({ settled: true });
  expect(client.take()).toEqual(["remove access_policy"]);
});

it("defers overlapping calls and releases ownership after a thrown listing", async () => {
  const { run, client } = lifecycle();
  await expect(
    run(40, () => {
      throw new Error("listing interrupted");
    }),
  ).rejects.toThrow("listing interrupted");
  const first = run();
  expect(await run()).toMatchObject({ calls: 0, settled: false, nextRetryAt: T0 + 60000 });
  expect(await first).toMatchObject({ calls: 3, settled: false });
  expect(client.take()).toEqual(["put access_policy"]);
});

it("delays a late retry when inventory consumes the entire call budget", async () => {
  const { run, client } = lifecycle();
  client.fail((call) => call.op === "put", 403);
  expect(await run()).toMatchObject({ nextRetryAt: T0 + 3600000 });
  client.heal();
  client.take();
  const late = T0 + 3600001;
  expect(await run(2, undefined, late)).toMatchObject({
    calls: 2,
    settled: false,
    nextRetryAt: late + 60000,
  });
  expect(client.take()).toEqual([]);
  expect(await run(3, undefined, late + 60000)).toMatchObject({ calls: 3 });
  expect(client.take()).toEqual(["put access_policy"]);
});

it("backs off when preparing login methods spends the last available call", async () => {
  const { run, client, list } = lifecycle();
  await run();
  list([admin()], [{ ...policy, id: "access_policy-1" }]);
  client.take();
  Object.assign(client, {
    prepareLogin: async (_: unknown, read: (run: () => Promise<object>) => Promise<object>) =>
      read(async () => ({})),
  });
  expect(await run(3)).toMatchObject({ calls: 3, settled: false, nextRetryAt: T0 + 60000 });
  expect(client.take()).toEqual([]);
});

it("schedules immediate cleanup when disabled during application creation", async () => {
  const { run, client, settings, list } = lifecycle();
  await run();
  const saved = { ...policy, id: "access_policy-1" };
  list([admin()], [saved]);
  client.take();
  const put = client.put.bind(client);
  client.put = async (req, id) => {
    settings.ownerEnabled = false;
    return put(req, id);
  };
  expect(await run()).toMatchObject({ calls: 3, settled: false, nextRetryAt: T0 });
  expect(client.take()).toEqual(["put access_app"]);
  list([admin(), { ...app, id: "access_app-2", policies: [saved] }], [saved]);
  expect(await run()).toMatchObject({ settled: false, calls: 3 });
  expect(client.take()).toEqual(["remove access_app"]);
  list([admin()], [saved]);
  expect(await run()).toMatchObject({ settled: true, calls: 3 });
  expect(client.take()).toEqual(["remove access_policy"]);
});
