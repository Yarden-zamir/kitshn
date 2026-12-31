// How people verify is a setting that `verification.set` changes, by the same rules as every other change.
import { CHANGED_SINCE_READ, KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { trustSettings } from "../src/v3/db/identity-store.ts";
import { type Fixture, both, plainScenario, scenario, TWO } from "./two-approvals.ts";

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
  expect(longer).toContainEqual(["decides", expect.stringMatching(/counts for 48 hours, and until now for/)]);
  const shorter = await ask({ defaultAgeMs: 60_000 });
  expect(shorter).toContainEqual(["change", expect.stringMatching(/counts for 1 minute, and until now for/)]);
  expect(shorter.some(([kind]) => kind === "decides")).toBe(false);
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
