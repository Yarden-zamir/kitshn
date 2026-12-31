import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { generateKeyPair, SignJWT, exportJWK } from "jose";
import { expect, it } from "vitest";
import {
  canonicalJson,
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  type MemberId,
  showValue,
} from "@kitshn/core";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { addMemberEdge, putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { changeIdentity } from "./change-identity.ts";
import { opensToStrangers, RUN, SAYS } from "./stranger-site.ts";
import { Sessions } from "../src/v3/identity/session.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import type { Authenticated } from "../src/v3/requests/adapter.ts";
import { readsSame, sharingRoute, snapshot } from "../src/v3/sharing/adapter.ts";
import type { SharingHooks } from "../src/v3/sharing/policy.ts";
import type { Proposal } from "../src/v3/sharing/proposal.ts";
import type { V3Env } from "../src/v3/worker.ts";

async function fixture(storage: DurableObjectStorage) {
  const { sql } = storage;
  migrateV3(storage);
  migrateV3(storage, "activate-identity");

  const state = { now: 1800000000000, writes: true, allowed: false, capable: true };
  beginProjectionDrain(sql, 0, true);
  for (const id of ["ana", "bob", "carol"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.org", body: {} });
  putCard(sql, card("app"));
  const owner = {
    id: "owner",
    targetKind: "room",
    targetId: KITSHN_ROOM_ID,
    level: "control",
    who: "ana",
    needsPasskey: false,
    asks: null,
    endsAt: null,
    ops: null,
  } as const;
  putWire(sql, owner);
  const keys = await generateKeyPair("RS256", { extractable: true });
  const s = new Sessions(
    storage,
    {
      installation: "home",
      origin: "https://home.example.org",
      issuer: "https://team.example.org",
      adminAudience: "admin",
      passkeyAudience: "step",
      keys: async () => keys.publicKey,
      person: (email) => ({ member: email.split("@")[0]!, generation: "1" }),
      trustVersion: () => "1",
      passkeyPolicyConfirmed: () => true,
    },
    () => state.now,
  );
  const token = (id: string, aud = "admin") =>
    new SignJWT({ email: id + "@example.org" })
      .setProtectedHeader({ alg: "RS256" })
      .setAudience(aud)
      .setIssuer(s.auth.issuer)
      .setIssuedAt(state.now / 1000)
      .setExpirationTime(state.now / 1000 + (aud === "admin" ? 3600 : 600))
      .setJti(crypto.randomUUID())
      .sign(keys.privateKey);
  const login = async (id: string) => ({
    identity: { memberId: id as MemberId, plugin: null, preview: false },
    login: { sessionRef: (await s.authenticate(await token(id))).session.id, device: "Web" },
  });
  const hooks: SharingHooks = {
    askKey: crypto.getRandomValues(new Uint8Array(32)),
    enabled: () => true,
    extendedWrites: () => state.writes,
    methods: (id) =>
      state.capable || id !== "bob"
        ? [{ id: "access-passkey", assurance: "access-session", boundsConfirmed: true }]
        : [],
    allowed: () => state.allowed,
    providers: () => [],
    stage: () => undefined,
  };
  const ana = await login("ana");
  const api = apiOf(s, hooks, ana);
  const wire = {
    id: crypto.randomUUID(),
    targetKind: "card",
    targetId: "app",
    who: "bob",
    level: "use",
    endsAt: null,
    ops: null,
    requirements: [],
  } as const;
  const base = () => ({
    viewer: "ana",
    revision: identitySnapshot(sql).revision,
    requestId: crypto.randomUUID(),
  });
  const edit = () => ({ ...base(), wires: [wire] });
  return { s, sql, ana, api, login, state, owner, base, wire, edit, hooks, token, keys };
}
/** What the page of this login reads. `save`: the change is made, past every rule for the call that makes it. */
function apiOf(s: Sessions, hooks: SharingHooks, auth: Authenticated) {
  const { memberId } = auth.identity;
  return {
    snapshot: () => snapshot(s, hooks, memberId),
    review: async (proposal: unknown) =>
      (await sharingRoute(s, hooks, auth, "sharing/review", proposal)) as {
        proposal: Proposal;
        reviewKey: string;
        effects: string[];
      },
    same: (review: unknown) =>
      readsSame(s, hooks, memberId, review, auth.login!.sessionRef, callOf(s, review)),
    save({ proposal }: { proposal: Proposal }) {
      const { requestId: _, viewer: __, revision: ___, ...edit } = proposal;
      const { revision } = identitySnapshot(s.sql);
      const policy = { extendedWrites: true, supported: () => true, authorize: () => true };
      changeIdentity(s.store, { ...edit, revision }, policy);
    },
  };
}
/** The call that a page sends for what it read. */
function callOf(s: Sessions, review: unknown) {
  const { trust, wires } = (review as { proposal: Proposal }).proposal;
  if (trust) return { op: "verification.set", input: { defaultAgeMs: trust.defaultAgeMs } };
  const [wire] = wires!;
  if (wire && "delete" in wire) return { op: "wire.delete", input: { wireId: wire.id } };
  const { id, ...share } = wire!;
  const there = identitySnapshot(s.sql).wires.some((each) => each.id === id);
  return { op: "wire.set", input: { ...share, wireId: there ? id : null } };
}
const because = (reason: string, facts: object = {}) => ({ refusal: { reason, ...facts } });
function test(name: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, () =>
    runInDurableObject(
      (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID()),
      async (_, { storage }) => run(await fixture(storage)),
    ),
  );
}

test("refuses a restored identity schema without private sharing receipts", async ({ sql, s }) => {
  sql.exec("DROP TABLE sharing_receipts");
  expect(() => migrateV3(s.store)).toThrow("incomplete");
});

test("blocks unauthorized, disabled, tampered, paused and outdated edits", async ({
  s,
  api,
  sql,
  hooks,
  edit,
  login,
  state,
}) => {
  const bob = apiOf(s, hooks, await login("bob"));
  expect(bob.snapshot()).toMatchObject({ wires: [], manageTrust: false, extendedWrites: false });
  await expect(bob.review({ ...edit(), viewer: "bob" })).rejects.toMatchObject(because("target-gone"));
  await expect(bob.review(edit())).rejects.toMatchObject(because("another-account"));
  const review = await api.review(edit());
  expect(api.same(review)).toBe(true);
  expect(api.same({ ...review, reviewKey: "different" })).toBe(false);
  state.writes = false;
  expect(api.snapshot().extendedWrites).toBe(false);
  expect(api.same(review)).toBe(false);
  state.writes = true;
  putMeta(sql, "pause_mode", "pause");
  expect(api.same(review)).toBe(false);
  putMeta(sql, "pause_mode", "off");
  putCard(sql, card("app", { name: "Updated" }));
  expect(api.same(review)).toBe(false);
});
test("refuses lockout, duplicate grants and legacy fields", async ({ api, sql, edit, base, wire }) => {
  const refused = (change: object) => expect(api.review({ ...base(), wires: [change] })).rejects;
  const before = identitySnapshot(sql).wires;
  await refused({ id: "owner", delete: true }).toMatchObject(because("last-owner"));
  await refused({ ...wire, asks: null }).toMatchObject(because("malformed"));
  const review = await api.review(edit());
  api.save(review);
  await refused({ ...wire, id: crypto.randomUUID() }).toMatchObject(because("already-shared"));
  const remove = await api.review({ ...base(), wires: [{ id: wire.id, delete: true }] });
  api.save(remove);
  expect(identitySnapshot(sql).wires).toEqual(before);
});
test("says in plain words who gets what, and never an internal id", async ({ api, sql, base, wire }) => {
  putRoom(sql, { id: "garden", parentRoomId: null, name: "Garden" });
  for (const [id, name] of [
    ["trip", "Trip planner"],
    ["shed", "Old shed"],
  ] as const)
    putCard(sql, card(id, { roomId: "garden", name }));
  putMember(sql, {
    kind: "leaf",
    id: "kim",
    verifier: "person",
    externalId: "kim@example.org",
    body: { name: "Kim" },
  });
  const approval = (memberId: string) => ({ kind: "approval", memberId, self: false });
  const share = {
    ...wire,
    who: "kim",
    targetKind: "room",
    targetId: "garden",
    level: "control",
    requirements: [approval("ana"), approval("bob")],
  };
  const given = await api.review({ ...base(), wires: [share] });
  expect(given.effects.filter((text) => !text.startsWith("With these requirements"))).toEqual([
    "Kim gets control on the Room Garden and all in it, without an end.",
    "Kim needs a yes of ana (never their own) and a yes of bob (never their own) for it.",
    "This also covers what somebody puts there later.",
  ]);
  expect(JSON.stringify(given.effects)).not.toContain(share.id);
  api.save(given);
  const weaker = await api.review({ ...base(), wires: [{ ...share, level: "use" }] });
  expect(weaker.effects).toContain("Kim goes from control to use on the Room Garden and all in it.");
  const plain = { ...wire, id: crypto.randomUUID(), who: "kim", targetId: "trip", level: "control" };
  const second = await api.review({ ...base(), wires: [plain] });
  expect(second.effects).toEqual([
    'Kim gets control on "Trip planner", without an end.',
    'Kim has control on "Trip planner" already, but only after a yes. That limit goes.',
  ]);
  api.save(second);
  const gone = await api.review({ ...base(), wires: [{ id: share.id, delete: true }] });
  expect(gone.effects).toEqual([
    "Kim loses this share: control on the Room Garden and all in it.",
    'Kim still has control on "Trip planner" through another share.',
  ]);
});
test("says that a group can grow, for whoever gets a share and for whoever approves it", async ({
  api,
  sql,
  base,
  wire,
}) => {
  for (const [id, name] of [
    ["crew", "Crew"],
    ["judges", "Judges"],
  ] as const) {
    putMember(sql, { kind: "set", id, body: { name } });
    for (const each of ["ana", "bob"]) addMemberEdge(sql, id, each);
  }
  const approval = (memberId: string) => ({ kind: "approval", memberId, self: true });
  const review = async (who: string, ...approvers: string[]) =>
    (
      await api.review({
        ...base(),
        wires: [{ ...wire, id: crypto.randomUUID(), who, requirements: approvers.map(approval) }],
      })
    ).effects.filter((text) => text.startsWith("Later members"));
  expect(await review("crew", "ana", "bob")).toEqual(["Later members of Crew get this access too."]);
  expect(await review("bob", "ana", "judges")).toEqual([
    "Later members of Judges can approve its requests too.",
  ]);
  expect(await review("bob", "ana")).toEqual([]);
});
test("checks recipient capability again and reports lost external routes", async ({
  api,
  state,
  base,
  wire,
}) => {
  const p = {
    ...base(),
    wires: [
      { ...wire, requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: null }] },
    ],
  };
  const review = await api.review(p);
  expect(review.effects.join()).not.toContain("website");
  state.capable = false;
  await expect(api.review(p)).rejects.toMatchObject(
    because("cannot-verify", { who: "bob", devices: [], passkey: null }),
  );
  expect(api.same(review)).toBe(false);
});
test("refuses private keys, malformed keys and unauthorized pins, and names a new pin in the review", async ({
  api,
  state,
  base,
  keys,
}) => {
  const pin = {
    id: "ci",
    issuer: "ci.example.org",
    subject: "app",
    predicate: "built",
    algorithm: "RS256",
    maxLifetimeMs: 30000,
    publicKey: await exportJWK(keys.publicKey),
  };
  const proposal = (publicKey = pin.publicKey) => ({
    ...base(),
    trust: { defaultAgeMs: 60000, providers: [{ ...pin, publicKey }] },
  });
  await expect(api.review(proposal())).rejects.toMatchObject(because("no-issuer"));
  state.allowed = true;
  await expect(api.review(proposal({ ...pin.publicKey, d: "private" }))).rejects.toThrow();
  await expect(api.review(proposal({ ...pin.publicKey, n: "abc" }))).rejects.toThrow();
  const { effects } = await api.review(proposal());
  // Somebody who trusts a key has to see the key.
  expect(effects).toContainEqual(expect.stringContaining(showValue(canonicalJson(pin.publicKey))));
});
test("each refused review says why", async ({ api, sql, state, base, wire, edit, login, s, hooks }) => {
  const at = (change: object) => expect(api.review({ ...base(), wires: [change] })).rejects;
  const approval = (memberId: string) => ({ kind: "approval", memberId, self: true });
  putMember(sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot", body: {} });
  putMember(sql, { kind: "leaf", id: "app-login", verifier: "oauth", externalId: "app-login", body: {} });
  await expect(api.review({ ...edit(), revision: "old" })).rejects.toMatchObject(because("changed"));
  await at({ id: crypto.randomUUID(), delete: true }).toMatchObject(because("share-gone"));
  await at({ ...wire, endsAt: state.now - 1 }).toMatchObject(because("end-passed"));
  await at({ ...wire, who: "nobody" }).toMatchObject(because("member-gone"));
  await at({ ...wire, targetId: "nothing" }).toMatchObject(because("target-gone"));
  await at({ ...wire, requirements: [approval("carol"), approval("nobody")] }).toMatchObject(
    because("member-gone"),
  );
  await at({ ...wire, requirements: [approval("app-login")] }).toMatchObject(
    because("cannot-approve", { who: "app-login" }),
  );
  // One person cannot give two approvals.
  putMember(sql, { kind: "set", id: "solo", body: {} });
  addMemberEdge(sql, "solo", "ana");
  await at({ ...wire, requirements: [approval("ana"), approval("solo")] }).toMatchObject(
    because("nobody-can-approve", { approvers: ["ana", "solo"] }),
  );
  await at({
    ...wire,
    who: "bot",
    requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: null }],
  }).toMatchObject(because("not-a-person", { who: "bot" }));
  await expect(
    api.review({ ...base(), trust: { defaultAgeMs: 600000, providers: [] } }),
  ).rejects.toMatchObject(because("nothing-changed"));
  const bob = apiOf(s, hooks, await login("bob"));
  await expect(
    bob.review({ ...base(), viewer: "bob", trust: { defaultAgeMs: 60000, providers: [] } }),
  ).rejects.toMatchObject(because("needs-control"));
  putMeta(sql, "pause_mode", "pause");
  await at(wire).toMatchObject(because("paused"));
  putMeta(sql, "pause_mode", "off");
  state.writes = false;
  await at(wire).toMatchObject(because("switched-off"));
});
test("requires authority over both scopes and refuses a grant above the caller", async ({
  s,
  hooks,
  sql,
  login,
  owner,
  wire,
  base,
}) => {
  putCard(sql, card("other"));
  putWire(sql, { ...owner, id: "read", who: "carol", ops: ["state.read"] });
  putWire(sql, {
    ...owner,
    id: "share",
    who: "carol",
    targetKind: "card",
    targetId: "app",
    ops: ["wire.set"],
  });
  const api = apiOf(s, hooks, await login("carol"));
  const edit = () => ({ ...base(), viewer: "carol", wires: [wire] });
  await expect(api.review(edit())).rejects.toThrow();
  putWire(sql, { ...owner, id: "share", who: "carol", targetKind: "card", targetId: "app" });
  putWire(sql, { ...owner, id: wire.id, who: "bob", targetKind: "card", targetId: "other" });
  await expect(api.review(edit())).rejects.toThrow();
  putWire(sql, { ...owner, id: "old", who: "carol", targetKind: "card", targetId: "other" });
  api.save(await api.review(edit()));
});
for (const drift of ["target", "old Wire", "authority", "generation"] as const)
  test("a review says something else after a change of the " + drift, async (f) => {
    const { s, sql, hooks, owner, wire, base, login } = f;
    putWire(sql, { ...owner, id: "read", who: "carol", ops: ["state.read"] });
    const app = { ...owner, targetKind: "card", targetId: "app" } as const;
    const share = { ...app, id: "share", who: "carol", asks: "ana" } as const;
    putWire(sql, share);
    const old = { ...app, id: wire.id, who: "bob", endsAt: s.now() - 1000 } as const;
    putWire(sql, old);
    const api = apiOf(s, hooks, await login("carol"));
    const review = await api.review({ ...base(), viewer: "carol", wires: [{ id: wire.id, delete: true }] });
    putCard(sql, card("unrelated"));
    expect(api.same(review)).toBe(true);
    if (drift === "target") putCard(sql, card("app", { name: "Renamed" }));
    if (drift === "old Wire") putWire(sql, { ...old, endsAt: s.now() - 2000 });
    if (drift === "authority") putWire(sql, { ...share, asks: null });
    const person = (email: string) => ({ member: email.split("@")[0]!, generation: "2" });
    const now = drift === "generation" ? new Sessions(s.store, { ...s.auth, person }, s.now) : s;
    expect(readsSame(now, hooks, "carol" as MemberId, review, null, callOf(now, review))).toBe(false);
  });

