// A passkey login of Cloudflare counts for ten minutes in a browser. The person who uses it can change meanwhile.
import { KITSHN_ROOM_ID, VIEWER_HEADER } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, deleteMember, putMember } from "../src/v3/db/store.ts";
import { signOutEverybody } from "../src/v3/kernel/content.ts";
import { accessToken } from "./access.ts";
import { origin, scenario, type Fixture } from "./two-approvals.ts";

const says = {
  code: "refused",
  message:
    "Your passkey login belongs to another account than your login here. Nothing changed. If the Inbox asks you to sign in, do that first. Otherwise wait ten minutes, then confirm with your own passkey.",
};
/** The cookie that this person gets when they sign in. */
const signsIn = async (f: Fixture, who: string, cookie = "", body: object = {}) => {
  const headers = { origin, "sec-fetch-site": "same-origin", ...(cookie && { cookie }) };
  const input = JSON.stringify({ version: 1, ...body });
  const answer = await f.post(who, "/api/identity/capabilities", input, headers);
  return answer.headers.get("set-cookie")!.split(";")[0]!;
};
/** A change with the passkey of `who`, from the browser with this cookie. */
const renames = (f: Fixture, who: string, name: string, cookie?: string) =>
  f.onPage(
    who,
    null,
    "/op/room.rename",
    { roomId: "garden", name },
    {
      passkey: true,
      more: cookie ? { cookie } : {},
    },
  );
/** "Show all shares here", with the passkey of Kim. */
const showsAll = async (f: Fixture, cookie: string) =>
  f.post("kim", "/op/passkey/identity/shares", JSON.stringify({ roomId: "garden" }), {
    origin,
    "sec-fetch-site": "same-origin",
    cookie,
    "cf-access-jwt-assertion": await accessToken("step", { email: "kim@example.com" }),
  });
const nameOf = (f: Fixture) => f.sql.exec("SELECT name FROM rooms WHERE id='garden'").one()["name"];
const kimControls = (f: Fixture) =>
  f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: [] }]);

scenario("kitshn takes a passkey only from the person who is signed in here", async (f) => {
  kimControls(f);
  const kims = await signsIn(f, "kim");
  expect(await renames(f, "kim", "One", kims)).toMatchObject({ ok: true });
  const jos = await signsIn(f, "jo", kims, { replace: true });
  expect(await renames(f, "kim", "Two", jos)).toMatchObject({ status: 403, error: says });
  expect(nameOf(f)).toBe("One");
  // The page of a request says the same.
  expect(await (await showsAll(f, jos)).json()).toMatchObject({ error: { reason: "passkey-of-another" } });
  // A browser without a login names nobody else, and neither does one whose login ended.
  expect(await renames(f, "kim", "Three")).toMatchObject({ ok: true });
  f.sql.exec("UPDATE auth_sessions SET active=0 WHERE member='jo'");
  expect(await renames(f, "kim", "Four", jos)).toMatchObject({ ok: true });
});

for (const [how, ends] of Object.entries({
  "a change of the settings for verification": async (f: Fixture) => {
    expect(await f.own("owner", "verification.set", { defaultAgeMs: 3_600_000 })).toMatchObject({ ok: true });
  },
  "a sign-out of everybody": (f: Fixture) => {
    f.advance(2000);
    signOutEverybody(f.sql, Date.now());
    f.advance(2000);
  },
  "the end of that Member": (f: Fixture) => {
    f.sql.exec("DELETE FROM wires WHERE who='jo'");
    deleteMember(f.sql, "jo");
  },
}))
  scenario(`a login that ended by ${how} holds nobody up`, async (f) => {
    kimControls(f);
    const jos = await signsIn(f, "jo");
    expect(await renames(f, "kim", "One", jos)).toMatchObject({ error: says });
    await ends(f);
    f.changed();
    expect(await renames(f, "kim", "Two", jos)).toMatchObject({ ok: true });
  });

scenario("a change goes together with a linked account of the same person", async (f) => {
  kimControls(f);
  const jos = await signsIn(f, "jo");
  putMember(f.sql, { id: "both", kind: "identity", body: { name: "Kim" } });
  for (const leaf of ["kim", "jo"]) addMemberEdge(f.sql, "both", leaf);
  expect(await renames(f, "kim", "One", jos)).toMatchObject({ ok: true });
  // What only this login may see or answer needs the same account.
  expect(await (await showsAll(f, jos)).json()).toMatchObject({ error: { reason: "passkey-of-another" } });
});

