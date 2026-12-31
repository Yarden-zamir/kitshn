// Two people use one browser after each other. The second one gets a login of their own, and only when they ask for it.
import { VIEWER_HEADER } from "@kitshn/core";
import { expect } from "vitest";
import { both, origin, scenario, TWO, type Fixture } from "./two-approvals.ts";

/** A call of the browser that holds `cookie`, while Cloudflare signs it in as `who`. */
const call = (f: Fixture, who: string, path: string, cookie: string, body: object) =>
  f.post(who, "/api/identity/" + path, JSON.stringify(body), {
    origin,
    "sec-fetch-site": "same-origin",
    ...(cookie && { cookie }),
  });
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

scenario("a browser changes its account only when somebody asks for it", async (f) => {
  const kims = cookieOf(await call(f, "kim", "capabilities", "", { version: 1 }));
  const kimElsewhere = cookieOf(await call(f, "kim", "capabilities", "", { version: 1 }));
  for (const path of ["refresh", "capabilities"]) {
    const refused = await call(f, "jo", path, kims, path === "refresh" ? {} : { version: 1 });
    expect(await refused.json()).toMatchObject({ error: { reason: "another-account" } });
  }
  expect((await call(f, "kim", "refresh", kims, {})).status).toBe(200);
  f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
  const shares = async (cookie: string, level: string) => {
    const headers = { origin, "sec-fetch-site": "same-origin", "Kitshn-Identity": "1", cookie };
    const scope = { targetKind: "card", targetId: "app", ops: null, asks: null, needsPasskey: false };
    const input = JSON.stringify({ wireId: null, who: "jo", level, endsAt: null, ...scope });
    const answer = await f.post("kim", "/op/wire.set", input, headers);
    return (await answer.json<{ askId: string }>()).askId;
  };
  const waits = [await shares(kims, "view"), await shares(kimElsewhere, "use")];
  const changed = await call(f, "jo", "capabilities", kims, { version: 1, replace: true });
  const jos = cookieOf(changed);
  expect(await changed.json()).toMatchObject({ person: { member: "jo" } });
  expect((await call(f, "jo", "refresh", jos, {})).status).toBe(200);
  // It ends the login of this browser, and no other one of that person.
  expect((await call(f, "kim", "refresh", kims, {})).status).toBe(403);
  expect((await call(f, "kim", "refresh", kimElsewhere, {})).status).toBe(200);
  // As after a sign-out, kitshn makes no share that waited for this login.
  for (const id of waits) await both(f, id);
  const made = f.sql.exec("SELECT level FROM wires WHERE target_id='app' AND who='jo'").toArray();
  expect(made).toEqual([{ level: "use" }]);
});

scenario("a page saves nothing for anybody else than the person whom it shows", async (f) => {
  const garden = () => f.sql.exec("SELECT name FROM rooms WHERE id='garden'").one()["name"];
  const before = garden();
  const rename = (who: string, shown: string | null, path = "/op/room.rename", more: object = {}) =>
    f.post(who, path, JSON.stringify({ roomId: "garden", name: "Shed" }), {
      origin,
      "sec-fetch-site": "same-origin",
      ...(shown && { [VIEWER_HEADER]: shown }),
      ...more,
    });
  // The page still shows kim, and this browser has the login of the owner now.
  for (const [path, more] of [
    ["/op/room.rename"],
    ["/op/room.rename", { "Kitshn-Identity": "1" }],
  ] as const) {
    const refused = await rename("owner", "kim", path, more);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: { message: expect.stringContaining("This browser has another account now") },
    });
  }
  expect(garden()).toBe(before);
  const tiles = JSON.stringify({ screen: "screen", tiles: {} });
  expect(
    (await f.post("owner", "/api/layout", tiles, { origin, [VIEWER_HEADER]: "kim" }, "PUT")).status,
  ).toBe(403);
  // The same person, and a program that shows nobody.
  expect((await rename("owner", "owner")).status).toBe(200);
  expect(garden()).not.toBe(before);
  expect((await rename("owner", null)).status).toBe(200);
});
