// Two people use one browser after each other. The second one gets a login of their own, and only when they ask for it.
import { expect } from "vitest";
import { origin, scenario, type Fixture } from "./two-approvals.ts";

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
  for (const [path, reason] of [
    ["refresh", "signed-out"],
    ["capabilities", "another-account"],
  ] as const) {
    const refused = await call(f, "jo", path, kims, path === "refresh" ? {} : { version: 1 });
    expect(await refused.json()).toMatchObject({ error: { reason } });
  }
  expect((await call(f, "kim", "refresh", kims, {})).status).toBe(200);
  const changed = await call(f, "jo", "capabilities", kims, { version: 1, replace: true });
  const jos = cookieOf(changed);
  expect(await changed.json()).toMatchObject({ person: { member: "jo" } });
  expect((await call(f, "jo", "refresh", jos, {})).status).toBe(200);
  // It ends the login of this browser, and no other one of that person.
  expect((await call(f, "kim", "refresh", kims, {})).status).toBe(403);
  expect((await call(f, "kim", "refresh", kimElsewhere, {})).status).toBe(200);
});