scenario("whoever may pause can always pause", async (f) => {
  f.shareAll([{ id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [] }]);
  const cookie = await signsIn(f, "jo");
  const pause = await f.onPage(
    "kim",
    null,
    "/op/pause.set",
    { paused: true },
    {
      passkey: true,
      more: { cookie },
    },
  );
  expect(pause).toMatchObject({ ok: true });
});

// The page names the person whom it shows, and the same rule compares them.
const otherPage = {
  code: "refused",
  message:
    "This browser has another account now, so kitshn did nothing. Reload the page to go on with that account.",
};
const bothControl = (f: Fixture, on = "garden") =>
  f.shareAll(["kim", "jo"].map((who) => ({ id: who + "s", targetId: on, who, requirements: [] })));
/** A change of `who`, from a page that shows `shown`. `cookie`: with a passkey, beside this login. */
const fromPage = (f: Fixture, who: string, shown: string, op: string, input: object, cookie?: string) =>
  f.onPage(who, null, "/op/" + op, input, {
    passkey: cookie !== undefined,
    more: { [VIEWER_HEADER]: shown, ...(cookie && { cookie }) },
  });
const shed = { roomId: "garden", name: "Shed" };

for (const passkey of [false, true]) {
  const how = passkey ? "with a passkey" : "without a passkey";
  scenario(`a page counts for a linked account of the person whom it shows, ${how}`, async (f) => {
    bothControl(f);
    const cookie = passkey ? await signsIn(f, "jo") : undefined;
    // Kim's page, and Jo is signed in. Then the passkey is Kim's.
    const send = () =>
      fromPage(f, passkey ? "kim" : "jo", passkey ? "jo" : "kim", "room.rename", shed, cookie);
    expect(await send()).toMatchObject({ status: 403, error: passkey ? says : otherPage });
    putMember(f.sql, { id: "both", kind: "identity", body: { name: "Kim" } });
    for (const leaf of ["kim", "jo"]) addMemberEdge(f.sql, "both", leaf);
    f.changed();
    expect(await send()).toMatchObject({ ok: true });
    expect(nameOf(f)).toBe("Shed");
  });

  for (const lockdown of [false, true])
    scenario(`a page of somebody else can ${lockdown ? "lock down" : "pause"}, ${how}`, async (f) => {
      bothControl(f, KITSHN_ROOM_ID);
      const cookie = passkey ? await signsIn(f, "jo") : undefined;
      const input = { paused: true, ...(lockdown && { lockdown }) };
      expect(await fromPage(f, "jo", "kim", "pause.set", input, cookie)).toMatchObject({ ok: true });
      // To open kitshn again gives access back, so that is an ordinary change.
      expect(await fromPage(f, "jo", "kim", "pause.set", { paused: false }, cookie)).toMatchObject({
        error: otherPage,
      });
    });
}

scenario("the page, the login and the passkey can be of different people, and the advice fits", async (f) => {
  bothControl(f);
  const jos = await signsIn(f, "jo");
  // The browser still has the login of the page, so another passkey helps, and a new page does not.
  expect(await fromPage(f, "kim", "jo", "room.rename", shed, jos)).toMatchObject({ error: says });
  // The page is of whoever has the passkey, and the browser still has the login of somebody before. A new page shows the
  // same, so the advice is the Inbox, which asks them to sign in.
  expect(await fromPage(f, "kim", "kim", "room.rename", shed, jos)).toMatchObject({ error: says });
  // Neither the login nor the passkey is of the person on the page, so only a new page helps.
  for (const who of ["jo", "owner"])
    expect(await fromPage(f, who, "kim", "room.rename", shed, jos)).toMatchObject({ error: otherPage });
  // Nobody signed in here beside the passkey.
  expect(await fromPage(f, "jo", "kim", "room.rename", shed, "")).toMatchObject({ error: otherPage });
  expect(await fromPage(f, "kim", "kim", "room.rename", shed, "")).toMatchObject({ ok: true });
});

scenario("a page goes on after its Member gets another login, and not with the old one", async (f) => {
  bothControl(f);
  f.sql.exec("UPDATE members SET external_id='new-kim@example.com' WHERE id='kim'");
  f.changed();
  expect(await fromPage(f, "kim", "kim", "room.rename", shed)).toMatchObject({ error: otherPage });
  expect(await fromPage(f, "new-kim", "kim", "room.rename", shed)).toMatchObject({ ok: true });
});
