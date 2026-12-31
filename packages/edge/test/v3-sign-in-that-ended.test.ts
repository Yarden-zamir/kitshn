// A sign-in at Cloudflare that somebody signed out here never works again. The page has to know exactly that.
import { SIGN_IN_HEADER } from "@kitshn/core/client";
import { expect, vi } from "vitest";
import { signOutEverybody } from "../src/v3/kernel/content.ts";
import { accessToken } from "./access.ts";
import { origin, scenario, type Fixture } from "./two-approvals.ts";

/** `signIn`: what Cloudflare hands out again and again. Without it, the fixture signs in anew once its clock moves. */
const calls = (f: Fixture, who: string, cookie = "", signIn = "") => {
  const headers = {
    origin,
    "sec-fetch-site": "same-origin",
    ...(cookie && { cookie }),
    ...(signIn && { "cf-access-jwt-assertion": signIn }),
  };
  const says = (answer: Response) => [answer.status, answer.headers.get(SIGN_IN_HEADER)];
  const post = (path: string, body: object = {}) => f.post(who, path, JSON.stringify(body), headers);
  return {
    post,
    /** The three ways that a page asks: its login, its map and a change. */
    all: async () => [
      says(await post("/api/identity/refresh")),
      says(await post("/api/identity/capabilities", { version: 1 })),
      says(await f.post(who, "/api/state", null, { ...headers, "Kitshn-Identity": "1" }, "GET")),
      says(await post("/op/room.rename", { roomId: "garden", name: "Orchard" })),
    ],
  };
};
const signsIn = async (f: Fixture, who: string) =>
  (await calls(f, who).post("/api/identity/capabilities", { version: 1 })).headers
    .get("set-cookie")!
    .split(";")[0]!;

scenario("every refusal after a sign-out names the sign-in that ended, until the next one", async (f) => {
  const kim = calls(f, "kim", await signsIn(f, "kim"));
  // A no for any other reason says nothing about the sign-in.
  const refused = await kim.post("/op/member.delete", { memberId: "owner" });
  expect([refused.status, refused.headers.get(SIGN_IN_HEADER)]).toEqual([403, null]);
  const out = await kim.post("/api/identity/logout");
  expect([out.status, out.headers.get(SIGN_IN_HEADER)]).toEqual([200, "ended"]);
  expect(await kim.all()).toEqual([
    [403, "ended"],
    [403, "ended"],
    [401, "ended"],
    [401, "ended"],
  ]);
  // A local kitshn signs people in by itself, so there is no sign-out at Cloudflare to go to.
  const local = vi.spyOn(f.kernel() as unknown as { signsInAtCloudflare(): boolean }, "signsInAtCloudflare");
  local.mockReturnValue(false);
  expect((await kim.all()).map(([, says]) => says)).toEqual([null, null, null, null]);
  local.mockRestore();
  f.newLogin("kim");
  f.advance(2000);
  expect((await calls(f, "kim").post("/api/identity/capabilities", { version: 1 })).status).toBe(200);
});

scenario("a sign-out of everybody names it too", async (f) => {
  const signIn = await accessToken("admin", { email: "kim@example.com" });
  const kim = calls(f, "kim", await signsIn(f, "kim"), signIn);
  f.advance(2000);
  signOutEverybody(f.sql, Date.now());
  expect(await kim.all()).toEqual([
    [403, "ended"],
    [403, "ended"],
    [401, "ended"],
    [401, "ended"],
  ]);
});
