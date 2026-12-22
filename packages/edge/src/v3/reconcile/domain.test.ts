import { expect, it } from "vitest";
import { cloudflareClient, type Api } from "./client.ts";
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, CfApiError, decodeError, reconcile } from "./engine.ts";
import { exposure, FakeCloudflare, MemoryStore, plan, T0, world, ZONE } from "./testkit.ts";

const domains = "/accounts/acct/workers/domains";
const records = `/zones/${ZONE}/dns_records`;
const routes = `/zones/${ZONE}/workers/routes`;
const reservedHosts = new Set(["kit.example.com", "pages.example.com", "files.example.com"]);

async function site({
  host = "site.example.com",
  service = "kitshn-folder-old",
  tunnel = false,
  served = true,
  external = false,
  owned = false,
  failure = "",
  status = 400,
  refusesRoute = false,
} = {}) {
  const desired = plan(world([], { publicSite: true }), [
    exposure(
      external
        ? { kind: "external", cname: "origin.example.com", offline: false }
        : tunnel
          ? undefined
          : { kind: "r2" },
      host,
    ),
  ]).objects;
  const store = new MemoryStore();
  await reconcile({
    desired: desired.filter((o) => o.kind !== "dns" && (served || o.kind !== "worker_route")),
    store,
    client: new FakeCloudflare(),
    now: T0,
  });
  const calls: string[] = [];
  const domain = { hostname: host, zone_id: ZONE, service };
  let attached = true;
  const api: Api = async <T>(method: string, path: string) => {
    calls.push(method + " " + path);
    if (refusesRoute && path === routes) throw new CfApiError(403, "10000: Authentication error");
    if (failure === (method === "POST" ? (attached ? "initial" : "replacement") : method))
      throw new CfApiError(status, method + " " + path + " failed (" + status + "): 1234: request failed");
    if (path === records && attached) throw new CfApiError(400, "81062: managed by Workers");
    if (method === "GET") return [{ ...domain, id: "old" }] as T;
    if (method === "DELETE") {
      attached = false;
      return undefined as T;
    }
    return { id: "new" } as T;
  };
  const input = {
    desired,
    store,
    client: cloudflareClient(api, "acct"),
    now: T0,
    reservedHosts,
    scriptOwners: (script: string) => (owned && script === service ? ["live"] : []),
    pauseMode: () => "off" as const,
  };
  return {
    input,
    calls,
    attach: () => {
      attached = true;
    },
    error: () => decodeError(store.get("dns", host)?.error ?? null),
  };
}

it.each([false, true])(
  "replaces only the custom domain once the route or tunnel serves the host (tunnel %s)",
  async (tunnel) => {
    const { input, calls, error } = await site({ tunnel });
    expect(await reconcile(input)).toMatchObject({ calls: 4, effects: 3, settled: true });
    expect(calls).toEqual([
      `POST ${records}`,
      `GET ${domains}?hostname=site.example.com`,
      `DELETE ${domains}/old`,
      `POST ${records}`,
    ]);
    expect(error()).toBeNull();
    expect(await reconcile(input)).toMatchObject({ calls: 0 });
  },
);

it.each(["other", "kitshn", "kitshn-app", "kitshn-other-install"])(
  "names the Worker %s and leaves it alone",
  async (service) => {
    const { input, calls, error } = await site({ service });
    await reconcile(input);
    expect(error()?.message).toContain(`Worker ${service} `);
    expect(calls).toHaveLength(2);
  },
);

it.each([...reservedHosts])("never detaches %s even with an old kitshn service name", async (host) => {
  const { input, calls } = await site({ host });
  expect((await reconcile(input)).settled).toBe(false);
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
});

it.each([{ owned: true }, { external: true }])(
  "names the holder without detaching it %o",
  async (options) => {
    const { input, calls, error } = await site(options);
    await reconcile(input);
    expect(error()?.message).toContain("Worker kitshn-folder-old holds site.example.com");
    expect(calls).toHaveLength(2);
  },
);

it.each(["pause", "lockdown"] as const)(
  "leaves the domain during %s and takes over on Resume",
  async (mode) => {
    const { input, calls } = await site();
    expect(await reconcile({ ...input, pauseMode: () => mode })).toMatchObject({ settled: false });
    expect(calls).not.toContain("DELETE " + domains + "/old");
    expect(await reconcile({ ...input, now: T0 + 1 })).toMatchObject({ settled: true });
    expect(calls).toContain("DELETE " + domains + "/old");
  },
);

/** One approval: the Worker `docs-old` may lose this address once. */
const approval = () => {
  let open = true;
  return {
    approved: (host: string, service: string) =>
      open && host === "site.example.com" && service === "docs-old",
    spend: () => {
      open = false;
    },
  };
};

it.each([false, true])(
  "takes an address from the Worker that an owner approved (tunnel %s)",
  async (tunnel) => {
    const { input, calls, error } = await site({ service: "docs-old", tunnel });
    await reconcile(input);
    expect(error()?.holder).toEqual({ worker: "docs-old", takeover: false, offer: true });
    expect(calls).toHaveLength(2);
    calls.length = 0;
    const now = T0 + BACKOFF_MAX_MS;
    const run = await reconcile({ ...input, now, takeovers: approval() });
    expect(run).toMatchObject({ calls: 4, settled: true });
    expect(calls).toEqual([
      `POST ${records}`,
      `GET ${domains}?hostname=site.example.com`,
      `DELETE ${domains}/old`,
      `POST ${records}`,
    ]);
    expect(error()).toBeNull();
  },
);

