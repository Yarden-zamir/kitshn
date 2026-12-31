// A passkey login of Cloudflare counts for ten minutes in a browser. The person who uses it can change meanwhile.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, putMember } from "../src/v3/db/store.ts";
import { accessToken } from "./access.ts";
import { origin, scenario, type Fixture } from "./two-approvals.ts";

const says = {
  code: "refused",
  message:
    "Your passkey login belongs to another account than your login here. Nothing changed. Wait ten minutes, then confirm with your own passkey.",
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
  const proof = await f.post("kim", "/op/passkey/identity/shares", JSON.stringify({ roomId: "garden" }), {
    origin,
    "sec-fetch-site": "same-origin",
    cookie: jos,
    "cf-access-jwt-assertion": await accessToken("step", { email: "kim@example.com" }),
  });
  expect(await proof.json()).toMatchObject({ error: { reason: "passkey-of-another" } });
  // A browser without a login names nobody else, and neither does one whose login ended.
  expect(await renames(f, "kim", "Three")).toMatchObject({ ok: true });
  f.sql.exec("UPDATE auth_sessions SET active=0 WHERE member='jo'");
  expect(await renames(f, "kim", "Four", jos)).toMatchObject({ ok: true });
});

scenario("two accounts of one person go together", async (f) => {
  kimControls(f);
  const jos = await signsIn(f, "jo");
  putMember(f.sql, { id: "both", kind: "identity", body: { name: "Kim" } });
  for (const leaf of ["kim", "jo"]) addMemberEdge(f.sql, "both", leaf);
  expect(await renames(f, "kim", "One", jos)).toMatchObject({ ok: true });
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
