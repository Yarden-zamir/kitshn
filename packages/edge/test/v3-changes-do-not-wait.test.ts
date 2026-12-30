// The first change after a quiet minute does not wait for a look at the passkey login of Cloudflare, unless a passkey
// counts for it.
import { afterEach, expect, vi } from "vitest";
import { putWire } from "../src/v3/db/store.ts";
import { Refused } from "../src/v3/identity/session.ts";
import { approval, input, owner, scenario, verification } from "./identity-login.ts";

type F = Parameters<Parameters<typeof scenario>[1]>[0];
type Answer = { ok?: boolean; askId?: string; error?: { code: string } };
afterEach(() => vi.restoreAllMocks());
const json = async (reply: Promise<Response>) => (await reply).json<Answer>();
/** The last look is old, and the next one ends only when the test says so. */
function slow(f: F) {
  let go = () => {};
  f.flags.old = true;
  f.flags.look = () => new Promise<void>((done) => (go = done));
  return () => go();
}
const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
const rename = (name: string) => ["/op/room.rename", { ...input, name }] as const;

scenario("a change of the map and of the command line goes through at once", async (f) => {
  const page = await f.login("owner", true);
  const go = slow(f);
  expect(await json(page.post(...rename("Orchard")))).toMatchObject({ ok: true });
  expect(await json(f.admin.op("room.rename", { ...input, name: "Meadow" }))).toMatchObject({ ok: true });
  expect([f.room(), f.flags.looks > 0]).toEqual(["Meadow", true]);
  go();
});

scenario(
  "a call that needs an approval gets its request at once, also where the approver needs a passkey",
  async (f) => {
    await f.grant([approval]);
    putWire(f.sql, { ...owner, needsPasskey: true });
    const sam = await f.login("sam", true);
    const go = slow(f);
    expect(await json(sam.post(...rename("Orchard")))).toMatchObject({ askId: expect.any(String) });
    go();
  },
);

scenario("a passkey login that is back counts for the first call", async (f) => {
  await f.grant([verification]);
  const page = await f.login("sam", true);
  f.flags.confirmed = false;
  f.flags.old = true;
  f.flags.look = async () => {
    await later(20);
    f.flags.confirmed = true;
  };
  expect(await json(page.op("room.rename", input))).toMatchObject({ askId: expect.any(String) });
});

for (const [who, conditions] of [
  ["the person", [verification]],
  ["an approver", [approval]],
] as const)
  scenario(`an answer of ${who} counts for nothing once a look found another passkey login`, async (f) => {
    await f.grant([...conditions]);
    if (who === "an approver") putWire(f.sql, { ...owner, needsPasskey: true });
    const sam = await f.login("sam", true);
    const from = who === "an approver" ? await f.login("owner", true) : sam;
    f.flags.old = true;
    f.flags.look = async () => {
      await later(20);
      f.flags.confirmed = false;
    };
    const { askId } = await json(sam.op("room.rename", input));
    const response = await from.action(askId!, who === "an approver" ? "approve" : "verify");
    await later(60);
    const answer = await from.post("/op/passkey/identity/answer", { response, purpose: "access" });
    expect(await answer.json()).toMatchObject({ error: expect.anything() });
    expect((await json(sam.op("room.rename", input, askId))).ok).not.toBe(true);
    expect(f.room()).toBe("Garden");
  });

scenario("a change of shares waits", async (f) => {
  const page = await f.login("owner", true);
  const go = slow(f);
  let done = false;
  const share = { wireId: null, targetKind: "room", targetId: "garden", who: "jo", level: "view" };
  const rest = { ops: null, needsPasskey: true, asks: null, endsAt: null };
  const sent = json(page.post("/op/wire.set", { ...share, ...rest })).finally(() => (done = true));
  await later(50);
  expect(done).toBe(false);
  go();
  expect(await sent).toMatchObject({ ok: true });
});

/** Somebody whose share asks for their passkey, right after they proved one. */
async function proved(f: F) {
  await f.grant([verification]);
  const page = await f.login("sam", true);
  const { askId } = await json(page.op("room.rename", input));
  const response = await page.action(askId!, "verify");
  const body = { response, purpose: "access" };
  expect((await page.post("/op/passkey/identity/answer", body)).status).toBe(200);
  return { page, again: () => json(page.op("room.rename", input, askId)) };
}
scenario("what rests on a passkey waits, and runs on it after the look", async (f) => {
  const { again } = await proved(f);
  const go = slow(f);
  let done = false;
  const sent = again().finally(() => (done = true));
  await later(50);
  expect([done, f.room()]).toEqual([false, "Garden"]);
  go();
  expect(await sent).toMatchObject({ ok: true });
  expect(f.room()).toBe("Orchard");
});

scenario("what rests on a passkey does not run when the look fails or finds a change", async (f) => {
  const { again } = await proved(f);
  f.flags.old = true;
  f.flags.look = async () => {
    throw new Refused({ reason: "provider-unreachable" });
  };
  expect((await again()).ok).not.toBe(true);
  expect(f.room()).toBe("Garden");
  f.flags.look = async () => void (f.flags.confirmed = false);
  expect((await again()).ok).not.toBe(true);
  expect(f.room()).toBe("Garden");
});

scenario("once no passkey counts any more, nothing waits again", async (f) => {
  const { page } = await proved(f);
  f.sql.exec("UPDATE verification_proofs SET expires=1");
  const go = slow(f);
  // It asks for a new one at once.
  expect(await json(page.op("room.rename", { ...input, name: "Meadow" }, undefined, "next"))).toMatchObject({
    askId: expect.any(String),
  });
  expect(f.room()).toBe("Garden");
  go();
});
