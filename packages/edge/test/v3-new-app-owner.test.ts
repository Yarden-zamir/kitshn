// The first deploy of a trusted repository that no share serves: one owner answers for all of it. "Approve" gives the
// repository control of its app for good, and "Approve once" one deploy of it.
import { describe, expect } from "vitest";
import { evaluateRule, type CardId, type MemberId } from "@kitshn/core";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { endOnce } from "../src/v3/kernel/preview-access.ts";
import { type Fixture, REPO, scenario } from "./two-approvals.ts";

const run = (id: number, attempt = 1, event = "push") => ({
  ...REPO,
  oidcRunId: String(id),
  oidcRunAttempt: String(attempt),
  oidcEvent: event,
});
const deploy = (f: Fixture, who: object = run(1), extra = {}) =>
  f.as(who, "deploy.ensure_card", { key: "app", driver: "cf-worker", hostnames: [], ...extra });
const start = (f: Fixture) => {
  f.unshare();
  f.changed();
};
const made = (f: Fixture) => f.sql.exec("SELECT id FROM cards WHERE id LIKE 'app-shop%'").toArray().length;
const controls = (f: Fixture) =>
  f.sql.exec("SELECT 1 FROM wires WHERE who='shop' AND target_kind='card' AND level='control'").toArray()
    .length;
const old = (f: Fixture) => f.sql.exec("SELECT 1 FROM asks").toArray().length;
const NO = "the owner said no to this";

const once = async (f: Fixture, who: string, askId: string) => {
  const row = (await f.view(who, askId))!.rows.find(({ actions }) => actions.includes("approve"))!;
  const response = {
    requestId: askId,
    rowId: row.id,
    nonce: row.nonce,
    action: "approve",
    without: "shares",
  };
  expect(await f.identity(who, "respond", { response })).toEqual({ accepted: true });
};
describe("a repository without a share", () => {
  scenario("asks one owner once, and nobody else", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    expect([old(f), f.requests()]).toEqual([0, [null]]);
    const page = (await f.view("owner", askId!))!;
    const text = page.effects.join("\n");
    expect(text).toContain("has no app here yet. Check that the name is yours.");
    expect(text).toContain("acme/shop gets control of this one app, for good. It deploys new versions");
    expect(text).toContain("Take it back on the card of the app, under Who has access.");
    expect((await f.view("jo", askId!))?.rows ?? []).toEqual([]);
    expect((await deploy(f)).askId).toBe(askId);
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    expect(await deploy(f)).toMatchObject({ ok: true, data: { created: true } });
    expect([made(f), controls(f)]).toEqual([1, 1]);
    expect(await steps(f)).toEqual([true, true, true]);
  });
  scenario("a no holds for each push, until somebody starts a run by hand", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    for (const who of [run(1), run(2), run(3)]) expect((await deploy(f, who)).error?.message).toContain(NO);
    const again = await deploy(f, run(4, 1, "workflow_dispatch"));
    expect(again.askId).toEqual(expect.any(String));
    expect(again.askId).not.toBe(askId);
  });
  scenario("a no holds until the recipe asks for something else, and for a run started again", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    // Somebody pressed "Re-run" at GitHub.
    const again = await deploy(f, run(1, 2));
    expect(again.askId).toEqual(expect.any(String));
    await f.op("owner", "ask.answer", { askId: again.askId, answer: "deny" });
    expect((await deploy(f, run(1, 2))).error?.message).toContain(NO);
    const other = await deploy(f, run(2), { hostnames: ["shop.example.com"] });
    expect(other.askId).toEqual(expect.any(String));
  });
  scenario("ends once a share of the repository names somebody", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    f.grant("garden", "shop", { id: "shops", asks: "jo" });
    f.changed();
    const room = { suggest: { room: "Garden" } };
    expect((await deploy(f, run(1), room)).askId).not.toBe(askId);
  });
  scenario("only an owner who is a person answers", async (f) => {
    start(f);
    const top = { targetKind: "room", targetId: "kitshn", level: "control", ops: null, asks: null };
    putMember(f.sql, {
      kind: "leaf",
      id: "aa",
      verifier: "token",
      externalId: "aa",
      body: { name: "aa" },
    } as never);
    putWire(f.sql, { ...top, id: "aa", who: "aa", needsPasskey: false, endsAt: null } as never);
    f.changed();
    const { askId } = await deploy(f);
    expect((await f.view("owner", askId!))!.rows.some(({ actions }) => actions.includes("approve"))).toBe(
      true,
    );
  });
});

/** Whether the repository may deploy its app, read how that went, and do what whoever controls it may, all without asking. */
const steps = async (f: Fixture) => {
  const { id } = f.sql.exec<{ id: CardId }>("SELECT id FROM cards WHERE id LIKE 'app-shop%'").one();
  return ["cf-app.deploy", "release.inspect", "secrets.set"].map((op) => {
    const need = { targetKind: "card", targetId: id, level: "control", op } as const;
    const call = { caller: "shop" as MemberId, passkey: false, requirements: [need] };
    return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
  });
};
scenario("once: one deploy goes live, no share stays, and the next deploy asks", async (f) => {
  start(f);
  const { askId } = await deploy(f);
  expect((await f.view("owner", askId!))!.effects.join("\n")).toContain("Approve once: kitshn makes the app");
  await once(f, "owner", askId!);
  expect(await deploy(f)).toMatchObject({ ok: true });
  expect([made(f), await steps(f)]).toEqual([1, [true, true, false]]);
  const { id } = f.sql.exec<{ id: CardId }>("SELECT id FROM cards WHERE id LIKE 'app-shop%'").one();
  endOnce(f.sql, id, Date.now());
  f.changed();
  // Its last steps still read how it went.
  expect(await steps(f)).toEqual([false, true, false]);
  f.advance(16 * 60_000);
  expect(await steps(f)).toEqual([false, false, false]);
});
scenario("once lasts a day at most", async (f) => {
  start(f);
  const { askId } = await deploy(f);
  await once(f, "owner", askId!);
  expect(await deploy(f)).toMatchObject({ ok: true });
  f.advance(25 * 3_600_000);
  expect(await steps(f)).toEqual([false, false, false]);
});
