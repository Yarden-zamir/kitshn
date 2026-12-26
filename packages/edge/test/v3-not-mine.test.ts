// "This wasn't me" on a request that ended, and what else ends with the login that sent it.
import type { RequestView } from "@kitshn/core";
import { describe, expect } from "vitest";
import { putMember } from "../src/v3/db/store.ts";
import { accessToken } from "./access.ts";
import { approval, disown, input, named, scenario, type Fixture, type Login } from "./identity-login.ts";

describe("a request that ended, under the name of a person who did not send it", () => {
  const signedOut = "Chrome on a Mac is signed out.";
  const close = (state: string) => async (f: Fixture, askId: string) =>
    void f.sql.exec("UPDATE request_parents SET closed=?,closed_at=1 WHERE id=?", state, askId);
  const answers = (action: "approve" | "deny") => async (f: Fixture, askId: string, other: Login) => {
    await f.admin.post("respond", { response: await f.admin.action(askId, action) });
    if (action === "approve") expect((await other.op("room.rename", input, askId)).status).toBe(200);
  };
  const ways: Record<string, [(f: Fixture, askId: string, other: Login) => Promise<void>, string, string]> = {
    "somebody denied": [answers("deny"), "Garden", signedOut],
    "somebody took back": [close("cancelled"), "Garden", signedOut],
    "nobody answered": [close("expired"), "Garden", signedOut],
    ran: [
      answers("approve"),
      "Orchard",
      `${signedOut} What the request did stays. What kitshn can undo is in History.`,
    ],
  };
  for (const [what, [end, room, message]] of Object.entries(ways))
    scenario(`that ${what}: they sign its login out`, async (f) => {
      await f.grant([approval]);
      const other = await f.login("sam", false, 9);
      const sam = await f.login("sam", true);
      named(f);
      const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
      await end(f, askId, other);
      const [{ state, login }] = (await sam.inbox(askId)) as [RequestView];
      expect(login).toMatchObject({ current: false });
      expect(login).not.toHaveProperty("ended");
      expect(await disown(f.admin, askId)).toMatchObject([409, { error: { reason: "request-gone" } }]);
      expect(await disown(other, askId)).toMatchObject([409, { error: { reason: "this-login" } }]);
      expect(await disown(sam, askId)).toEqual([200, { message }]);
      expect((await other.post("inbox")).status).toBe(403);
      // It ended as it did, and nothing that it did is taken back.
      for (const who of [sam, f.admin])
        expect(await who.inbox(askId)).toMatchObject([{ state, disowned: true }]);
      expect(await sam.inbox(askId)).toMatchObject([{ login: { ended: true } }]);
      expect(f.room()).toBe(room);
      const entries = () => f.sql.exec("SELECT id FROM changes WHERE summary='request.disown'").toArray();
      expect(entries()).toHaveLength(1);
      expect(await disown(sam, askId)).toEqual([
        200,
        { message: message.replace("is signed out", "was signed out already") },
      ]);
      expect(entries()).toHaveLength(1);
    });
});

scenario("ends the other open requests of that login too, and says why", async (f) => {
  await f.grant([approval]);
  const other = await f.login("sam", false, 9);
  const sam = await f.login("sam", true, 9, Date.now() - 60_000);
  named(f);
  const { askId } = await (await other.op("room.rename", input)).json<{ askId: string }>();
  const ask = async (who: Login, name: string) =>
    (await (await who.op("room.rename", { ...input, name }, undefined, name)).json<{ askId: string }>())
      .askId;
  const [second, own] = [await ask(other, "Meadow"), await ask(sam, "Field")];
  await f.admin.post("respond", { response: await f.admin.action(second, "approve") });
  expect(await disown(sam, askId)).toEqual([
    200,
    {
      message:
        "Chrome on a Mac is signed out, and the request is closed. Its other open request is closed too.",
    },
  ]);
  const why = "The person whose name this request has did not send it, so nothing ran.";
  for (const id of [askId, second]) {
    expect(await f.admin.inbox(id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, state: "cancelled", disowned: true })]),
    );
    const read = await sam.op("ask.read", { askId: id });
    expect(await read.json()).toMatchObject({ data: { state: "denied", next: why } });
  }
  // Nobody is asked for nothing, and the person goes on with a request of their own.
  expect((await f.admin.inbox()).map(({ id }) => id)).toEqual([own]);
  expect(f.room()).toBe("Garden");
});

