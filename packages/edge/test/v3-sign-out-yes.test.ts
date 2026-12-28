// People sign everybody out when they suspect a stolen login. So a yes from before does not count any more, for any
// request, and the same person can say it again on the same page.
import { expect } from "vitest";
import { type Fixture, TWO, scenario } from "./two-approvals.ts";

const rename = (f: Fixture) => f.op("bot", "card.set_data", { cardId: "app", name: "Diary" });
const signOutAll = async (f: Fixture) => {
  f.advance(2000);
  expect((await f.post("owner", "/api/sessions/sign-out-all", "{}")).status).toBe(200);
  f.advance(2000);
  for (const who of ["owner", "jo"]) f.newLogin(who);
};
const again = async (f: Fixture, id: string) =>
  (await f.view("jo", id))!.rows.filter((row) => row.again).map((row) => row.answered);
const start = async (f: Fixture) => {
  f.share(TWO);
  f.changed();
  return (await rename(f)).askId!;
};

scenario("one yes goes, its row opens again, and the request goes on", async (f) => {
  const id = await start(f);
  await f.approve("jo", id);
  await signOutAll(f);
  expect(await again(f, id)).toEqual([false]);
  await f.approve("owner", id);
  // The yes from before is not one of the two.
  expect((await rename(f)).askId).toBe(id);
  await f.approve("jo", id);
  expect(await rename(f)).toMatchObject({ ok: true });
});
scenario("also when everybody had approved, and the call did not come yet", async (f) => {
  const id = await start(f);
  for (const who of ["owner", "jo"]) await f.approve(who, id);
  await signOutAll(f);
  expect((await rename(f)).askId).toBe(id);
  for (const who of ["owner", "jo"]) await f.approve(who, id);
  expect(await rename(f)).toMatchObject({ ok: true });
});
scenario("what ran before stays", async (f) => {
  const id = await start(f);
  for (const who of ["owner", "jo"]) await f.approve(who, id);
  expect(await rename(f)).toMatchObject({ ok: true });
  await signOutAll(f);
  expect(f.requests()).toEqual(["consumed"]);
  expect(f.sql.exec("SELECT name FROM cards WHERE id='app'").toArray()).toEqual([{ name: "Diary" }]);
});
scenario("a login that ends in the ordinary way keeps its yes", async (f) => {
  const id = await start(f);
  await f.approve("jo", id);
  f.sql.exec("DELETE FROM auth_sessions");
  for (const who of ["owner", "jo"]) f.newLogin(who);
  await f.approve("owner", id);
  expect(await rename(f)).toMatchObject({ ok: true });
});
scenario("a yes from before kitshn kept its moment stands", async (f) => {
  const id = await start(f);
  await f.approve("jo", id);
  f.sql.exec("UPDATE request_answers SET decision=json_remove(decision,'$.at')");
  await signOutAll(f);
  await f.approve("owner", id);
  expect(await rename(f)).toMatchObject({ ok: true });
});
