// "Approve once" makes a new app without the shares that its recipe suggests. That is a word about the app, so it holds
// however the app is made later, until somebody approves shares for it.
import type { MemberId } from "@kitshn/core";
import { expect } from "vitest";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { DAY, type Fixture, TWO, scenario } from "./two-approvals.ts";

const EVERYONE = { who: { kind: "everyone" }, level: "view" };
const KIM = { who: { kind: "member", name: "kim" }, level: "view" };
const deploy = (f: Fixture, wires: readonly object[] = [EVERYONE], who = "bot") =>
  f.op(who, "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver: "cf-worker",
    hostnames: [],
    suggest: { room: "Garden", wires },
  });
/** Who has a share of the app itself. */
const shared = (f: Fixture) =>
  f.sql
    .exec<{ who: string }>("SELECT who FROM wires WHERE target_kind='card' AND target_id='web' ORDER BY who")
    .toArray()
    .map(({ who }) => who);
const OUT = "the shares: an approver approved this once";

/** Both approve, one of them once. */
async function once(f: Fixture) {
  f.share(TWO);
  const { askId } = await deploy(f);
  await f.approveOnce("jo", askId!);
  await f.approve("owner", askId);
  return askId!;
}
/** The deployer controls the Room now, so it needs nobody for a new app there. */
const controlsRoom = (f: Fixture) =>
  putWire(f.sql, {
    id: "own",
    targetKind: "room",
    targetId: "garden",
    who: "bot" as MemberId,
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
/** So many days go by, and kitshn cleans up. */
const later = async (f: Fixture, days: number) => {
  f.advance(days * DAY);
  // The first look ends what nobody used, and the second one is after the days in which its call can come back.
  f.sweeps();
  f.advance(8 * DAY);
  f.sweeps();
  f.sql.exec("DELETE FROM meta WHERE key='history_retention_due'");
  await f.settle();
};
const rows = (f: Fixture, table: string) => f.sql.exec(`SELECT id FROM ${table}`).toArray().length;

scenario("no share comes from the recipe once the deployer needs nobody any more", async (f) => {
  await once(f);
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
  expect(shared(f)).not.toContain("everyone");
});

scenario(
  "nor another share that a later recipe suggests, which asks where the deployer has to ask",
  async (f) => {
    putMember(f.sql, {
      id: "kim",
      kind: "leaf",
      verifier: "person",
      externalId: "kim@example.com",
      body: { name: "kim" },
    });
    const first = await once(f);
    const second = await deploy(f, [KIM]);
    expect(second.askId).toEqual(expect.any(String));
    expect(second.askId).not.toBe(first);
    controlsRoom(f);
    expect(await deploy(f, [KIM])).toMatchObject({ ok: true, data: { skipped: [OUT] } });
    expect(shared(f)).not.toContain("kim");
  },
);

scenario("until people approve shares for the app", async (f) => {
  await once(f);
  await scheduler.wait(5);
  putMember(f.sql, {
    id: "kim",
    kind: "leaf",
    verifier: "person",
    externalId: "kim@example.com",
    body: { name: "kim" },
  });
  const { askId } = await deploy(f, [KIM]);
  for (const who of ["jo", "owner"]) await f.approve(who, askId);
  controlsRoom(f);
  expect(await deploy(f, [KIM])).toMatchObject({ ok: true, data: { created: true, skipped: [] } });
  expect(shared(f)).toContain("kim");
});

scenario("a later no gives no share either", async (f) => {
  await once(f);
  await scheduler.wait(5);
  const { askId } = await deploy(f, [EVERYONE, EVERYONE]);
  expect(await f.op("jo", "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
  controlsRoom(f);
  await deploy(f);
  expect(shared(f)).not.toContain("everyone");
});

scenario("a share that somebody makes by hand stays with the next deploy", async (f) => {
  await once(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
  putWire(f.sql, {
    id: "by-hand",
    targetKind: "card",
    targetId: "web",
    who: "everyone" as MemberId,
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: false } });
  expect(shared(f)).toContain("everyone");
});

scenario("whoever makes the app with a right of their own gives its shares", async (f) => {
  await once(f);
  expect(await deploy(f, [EVERYONE], "owner")).toMatchObject({
    ok: true,
    data: { created: true, skipped: [] },
  });
  expect(shared(f)).toContain("everyone");
});

scenario("also when they said once before kitshn was updated", async (f) => {
  await once(f);
  f.update();
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
});

scenario("for as long as History keeps the request, and not only while its call can come back", async (f) => {
  await once(f);
  await later(f, 30);
  expect([rows(f, "request_parents"), rows(f, "past_requests")]).toEqual([0, 1]);
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
  expect(shared(f)).not.toContain("everyone");
});

scenario("after that, the recipe counts as for an app that nobody asked about", async (f) => {
  await once(f);
  await later(f, 30);
  await later(f, 90);
  expect([rows(f, "request_parents"), rows(f, "past_requests")]).toEqual([0, 0]);
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [] } });
  expect(shared(f)).toContain("everyone");
});
