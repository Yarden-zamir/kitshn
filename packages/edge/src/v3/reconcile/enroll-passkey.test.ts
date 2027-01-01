import { describe, expect, it } from "vitest";
import { CfApiError } from "./engine.ts";
import {
  ENROLLMENT_LOOK_MS,
  ENROLLMENT_POLICY_NAME,
  LAUNCHER_NAME,
  syncEnrollment,
  type EnrollmentKnown,
} from "./enroll-passkey.ts";
import { closeLeftovers } from "./leftovers.ts";
import type { AccessAppListing, AccessPolicyListing } from "./plan.ts";
import { FakeCloudflare, T0 } from "./testkit.ts";

const TEAM = "team.cloudflareaccess.com";
const HOST = "kitshn.example.com";
const ANA = "ana@example.com";
const BOB = "bob@example.com";
type Put = Extract<FakeCloudflare["calls"][number], { op: "put" }>;

/** An Access account that keeps what it gets, as Cloudflare does. */
function account(...apps: AccessAppListing[]) {
  const cf = new FakeCloudflare();
  cf.accessApps = [
    {
      id: "map",
      name: "kitshn admin",
      domain: HOST,
      aud: "a",
      type: "self_hosted",
      allowed_idps: ["pin", "google"],
    },
    ...apps,
  ];
  const put = cf.put.bind(cf);
  cf.put = async (request, id) => {
    const made = await put(request, id);
    const body = request.body as never as AccessAppListing & AccessPolicyListing;
    if (request.kind === "access_policy")
      cf.accessPolicies = [
        ...cf.accessPolicies.filter((each) => each.id !== made.id),
        { ...body, id: made.id },
      ];
    else
      cf.accessApps = [
        ...cf.accessApps.filter((each) => each.id !== made.id),
        { ...body, id: made.id, allowed_idps: ["pin", "google"] },
      ];
    return made;
  };
  let known: EnrollmentKnown | null = null;
  const run = async (people: readonly string[], now = T0) => {
    const before = [cf.calls.length, cf.lists + cf.policyLists] as const;
    const synced = await syncEnrollment({ people, team: TEAM, host: HOST, known, client: cf, now });
    ({ known } = synced);
    return {
      ...synced,
      writes: cf.calls.slice(before[0]).map((each) => (each as Put).key),
      reads: cf.lists + cf.policyLists - before[1],
    };
  };
  const launcher = () => cf.accessApps.find(({ type }) => type === "app_launcher");
  return { cf, run, launcher, forget: () => void (known = null), known: () => known };
}
const foreign = (...policies: string[]): AccessAppListing => ({
  id: "theirs",
  name: "App Launcher",
  domain: TEAM,
  aud: "b",
  type: "app_launcher",
  policies: policies.map((id, index) => ({ id, decision: "allow", precedence: index + 1 })),
});

