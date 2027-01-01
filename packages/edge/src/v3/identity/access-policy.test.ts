import { expect, it, vi } from "vitest";
import { Refused } from "./session.ts";
import { CfApiError } from "../reconcile/engine.ts";
import { AccessPolicy, policyInventory, POLICY_READS, takesProviderMfa } from "./access-policy.ts";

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
    account: vi.fn(async (): Promise<unknown> => ({ auth_domain: "team.example.com" })),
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
  expect(() => observer.confirmed()).toThrow(Refused);
  await Promise.all([observer.prepare(), observer.prepare()]);
  expect(observer.confirmed()).toBe(true);
  advance(49999);
  await observer.prepare();
  expect(client.listAccessApps).toHaveBeenCalledTimes(1);
  advance(10001);
  client.listAccessPolicies.mockRejectedValueOnce(Error("offline"));
  await expect(observer.prepare()).rejects.toThrow();
  expect(() => observer.confirmed()).toThrow(Refused);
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
it("holds for the whole call that prepared it, also at the end of its minute", async () => {
  const { client, observer, advance } = fixture();
  await observer.prepare();
  advance(59999);
  await observer.prepare();
  expect(client.listAccessApps).toHaveBeenCalledTimes(2);
  // The call itself takes its time. A passkey that somebody gave for it counted for nothing then.
  advance(100);
  expect(observer.confirmed()).toBe(true);
});
it("keeps a look for its minute when a new one fails, and no longer", async () => {
  const { client, observer, advance } = fixture();
  await observer.prepare();
  advance(55000);
  client.account.mockRejectedValueOnce(Error("offline"));
  await observer.prepare();
  expect(observer.confirmed()).toBe(true);
  // It waits with the next try.
  await observer.prepare();
  expect(client.account).toHaveBeenCalledTimes(2);
  advance(5000);
  expect(() => observer.confirmed()).toThrow(Refused);
  await observer.prepare();
  expect(observer.confirmed()).toBe(true);
});
it("counts a change in Cloudflare at once when it looks early", async () => {
  const { client, observer, advance } = fixture();
  await observer.prepare();
  advance(55000);
  client.listAccessApps.mockResolvedValueOnce([]);
  await observer.prepare();
  expect(observer.confirmed()).toBe(false);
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

const limits = { allowed_authenticators: ["biometrics", "security_key"], session_duration: "24h" };
it.each([
  [undefined, false],
  [null, false],
  [limits, false],
  [{ ...limits, amr_matching_enabled: false, amr_session_duration: "24h" }, false],
  [{ ...limits, amr_matching_enabled: null, amr_matching_session_duration: "" }, false],
  [{ ...limits, amr_matching_enabled: true }, true],
  [{ ...limits, amr_matching_session_duration: "24h" }, true],
  // Nobody says what this means, so it counts as on.
  [{ ...limits, amr_matching_session_duration: "0m" }, true],
])("the account with %j lets a sign-in provider stand in for the passkey: %s", async (mfa_config, on) => {
  const { client, observer } = fixture();
  client.account.mockResolvedValue({ auth_domain: "team.example.com", mfa_config });
  await observer.prepare();
  expect([observer.confirmed(), observer.takesProvider()]).toEqual([!on, on]);
});
it("an answer without an account is no answer", () => {
  expect(() => takesProviderMfa(null)).toThrow(Refused);
});
it("sees a change of the account within a minute, in both directions", async () => {
  const { client, observer, advance } = fixture();
  await observer.prepare();
  client.account.mockResolvedValue({ mfa_config: { ...limits, amr_matching_enabled: true } });
  advance(49_999);
  await observer.prepare();
  expect(observer.confirmed()).toBe(true);
  advance(10_001);
  expect(() => observer.confirmed()).toThrow(Refused);
  await observer.prepare();
  expect(observer.confirmed()).toBe(false);
  client.account.mockResolvedValue({ mfa_config: limits });
  advance(60_000);
  await observer.prepare();
  expect(observer.confirmed()).toBe(true);
});
it("tells a token that may not read the account from an outage, and trusts no passkey in either case", async () => {
  for (const [status, unreadable, what = "organizations"] of [
    [403, true],
    [401, true],
    [401, true, "apps"],
    [403, true, "policies"],
    [404, false],
    [429, false],
    [500, false],
  ] as const) {
    const paths: string[] = [];
    const inventory = policyInventory(async <T>(_: string, path: string) => {
      paths.push(path);
      if (path.includes("/access/" + what)) throw new CfApiError(status, "no");
      const row = path.includes("/access/apps") ? app : policy;
      return { result: [{ ...row, id: "p" }], result_info: { page: 1, count: 1, total_count: 1 } } as T;
    }, "account");
    const observer = new AccessPolicy(inventory, host, app.aud);
    await expect(observer.prepare()).rejects.toThrow(Refused);
    expect(observer.unreadable).toBe(unreadable);
    // Whoever answers hears that waiting helps, or that an owner has to do something. No new request asks for a passkey.
    const reason = unreadable ? "passkey-unconfirmed" : "provider-unreachable";
    for (const ask of [() => observer.confirmed(), () => observer.prepare()])
      await expect((async () => ask())()).rejects.toMatchObject({ refusal: { reason } });
    expect(observer.possible()).toBe(!unreadable);
    expect(paths).toHaveLength(POLICY_READS);
  }
});
it("looks at the account alone while two passkey applications exist, and tells each answer", async () => {
  const { client } = fixture();
  let time = 0;
  const found: [boolean, number][] = [];
  const observer = new AccessPolicy(
    client,
    host,
    null,
    () => time,
    (...each) => found.push(each),
  );
  client.listAccessApps.mockResolvedValue([]);
  await observer.prepare();
  expect(observer.confirmed()).toBe(true);
  client.account.mockResolvedValueOnce({ mfa_config: { ...limits, amr_matching_enabled: true } });
  time = 60_000;
  await observer.prepare();
  expect(observer.confirmed()).toBe(false);
  client.account.mockRejectedValueOnce(Error("offline"));
  time = 120_000;
  await expect(observer.prepare()).rejects.toThrow(Refused);
  expect(found).toEqual([
    [false, 0],
    [true, 60_000],
  ]);
});
it("keeps a look for its minute when Cloudflare refuses the token meanwhile", async () => {
  let time = 0;
  let status = 200;
  const inventory = policyInventory(async <T>(_: string, path: string) => {
    if (status !== 200) throw new CfApiError(status, "no");
    const row = path.includes("/access/apps") ? app : policy;
    return { result: [row], result_info: { page: 1, count: 1, total_count: 1 } } as T;
  }, "account");
  inventory.listAccessApps = async () => {
    if (status !== 200) await inventory.account();
    return [app] as never;
  };
  const observer = new AccessPolicy(inventory, host, app.aud, () => time);
  await observer.prepare();
  time = 55_000;
  status = 403;
  await observer.prepare();
  // Both say the same, or a request that waits for a passkey ends before its time.
  expect([observer.confirmed(), observer.possible()]).toEqual([true, true]);
  time = 60_000;
  expect(observer.possible()).toBe(false);
  expect(() => observer.confirmed()).toThrow(Refused);
});
it("waits two seconds at most for a new look while the one from before counts", async () => {
  vi.useFakeTimers();
  try {
    const { client, observer, advance } = fixture();
    await observer.prepare();
    advance(51_000);
    let answer: (account: unknown) => void = () => {};
    client.account.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    let done = 0;
    const calls = [observer.prepare(), observer.prepare()].map((each) => each.then(() => (done += 1)));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(done).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(2);
    await Promise.all(calls);
    expect(observer.confirmed()).toBe(true);
    // One look for all, and its late answer still counts.
    expect(client.account).toHaveBeenCalledTimes(2);
    answer({ mfa_config: { ...limits, amr_matching_enabled: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.confirmed()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
