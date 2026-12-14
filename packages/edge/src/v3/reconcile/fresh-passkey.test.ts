import {
  KITSHN_ROOM_ID,
  buildGraph,
  type Card,
  type Graph,
  type Member,
  type MemberId,
  type RoomId,
  type Wire,
} from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { legacyCard } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import { FRESH_PASSKEY_MISSING_MS, syncFreshPasskey, type FreshPasskeyKnown } from "./fresh-passkey.ts";
import { FRESH_PASSKEY_NAME, freshPasskeyPolicy } from "./plan.ts";
import { FakeCloudflare, HOUR, T0, wire } from "./testkit.ts";

const email = (name: string) => `${name}@example.com`;
const rules = (...names: string[]) => names.map((name) => ({ email: { email: email(name) } }));
const leaf = (id: string, verifier: "person" | "token" = "person"): Member => ({
  kind: "leaf",
  id: id as MemberId,
  name: id,
  verifier,
  externalId: verifier === "person" ? email(id) : id,
});

/** Room `work` holds the card `site`. The set `owners` holds `ownerIds` and controls the top Room. */
function world(ownerIds: readonly string[], wires: readonly Wire[] = []): Graph {
  const card = (id: string, kind: string): Card =>
    toCard(legacyCard({ id, kind, placeId: null, roomId: "work", body: null }));
  return buildGraph({
    rooms: [
      { id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" },
      { id: "work" as RoomId, parentRoomId: null, name: "work" },
    ],
    cards: [card("site", "compose-app")],
    members: [
      leaf("alice"),
      leaf("alice2"),
      leaf("bob"),
      leaf("carol"),
      leaf("ci", "token"),
      { kind: "set", id: "owners" as MemberId, name: "Owners", memberIds: ownerIds as MemberId[] },
      { kind: "set", id: "team" as MemberId, name: "Team", memberIds: ["bob", "ci"] as MemberId[] },
    ],
    wires: [wire("owner", { room: KITSHN_ROOM_ID }, "owners", { level: "control" }), ...wires],
  });
}

describe("freshPasskeyPolicy", () => {
  it("lets each person in who controls the top Room, with the 10-minute passkey session", () => {
    expect(freshPasskeyPolicy(world(["alice", "alice2"]), T0)).toEqual({
      name: "kitshn fresh passkey",
      decision: "allow",
      // In text order: "2" sorts before "@".
      include: rules("alice2", "alice"),
      require: [],
      exclude: [],
      mfa_config: { allowed_authenticators: ["biometrics", "security_key"], session_duration: "10m" },
    });
  });

  it("adds the people of a passkey Wire, through sets, once each and never a token", () => {
    const graph = world(
      ["alice"],
      [
        wire("team", { card: "site" }, "team", { needsPasskey: true }),
        wire("bob", { room: "work" }, "bob", { needsPasskey: true, ops: ["compose.logs"] }),
        wire("plain", { card: "site" }, "carol", { level: "control" }),
      ],
    );
    expect(freshPasskeyPolicy(graph, T0)?.include).toEqual(rules("alice", "bob"));
  });

  it("leaves out an expired passkey Wire, a scoped Wire on the top Room, and one with asks", () => {
    const graph = world(
      ["alice"],
      [
        wire("gone", { card: "site" }, "bob", { needsPasskey: true, endsAt: T0 + HOUR }),
        wire("scoped", { room: KITSHN_ROOM_ID }, "carol", { level: "control", ops: ["*"] }),
        wire("asked", { room: KITSHN_ROOM_ID }, "carol", { level: "control", asks: "owners" as MemberId }),
      ],
    );
    expect(freshPasskeyPolicy(graph, T0)?.include).toEqual(rules("alice", "bob"));
    expect(freshPasskeyPolicy(graph, T0 + HOUR)?.include).toEqual(rules("alice"));
  });

  it("reads control on the top Room through nested sets, and deduplicates email case", () => {
    const graph = buildGraph({
      rooms: [{ id: KITSHN_ROOM_ID, parentRoomId: null, name: "kitshn" }],
      cards: [],
      members: [
        {
          kind: "leaf",
          id: "alice-upper" as MemberId,
          name: "Alice",
          verifier: "person",
          externalId: "Alice@example.com",
        },
        leaf("alice"),
        leaf("bob"),
        {
          kind: "set",
          id: "inner" as MemberId,
          name: "Inner",
          memberIds: ["alice-upper", "bob"] as MemberId[],
        },
        { kind: "set", id: "outer" as MemberId, name: "Outer", memberIds: ["inner", "alice"] as MemberId[] },
      ],
      wires: [wire("room-owner", { room: KITSHN_ROOM_ID }, "outer", { level: "control" })],
    });
    expect(freshPasskeyPolicy(graph, T0)?.include).toEqual(rules("alice", "bob"));
  });

  it("is null with no person, so the policy never gets an empty include list", () => {
    expect(freshPasskeyPolicy(world([]), T0)).toBeNull();
    expect(freshPasskeyPolicy(world(["ci"]), T0)).toBeNull();
  });
});

describe("syncFreshPasskey", () => {
  const live = (...names: string[]) => ({
    id: "policy-1",
    name: FRESH_PASSKEY_NAME,
    include: rules(...names),
  });
  const sync = (cf: FakeCloudflare, graph: Graph, known: FreshPasskeyKnown | null, now = T0) =>
    syncFreshPasskey({ desired: freshPasskeyPolicy(graph, now), known, client: cf, now });

  it("writes the policy in place when the Owner set gets a second email, and then makes no call", async () => {
    const cf = new FakeCloudflare();
    cf.accessPolicies = [{ id: "other", name: "kitshn fresh passkey 2" }, live("alice")];
    const graph = world(["alice", "alice2"]);
    const first = await sync(cf, graph, null);
    expect(cf.calls).toEqual([
      {
        op: "put",
        kind: "access_policy",
        key: FRESH_PASSKEY_NAME,
        id: "policy-1",
        body: freshPasskeyPolicy(graph, T0),
      },
    ]);
    expect(first).toEqual({
      known: { at: T0, id: "policy-1", emails: [email("alice2"), email("alice")] },
      settled: true,
    });

    cf.take();
    expect(await sync(cf, graph, first.known)).toEqual(first);
    expect([cf.take(), cf.policyLists]).toEqual([[], 1]);
  });

  it("makes no write when Cloudflare holds the same emails in another order or case", async () => {
    const cf = new FakeCloudflare();
    cf.accessPolicies = [
      { ...live(), include: [{ email: { email: "Bob@example.com" } }, ...rules("alice")] },
    ];
    const graph = world(["alice"], [wire("w", { card: "site" }, "bob", { needsPasskey: true })]);
    expect((await sync(cf, graph, null)).settled).toBe(true);
    expect(cf.take()).toEqual([]);
  });

  it("replaces an include list that holds a rule other than an email", async () => {
    const cf = new FakeCloudflare();
    cf.accessPolicies = [{ ...live(), include: [...rules("alice"), { everyone: {} }] }];
    await sync(cf, world(["alice"]), null);
    expect(cf.take()).toEqual(["put access_policy"]);
  });

  it("leaves the policy as it is when the graph has no person", async () => {
    const cf = new FakeCloudflare();
    cf.accessPolicies = [live("alice")];
    const known = { at: T0, id: "policy-1", emails: [email("alice")] };
    expect(await sync(cf, world([]), known)).toEqual({ known, settled: true });
    expect(await sync(cf, world([]), null)).toEqual({ known: null, settled: true });
    expect([cf.take(), cf.policyLists]).toEqual([[], 0]);
  });

  it("never creates the policy, and looks for a missing one again only after a while", async () => {
    const cf = new FakeCloudflare();
    const graph = world(["alice"]);
    const missing = await sync(cf, graph, null);
    expect(missing).toEqual({ known: { at: T0, id: null, emails: null }, settled: true });
    await sync(cf, graph, missing.known, T0 + FRESH_PASSKEY_MISSING_MS - 1);
    expect(cf.policyLists).toBe(1);

    cf.accessPolicies = [live("bob")];
    await sync(cf, graph, missing.known, T0 + FRESH_PASSKEY_MISSING_MS);
    expect([cf.take(), cf.policyLists]).toEqual([["put access_policy"], 2]);
  });

  it("keeps what it knows after a failed write, and reads the list again after a 404", async () => {
    const cf = new FakeCloudflare();
    const known = { at: T0, id: "policy-1", emails: [email("bob")] };
    cf.fail(() => true, 500);
    expect(await sync(cf, world(["alice"]), known)).toEqual({ known, settled: false });
    cf.heal();
    cf.fail(() => true, 404);
    const missing = await sync(cf, world(["alice"]), known);
    expect(missing).toEqual({ known: null, settled: false });
    expect(cf.calls.map((call) => call.id)).toEqual(["policy-1", "policy-1"]);
    expect(cf.take()).toEqual(["put access_policy", "put access_policy"]);
    cf.heal();
    cf.accessPolicies = [live("bob")];
    const next = await sync(cf, world(["alice"]), missing.known);
    expect(next.settled).toBe(true);
    expect([cf.policyLists, cf.take()]).toEqual([1, ["put access_policy"]]);
  });
});
