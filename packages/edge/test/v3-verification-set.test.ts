// How people verify is a setting that `verification.set` changes, by the same rules as every other change.
import { CHANGED_SINCE_READ, KITSHN_ROOM_ID, type MemberId } from "@kitshn/core";
import { expect, it } from "vitest";
import { trustSettings, type TrustSettings } from "../src/v3/db/identity-store.ts";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
import { easesTrust, trustLines } from "../src/v3/sharing/trust.ts";
import { accessToken } from "./access.ts";
import { scenario as withLogins, verification } from "./identity-login.ts";
import { type Fixture, approval, both, plainScenario, scenario, TWO } from "./two-approvals.ts";

const HOUR = 3_600_000;
const CI = {
  id: "ci",
  issuer: "https://ci.example.com",
  predicate: "passed",
  subject: "app",
  maxLifetimeMs: 600_000,
  algorithm: "EdDSA",
  publicKey: { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" },
} as const;
const age = (f: Fixture) => trustSettings(f.sql).defaultAgeMs;
const set = (f: Fixture, who: string, input: object) => f.own(who, "verification.set", input);
/** Kim may do everything here, each time that owner and jo approve, who may do it alone. */
const kimAsksTwo = (f: Fixture) => {
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
  f.shareAll([{ id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: TWO }]);
};
const says = async (f: Fixture, id: string) =>
  (await f.view("jo", id))!.decision!.lines.map(({ kind, text }) => [kind, text]);

scenario("whoever controls all of kitshn changes it at once, and History says so", async (f) => {
  const done = await set(f, "owner", { defaultAgeMs: HOUR });
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
  expect(age(f)).toBe(HOUR);
  expect((await set(f, "owner", { defaultAgeMs: 1 })).error!.message).toMatch(/login ended/);
  f.newLogin("owner");
  const undo = await f.own("owner", "change.undo", { changeId: done.data.changeId });
  expect(undo.error!.message).toBe("Change the settings for verification again instead.");
  expect(await set(f, "owner", { defaultAgeMs: HOUR })).toMatchObject({
    ok: false,
    error: { code: "refused" },
  });
});
scenario("nobody else changes it, and an empty change is none", async (f) => {
  const before = age(f);
  for (const who of ["jo", "kim", "bot"])
    expect((await f.op(who, "verification.set", { defaultAgeMs: HOUR })).ok).toBe(false);
  expect((await set(f, "owner", {})).ok).toBe(false);
  expect(age(f)).toBe(before);
});
scenario("whoever needs approvals asks for it, and the last one makes it", async (f) => {
  kimAsksTwo(f);
  const send = () => set(f, "kim", { defaultAgeMs: 48 * HOUR });
  const asked = await send();
  expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
  const { askId } = asked;
  await both(f, askId);
  await f.settle();
  expect(age(f)).toBe(48 * HOUR);
  f.newLogin("kim");
  const again = await send();
  expect(again, JSON.stringify(again)).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
  expect((await f.own("kim", "ask.read", { askId })).data).toMatchObject({ nextAction: { kind: "done" } });
});
plainScenario("a request says first what gets easier", async (f) => {
  kimAsksTwo(f);
  const ask = async (input: object) => says(f, (await set(f, "kim", input)).askId!);
  const longer = await ask({ defaultAgeMs: 48 * HOUR });
  expect(longer).toContainEqual([
    "decides",
    expect.stringMatching(/^A passkey counts for 48 hours instead of /),
  ]);
  const shorter = await ask({ defaultAgeMs: 60_000 });
  expect(shorter).toContainEqual([
    "change",
    expect.stringMatching(/^A passkey counts for 1 minute instead of /),
  ]);
  expect(shorter.some(([kind]) => kind === "decides")).toBe(false);
});
scenario("an open request goes on, unless a verification counts for it", async (f) => {
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
  f.shareAll([
    { id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: TWO },
    {
      id: "bots",
      targetId: "garden",
      who: "bot",
      requirements: [approval("jo"), { ...verification, maxAgeMs: null }] as never,
    },
  ]);
  const ask = (who: string) => f.op(who, "room.rename", { roomId: "garden", name: "Orchard" });
  const [kim, bot] = [await ask("kim"), await ask("bot")];
  for (const { askId } of [kim, bot]) expect((await f.view("jo", askId!))?.state).toBe("pending");
  expect(await set(f, "owner", { defaultAgeMs: HOUR })).toMatchObject({ ok: true });
  for (const who of ["jo", "owner"]) f.newLogin(who);
  expect((await f.view("jo", bot.askId!))?.state ?? "stale").toBe("stale");
  await both(f, kim.askId!);
  expect(await ask("kim")).toMatchObject({ ok: true });
});
scenario("no change keeps out the last owner", async (f) => {
  f.sql.exec("UPDATE wires SET needs_passkey=1 WHERE who='owner'");
  const before = age(f);
  const answer = await set(f, "owner", { defaultAgeMs: 0 });
  expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
  expect(answer.error!.message).toMatch(/full control/);
  expect(age(f)).toBe(before);
});
scenario("it ends when access changed after the person read it", async (f) => {
  const { viewer, revision } = await f.identity<Record<string, string>>("owner", "sharing/snapshot", {});
  const trust = { defaultAgeMs: HOUR, providers: [] };
  const proposal = { viewer, revision, requestId: crypto.randomUUID(), trust };
  const read = await f.identity<{ reviewKey: string }>("owner", "sharing/review", proposal);
  const send = (reviewKey: string) =>
    set(f, "owner", {
      input: { defaultAgeMs: HOUR },
      reviewedWire: { viewerId: "owner", review: { proposal, reviewKey } },
    });
  expect(await send("other")).toMatchObject({ ok: false, error: { message: CHANGED_SINCE_READ } });
  expect(await send(read.reviewKey)).toMatchObject({ ok: true });
});
scenario("a key that does not fit its algorithm is refused", async (f) => {
  for (const publicKey of [{ kty: "OKP" }, { ...CI.publicKey, x: "short" }, { ...CI.publicKey, d: "x" }])
    expect(await set(f, "owner", { trust: [{ ...CI, publicKey }] })).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("public key") },
    });
});
scenario("an issuer comes and goes by its ID, and the others stay", async (f) => {
  f.trust([CI]);
  const other = { ...CI, id: "lab" };
  const ids = () => trustSettings(f.sql).providers.map(({ id }) => id);
  const done = await set(f, "owner", { trust: [other] });
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
  expect(ids()).toEqual(["ci", "lab"]);
  f.newLogin("owner");
  expect(await set(f, "owner", { remove: ["ci"] })).toMatchObject({ ok: true });
  expect(ids()).toEqual(["lab"]);
});
withLogins("the change ends every login, and each new one needs what every sign-in needs", async (f) => {
  const [mine, other, jo] = [await f.login("owner", true), await f.login("owner"), await f.login("jo", true)];
  const { revision } = await f.snapshot();
  const trust = { defaultAgeMs: HOUR, providers: [] };
  const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), trust };
  const read = await (await mine.post("sharing/review", proposal)).json();
  expect(await mine.confirm(read)).toMatchObject({ state: "committed" });
  // Also the one that made the change. A page that only looks gets no new one by that.
  for (const each of [mine, other, jo])
    for (const path of ["refresh", "inbox"]) {
      const answer = await each.post(path);
      expect([answer.status, await answer.json()]).toMatchObject([403, { error: { reason: "signed-out" } }]);
    }
  const logins = () => f.sql.exec("SELECT member FROM auth_sessions WHERE active=1").toArray();
  const before = logins();
  // A new one needs a login at Cloudflare that counts, whoever asks and whatever cookie they bring.
  const step = await accessToken("step", { email: "owner@example.com" });
  const late = { issuedAt: 1_000_000_000, expiresAt: 1_000_000_600 };
  const old = await accessToken("admin", { email: "owner@example.com" }, late);
  for (const token of [step, old, "", "x.y.z"]) {
    const headers = { "cf-access-jwt-assertion": token };
    expect((await mine.post("capabilities", { version: 1 }, headers)).status, token).toBeGreaterThan(399);
  }
  expect(logins()).toEqual(before);
  const again = await mine.post("capabilities", { version: 1 });
  expect([again.status, again.headers.has("set-cookie")]).toEqual([200, true]);
  // Nobody else has one by that.
  for (const each of [other, jo]) expect((await each.post("refresh")).status).toBe(403);
});
withLogins("a passkey from before the change does not count for the login after it", async (f) => {
  await f.grant([verification]);
  const verify = async (sam: Awaited<ReturnType<typeof f.login>>, askId: string) => {
    const response = await sam.action(askId, "verify");
    const { nonce } = await (
      await sam.post("challenge", { response, purpose: "access" })
    ).json<{ nonce: string }>();
    await sam.post("/op/passkey/identity/respond", { response, purpose: "access", nonce });
  };
  const rename = async (sam: Awaited<ReturnType<typeof f.login>>, name: string, askId?: string) =>
    (await sam.op("room.rename", { roomId: "garden", name }, askId, name)).json<{
      ok: boolean;
      askId?: string;
    }>();
  const sam = await f.login("sam", true);
  const { askId } = await rename(sam, "One");
  await verify(sam, askId!);
  expect(await rename(sam, "One", askId)).toMatchObject({ ok: true });
  // The passkey still counts for this login.
  expect(await rename(sam, "Two")).toMatchObject({ ok: true });
  const done = await f.admin.op("verification.set", { defaultAgeMs: HOUR });
  expect(await done.json()).toMatchObject({ ok: true });
  const next = await f.login("sam", true);
  expect(await rename(next, "Three")).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(f.room()).toBe("Two");
});
/** The same settings, shorter and longer than now. */
const [SHORTER, LONGER] = [{ defaultAgeMs: 60_000 }, { defaultAgeMs: 48 * HOUR }];
for (const [name, share] of [
  ["for a while", () => ({ endsAt: Date.now() + HOUR })],
  ["only for this operation", () => ({ ops: ["verification.set"] })],
] as const)
  scenario(`whoever controls kitshn ${name} makes nothing easier alone, and an owner decides`, async (f) => {
    f.grant(KITSHN_ROOM_ID, "kim", { id: "kims", ...share() });
    // Their own share would follow it.
    f.shareAll([{ id: "own", targetId: "shed", who: "kim", requirements: [verification] }]);
    const before = age(f);
    const asked = await set(f, "kim", LONGER);
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(age(f)).toBe(before);
    const lines = (await f.view("owner", asked.askId!))!.decision!.lines.map(({ text }) => text);
    expect(lines).toContain("An owner decides, because kim holds less than this changes.");
    expect(await f.approve("owner", asked.askId)).toEqual({ accepted: true });
    await f.settle();
    expect(age(f)).toBe(LONGER.defaultAgeMs);
    f.newLogin("kim");
    expect(await set(f, "kim", SHORTER)).toMatchObject({ ok: true });
  });