describe("the App Launcher, where people register a passkey", () => {
  it("is turned on for exactly these people, asks for no passkey, and then costs no call", async () => {
    const { cf, run, launcher } = account();
    const first = await run([ANA, BOB]);
    expect([first.writes, first.reads]).toEqual([[ENROLLMENT_POLICY_NAME, LAUNCHER_NAME], 2]);
    expect(cf.accessPolicies).toEqual([
      {
        id: expect.any(String),
        name: "kitshn passkey enrollment",
        decision: "allow",
        include: [{ email: { email: ANA } }, { email: { email: BOB } }],
        require: [],
        exclude: [],
      },
    ]);
    expect(launcher()).toMatchObject({
      domain: TEAM,
      policies: [{ id: cf.accessPolicies[0]!.id, precedence: 1 }],
    });
    expect(first.known?.launcher).toMatchObject({ kind: "ours", opens: true });
    expect(await run([ANA, BOB], T0 + ENROLLMENT_LOOK_MS - 1)).toMatchObject({ writes: [], reads: 0 });
    // One look a day, and nothing to write.
    expect(await run([ANA, BOB], T0 + ENROLLMENT_LOOK_MS)).toMatchObject({ writes: [], reads: 2 });
  });
  it("follows the people with one call each time", async () => {
    const { cf, run } = account();
    await run([ANA]);
    for (const people of [[ANA, BOB], [ANA]]) {
      expect(await run(people)).toMatchObject({ writes: [ENROLLMENT_POLICY_NAME], reads: 0, error: null });
      expect(cf.accessPolicies).toHaveLength(1);
      expect(cf.accessPolicies[0]!.include).toEqual(people.map((email) => ({ email: { email } })));
    }
  });
  it.each([
    ["with a policy of somebody else", ["other"]],
    ["without any policy", []],
  ])("is never changed if it is not of kitshn, %s", async (_, policies) => {
    const theirs = foreign(...policies);
    const before = JSON.stringify(theirs);
    const { cf, run, launcher } = account(theirs);
    for (const [people, day] of [
      [[ANA], 0],
      [[ANA, BOB], 0],
      [[ANA], 1],
      [[ANA], 2],
    ] as const)
      await run(people, T0 + day * ENROLLMENT_LOOK_MS);
    expect(JSON.stringify(launcher())).toBe(before);
    expect(cf.calls.every((each) => (each as Put).key === ENROLLMENT_POLICY_NAME)).toBe(true);
    // The list of people is there, so that somebody only has to add the policy.
    expect(cf.accessPolicies[0]!.include).toEqual([{ email: { email: ANA } }]);
  });
  it("knows once somebody added the policy to an App Launcher of their own, and leaves that alone too", async () => {
    const { cf, run, known } = account(foreign("other"));
    await run([ANA]);
    expect(known()!.launcher).toMatchObject({ kind: "foreign", opens: false });
    cf.accessApps = [cf.accessApps[0]!, foreign("other", cf.accessPolicies[0]!.id)];
    expect(await run([ANA], T0 + ENROLLMENT_LOOK_MS)).toMatchObject({ writes: [] });
    expect(known()!.launcher).toMatchObject({ kind: "foreign", opens: true });
  });
  it.each(["one without a policy", "one in place of ours", "one whose other policy went"])(
    "is theirs for good, also with only the policy of kitshn: %s",
    async (way) => {
      const first = { "one without a policy": [foreign()], "one in place of ours": [] }[way] ?? [
        foreign("other"),
      ];
      const { cf, run, known, launcher } = account(...first);
      await run([ANA]);
      const theirs = { ...foreign(cf.accessPolicies[0]!.id), allowed_idps: ["pin"] };
      cf.accessApps = [cf.accessApps[0]!, theirs];
      for (const day of [1, 2])
        expect(await run([ANA], T0 + day * ENROLLMENT_LOOK_MS)).toMatchObject({ writes: [], error: null });
      expect(launcher()).toEqual(theirs);
      expect(known()!.launcher).toMatchObject({ kind: "foreign", opens: true });
    },
  );
  it("waits after an answer without a result, and never throws", async () => {
    for (const part of ["listAccessPolicies", "listAccessApps", "put"] as const) {
      const { cf, run } = account();
      const right = cf[part];
      cf[part] = (async () => null) as never;
      const failed = await run([ANA]);
      expect(failed.error, part).toMatchObject({ status: 0 });
      expect(failed.known).toBeNull();
      cf[part] = right as never;
      expect((await run([ANA])).error).toBeNull();
    }
  });
  it("goes on where an interrupted run stopped, and makes nothing twice", async () => {
    const { cf, run, forget, launcher } = account();
    cf.fail((call) => call.op === "put" && call.kind === "access_app", 500);
    expect((await run([ANA])).error).toBeInstanceOf(CfApiError);
    cf.heal();
    expect(await run([ANA])).toMatchObject({ writes: [LAUNCHER_NAME], error: null });
    // Cloudflare made both, and kitshn stopped before it wrote that down.
    forget();
    expect(await run([ANA])).toMatchObject({ writes: [], error: null });
    expect(launcher()).toBeDefined();
  });
  it("is still of kitshn when Cloudflare made it again and the answer got lost", async () => {
    const { cf, run, known } = account();
    await run([ANA]);
    cf.accessApps = [
      cf.accessApps[0]!,
      { ...foreign(cf.accessPolicies[0]!.id), name: LAUNCHER_NAME, allowed_idps: ["pin"] },
    ];
    expect(await run([ANA], T0 + ENROLLMENT_LOOK_MS)).toMatchObject({ writes: [LAUNCHER_NAME] });
    expect(known()!.launcher).toMatchObject({ id: "theirs", kind: "ours", opens: true });
  });
  it("is made again after somebody took it away, or its policy, and says so", async () => {
    const { cf, run, known } = account();
    await run([ANA]);
    expect(known()!.again).toBeUndefined();
    cf.accessApps = cf.accessApps.slice(0, 1);
    const day = T0 + ENROLLMENT_LOOK_MS;
    expect(await run([ANA], day)).toMatchObject({ writes: [LAUNCHER_NAME] });
    expect(known()!.again).toBe(day);
    const own = cf.accessApps.at(-1)!;
    cf.accessPolicies = [];
    cf.accessApps = [cf.accessApps[0]!, { ...own, policies: [] }];
    expect(await run([ANA], day * 2)).toMatchObject({ writes: [ENROLLMENT_POLICY_NAME, LAUNCHER_NAME] });
    expect(known()!.launcher).toMatchObject({ id: own.id, kind: "ours", opens: true });
  });
  it("loses what somebody added to its policy", async () => {
    const { cf, run } = account();
    await run([ANA]);
    const [policy] = cf.accessPolicies;
    for (const more of [
      { include: [...policy!.include!, { everyone: {} }] },
      { mfa_config: { allowed_authenticators: ["security_key"] } },
      { require: [{ email_domain: { domain: "example.com" } }] },
      { decision: "bypass" },
    ]) {
      cf.accessPolicies = [{ ...policy!, ...more }];
      const now = T0 + ENROLLMENT_LOOK_MS * 2;
      const synced = await syncEnrollment({
        people: [ANA],
        team: TEAM,
        host: HOST,
        known: null,
        client: cf,
        now,
      });
      expect(synced.error).toBeNull();
      expect(cf.accessPolicies[0], JSON.stringify(more)).toMatchObject({ decision: "allow", require: [] });
      expect(cf.accessPolicies[0]).not.toHaveProperty("mfa_config");
      expect(cf.accessPolicies[0]!.include).toEqual([{ email: { email: ANA } }]);
    }
  });
  it("keeps its people when a copy comes back and old applications close", async () => {
    const { cf, run } = account();
    await run([ANA]);
    const calls = cf.calls.length;
    await closeLeftovers({
      client: cf,
      owned: new Set(["map"]),
      wanted: new Set([HOST]),
      reservedHosts: new Set([HOST]),
      closed: [],
    });
    expect(cf.calls).toHaveLength(calls);
  });
});
