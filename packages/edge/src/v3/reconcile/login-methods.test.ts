import { expect, it } from "vitest";
import { cloudflareClient, type Api } from "./client.ts";
import { reconcile, CfApiError } from "./engine.ts";
import { MemoryStore } from "./testkit.ts";

const body = {
  name: "kitshn example",
  domain: "example.test",
  type: "self_hosted",
  session_duration: "24h",
  same_site_cookie_attribute: "lax",
} as const;
const desired = [{ kind: "access_app", key: "example", body: { ...body, policyKeys: [] } }] as const;
const page = (n: number, id: string, type: string) => ({
  result: [{ id, type }],
  result_info: { page: n, count: 1, per_page: 1, total_count: 2, total_pages: 2 },
});
const live = {
  ...body,
  id: "owned",
  aud: "aud",
  allowed_idps: ["pin", "google", "gh"],
  auto_redirect_to_identity: false,
  allow_authenticate_via_warp: true,
};

it("counts provider pages, pins only non-Google methods on creation and preserves a subsequent opt-in on replacement", async () => {
  const calls: string[] = [];
  const writes: unknown[] = [];
  const api: Api = async <T>(method: string, path: string, data?: unknown) => {
    calls.push(method);
    if (method !== "GET") writes.push(data);
    return (
      path.endsWith("page=1")
        ? page(1, "google", "google")
        : path.endsWith("page=2")
          ? page(2, "pin", "onetimepin")
          : live
    ) as T;
  };
  const store = new MemoryStore();
  const client = cloudflareClient(api, "acct");
  const input = { store, client, desired, now: 100 };
  expect(await reconcile({ ...input, maxCalls: 2 })).toMatchObject({ calls: 2, settled: false });
  expect(writes).toHaveLength(0);
  expect(await reconcile(input)).toMatchObject({ calls: 3, settled: true });
  expect(writes).toMatchObject([{ allowed_idps: ["pin"] }]);
  const changed = {
    ...input,
    desired: [{ ...desired[0], body: { ...desired[0].body, session_duration: "10m" } }],
  };
  expect(await reconcile(changed)).toMatchObject({ calls: 2, settled: true });
  expect(writes[1]).toMatchObject({
    allowed_idps: live.allowed_idps,
    auto_redirect_to_identity: false,
    allow_authenticate_via_warp: true,
    session_duration: "10m",
  });
  expect(await reconcile(changed)).toMatchObject({ calls: 0, settled: true });
  expect(calls).toEqual(["GET", "GET", "GET", "GET", "POST", "GET", "PUT"]);
});

it.each([{ ...live, name: "foreign" }, { ...live, id: "other" }, { ...live, allowed_idps: [""] }, null])(
  "stops on unreadable or foreign app %#",
  async (app) => {
    const calls: string[] = [];
    const api: Api = async <T>(method: string) => {
      calls.push(method);
      return app as T;
    };
    await expect(
      cloudflareClient(api, "acct").put(
        { kind: "access_app", key: "example", body: { ...body, policies: [] } },
        "owned",
      ),
    ).rejects.toThrow(CfApiError);
    expect(calls).toEqual(["GET"]);
  },
);

it.each([page(1, "pin", "onetimepin"), page(2, "pin", "google"), { result: [] }])(
  "rejects an incomplete or duplicate provider inventory %#",
  async (second) => {
    const calls: string[] = [];
    const api: Api = async <T>(method: string) => {
      calls.push(method);
      return (calls.length === 1 ? page(1, "pin", "onetimepin") : second) as T;
    };
    await expect(
      cloudflareClient(api, "acct").put(
        { kind: "access_app", key: "example", body: { ...body, policies: [] } },
        null,
      ),
    ).rejects.toThrow(CfApiError);
    expect(calls).toEqual(["GET", "GET"]);
  },
);

it("keeps inherited selections and discards stale admin fields during policy attachment", async () => {
  const writes: unknown[] = [];
  const api: Api = async <T>(method: string, _path: string, data?: unknown) => {
    if (method !== "GET") writes.push(data);
    return { id: "owned", name: "kitshn admin", allowed_idps: [] } as T;
  };
  const stale = { ...body, policies: [], allowed_idps: ["obsolete"], auto_redirect_to_identity: true };
  await cloudflareClient(api, "acct").put({ kind: "access_app", key: "admin", body: stale }, "owned");
  expect(writes).toEqual([{ ...body, policies: [], allowed_idps: [] }]);
});

it("names the Google providers on creation when the account has no other login method", async () => {
  const writes: unknown[] = [];
  const api: Api = async <T>(method: string, path: string, data?: unknown) => {
    if (method !== "GET") writes.push(data);
    return (
      path.includes("identity_providers")
        ? {
            result: [{ id: "google", type: "google" }],
            result_info: { page: 1, count: 1, per_page: 50, total_count: 1 },
          }
        : { id: "new", aud: "aud" }
    ) as T;
  };
  await cloudflareClient(api, "acct").put(
    { kind: "access_app", key: "example", body: { ...body, policies: [] } },
    null,
  );
  expect(writes).toMatchObject([{ allowed_idps: ["google"] }]);
});
