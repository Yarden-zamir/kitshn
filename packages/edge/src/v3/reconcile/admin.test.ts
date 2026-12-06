import {
  EVERYONE_MEMBER_ID,
  KITSHN_ROOM_ID,
  buildGraph,
  type Graph,
  type Member,
  type MemberId,
  type RoomId,
  type Wire,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import {
  ADMIN_BYPASS_NAME,
  ADMIN_MISSING_MS,
  ADMIN_PEOPLE_NAME,
  adminAccess,
  syncAdminApp,
  type AdminKnown,
} from "./admin.ts";
import type { AccessAppListing } from "./plan.ts";
import { FakeCloudflare, T0, wire } from "./testkit.ts";

const HOST = "kit.example.com";
const person = (id: string): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name: id,
  verifier: "person",
  externalId: `${id}@example.com`,
});

/** The top Room, the Room `work`, the people ana and bob, the token ci and `everyone`; ana owns the top Room. */
function world(wires: readonly Wire[] = [], people = ["ana", "bob"]): Graph {
  return buildGraph({
    rooms: [
      { id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" },
      { id: "work" as RoomId, parentRoomId: null, name: "work" },
    ],
    cards: [],
    members: [
      ...people.map(person),
      { kind: "leaf", id: "ci" as MemberId, name: "ci", verifier: "token", externalId: "client-ci" },
      {
        kind: "leaf",
        id: EVERYONE_MEMBER_ID,
        name: "Everyone",
        verifier: "everyone",
        externalId: "everyone",
      },
    ],
    wires: [
      ...(people.includes("ana") ? [wire("own", { room: KITSHN_ROOM_ID }, "ana", { level: "control" })] : []),
      ...wires,
    ],
  });
}
const demo = (more: Parameters<typeof wire>[3] = {}) =>
  world([wire("demo", { room: KITSHN_ROOM_ID }, EVERYONE_MEMBER_ID, more)]);

/** The admin app as the bootstrap makes it: the Owner policy, then the machines policy, and a login page. */
const adminApp = (policies: readonly string[] = ["owner-policy", "machines-policy"]): AccessAppListing =>
  ({
    id: "admin-app",
    aud: "aud-admin",
    uid: "admin-app",
    name: "kitshn admin",
    domain: HOST,
    type: "self_hosted",
    session_duration: "24h",
    custom_pages: ["page-chef"],
    created_at: "2026-01-01",
    policies: policies.map((id, index) => ({ id, precedence: index + 1, decision: "allow" })),
  }) as AccessAppListing;

function setup() {
  const cf = new FakeCloudflare();
  cf.accessApps = [adminApp()];
  const sync = (graph: Graph, known: AdminKnown | null, now = T0, pauseMode: "off" | "lockdown" = "off") =>
    syncAdminApp({ host: HOST, desired: adminAccess(graph, now, pauseMode), known, client: cf, now });
  /** The policy ids of each PUT of the admin app. */
  const appPuts = () =>
    cf.calls.flatMap((call) =>
      call.op === "put" && call.kind === "access_app"
        ? [(call.body as { policies: { id: string }[] }).policies.map((policy) => policy.id)]
        : [],
    );
  return { cf, sync, appPuts };
}

describe("adminAccess", () => {
  it("lets every person in, and everyone only through a full-level Wire on the top Room outside a lockdown", () => {
    expect(adminAccess(world(), T0, "off")).toEqual({
      people: ["ana@example.com", "bob@example.com"],
      bypass: false,
    });
    expect(adminAccess(demo(), T0, "off").bypass).toBe(true);
    expect(adminAccess(demo({ level: "use" }), T0, "lockdown").bypass).toBe(false);
    expect(adminAccess(demo({ ops: ["state.read"] }), T0, "off").bypass).toBe(false);
    expect(adminAccess(demo({ endsAt: T0 }), T0, "off").bypass).toBe(false);
    // everyone on another Room opens the admin host to nobody.
    expect(adminAccess(world([wire("e", { room: "work" }, EVERYONE_MEMBER_ID)]), T0, "off").bypass).toBe(
      false,
    );
  });
});

describe("syncAdminApp", () => {
  it("adds the people policy to a private kitshn and keeps every policy of the bootstrap, with no Bypass", async () => {
    const { cf, sync, appPuts } = setup();
    const first = await sync(world(), null);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
    expect(first).toEqual({
      known: { at: T0, appId: "admin-app", people: ["ana@example.com", "bob@example.com"], bypass: false },
      settled: true,
    });
    cf.calls.length = 0;
    // A second run with the same graph makes no call.
    expect(await sync(world(), first.known)).toEqual(first);
    expect([cf.take(), cf.lists, cf.policyLists]).toEqual([[], 1, 1]);
    expect(appPuts()).toEqual([]);
  });

  it("puts the people policy after the bootstrap's, and keeps the login page of the app", async () => {
    const { cf, sync } = setup();
    await sync(world(), null);
    const put = cf.calls.find((call) => call.op === "put" && call.kind === "access_app");
    expect(put).toMatchObject({
      id: "admin-app",
      body: {
        name: "kitshn admin",
        domain: HOST,
        type: "self_hosted",
        session_duration: "24h",
        custom_pages: ["page-chef"],
        policies: [
          { id: "owner-policy", precedence: 1 },
          { id: "machines-policy", precedence: 2 },
          { id: "access_policy-1", precedence: 3 },
        ],
      },
    });
    // The fields that Cloudflare sets itself stay out of the PUT.
    expect(put).not.toHaveProperty("body.aud");
    expect(put).not.toHaveProperty("body.created_at");
  });

  it("adds a Bypass for a demo kitshn after every other policy, and drops it in a lockdown", async () => {
    const { cf, sync, appPuts } = setup();
    const both = [{ email: { email: "ana@example.com" } }, { email: { email: "bob@example.com" } }];
    cf.accessPolicies = [{ id: "people-1", name: ADMIN_PEOPLE_NAME, include: both }];
    cf.accessApps = [adminApp(["owner-policy", "machines-policy", "people-1"])];
    const opened = await sync(demo(), null);
    // The service token policy of the bootstrap stays in front of the Bypass, so machines keep their identity.
    expect(appPuts()).toEqual([["owner-policy", "machines-policy", "people-1", "access_policy-1"]]);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
    expect(opened.known).toMatchObject({ bypass: true });

    // The fake now lists what the last run wrote.
    cf.accessApps = [adminApp(["owner-policy", "machines-policy", "people-1", "access_policy-1"])];
    cf.accessPolicies.push({ id: "access_policy-1", name: ADMIN_BYPASS_NAME, include: [{ everyone: {} }] });
    const locked = await sync(demo(), opened.known, T0, "lockdown");
    expect(locked.known).toMatchObject({ bypass: false });
    expect(appPuts()).toEqual([["owner-policy", "machines-policy", "people-1"]]);
    expect(cf.take()).toEqual(["put access_app"]);
  });

  it("writes the people policy in place when a person joins, and never empties it", async () => {
    const { cf, sync } = setup();
    cf.accessPolicies = [
      { id: "people-1", name: ADMIN_PEOPLE_NAME, include: [{ email: { email: "ana@example.com" } }] },
    ];
    cf.accessApps = [adminApp(["owner-policy", "machines-policy", "people-1"])];
    await sync(world(), null);
    expect(cf.calls).toEqual([
      {
        op: "put",
        kind: "access_policy",
        key: ADMIN_PEOPLE_NAME,
        id: "people-1",
        body: {
          name: ADMIN_PEOPLE_NAME,
          decision: "allow",
          include: [{ email: { email: "ana@example.com" } }, { email: { email: "bob@example.com" } }],
          require: [],
          exclude: [],
        },
      },
    ]);
    cf.take();
    // A graph with no person leaves the policy and the app as they are.
    const known = { at: T0, appId: "admin-app", people: ["ana@example.com"], bypass: false };
    expect(await sync(world([], []), known)).toEqual({ known, settled: true });
    expect(cf.take()).toEqual([]);
  });

  it("never creates the app, and looks for a missing one again only after a while", async () => {
    const { cf, sync } = setup();
    cf.accessApps = [];
    const missing = await sync(world(), null);
    expect(missing).toEqual({ known: { at: T0, appId: null, people: null, bypass: null }, settled: true });
    await sync(world(), missing.known, T0 + ADMIN_MISSING_MS - 1);
    expect([cf.take(), cf.lists]).toEqual([[], 1]);
    cf.accessApps = [adminApp()];
    await sync(world(), missing.known, T0 + ADMIN_MISSING_MS);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
  });

  it("keeps what it knows after a failed write, and reads again after a 404", async () => {
    const { cf, sync } = setup();
    const known = { at: T0, appId: "admin-app", people: ["ana@example.com"], bypass: false };
    cf.fail(() => true, 500);
    expect(await sync(world(), known)).toEqual({ known, settled: false });
    cf.heal();
    cf.fail(() => true, 404);
    expect(await sync(world(), known)).toEqual({ known: null, settled: false });
    // No app was made and none was deleted.
    expect(cf.calls.every((call) => call.op === "put" && call.kind === "access_policy")).toBe(true);
  });
});
