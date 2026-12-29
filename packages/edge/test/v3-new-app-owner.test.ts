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

describe("a repository without a share", () => {
  scenario("asks one owner once, and nobody else", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    expect([old(f), f.requests()]).toEqual([0, [null]]);
    const page = (await f.view("owner", askId!))!;
    expect(page.decision!.headline).toBe("New app from acme/shop");
    const text = page.effects.join("\n");
    expect(text).toContain("has no app here yet. Check that the name is yours.");
    expect(text).toContain("acme/shop gets control of this one app, for good. It deploys new versions");
    expect(text).toContain("Everyone who can push to main of acme/shop can do all of this.");
    expect(text).toContain("Approve: for good. Take it back on the card of the app, under Who has access.");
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
  /** Its request is long gone, from History too. */
  const later = (f: Fixture, days: number) => {
    f.advance(days * 86_400_000);
    f.sweeps();
    f.sql.exec("DELETE FROM past_requests WHERE closed_at<?", Date.now() - 90 * 86_400_000);
    f.changed();
  };
  const noes = (f: Fixture) =>
    f.sql.exec("SELECT caller, request, by_member, run, attempt FROM app_noes").toArray();
  scenario("a no outlives its request, and a run that somebody starts by hand ends it", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    expect(noes(f)).toEqual([{ caller: "shop", request: askId, by_member: "owner", run: "1", attempt: 1 }]);
    for (const days of [8, 100]) {
      later(f, days);
      expect(f.requests()).toEqual([]);
      expect((await deploy(f, run(2 + days))).error?.message).toContain(NO);
    }
    // The other question is a new one.
    expect((await deploy(f, run(3), { hostnames: ["shop.example.com"] })).askId).toEqual(expect.any(String));
    const again = await deploy(f, run(200, 1, "workflow_dispatch"));
    expect(again.askId).toEqual(expect.any(String));
    expect(noes(f)).toEqual([]);
    // Nobody answered. The next push asks, because somebody wanted this again.
    later(f, 8);
    const next = await deploy(f, run(201));
    expect(next.askId).toEqual(expect.any(String));
    expect(next.askId).not.toBe(again.askId);
  });
  scenario(
    "a no to a run that somebody started by hand holds for that run too, also without its request",
    async (f) => {
      start(f);
      const { askId } = await deploy(f, run(7, 2));
      await f.op("owner", "ask.answer", { askId, answer: "deny" });
      later(f, 8);
      expect((await deploy(f, run(7, 2))).error?.message).toContain(NO);
      expect((await deploy(f, run(7, 3))).askId).toEqual(expect.any(String));
    },
  );
  scenario("an update brings the noes along from their requests, once", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    const kept = f.sql.exec("SELECT * FROM app_noes").toArray();
    expect(kept).toHaveLength(1);
    // As an older kitshn left it.
    f.sql.exec("DROP TABLE app_noes");
    f.update();
    expect(f.sql.exec("SELECT * FROM app_noes").toArray()).toEqual(kept);
    // One that ended does not come back with the next update, although its request is still there.
    f.sql.exec("DELETE FROM app_noes");
    f.update();
    expect(noes(f)).toEqual([]);
    // A later request that is open says more than the no before it.
    await deploy(f, run(9, 1, "workflow_dispatch"));
    f.sql.exec("DROP TABLE app_noes");
    f.update();
    expect(noes(f)).toEqual([]);
  });
  scenario("a yes ends every no to that app", async (f) => {
    start(f);
    const first = await deploy(f, run(1), { hostnames: ["shop.example.com"] });
    await f.op("owner", "ask.answer", { askId: first.askId, answer: "deny" });
    const { askId } = await deploy(f, run(2));
    expect(noes(f)).toHaveLength(1);
    await f.approve("owner", askId);
    expect(await deploy(f, run(2))).toMatchObject({ ok: true });
    expect(noes(f)).toEqual([]);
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
  expect((await f.view("owner", askId!))!.effects.join("\n")).toContain(
    "Approve once: makes the app and lets one",
  );
  await f.approveOnce("owner", askId!);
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
  await f.approveOnce("owner", askId!);
  expect(await deploy(f)).toMatchObject({ ok: true });
  f.advance(25 * 3_600_000);
  expect(await steps(f)).toEqual([false, false, false]);
});