scenario("the review of the settings says who decides, as the call then asks them", async (f) => {
  const review = async (who: string, change: object) => {
    const { viewer, revision, trust, changesTrust } = await f.identity<Record<string, never>>(
      who,
      "sharing/snapshot",
      {},
    );
    const proposal = {
      viewer,
      revision,
      requestId: crypto.randomUUID(),
      trust: Object.assign({}, trust, change),
    };
    const read = await f.identity<{ effects?: string[]; reviewKey: string }>(who, "sharing/review", proposal);
    return {
      changesTrust,
      read,
      reviewedWire: { viewerId: who, review: { proposal, reviewKey: read.reviewKey } },
    };
  };
  f.grant(KITSHN_ROOM_ID, "jo", { id: "sees", ops: ["state.read"] });
  const nobody = await review("jo", LONGER);
  expect([nobody.changesTrust, nobody.read.effects]).toEqual([false, undefined]);
  f.grant(KITSHN_ROOM_ID, "kim", { id: "kims", endsAt: Date.now() + HOUR });
  const shorter = await review("kim", SHORTER);
  expect([shorter.changesTrust, shorter.read.effects?.some((each) => each.includes("propose"))]).toEqual([
    true,
    false,
  ]);
  const longer = await review("kim", LONGER);
  expect(longer.read.effects?.[0]).toMatch(/So you propose it, and an owner decides\.$/);
  const asked = await set(f, "kim", { input: LONGER, reviewedWire: longer.reviewedWire });
  expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
  await f.approve("owner", asked.askId);
  await f.settle();
  expect(age(f)).toBe(LONGER.defaultAgeMs);
});
it("names each change that lets more count by the settings themselves, and the lines follow it", () => {
  const issuer = CI as unknown as TrustSettings["providers"][number];
  const before: TrustSettings = { defaultAgeMs: HOUR, providers: [issuer] };
  const like = (more: object) => ({ ...before, providers: [{ ...issuer, ...more }] }) as TrustSettings;
  const eases: Record<string, TrustSettings> = {
    "a longer default": { ...before, defaultAgeMs: HOUR + 1 },
    "a new issuer": { ...before, providers: [issuer, { ...issuer, id: "lab" }] },
    "the same issuer with another ID": like({ id: "lab" }),
    "a longer time": like({ maxLifetimeMs: CI.maxLifetimeMs + 1 }),
    "another address": like({ issuer: "https://other.example.com" }),
    "another claim": like({ predicate: "ran" }),
    "another subject": like({ subject: "all" }),
    "another algorithm": like({ algorithm: "ES256" }),
    "another key": like({ publicKey: { ...CI.publicKey, x: "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw" } }),
    "another key and a shorter time": like({ publicKey: { ...CI.publicKey, x: "other" }, maxLifetimeMs: 1 }),
    "a shorter default and a new issuer": { defaultAgeMs: 0, providers: [issuer, { ...issuer, id: "lab" }] },
  };
  const not: Record<string, TrustSettings> = {
    nothing: before,
    "a shorter default": { ...before, defaultAgeMs: 0 },
    "no issuer any more": { ...before, providers: [] },
    "a shorter time": like({ maxLifetimeMs: 1 }),
  };
  for (const [cases, expected] of [
    [eases, true],
    [not, false],
  ] as const)
    for (const [name, after] of Object.entries(cases)) {
      expect(easesTrust(before, after), name).toBe(expected);
      expect(
        trustLines(before, after, []).some(({ kind }) => kind === "decides"),
        name,
      ).toBe(expected);
    }
});
scenario("nobody replaces the key of an issuer whose checks they need themselves", async (f) => {
  f.trust([CI]);
  f.grant(KITSHN_ROOM_ID, "bot", { id: "bots", ops: ["verification.set"] });
  const mine = { ...CI, publicKey: { ...CI.publicKey, x: "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw" } };
  expect(await f.op("bot", "verification.set", { trust: [mine] })).toMatchObject({
    askId: expect.any(String),
  });
  expect(trustSettings(f.sql).providers).toEqual([CI]);
});
scenario("a share for all of kitshn that needs a passkey asks for it first", async (f) => {
  f.grant(KITSHN_ROOM_ID, "kim", { id: "all", needsPasskey: true });
  f.grant(KITSHN_ROOM_ID, "kim", { id: "this", ops: ["verification.set"] });
  const before = age(f);
  expect((await set(f, "kim", LONGER)).ok).toBe(false);
  expect(age(f)).toBe(before);
});
plainScenario("a request says that a time is too short for a passkey login", async (f) => {
  kimAsksTwo(f);
  expect(await says(f, (await set(f, "kim", SHORTER)).askId!)).toContainEqual([
    "change",
    expect.stringMatching(/^That is too short for a passkey login/),
  ]);
});
scenario("more issuers than kitshn can keep are refused in words", async (f) => {
  const some = (from: number) => Array.from({ length: 100 }, (_, i) => ({ ...CI, id: `ci${from + i}` }));
  expect(await set(f, "owner", { trust: some(0) })).toMatchObject({ ok: true });
  f.newLogin("owner");
  expect(await set(f, "owner", { trust: some(100) })).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("at most 128 issuers") },
  });
});
scenario("a call that does something else than its review is refused", async (f) => {
  const send = async (edit: object, op: string, input: object) => {
    const { viewer, revision } = await f.identity<Record<string, string>>("owner", "sharing/snapshot", {});
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), ...edit };
    const { reviewKey } = await f.identity<{ reviewKey: string }>("owner", "sharing/review", proposal);
    expect(reviewKey).toEqual(expect.any(String));
    const { ok, error } = await f.own("owner", op, {
      input,
      reviewedWire: { viewerId: "owner", review: { proposal, reviewKey } },
    });
    return ok || error!.message;
  };
  const share = { targetKind: "card", targetId: "app", level: "use", ops: null, endsAt: null } as const;
  f.shareAll([
    { ...share, id: "one", who: "kim", requirements: TWO },
    { ...share, id: "two", who: "jo", requirements: TWO },
  ]);
  const remove = { wires: [{ id: "one", delete: true }] };
  expect(await send(remove, "wire.delete", { wireId: "two" })).toBe(CHANGED_SINCE_READ);
  const wire = { ...share, targetId: "site", who: "kim", requirements: [] };
  const add = { wires: [{ ...wire, id: crypto.randomUUID() }] };
  for (const other of [
    { level: "control" },
    { who: "jo" },
    { targetId: "api" },
    { endsAt: Date.now() + HOUR },
  ])
    expect(await send(add, "wire.set", { ...wire, ...other, wireId: null })).toBe(CHANGED_SINCE_READ);
  const trust = { trust: { ...SHORTER, providers: [] } };
  expect(await send(trust, "verification.set", LONGER)).toBe(CHANGED_SINCE_READ);
  // And each of them as its person read it. The page writes the conditions in the plain way where it can.
  expect(await send(remove, "wire.delete", { wireId: "one" })).toBe(true);
  const { requirements: _, ...plain } = wire;
  expect(await send(add, "wire.set", { ...plain, asks: null, needsPasskey: false, wireId: null })).toBe(true);
  expect(await send(trust, "verification.set", SHORTER)).toBe(true);
});
scenario("nobody is asked for a change that cannot work", async (f) => {
  kimAsksTwo(f);
  for (const input of [{ defaultAgeMs: age(f) }, { remove: ["none"] }])
    expect(await set(f, "kim", input)).toMatchObject({ ok: false, error: { code: "refused" } });
  f.flags.issuers = false;
  for (const who of ["kim", "owner"]) {
    const answer = await set(f, who, { trust: [CI] });
    expect(answer.askId).toBeUndefined();
    expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
  }
  expect(trustSettings(f.sql).providers).toEqual([]);
});
scenario("while nobody knows whether the passkey login works, the settings stay", async (f) => {
  f.flags.passkeys = false;
  expect(await set(f, "owner", LONGER)).toMatchObject({ ok: false, error: { code: "refused" } });
  f.flags.passkeys = true;
  expect(await set(f, "owner", LONGER)).toMatchObject({ ok: true });
});
scenario("what one person read is no review for another", async (f) => {
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
  const { viewer, revision } = await f.identity<Record<string, string>>("owner", "sharing/snapshot", {});
  const proposal = { viewer, revision, requestId: crypto.randomUUID(), trust: { ...LONGER, providers: [] } };
  const { reviewKey } = await f.identity<{ reviewKey: string }>("owner", "sharing/review", proposal);
  for (const viewerId of ["owner", "jo"])
    expect(
      await set(f, "jo", { input: LONGER, reviewedWire: { viewerId, review: { proposal, reviewKey } } }),
    ).toMatchObject({ ok: false, error: { message: CHANGED_SINCE_READ } });
});
scenario("a view that may only do this makes nothing easier, whoever uses it", async (f) => {
  const view = "view:map" as MemberId;
  const through = (input: object) => f.own("owner", "verification.set", input, { view });
  f.shareAll([
    { id: view, targetId: KITSHN_ROOM_ID, who: view, ops: ["verification.set"], requirements: [] },
  ]);
  const before = age(f);
  expect(await through(LONGER)).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringContaining("may not") },
  });
  expect(age(f)).toBe(before);
  expect(await through(SHORTER)).toMatchObject({ ok: true });
});
scenario("a guard that names neither the old share nor a review is none", async (f) => {
  f.grant("garden", "kim", { id: "kims" });
  const reviewedWire = { viewerId: "owner" };
  expect(await f.own("owner", "wire.delete", { input: { wireId: "kims" }, reviewedWire })).toMatchObject({
    ok: false,
    error: { code: "invalid" },
  });
  expect(await set(f, "owner", { input: SHORTER, reviewedWire })).toMatchObject({ ok: false });
});
scenario("an approver who holds less is not asked in vain: an owner decides at once", async (f) => {
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos", ops: ["verification.set"] });
  f.shareAll([{ id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [approval("jo")] }]);
  const asked = await set(f, "kim", LONGER);
  expect((await f.view("kim", asked.askId!))!.rows).toMatchObject([{ label: "an owner" }]);
  // Nothing gets easier by this one, so jo decides.
  expect((await f.view("kim", (await set(f, "kim", SHORTER)).askId!))!.rows).toMatchObject([{ label: "jo" }]);
  // Jo holds all of it now, and decides on both.
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
  const later = await set(f, "kim", { defaultAgeMs: 24 * HOUR });
  expect((await f.view("kim", later.askId!))!.rows).toMatchObject([{ label: "jo" }]);
  await f.approve("jo", later.askId);
  await f.settle();
  expect(age(f)).toBe(24 * HOUR);
});
scenario(
  "whoever is no owner changes only the time, and the issuers that they do not see stay",
  async (f) => {
    f.trust([CI]);
    // Kim sees the whole map, and holds it for an hour.
    f.grant(KITSHN_ROOM_ID, "kim", { id: "kims", endsAt: Date.now() + HOUR });
    const { viewer, revision, trust } = await f.identity<Record<string, never>>(
      "kim",
      "sharing/snapshot",
      {},
    );
    expect(trust).toMatchObject({ providers: [] });
    const read = async (providers: readonly object[]) => {
      const proposal = { viewer, revision, requestId: crypto.randomUUID(), trust: { ...SHORTER, providers } };
      return {
        proposal,
        ...(await f.identity<{ effects?: string[]; reviewKey: string }>("kim", "sharing/review", proposal)),
      };
    };
    const { proposal, reviewKey, effects } = await read([]);
    expect(effects!.join(" ")).not.toContain("ci");
    expect((await read([{ ...CI, id: "mine" }])).effects).toBeUndefined();
    const reviewedWire = { viewerId: "kim", review: { proposal, reviewKey } };
    expect(await set(f, "kim", { input: SHORTER, reviewedWire })).toMatchObject({ ok: true });
    expect(trustSettings(f.sql).providers).toEqual([CI]);
  },
);
scenario("nobody gives their passkey only to hear that an owner decides", async (f) => {
  f.shareAll([
    {
      id: "kims",
      targetId: KITSHN_ROOM_ID,
      who: "kim",
      ops: ["verification.set"],
      requirements: [verification],
    },
  ]);
  const asked = await set(f, "kim", LONGER);
  expect((await f.view("kim", asked.askId!))!.rows).toMatchObject([{ label: "an owner" }]);
});
scenario("the review of the settings names the passkey that comes first", async (f) => {
  f.grant(KITSHN_ROOM_ID, "kim", { id: "all", needsPasskey: true });
  f.grant(KITSHN_ROOM_ID, "kim", { id: "this", ops: ["verification.set"] });
  const { viewer, revision, trust } = await f.identity<Record<string, never>>("kim", "sharing/snapshot", {});
  const requestId = crypto.randomUUID();
  const says = async (change: object) => {
    const proposal = { viewer, revision, requestId, trust: Object.assign({}, trust, change) };
    const { effects } = await f.identity<{ effects: string[] }>("kim", "sharing/review", proposal);
    return effects.filter((each) => each.startsWith("Required "));
  };
  expect(await says(LONGER)).toEqual(["Required verification · Passkey login at Cloudflare · 10 minutes"]);
  expect(await says(SHORTER)).toEqual([]);
});
scenario("the review of the settings names the group where one of it holds enough", async (f) => {
  putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
  for (const who of ["jo", "owner"]) addMemberEdge(f.sql, "team", who);
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos", ops: ["verification.set"] });
  f.shareAll([{ id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [approval("team")] }]);
  const { viewer, revision, trust } = await f.identity<Record<string, never>>("kim", "sharing/snapshot", {});
  const proposal = {
    viewer,
    revision,
    requestId: crypto.randomUUID(),
    trust: Object.assign({}, trust, LONGER),
  };
  const { effects } = await f.identity<{ effects: string[] }>("kim", "sharing/review", proposal);
  expect(effects).toContain("Required approval · team");
  const asked = await set(f, "kim", LONGER);
  expect((await f.view("kim", asked.askId!))!.rows).toMatchObject([{ label: "team" }]);
});
scenario("two who hold it are asked, also beside a share that asks somebody who holds less", async (f) => {
  f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
  f.grant(KITSHN_ROOM_ID, "bot", { id: "bots", ops: ["verification.set"] });
  f.shareAll([
    { id: "one", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [approval("bot")] },
    { id: "two", targetId: KITSHN_ROOM_ID, who: "kim", requirements: TWO },
  ]);
  const { viewer, revision, trust } = await f.identity<Record<string, never>>("kim", "sharing/snapshot", {});
  const proposal = {
    viewer,
    revision,
    requestId: crypto.randomUUID(),
    trust: Object.assign({}, trust, LONGER),
  };
  const { effects } = await f.identity<{ effects: string[] }>("kim", "sharing/review", proposal);
  const asked = await set(f, "kim", LONGER);
  const labels = (await f.view("kim", asked.askId!))!.rows.map(({ label }) => label).sort();
  expect(labels).toEqual(["jo", "owner"]);
  for (const label of labels) expect(effects).toContain(`Required approval · ${label}`);
});
