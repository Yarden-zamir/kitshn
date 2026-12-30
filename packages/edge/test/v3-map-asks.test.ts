// What the login of the map changes for a request and for a read, beside `v3-map-login`.
import { describe, expect } from "vitest";
import { accessToken } from "./access.ts";
import { manifestOf } from "./site.ts";
import { type Answer, FILES, type Fixture, kimVerifies, origin, scenario } from "./two-approvals.ts";

const browser = async (f: Fixture, who = "kim") => {
  const at = Math.floor(Date.now() / 1000);
  const time = { issuedAt: at, expiresAt: at + 300 };
  const token = await accessToken("admin", { email: who + "@example.com" }, time);
  const answer = await f.post(who, "/api/identity/capabilities", JSON.stringify({ version: 1 }), {
    origin,
    "cf-access-jwt-assertion": token,
  });
  const cookie = answer.headers.get("set-cookie")!.split(";")[0]!;
  return async (name: string, input: unknown, more: Record<string, string> = {}) => {
    const headers = { origin, "sec-fetch-site": "same-origin", cookie, "cf-access-jwt-assertion": token };
    return (await f.post(who, "/op/" + name, JSON.stringify(input), { ...headers, ...more })).json<Answer>();
  };
};
const kinds = (f: Fixture, id: string | undefined) =>
  f.sql
    .exec<{ kind: string }>(
      "SELECT json_extract(requirement,'$.kind') kind FROM request_rows WHERE parent=? ORDER BY 1",
      id ?? "",
    )
    .toArray()
    .map(({ kind }) => kind);
const app = {
  cardId: "web",
  key: "app",
  driver: "site",
  hostnames: ["web.example.com"],
  suggest: { room: "Garden" },
};

describe("an owner in the place of jo does not take the passkey of the share away", () => {
  for (const way of ["a login", "the map"])
    scenario(way, async (f) => {
      f.unshare();
      f.grant("garden", "kim", { id: "both", asks: "jo", needsPasskey: true });
      f.changed();
      const map = way === "the map" ? await browser(f) : null;
      const send = () => (map ? map("deploy.ensure_card", app) : f.own("kim", "deploy.ensure_card", app));
      const { askId } = await send();
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      expect(await send()).toMatchObject({ ok: false, askId });
      expect(kinds(f, askId)).toEqual(["approval", "verification"]);
      await kimVerifies(f, askId!);
      expect(await send()).toMatchObject({ ok: true });
    });
  scenario("without a passkey in the share, the owner is enough", async (f) => {
    f.unshare();
    f.grant("garden", "kim", { id: "one", asks: "jo" });
    f.changed();
    const { askId } = await f.own("kim", "deploy.ensure_card", app);
    expect(kinds(f, askId)).toEqual(["approval"]);
  });
});
describe("the login of the map", () => {
  for (const [name, input] of [
    ["state.read", {}],
    ["state.access", { cardId: "app" }],
    ["secrets.names", { cardId: "api" }],
  ] as const)
    scenario(`${name} asks nobody, and answers with the cookie as without it`, async (f) => {
      f.unshare();
      f.grant("garden", "kim");
      f.changed();
      const send = await browser(f);
      const passive = { _passive: true, ...input };
      const without = await send(name, passive, { cookie: "" });
      expect(without.ok).toBe(true);
      expect(await send(name, passive)).toEqual(without);
    });
  for (const op of ["room.rename", "deploy.ensure_card", "release.deploy"])
    scenario(`${op}: a request that opens has its due time in the alarm`, async (f) => {
      f.unshare();
      f.grant("garden", "kim", { id: "one", asks: "owner" });
      f.changed();
      await f.settle();
      const send = await browser(f);
      await f.storage.deleteAlarm();
      const manifest = await manifestOf(FILES, { hostnames: [] });
      const input = {
        "room.rename": { roomId: "garden", name: "Yard" },
        "deploy.ensure_card": { ...app, hostnames: [] },
        "release.deploy": { cardId: "site", manifest },
      }[op];
      expect((await send(op, input)).askId).toBeTruthy();
      await expect.poll(() => f.storage.getAlarm()).not.toBeNull();
    });
});
scenario("who asked for a read before can ask for another one of the same kind", async (f) => {
  f.unshare();
  f.grant("garden", "bot", { id: "one", asks: "jo" });
  f.flags.enabled = false;
  f.changed();
  await f.op("bot", "jobs.list", { cardId: "app" });
  f.advance(1000);
  f.flags.enabled = true;
  f.changed();
  const other = () => f.op("bot", "jobs.list", { cardId: "api" });
  const { askId } = await other();
  expect(kinds(f, askId)).toEqual(["approval"]);
  expect(await other()).toMatchObject({ ok: false, askId });
  expect(await f.approve("jo", askId)).toEqual({ accepted: true });
  expect(await other()).toMatchObject({ ok: true });
});
