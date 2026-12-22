import { expect, it } from "vitest";
import { cloudflareClient, type Api } from "./client.ts";
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, CfApiError, decodeError, reconcile } from "./engine.ts";
import { exposure, FakeCloudflare, MemoryStore, plan, T0, world, ZONE } from "./testkit.ts";

const domains = "/accounts/acct/workers/domains";
const records = `/zones/${ZONE}/dns_records`;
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

it("waits for the Worker route with normal backoff", async () => {
  const { input, calls } = await site({ served: false });
  expect(await reconcile(input)).toMatchObject({ settled: false, nextRetryAt: T0 + BACKOFF_MAX_MS });
  expect(calls).not.toContain("DELETE " + domains + "/old");
  expect(await reconcile({ ...input, now: T0 + BACKOFF_MAX_MS })).toMatchObject({ settled: true });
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
