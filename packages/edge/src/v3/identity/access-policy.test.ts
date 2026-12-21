import { expect, it, vi } from "vitest";
import { IdentityUnavailable } from "./session.ts";
import { AccessPolicy, policyInventory } from "./access-policy.ts";

const host = "home.example.com";
const app = {
  name: "kitshn passkey",
  domain: host + "/op/passkey",
  aud: "fresh",
  type: "self_hosted",
  path_cookie_attribute: true,
  session_duration: "10m",
  policies: [{ id: "p", decision: "allow" }],
};
const policy = {
  name: "kitshn fresh passkey",
  id: "p",
  decision: "allow",
  mfa_config: { session_duration: "10m", allowed_authenticators: ["security_key"] },
};
function fixture() {
  let time = 0;
  const client = {
    listAccessApps: vi.fn(async () => [app]),
    listAccessPolicies: vi.fn(async () => [policy]),
  };
  const observer = new AccessPolicy(client, host, app.aud, () => time);
  return {
    client,
    observer,
    advance: (n: number) => {
      time += n;
    },
  };
}
it("coalesces observations, expires evidence and distinguishes outage from confirmed policy change", async () => {
  const { client, observer, advance } = fixture();
  expect(() => observer.confirmed()).toThrow(IdentityUnavailable);
  await Promise.all([observer.prepare(), observer.prepare()]);
  expect(observer.confirmed()).toBe(true);
  advance(59999);
  await observer.prepare();
  expect(client.listAccessApps).toHaveBeenCalledTimes(1);
  advance(1);
  client.listAccessPolicies.mockRejectedValueOnce(Error("offline"));
  await expect(observer.prepare()).rejects.toThrow();
  expect(() => observer.confirmed()).toThrow(IdentityUnavailable);
  await expect(observer.prepare()).rejects.toThrow();
  expect(client.listAccessPolicies).toHaveBeenCalledTimes(2);
  advance(5000);
  client.listAccessApps.mockResolvedValueOnce([]);
  await observer.prepare();
  expect(observer.confirmed()).toBe(false);
  advance(60000);
  await observer.prepare();
  expect(observer.confirmed()).toBe(true);
});
it.each([
  { self_hosted_domains: ["other"] },
  { destinations: [{ type: "public", uri: "wrong" }] },
  { aud: "wrong" },
  { domain: "other/op/passkey" },
  { session_duration: "24h" },
  { path_cookie_attribute: false },
  { allow_authenticate_via_warp: true },
  { policies: [] },
  { policies: [...app.policies, ...app.policies] },
])("refuses app drift %j", async (change) => {
  const { client, observer } = fixture();
  client.listAccessApps.mockResolvedValueOnce([{ ...app, ...change }]);
  await observer.prepare();
  expect(observer.confirmed()).toBe(false);
});
it.each([
  { session_duration: "24h" },
  { mfa_config: { ...policy.mfa_config, mfa_disabled: true } },
  { decision: "bypass" },
  { id: "different" },
  { mfa_config: { session_duration: "10m", allowed_authenticators: ["otp"] } },
  { mfa_config: { session_duration: "1h", allowed_authenticators: ["biometrics"] } },
])("refuses policy drift %j", async (change) => {
  const { client, observer } = fixture();
  client.listAccessPolicies.mockResolvedValueOnce([{ ...policy, ...change }]);
  await observer.prepare();
  expect(observer.confirmed()).toBe(false);
});

it("treats missing or incomplete pagination as inconclusive", async () => {
  for (const info of [undefined, { page: 1, count: 1, total_count: 2 }]) {
    const inventory = policyInventory(
      async <T>() => ({ result: [{ ...app, id: "app" }], result_info: info }) as T,
      "account",
    );
    await expect(inventory.listAccessApps()).rejects.toThrow();
  }
});