const ask = async (who: Login, name: string) =>
  (
    await (
      await who.op("room.rename", { ...input, name }, undefined, name.replace(" ", "-"))
    ).json<{ askId: string }>()
  ).askId;
const closed = (f: Fixture, id: string) =>
  f.sql.exec<{ closed: string | null }>("SELECT closed FROM request_parents WHERE id=?", id).one().closed;

scenario("another login on the same Cloudflare sign-in ends too, with its requests", async (f) => {
  await f.grant([approval]);
  const at = Date.now();
  const other = await f.login("sam", false, 9, at);
  const twin = await f.login("sam", false, 9, at);
  const sam = await f.login("sam", true, 9, at - 60_000);
  const [one, two, own] = [await ask(other, "One"), await ask(twin, "Two"), await ask(sam, "Three")];
  expect((await disown(sam, one))[1]).toMatchObject({
    message: expect.stringContaining("other open request"),
  });
  expect((await twin.post("inbox")).status).toBe(403);
  expect([closed(f, one), closed(f, two), closed(f, own)]).toEqual(["cancelled", "cancelled", null]);
});

scenario("the login that says it keeps its own requests, also on the same sign-in", async (f) => {
  await f.grant([approval]);
  const at = Date.now();
  const other = await f.login("sam", false, 9, at);
  const sam = await f.login("sam", true, 9, at);
  const [one, own] = [await ask(other, "One"), await ask(sam, "Two")];
  expect((await disown(sam, one))[1]).toMatchObject({
    message: expect.stringContaining("You are signed out here too."),
  });
  expect([closed(f, one), closed(f, own)]).toEqual(["cancelled", null]);
});

scenario("a login whose sign-in ran out does not renew afterwards", async (f) => {
  await f.grant([approval]);
  const other = await f.login("sam", false, 9);
  const sam = await f.login("sam", true, 9, Date.now() - 60_000);
  const id = await ask(other, "One");
  await f.admin.post("respond", { response: await f.admin.action(id, "deny") });
  f.sql.exec(
    `UPDATE auth_sessions SET expires=? WHERE handle_hash=
      (SELECT json_extract(frozen,'$.startedBy.login') FROM request_parents WHERE id=?)`,
    Date.now() - 1,
    id,
  );
  expect((await sam.inbox(id))[0]!.login).not.toHaveProperty("ended");
  await disown(sam, id);
  expect((await sam.inbox(id))[0]!.login).toMatchObject({ ended: true });
  const now = Math.floor(Date.now() / 1000);
  const fresh = await accessToken(
    "admin",
    { email: "sam@example.com" },
    { issuedAt: now, expiresAt: now + 400 },
  );
  expect((await other.post("inbox", {}, { "cf-access-jwt-assertion": fresh })).status).toBe(403);
});

scenario("nobody else can say it, also after the Member got another address", async (f) => {
  await f.grant([approval]);
  const other = await f.login("sam", false, 9);
  const [one, two] = [await ask(other, "One"), await ask(other, "Two")];
  await f.admin.post("respond", { response: await f.admin.action(one, "deny") });
  putMember(f.sql, {
    kind: "leaf",
    id: "sam",
    verifier: "person",
    externalId: "pat@example.com",
    body: {},
  });
  const pat = await f.login("pat", true);
  for (const id of [one, two]) expect((await disown(pat, id))[0]).toBe(409);
  expect(closed(f, one)).toBe("denied");
});

for (const order of ["approve first", "press first"])
  scenario(`the last approval of another request at the same moment (${order})`, async (f) => {
    await f.grant([approval]);
    const other = await f.login("sam", false, 9);
    const sam = await f.login("sam", true, 9, Date.now() - 60_000);
    const [one, two] = [await ask(other, "One"), await ask(other, "Two")];
    const response = await f.admin.action(two, "approve");
    const work = [() => f.admin.post("respond", { response }), () => disown(sam, one)];
    if (order === "press first") work.reverse();
    await Promise.all(work.map((each) => each()));
    expect([closed(f, one), closed(f, two)]).toEqual(["cancelled", "cancelled"]);
    expect((await other.op("room.rename", { ...input, name: "Two" }, two, "Two")).ok).toBe(false);
    expect(f.room()).toBe("Garden");
  });