test("keeps an owner whom the ordinary rules let in, so Pause and turning identity off still work", async ({
  api,
  base,
  hooks,
  owner,
  sql,
}) => {
  const device = { id: "trusted-device", assurance: "verified-time", actionBound: true } as const;
  hooks.methods = () => [device];
  const { asks: _, needsPasskey: __, ...scope } = owner;
  // Ana could still use her device under the full rules. The ordinary kernel cannot check one.
  const requirements = [{ kind: "verification", methods: ["trusted-device"], maxAgeMs: 0 }] as const;
  await expect(api.review({ ...base(), wires: [{ ...scope, requirements }] })).rejects.toThrow();
  expect(sql.exec("SELECT needs_passkey FROM wires WHERE id='owner'").one()["needs_passkey"]).toBe(0);
});

test("a share says which command strangers can start, and ends when another handler comes", async (f) => {
  const { s, sql, api, edit, wire, login, hooks, base } = f;
  opensToStrangers(sql, "ana");
  const to = async (who: string, more: object = {}) =>
    api.review({ ...edit(), wires: [{ ...wire, id: crypto.randomUUID(), targetId: "site", who, ...more }] });
  const starts = ({ effects }: { effects: readonly string[] }) =>
    effects.filter((text) => text.includes("can start"));
  const first = await to(KERNEL_SETS.signedIn.id);
  expect(starts(first)).toEqual([SAYS]);
  expect(starts(await to(EVERYONE_MEMBER_ID))).toEqual([
    SAYS.replace("Anyone who signs in", "Anyone on the internet"),
  ]);
  for (const quiet of [
    await to(KERNEL_SETS.signedIn.id, { level: "view" }),
    await to("bob"),
    await to("bob", { requirements: [{ kind: "approval", memberId: "carol", self: true }] }),
  ])
    expect(starts(quiet)).toEqual([]);
  sql.exec("UPDATE event_subscriptions SET spec = replace(spec, ?, 'another')", RUN);
  expect(api.same(first)).toBe(false);
  sql.exec("UPDATE event_subscriptions SET owner = 'bob'");
  for (const more of [
    { who: EVERYONE_MEMBER_ID, level: "view" },
    { level: "control", requirements: [{ kind: "approval", memberId: "ana", self: true }] },
  ] as const) {
    const wires = [{ ...wire, id: crypto.randomUUID(), targetId: "site", ...more }];
    api.save(await api.review({ ...base(), wires }));
  }
  const bob = apiOf(s, hooks, await login("bob"));
  const wires = [{ ...wire, id: crypto.randomUUID(), targetId: "site", who: EVERYONE_MEMBER_ID }];
  // Bob only proposes it, and reads no command that bob may not see.
  const proposed = await bob.review({ ...base(), viewer: "bob", wires });
  expect(proposed.effects[0]).toMatch(/So you propose it, and .* decides?\.$/);
  expect(starts(proposed)).toEqual([expect.stringMatching(/can start something/)]);
  expect(JSON.stringify(proposed)).not.toContain(RUN);
  // bob may run commands on no machine, so the handler has none whose rights would show its command.
  expect(starts(await to(EVERYONE_MEMBER_ID))).toEqual([
    "Anyone on the internet can start a command on studio that you cannot read, with a file that they upload.",
  ]);
});
