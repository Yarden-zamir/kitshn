import { copiedRows } from "./copy.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { generateKeyPair, SignJWT, exportJWK } from "jose";
import { expect, it } from "vitest";
import {
  canonicalJson,
  lookWireId,
  EVERYONE_MEMBER_ID,
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  type MemberId,
} from "@kitshn/core";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { addMemberEdge, putCard, putMember, putMeta, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { opensToStrangers, RUN, SAYS } from "./stranger-site.ts";
import { Refused, Sessions } from "../src/v3/identity/session.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import { requestAdapter } from "../src/v3/requests/adapter.ts";
import { sharingAdapter, sharingKernel, sharingRoute } from "../src/v3/sharing/adapter.ts";
import type { SharingHooks } from "../src/v3/sharing/policy.ts";
import type { V3Env } from "../src/v3/worker.ts";

/** The reason that a call throws, or null. */
const refusal = (call: () => unknown) => {
  try {
    call();
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.refusal.reason;
    throw error;
  }
};

async function fixture(storage: DurableObjectStorage) {
  const { sql } = storage;
  migrateV3(storage);
  migrateV3(storage, "activate-identity");

  sql.exec("CREATE TABLE effects(member TEXT)");
  const state = { now: 1800000000000, writes: true, fail: false, allowed: false, capable: true };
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
    changed: (_, __, member) => {
      sql.exec("INSERT INTO effects VALUES(?)", member);
      if (state.fail) throw Error("interrupted");
      return undefined;
    },
  };
  const ana = await login("ana");
  const api = sharingAdapter(s, hooks, ana);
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
  const count = () => sql.exec("SELECT * FROM effects").toArray().length;
  const actions = (auth = ana) => requestAdapter(s, sharingKernel(s, hooks), auth);
  return { s, sql, ana, api, actions, login, state, owner, base, wire, edit, count, hooks, token, keys };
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

test("commits an ordinary grant once and recovers a lost reply from private storage", async ({
  s,
  ana,
  api,
  sql,
  hooks,
  edit,
  count,
  login,
}) => {
  const p = edit();
  const review = await sharingRoute(s, hooks, ana, "sharing/review", p);
  expect(review).toMatchObject({ proposal: p });
  expect(api.commit(review)).toEqual({ state: "committed" });
  const reopened = sharingAdapter(new Sessions(s.store, s.auth, s.now), hooks, ana);
  expect(reopened.status(p.requestId)).toEqual({ state: "committed" });
  expect(reopened.commit(review)).toEqual({ state: "committed" });
  expect(
    reopened.commit({ ...review, proposal: { ...p, wires: [{ ...p.wires[0], level: "control" }] } }),
  ).toEqual({ state: "stale" });
  expect(sharingAdapter(s, hooks, await login("ana")).status(p.requestId)).toEqual({ state: "stale" });
  expect(count()).toBe(1);
  expect(JSON.stringify(copiedRows(sql))).not.toContain(p.requestId);
  const { requirements: _, ...scope } = p.wires[0]!;
  expect(api.snapshot().wires).toContainEqual({ ...scope, asks: null, needsPasskey: false });
});
test("blocks unauthorized, disabled, tampered, paused and stale edits", async ({
  s,
  api,
  sql,
  hooks,
  edit,
  count,
  login,
  state,
}) => {
  const bob = sharingAdapter(s, hooks, await login("bob"));
  expect(bob.snapshot()).toMatchObject({ wires: [], manageTrust: false, extendedWrites: false });
  await expect(bob.review({ ...edit(), viewer: "bob" })).rejects.toMatchObject(because("target-gone"));
  await expect(bob.review(edit())).rejects.toMatchObject(because("another-account"));
  const review = await api.review(edit());
  expect(api.commit({ ...review, effects: ["different"] }).state).toBe("stale");
  state.writes = false;
  expect(api.snapshot().extendedWrites).toBe(false);
  expect(api.commit(review).state).toBe("stale");
  state.writes = true;
  putMeta(sql, "pause_mode", "pause");
  expect(api.commit(review).state).toBe("stale");
  putMeta(sql, "pause_mode", "off");
  putCard(sql, card("app", { name: "Updated" }));
  expect(api.commit(review).state).toBe("stale");
  expect(count()).toBe(0);
});
test("rolls back interruption and refuses lockout, duplicate grants and legacy fields", async ({
  api,
  sql,
  state,
  edit,
  count,
  base,
  wire,
}) => {
  const refused = (change: object) => expect(api.review({ ...base(), wires: [change] })).rejects;
  await refused({ id: "owner", delete: true }).toMatchObject(because("last-owner"));
  await refused({ ...wire, asks: null }).toMatchObject(because("malformed"));
  const review = await api.review(edit());
  state.fail = true;
  expect(() => api.commit(review)).toThrow("interrupted");
  expect(count()).toBe(0);
  expect(identitySnapshot(sql).wires).toHaveLength(1);
  state.fail = false;
  expect(api.commit(review).state).toBe("committed");
  await refused({ ...wire, id: crypto.randomUUID() }).toMatchObject(because("already-shared"));
  const remove = await api.review({ ...base(), wires: [{ id: wire.id, delete: true }] });
  expect(api.commit(remove).state).toBe("committed");
  expect(identitySnapshot(sql).wires).toHaveLength(1);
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
    expect.stringMatching(
      /^Kim gets control on Room Garden · without an end · Approval by ana.* \+ Approval by bob/,
    ),
    "This also covers what somebody puts into Room Garden later.",
    'Kim gains control on Room Garden, "Old shed", "Trip planner".',
  ]);
  expect(JSON.stringify(given.effects)).not.toContain(share.id);
  expect(api.commit(given).state).toBe("committed");
  const weaker = await api.review({ ...base(), wires: [{ ...share, level: "use" }] });
  expect(weaker.effects).toContain(
    'Kim goes from control to use on Room Garden, "Old shed", "Trip planner".',
  );
  const plain = { ...wire, id: crypto.randomUUID(), who: "kim", targetId: "trip", level: "control" };
  const second = await api.review({ ...base(), wires: [plain] });
  expect(second.effects).toContain('Kim also has control through another share on "Trip planner".');
  expect(api.commit(second).state).toBe("committed");
  const gone = await api.review({ ...base(), wires: [{ id: share.id, delete: true }] });
  expect(gone.effects).toContain('Kim loses control on Room Garden, "Old shed".');
  expect(gone.effects).toContain('Kim keeps control through another share on "Trip planner".');
});
test("checks recipient capability again and reports lost external routes", async ({
  api,
  state,
  base,
  wire,
  count,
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
  expect(api.commit(review).state).toBe("stale");
  expect(count()).toBe(0);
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
  expect(effects).toContain(
    "Trust ci · ci.example.org · built · app · at most 30 seconds old · RS256 · " +
      canonicalJson(pin.publicKey),
  );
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
  const bob = sharingAdapter(s, hooks, await login("bob"));
  await expect(
    bob.review({ ...base(), viewer: "bob", trust: { defaultAgeMs: 60000, providers: [] } }),
  ).rejects.toMatchObject(because("owners-only"));
  putMeta(sql, "pause_mode", "pause");
  await at(wire).toMatchObject(because("paused"));
  putMeta(sql, "pause_mode", "off");
  state.writes = false;
  await at(wire).toMatchObject(because("switched-off"));
});
test("requests fresh proof again after Access expiry and consumes only on exact retry", async ({
  actions,
  api,
  owner,
  sql,
  edit,
  state,
  count,
  token,
}) => {
  putWire(sql, { ...owner, needsPasskey: true });
  const review = await api.review(edit());
  const result = api.commit(review);
  expect(result.state).toBe("pending");
  const id = result.parent!;
  const prove = async () => {
    const client = actions();
    const row = client.read(id)!.rows.find((r) => r.actions.includes("verify"))!;
    const response = { requestId: id, rowId: row.id, nonce: row.nonce!, action: "verify" } as const;
    const { nonce } = client.issueProof(response, "access");
    await client.submitProof(response, nonce, { method: "access", token: await token("ana", "step") });
  };
  await prove();
  state.now += 600000;
  expect(api.commit(review).state).toBe("pending");
  expect(count()).toBe(0);
  await prove();
  expect(api.commit(review).state).toBe("committed");
  expect(api.commit(review).state).toBe("committed");
  expect(count()).toBe(1);
});

it("recovers an exact receipt after eviction and rejects another login", async () => {
  const stub = (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
  const f = await runInDurableObject(stub, async (_, { storage }) => {
    const f = await fixture(storage);
    const review = await f.api.review(f.edit());
    f.api.commit(review);
    return { review, hooks: f.hooks, auth: f.s.auth, now: f.s.now, ana: f.ana };
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, (_, { storage }) => {
    const api = sharingAdapter(new Sessions(storage, f.auth, f.now), f.hooks, f.ana);
    expect(api.status(f.review.proposal.requestId)).toEqual({ state: "committed" });
    expect(api.commit(f.review)).toEqual({ state: "committed" });
    expect(storage.sql.exec("SELECT * FROM effects").toArray()).toHaveLength(1);
  });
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
  const api = sharingAdapter(s, hooks, await login("carol"));
  const edit = () => ({ ...base(), viewer: "carol", wires: [wire] });
  await expect(api.review(edit())).rejects.toThrow();
  putWire(sql, { ...owner, id: "share", who: "carol", targetKind: "card", targetId: "app" });
  putWire(sql, { ...owner, id: wire.id, who: "bob", targetKind: "card", targetId: "other" });
  await expect(api.review(edit())).rejects.toThrow();
  putWire(sql, { ...owner, id: "old", who: "carol", targetKind: "card", targetId: "other" });
  expect(api.commit(await api.review(edit())).state).toBe("committed");
});
test("keeps a look inside as it was approved: nobody passes it on, and it can only go", async ({
  api,
  s,
  hooks,
  sql,
  login,
  owner,
  wire,
  base,
  state,
}) => {
  const card = { targetKind: "card", targetId: "app" } as const;
  const [ops, endsAt] = [["jobs.list"], state.now + 3_600_000];
  putWire(sql, { ...owner, id: "read", who: "carol", ops: ["state.read"] });
  putWire(sql, { ...owner, ...card, id: "share", who: "carol", ops: ["wire.set", "wire.delete"] });
  const look = lookWireId("request");
  putWire(sql, { ...owner, ...card, id: look, who: "carol", ops, endsAt });
  const carol = sharingAdapter(s, hooks, await login("carol"));
  const give = { ...wire, who: "bob", ops, endsAt };
  const passOn = () => carol.review({ ...base(), viewer: "carol", wires: [give] });
  await expect(passOn()).rejects.toThrow();
  await expect(
    api.review({ ...base(), wires: [{ ...give, id: look, who: "carol", endsAt: null }] }),
  ).rejects.toMatchObject(because("look-stays"));
  const { effects } = await api.review({ ...base(), wires: [{ id: look, delete: true }] });
  expect(effects.join(" ")).toContain("no longer looks inside");
  // The same share without the look can be passed on.
  putWire(sql, { ...owner, ...card, id: "own", who: "carol", ops, endsAt });
  await expect(passOn()).resolves.toBeDefined();
});
test("demands a separate decision from an independently authorized approver", async ({
  s,
  hooks,
  sql,
  login,
  owner,
  wire,
  base,
  actions,
  count,
}) => {
  putWire(sql, { ...owner, id: "read", who: "carol", ops: ["state.read"] });
  putWire(sql, { ...owner, id: "share", who: "carol", targetKind: "card", targetId: "app", asks: "ana" });
  const carol = await login("carol");
  const api = sharingAdapter(s, hooks, carol);
  const review = await api.review({
    ...base(),
    viewer: "carol",
    wires: [{ ...wire, requirements: [{ kind: "approval", memberId: "ana", self: true }] }],
  });
  const pending = api.commit(review);
  expect(pending.state).toBe("pending");
  const requestId = pending.parent!;
  const row = actions()
    .read(requestId)!
    .rows.find((r) => r.actions.includes("approve"))!;
  const answer = { requestId, rowId: row.id, nonce: row.nonce!, action: "approve" } as const;
  expect(refusal(() => actions(carol).answer(answer))).toBe("not-an-approver");
  expect(actions().answer(answer)).toBe(true);
  expect(count()).toBe(0);
  expect(api.commit(review).state).toBe("committed");
  expect(count()).toBe(1);
});

test("an exact sharing retry after login loss preserves approvals across unrelated revisions and rollback", async ({
  s,
  sql,
  hooks,
  login,
  actions,
  base,
  wire,
  owner,
  state,
  count,
}) => {
  putWire(sql, { ...owner, id: "read", who: "carol", ops: ["state.read"] });
  putWire(sql, { ...owner, id: "share", who: "carol", targetKind: "card", targetId: "app", asks: "ana" });
  const original = await login("carol");
  const api = sharingAdapter(s, hooks, original);
  const replacement = sharingAdapter(s, hooks, await login("carol"));
  const proposal = () => ({
    ...base(),
    viewer: "carol",
    wires: [{ ...wire, requirements: [{ kind: "approval", memberId: "ana", self: true }] }],
  });
  const review = await api.review(proposal());
  const unsubmitted = await api.review(proposal());
  expect(replacement.commit(review).state).toBe("stale");
  const { parent } = api.commit(review);
  const row = actions()
    .read(parent!)!
    .rows.find((r) => r.actions.includes("approve"))!;
  expect(actions().answer({ requestId: parent!, rowId: row.id, nonce: row.nonce!, action: "approve" })).toBe(
    true,
  );
  const expiry = () =>
    sql.exec("SELECT expires_at FROM request_parents WHERE id=?", parent!).one().expires_at;
  const deadline = expiry();
  putCard(sql, card("other"));
  expect(api.commit(unsubmitted).state).toBe("stale");
  sql.exec("DELETE FROM auth_sessions WHERE id=?", original.login.sessionRef);
  expect(actions().read(parent!)?.state).toBe("ready");
  expect(
    replacement.commit({ ...review, proposal: { ...review.proposal, requestId: crypto.randomUUID() } }).state,
  ).toBe("stale");
  expect(replacement.commit({ ...review, effects: [] }).state).toBe("stale");
  state.fail = true;
  expect(() => replacement.commit(review)).toThrow("interrupted");
  expect(count()).toBe(0);
  expect(sql.exec("SELECT session FROM sharing_receipts WHERE parent=?", parent!).one().session).toBe(
    original.login.sessionRef,
  );
  state.fail = false;
  expect(replacement.commit(review).state).toBe("committed");
  expect(replacement.commit(review).state).toBe("committed");
  expect(expiry()).toBe(deadline);
  expect(count()).toBe(1);
  expect(sharingAdapter(s, hooks, await login("carol")).commit(review).state).toBe("stale");
});

for (const drift of ["target", "old Wire", "authority", "generation"] as const)
  test(
    "a frozen sharing edit refuses changed " + drift,
    async ({ s, sql, hooks, owner, wire, base, actions, login, count, token }) => {
      putWire(sql, { ...owner, id: "read", who: "carol", ops: ["state.read"] });
      const share = {
        ...owner,
        id: "share",
        who: "carol",
        targetKind: "card",
        targetId: "app",
        asks: "ana",
      } as const;
      putWire(sql, share);
      const old = {
        ...owner,
        id: wire.id,
        who: "bob",
        targetKind: "card",
        targetId: "app",
        endsAt: s.now() - 1000,
      } as const;
      putWire(sql, old);
      const api = sharingAdapter(s, hooks, await login("carol"));
      const review = await api.review({ ...base(), viewer: "carol", wires: [{ id: wire.id, delete: true }] });
      const { parent } = api.commit(review);
      const row = actions()
        .read(parent!)!
        .rows.find((r) => r.actions.includes("approve"))!;
      expect(
        actions().answer({ requestId: parent!, rowId: row.id, nonce: row.nonce!, action: "approve" }),
      ).toBe(true);
      if (drift === "target") putCard(sql, card("app", { name: "Renamed" }));
      if (drift === "old Wire") putWire(sql, { ...old, endsAt: s.now() - 2000 });
      if (drift === "authority") putWire(sql, { ...share, asks: null });
      if (drift === "generation") {
        const next = new Sessions(
          s.store,
          { ...s.auth, person: (email) => ({ member: email.split("@")[0]!, generation: "2" }) },
          s.now,
        );
        const renewed = await next.authenticate(await token("carol"));
        const actor = {
          identity: { memberId: "carol" as MemberId, plugin: null, preview: false },
          login: { sessionRef: renewed.session.id, device: "Web" },
        };
        expect(sharingAdapter(next, hooks, actor).commit(review).state).toBe("stale");
        expect(requestAdapter(next, sharingKernel(next, hooks), actor).read(parent!)).toBeNull();
      } else expect(api.commit(review).state).toBe("stale");
      expect(count()).toBe(0);
    },
  );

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
  expect(api.commit(first).state).toBe("stale");
  // Bob would need ana's approval, so nobody but the sender ever reads such a review.
  sql.exec("UPDATE event_subscriptions SET owner = 'bob'");
  for (const more of [
    { who: EVERYONE_MEMBER_ID, level: "view" },
    { level: "control", requirements: [{ kind: "approval", memberId: "ana", self: true }] },
  ] as const) {
    const wires = [{ ...wire, id: crypto.randomUUID(), targetId: "site", ...more }];
    expect(api.commit(await api.review({ ...base(), wires })).state).toBe("committed");
  }
  const bob = sharingAdapter(s, hooks, await login("bob"));
  const wires = [{ ...wire, id: crypto.randomUUID(), targetId: "site", who: EVERYONE_MEMBER_ID }];
  await expect(bob.review({ ...base(), viewer: "bob", wires })).rejects.toMatchObject({
    refusal: { reason: "more-than-you-hold" },
  });
  // bob may run commands on no machine, so the handler has none whose rights would show its command.
  expect(starts(await to(EVERYONE_MEMBER_ID))).toEqual([
    "Anyone on the internet can start a command on studio that you cannot read, with a file that they upload.",
  ]);
});