scenario("the open map of that login closes, and cannot come back", async (f) => {
  await f.grant([approval]);
  const other = await f.login("sam", true, 9);
  const sam = await f.login("sam", true, 9, Date.now() - 60_000);
  const id = await ask(other, "One");
  const [map, owners] = [await other.listen("/ws"), await (await f.login("owner", true)).listen("/ws")];
  const closed: string[] = [];
  map.addEventListener("close", () => closed.push("sam"));
  owners.addEventListener("close", () => closed.push("owner"));
  await disown(sam, id);
  await expect.poll(() => closed).toEqual(["sam"]);
  expect((await other.state(false)).status).toBe(401);
  expect((await sam.state(false)).status).toBe(200);
});

describe("Manage access", () => {
  type Entry = { id: string; label: string; shared: boolean };
  const listed = async (who: Login) =>
    (await (await who.post("inbox")).json<{ sessions: Entry[]; devices: Entry[] }>()).sessions;
  const revoke = async (who: Login, target: string) =>
    (await who.post("revoke", { kind: "sessions", target })).status;
  /** Whether this browser reads the map, or can start a new login by itself. */
  const reaches = async (who: Login) => [
    (await who.state(false)).status,
    (await who.post("capabilities", { version: 1 }, {}, false)).status,
  ];

  scenario("keeps the other browser out, with every login on its sign-in", async (f) => {
    await f.grant([approval]);
    const at = Date.now();
    const other = await f.login("sam", true, 9, at);
    const twin = await f.login("sam", false, 9, at);
    const sam = await f.login("sam", true, 9, at - 60_000);
    named(f);
    const sessions = await listed(sam);
    expect(sessions).toHaveLength(2);
    for (const each of sessions) expect(each).toMatchObject({ label: "Chrome on a Mac", shared: false });
    expect(await reaches(other)).toEqual([200, 200]);
    expect(await revoke(sam, sessions[0]!.id)).toBe(200);
    for (const each of [other, twin]) expect(await reaches(each)).toEqual([401, 403]);
    expect(await listed(sam)).toEqual([]);
    expect(await reaches(sam)).toEqual([200, 200]);
  });

  scenario("says before it that the person's own login shares the sign-in, and ends that too", async (f) => {
    await f.grant([approval]);
    const at = Date.now();
    await f.login("sam", false, 9, at);
    const sam = await f.login("sam", true, 9, at);
    const [entry] = await listed(sam);
    expect(entry).toMatchObject({ shared: true });
    expect(await revoke(sam, entry!.id)).toBe(200);
    expect((await sam.post("inbox")).status).toBe(403);
  });

  scenario("a trusted device that somebody removes takes its login and sign-in along", async (f) => {
    await f.grant([approval]);
    const other = await f.login("sam", true, 9);
    const sam = await f.login("sam", true, 9, Date.now() - 60_000);
    f.sql.exec(
      `INSERT INTO verification_keys(id,member,authority,method,material,counter)
        SELECT 'phone',member,authority,'native','{}',0 FROM auth_sessions WHERE member='sam' LIMIT 1`,
    );
    f.sql.exec(
      "UPDATE auth_sessions SET device='phone' WHERE member='sam' AND issued=(SELECT max(issued) FROM auth_sessions WHERE member='sam')",
    );
    expect(await reaches(other)).toEqual([200, 200]);
    const { devices } = await (await sam.post("inbox")).json<{ devices: Entry[] }>();
    expect(devices).toMatchObject([{ id: "phone", shared: false }]);
    expect((await sam.post("revoke", { kind: "devices", target: "phone" })).status).toBe(200);
    expect(await reaches(other)).toEqual([401, 403]);
    expect(await reaches(sam)).toEqual([200, 200]);
  });
});
