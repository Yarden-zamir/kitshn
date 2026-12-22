import { expect, it } from "vitest";
import { cloudflareClient, type Api } from "./client.ts";
import { BACKOFF_BASE_MS, CfApiError, decodeError, reconcile } from "./engine.ts";
import { exposure, FakeCloudflare, MemoryStore, plan, T0, world, ZONE } from "./testkit.ts";

const domains = "/accounts/acct/workers/domains";
const records = `/zones/${ZONE}/dns_records`;
const reservedHosts = new Set(["kit.example.com", "pages.example.com", "files.example.com"]);

async function site({
  host = "site.example.com",
  service = "kitshn-old",
  tunnel = false,
  served = true,
  fail = false,
  restoreFails = false,
} = {}) {
  const desired = plan(world([], { publicSite: true }), [
    exposure(tunnel ? undefined : { kind: "r2" }, host),
  ]).objects;
  const store = new MemoryStore();
  await reconcile({
    desired: desired.filter((o) => o.kind !== "dns" && (served || o.kind !== "worker_route")),
    store,
    client: new FakeCloudflare(),
    now: T0,
  });
  const calls: string[] = [];
  const domain = { hostname: host, zone_id: ZONE, service, environment: "production" };
  let attached = true;
  const api: Api = async <T>(method: string, path: string, body?: unknown) => {
    calls.push(method + " " + path);
    if (path === records && attached) throw new CfApiError(400, "81062: managed by Workers");
    if (path === records && fail) throw new CfApiError(400, "record rejected");
    if (method === "GET") return [{ ...domain, id: "old" }] as T;
    if (method === "DELETE") {
      attached = false;
      return undefined as T;
    }
    if (path === domains) {
      expect(body).toEqual(domain);
      if (restoreFails) throw new CfApiError(500, "restore failed");
      attached = true;
    }
    return { id: "new" } as T;
  };
  const input = { desired, store, client: cloudflareClient(api, "acct"), now: T0, reservedHosts };
  return {
    input,
    calls,
    attached: () => attached,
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

it.each(["other", "kitshn"])("names the Worker %s and leaves it alone", async (service) => {
  const { input, calls, error } = await site({ service });
  await reconcile(input);
  expect(error()?.message).toContain(`Worker ${service} `);
  expect(calls).toHaveLength(2);
});

it.each([...reservedHosts])("never detaches %s even with an old kitshn service name", async (host) => {
  const { input, calls } = await site({ host });
  expect((await reconcile(input)).settled).toBe(false);
  expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
});

it("waits for the Worker route and retries soon", async () => {
  const { input, calls } = await site({ served: false });
  expect(await reconcile(input)).toMatchObject({ settled: false, nextRetryAt: T0 + BACKOFF_BASE_MS });
  expect(calls).not.toContain(`DELETE ${domains}/old`);
  expect(await reconcile({ ...input, now: T0 + BACKOFF_BASE_MS })).toMatchObject({ settled: true });
});

it("leaves room to restore before detaching", async () => {
  const { input, calls } = await site();
  expect(await reconcile({ ...input, maxCalls: 4 })).toMatchObject({ settled: false, calls: 2 });
  expect(calls).toHaveLength(2);
  expect((await reconcile(input)).settled).toBe(true);
});

it.each([false, true])(
  "reports the record failure and restoration outcome (restore fails %s)",
  async (restoreFails) => {
    const { input, calls, error, attached } = await site({ fail: true, restoreFails });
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
      calls: 5,
      effects: 4,
      settled: false,
      nextRetryAt: T0 + BACKOFF_BASE_MS,
    });
    expect(calls.at(-1)).toBe(`PUT ${domains}`);
    expect(attached()).toBe(!restoreFails);
    expect(error()?.attempts).toBe(80);
    expect(error()?.message).toContain("record rejected");
    expect(error()?.message).toContain(restoreFails ? "restore failed" : "restored");
  },
);