it.each([
  ["another Worker", { service: "docs-new" }, true],
  ["another address", { service: "docs-old", host: "docs.example.com" }, true],
  ["a Worker that a card runs", { service: "docs-old", owned: true }, false],
  ["an address that kitshn cannot serve", { service: "docs-old", served: false, refusesRoute: true }, false],
  ["an address outside kitshn", { service: "docs-old", external: true }, false],
])("an approval never touches %s", async (_, options, offer) => {
  const { input, calls, error } = await site(options);
  await reconcile({ ...input, takeovers: approval() });
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  expect(error()?.holder?.offer ?? false).toBe(offer);
});

it.each([...reservedHosts])("no approval detaches %s", async (host) => {
  const { input, calls, error } = await site({ host, service: "docs-old" });
  await reconcile({ ...input, takeovers: { approved: () => true, spend: () => {} } });
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
  expect(error()?.holder?.offer).toBeUndefined();
});

it("an approved takeover waits while kitshn is paused", async () => {
  const { input, calls } = await site({ service: "docs-old" });
  const approved = { ...input, takeovers: approval() };
  expect(await reconcile({ ...approved, pauseMode: () => "pause" })).toMatchObject({ nextRetryAt: null });
  expect(calls).not.toContain(`DELETE ${domains}/old`);
  expect(await reconcile({ ...approved, now: T0 + 1 })).toMatchObject({ settled: true });
});

it.each([
  ["Cloudflare refuses", "DELETE", 403],
  ["the answer gets lost", "DELETE", 0],
  ["the new record fails", "replacement", 503],
] as const)("one approval detaches an address once, also when %s", async (_, failure, status) => {
  const { input, calls, attach, error } = await site({ service: "docs-old", failure, status });
  const detached = () => calls.filter((call) => call.startsWith("DELETE")).length;
  const approved = { ...input, takeovers: approval() };
  await reconcile(approved);
  expect(detached()).toBe(1);
  // The Worker has the address, or somebody gave it back.
  attach();
  await reconcile({ ...approved, now: T0 + BACKOFF_MAX_MS });
  expect(detached()).toBe(1);
  expect(error()?.holder).toMatchObject({ worker: "docs-old", offer: true });
});

it.each([
  ["DELETE", 403, "stale"],
  ["GET", 500, "stale"],
  ["initial", 500, "stale"],
  // The Worker may have lost it already.
  ["DELETE", 500, "unknown"],
  ["replacement", 400, "down"],
] as const)("after a failed takeover (%s %i) the address is %s", async (failure, status, effect) => {
  const { input, error } = await site({ service: "docs-old", failure, status });
  const dns = input.desired.find((row) => row.kind === "dns")!;
  const holder = { worker: "docs-old", takeover: false, offer: true };
  input.store.put({
    kind: "dns",
    key: dns.key,
    desired: JSON.parse(JSON.stringify(dns.body)),
    applied: null,
    error: JSON.stringify({ message: "held", attempts: 1, refused: true, since: T0, holder }),
    retryAt: T0,
  });
  await reconcile({ ...input, takeovers: approval() });
  expect(error()?.holder).toEqual(effect === "stale" ? holder : undefined);
  expect(error()?.effect).toBe(effect);
});

it("makes the Worker route first, so the same run takes the address over or offers it", async () => {
  const { input, calls } = await site({ served: false });
  expect(await reconcile(input)).toMatchObject({ settled: true });
  expect(calls).toEqual([
    `POST ${routes}`,
    `POST ${records}`,
    `GET ${domains}?hostname=site.example.com`,
    `DELETE ${domains}/old`,
    `POST ${records}`,
  ]);
  const other = await site({ served: false, service: "docs-old" });
  await reconcile(other.input);
  expect(other.error()?.holder).toEqual({ worker: "docs-old", takeover: false, offer: true });
});

it("leaves the address alone while Cloudflare refuses the Worker route", async () => {
  const { input, calls } = await site({ served: false, refusesRoute: true });
  expect(await reconcile(input)).toMatchObject({ settled: false, nextRetryAt: T0 + BACKOFF_MAX_MS });
  expect(calls).not.toContain("DELETE " + domains + "/old");
});

it("reserves only the replacement call before detaching", async () => {
  const { input, calls } = await site();
  expect(await reconcile({ ...input, maxCalls: 3 })).toMatchObject({ settled: false, calls: 2 });
  expect(calls).toHaveLength(2);
  expect((await reconcile({ ...input, maxCalls: 4 })).settled).toBe(true);
});

it.each([
  ["initial", 403, 1, false],
  ["GET", 500, 2, false],
  ["DELETE", 403, 3, false],
  ["DELETE", 0, 3, true],
  ["DELETE", 500, 3, true],
  ["replacement", 400, 4, true],
] as const)(
  "after 79 attempts, %s with status %i uses the right delay",
  async (failure, status, count, soon) => {
    const { input, calls, error } = await site({ failure, status });
    const dns = input.desired.find((row) => row.kind === "dns")!;
    input.store.put({
      kind: "dns",
      key: dns.key,
      desired: JSON.parse(JSON.stringify(dns.body)),
      applied: null,
      error: JSON.stringify({ message: "81062: managed by Workers", attempts: 79, refused: true }),
      retryAt: T0,
    });
    expect(await reconcile(input)).toMatchObject({
      calls: count,
      settled: false,
      nextRetryAt: T0 + (soon ? BACKOFF_BASE_MS : BACKOFF_MAX_MS),
    });
    expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);
    expect(error()?.attempts).toBe(80);
    expect(error()?.message).toContain("1234: request failed");
    expect(error()?.message).toContain("site.example.com");
    if (count >= 3) expect(error()?.message).toContain("kitshn-folder-old");
    expect(error()?.message).not.toContain("/");
  },
);
