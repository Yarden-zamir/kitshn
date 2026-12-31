// "Approve once" makes a new app without the shares that its recipe suggests. That is a word about the app, so it holds
// however the app is made later, until somebody approves shares for it.
import type { MemberId } from "@kitshn/core";
import { expect } from "vitest";
import { putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { noesFor } from "../src/v3/kernel/noes.ts";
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
const controlsRoom = (f: Fixture, who = "bot") =>
  putWire(f.sql, {
    id: "own",
    targetKind: "room",
    targetId: "garden",
    who: who as MemberId,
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

for (const jo of ["says nothing", "says no"])
  scenario(`a yes of one of two gives no share either, where the other one ${jo}`, async (f) => {
    await once(f);
    await scheduler.wait(5);
    const { askId } = await deploy(f, [EVERYONE, EVERYONE]);
    await f.approve("owner", askId);
    if (jo === "says no")
      expect(await f.op("jo", "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
    controlsRoom(f);
    expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
    expect(shared(f)).not.toContain("everyone");
  });

scenario(
  "it holds for the app of a repository also after somebody deleted another app, or this one",
  async (f) => {
    f.share(TWO, { who: "shop" });
    putCard(f.sql, card("app-other", { roomId: "garden" }));
    f.changed();
    const input = {
      key: "app",
      driver: "cf-worker",
      hostnames: [],
      suggest: { room: "Garden", wires: [EVERYONE] },
    };
    const run = (id: string) => f.run(id, undefined, { name: "deploy.ensure_card", input });
    const { askId } = await run("1");
    await f.approveOnce("jo", askId!);
    await f.approve("owner", askId);
    // Who lists what somebody said no to on the repository, and this is a yes.
    const graph = loadGraph(f.sql);
    const members = [...graph.members.values()];
    expect(noesFor(f.sql, graph, "owner" as MemberId, members, Date.now())).toEqual([]);
    expect(await f.op("owner", "card.delete", { cardId: "app-other" })).toMatchObject({ ok: true });
    controlsRoom(f, "shop");
    f.changed();
    const made = await run("2");
    expect(made).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
    // Making the app ends every no to it, and not this one.
    const { cardId } = made.data as { cardId: string };
    expect(await f.op("owner", "card.delete", { cardId })).toMatchObject({ ok: true });
    expect(await run("3")).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
  },
);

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

scenario("it holds for longer than the request and its page in History, and over an update", async (f) => {
  await once(f);
  await later(f, 30);
  await later(f, 90);
  expect([rows(f, "request_parents"), rows(f, "past_requests")]).toEqual([0, 0]);
  f.update();
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
  expect(shared(f)).not.toContain("everyone");
});

scenario("the end of the app does not end it", async (f) => {
  await once(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true } });
  expect(await f.op("owner", "card.delete", { cardId: "web" })).toMatchObject({ ok: true });
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
});

scenario("it stands in one row once everybody approved, and nobody can take it for a no", async (f) => {
  const kept = () => f.sql.exec("SELECT app, asked FROM app_noes").toArray();
  f.share(TWO);
  const { askId } = await deploy(f);
  await f.approveOnce("jo", askId!);
  // One of two said yes, so nothing is decided.
  expect(kept()).toEqual([]);
  await f.approve("owner", askId);
  expect(kept()).toEqual([{ app: "bot:web", asked: "shares" }]);
  expect(await f.op("owner", "deploy.ask_again", { request: askId })).toMatchObject({
    error: { code: "not-found" },
  });
});

scenario("a recipe without shares says nothing about them", async (f) => {
  await once(f);
  await scheduler.wait(5);
  const { askId } = await deploy(f, []);
  for (const who of ["jo", "owner"]) await f.approve(who, askId);
  controlsRoom(f);
  expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
});

scenario("the app that a computer deploys has it by who deploys and what they say it is", async (f) => {
  f.share(TWO);
  const claim = { repo: "acme/tool" };
  const from = (more: object = {}) =>
    f.op("bot", "deploy.ensure_card", {
      key: "app",
      driver: "cf-worker",
      hostnames: [],
      suggest: { room: "Garden", wires: [EVERYONE] },
      claim,
      ...more,
    });
  const { askId, error } = await from();
  expect(error?.message).toBeUndefined();
  await f.approveOnce("jo", askId!);
  await f.approve("owner", askId);
  controlsRoom(f);
  expect(await from()).toMatchObject({ ok: true, data: { created: true, skipped: [OUT] } });
  // Another app of the same person has no such answer.
  expect(await from({ key: "other" })).toMatchObject({ ok: true, data: { created: true, skipped: [] } });
});

scenario("a request that was open during the update goes on, and keeps its lines", async (f) => {
  f.share(TWO);
  const { askId } = await deploy(f);
  // As kitshn wrote it before it noted what only a yes for good gives.
  f.sql.exec("UPDATE request_parents SET frozen=json_remove(frozen,'$.forGood') WHERE id=?", askId!);
  f.sql.exec(
    "UPDATE request_operation_refs SET projection=json_remove(projection,'$.review.spec.forGood') WHERE parent=?",
    askId!,
  );
  expect((await deploy(f)).askId).toBe(askId);
  await f.approveOnce("jo", askId!);
  expect((await f.view("owner", askId!))!.effects.join("\n")).toContain("for good");
  await f.approve("owner", askId);
  expect(await deploy(f)).toMatchObject({ ok: true });
  expect(shared(f)).not.toContain("everyone");
});

scenario("the page then says what that yes gives, and nothing of a yes for good", async (f) => {
  f.share(TWO);
  const { askId } = await deploy(f);
  const lines = async () => (await f.view("owner", askId!))!.decision!.lines.map(({ text }) => text);
  const before = await lines();
  const forGood = [
    /gets control of this one app, for good/,
    /^After this, /,
    /^Approve: /,
    /^Anyone, also without a login, may open it/,
    /^Approve once: /,
  ];
  for (const each of forGood) expect(before.join("\n")).toMatch(new RegExp(each.source, "m"));
  await f.approveOnce("jo", askId!);
  const after = await lines();
  for (const each of forGood) expect(after.join("\n")).not.toMatch(new RegExp(each.source, "m"));
  // Everything else stays, such as where it runs and its Room.
  expect(before.filter((text) => !forGood.some((each) => each.test(text)))).toEqual(after);
  expect(after.length).toBeGreaterThan(2);
  await f.approve("owner", askId);
  await deploy(f);
  expect(await lines()).toEqual(after);
  expect((await f.view("owner", askId!))!.effects.join("\n")).not.toContain("for good");
});
