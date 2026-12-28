import { CfApiError } from "./engine.ts";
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
import { ADMIN_MISSING_MS, ADMIN_PEOPLE_NAME, adminPeople, syncAdminApp, type AdminKnown } from "./admin.ts";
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
  const sync = (graph: Graph, known: AdminKnown | null, now = T0, host = HOST) =>
    syncAdminApp({ host, people: adminPeople(graph), known, client: cf, now });
  /** The policy ids of each PUT of the admin app. */
  const appPuts = () =>
    cf.calls.flatMap((call) =>
      call.op === "put" && call.kind === "access_app"
        ? [(call.body as { policies: { id: string }[] }).policies.map((policy) => policy.id)]
        : [],
    );
  return { cf, sync, appPuts };
}
const both = [{ email: { email: "ana@example.com" } }, { email: { email: "bob@example.com" } }];

describe("adminPeople", () => {
  it("lets every person in, never a token or everyone", () => {
    expect(adminPeople(world())).toEqual(["ana@example.com", "bob@example.com"]);
    expect(adminPeople(world([], []))).toEqual([]);
  });
});

describe("syncAdminApp", () => {
  it("adds the people policy after every policy of the bootstrap, and then makes no call", async () => {
    const { cf, sync, appPuts } = setup();
    const first = await sync(world(), null);
    expect(appPuts()).toEqual([["owner-policy", "machines-policy", "access_policy-1"]]);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
    expect(first).toEqual({
      known: { host: HOST, at: T0, appId: "admin-app", people: ["ana@example.com", "bob@example.com"] },
      error: null,
    });
    expect(await sync(world(), first.known)).toEqual(first);
    expect([cf.take(), cf.lists, cf.policyLists]).toEqual([[], 1, 1]);
  });

  it("never gives the admin app a Bypass, also while everyone holds the top Room", async () => {
    const { cf, sync } = setup();
    await sync(world([wire("demo", { room: KITSHN_ROOM_ID }, EVERYONE_MEMBER_ID, { level: "use" })]), null);
    const decisions = cf.calls.flatMap((call) =>
      call.op === "put" && call.kind === "access_policy"
        ? [(call.body as { decision: string }).decision]
        : [],
    );
    expect(decisions).toEqual(["allow"]);
  });

  it("keeps the login page and every field of the app in its PUT, and leaves out what Cloudflare sets", async () => {
    const { cf, sync } = setup();
    await sync(world(), null);
    const put = cf.calls.find((call) => call.op === "put" && call.kind === "access_app");
    expect(put).toMatchObject({
      id: "admin-app",
      body: { name: "kitshn admin", domain: HOST, session_duration: "24h", custom_pages: ["page-chef"] },
    });
    expect(put).not.toHaveProperty("body.aud");
    expect(put).not.toHaveProperty("body.created_at");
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
        body: { name: ADMIN_PEOPLE_NAME, decision: "allow", include: both, require: [], exclude: [] },
      },
    ]);
    cf.take();
    // A graph with no person leaves the policy and the app as they are.
    const known = { host: HOST, at: T0, appId: "admin-app", people: ["ana@example.com"] };
    expect(await sync(world([], []), known)).toEqual({ known, error: null });
    expect(cf.take()).toEqual([]);
  });

  it("never creates the app, and looks for a missing one again only after a while", async () => {
    const { cf, sync } = setup();
    cf.accessApps = [];
    const missing = await sync(world(), null);
    expect(missing).toEqual({ known: { host: HOST, at: T0, appId: null, people: null }, error: null });
    await sync(world(), missing.known, T0 + ADMIN_MISSING_MS - 1);
    expect([cf.take(), cf.lists]).toEqual([[], 1]);
    cf.accessApps = [adminApp()];
    await sync(world(), missing.known, T0 + ADMIN_MISSING_MS);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
  });

  it("looks for the application of the new host after a move, and lets the same people in", async () => {
    const { cf, sync } = setup();
    const people = ["ana@example.com", "bob@example.com"];
    const moved = "new.example.com";
    cf.accessApps = [adminApp(), { ...adminApp(["owner-policy"]), id: "new-app", domain: moved }];
    // An older kitshn kept no host.
    for (const old of [{ host: HOST }, {}]) {
      const next = await sync(world(), { ...old, at: T0, appId: "admin-app", people }, T0, moved);
      expect(next.known).toMatchObject({ host: moved, appId: "new-app" });
      expect(cf.calls.at(-1)).toMatchObject({ kind: "access_app", id: "new-app" });
    }
  });

  it("keeps what it knows after a failed write, and reads again after a 404", async () => {
    const { cf, sync } = setup();
    const known = { host: HOST, at: T0, appId: "admin-app", people: ["ana@example.com"] };
    cf.fail(() => true, 500);
    expect(await sync(world(), known)).toEqual({ known, error: expect.any(CfApiError) });
    cf.heal();
    cf.fail(() => true, 404);
    const missing = await sync(world(), known);
    expect(missing).toEqual({ known: null, error: expect.any(CfApiError) });
    expect(cf.take()).toEqual(["put access_policy", "put access_policy"]);
    cf.heal();
    const next = await sync(world(), missing.known);
    expect(next.error).toBeNull();
    expect(cf.lists).toBe(3);
    expect(cf.take()).toEqual(["put access_policy", "put access_app"]);
  });
});
