// The first deploy of a trusted repository that no share serves: one owner answers for all of it. "Approve" gives the
// repository control of its app for good, and "Approve once" one deploy of it.
import { describe, expect } from "vitest";
import { askBinding, evaluateRule, type CardId, type MemberId } from "@kitshn/core";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { keepNo, noesFor } from "../src/v3/kernel/noes.ts";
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
const NO = "somebody who may decide said no to this";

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
  scenario("a no holds for every run, however it started", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    const runs = [run(1), run(2), run(1, 2), run(1, 7), run(3, 1, "workflow_dispatch")];
    for (const who of runs) expect((await deploy(f, who)).error?.message).toContain(NO);
    expect(noes(f)).toHaveLength(1);
    const other = await deploy(f, run(4), { hostnames: ["shop.example.com"] });
    expect(other.askId).toEqual(expect.any(String));
  });
  scenario("only another need is another question, and not another release, command or order", async (f) => {
    start(f);
    const build = {
      on: "github.tagged",
      where: { subject: "app" },
      runOn: ["m-a", "m-b"],
      handler: { kind: "command", run: "make" },
    };
    const recipe = {
      hostnames: ["a.example.com", "b.example.com"],
      suggest: { wires: [{ who: { kind: "everyone" }, level: "view" }] },
      envSummary: [{ key: "TOKEN", kind: "secret", optional: false }],
      uploads: [{ ...build, on: "site.uploaded" }],
    };
    const { askId } = await deploy(f, run(1), recipe);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    const same = [
      { ...recipe, releaseDigest: "a".repeat(64) },
      { ...recipe, hostnames: recipe.hostnames.toReversed() },
      { ...recipe, envSummary: [{ key: "OTHER", kind: "value", optional: true }] },
      { ...recipe, commands: ["Say hello"], buttons: true },
      {
        ...recipe,
        uploads: [
          { ...build, on: "site.uploaded", runOn: ["m-b", "m-a"], timeout: 60_000 },
          { ...build, on: "site.uploaded", handler: { kind: "command", run: "make all" } },
        ],
      },
    ];
    for (const each of same) expect((await deploy(f, run(2), each)).error?.message).toContain(NO);
    const others = [
      { ...recipe, hostnames: ["a.example.com"] },
      { ...recipe, suggest: { wires: [{ who: { kind: "everyone" }, level: "use" }] } },
      { ...recipe, uploads: [{ ...build, on: "site.uploaded", secrets: ["store"] }] },
    ];
    for (const each of others) {
      const asked = await deploy(f, run(3), each);
      expect(asked.askId, JSON.stringify(asked)).toEqual(expect.any(String));
    }
  });
  /** Its request is long gone, from History too. */
  const later = (f: Fixture, days: number) => {
    f.advance(days * 86_400_000);
    f.sweeps();
    f.sql.exec("DELETE FROM past_requests WHERE closed_at<?", Date.now() - 90 * 86_400_000);
    f.changed();
  };
  const noes = (f: Fixture) => f.sql.exec("SELECT caller, request, by_member FROM app_noes").toArray();
  scenario("a no outlives its request, and also a request that nobody answers later", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    expect(noes(f)).toEqual([{ caller: "shop", request: askId, by_member: "owner" }]);
    for (const days of [8, 100]) {
      later(f, days);
      expect(f.requests()).toEqual([]);
      expect((await deploy(f, run(2 + days))).error?.message).toContain(NO);
    }
    // The other question is a new one.
    expect((await deploy(f, run(3), { hostnames: ["shop.example.com"] })).askId).toEqual(expect.any(String));
    // An owner lets it ask again, and nobody answers. The next push asks, because the no is gone.
    expect(await f.op("owner", "deploy.ask_again", { request: askId })).toMatchObject({ ok: true });
    const again = await deploy(f, run(200));
    expect(again.askId).toEqual(expect.any(String));
    later(f, 8);
    const next = await deploy(f, run(201));
    expect(next.askId).toEqual(expect.any(String));
    expect(next.askId).not.toBe(again.askId);
  });
  type Noes = {
    noes?: { request: string; memberId: string; by: string | null; at: number; text: string | null }[];
  };
  const read = async (f: Fixture, who: string) =>
    ((await f.op(who, "state.read", {})) as unknown as { data: Noes }).data.noes ?? [];
  scenario(
    "each viewer of the repository reads the no, and only who may take it back reads what it was",
    async (f) => {
      start(f);
      f.grant("garden", "kim");
      f.grant("garden", "shop", { id: "shops", level: "view" });
      f.changed();
      const { askId } = await deploy(f);
      await f.op("owner", "ask.answer", { askId, answer: "deny" });
      const push = (await deploy(f, run(2))).error!.message;
      expect(push).toContain(`said no to this on ${new Date().toISOString().slice(0, 10)}`);
      expect(push).toContain(`kitshn op deploy.ask_again '{"request":"${askId}"}'`);
      expect(push).toContain("in Who, on the Member of this repository");
      const text = expect.stringContaining('"app"');
      expect(await read(f, "owner")).toEqual([
        { request: askId, memberId: "shop", by: "owner", at: expect.any(Number), text },
      ]);
      const sees = new Set(
        (
          (await f.op("kim", "state.read", {})) as unknown as { data: { members: { id: string }[] } }
        ).data.members.map(({ id }) => id),
      );
      expect(sees.has("shop")).toBe(true);
      const by = sees.has("owner") ? "owner" : null;
      expect(await read(f, "kim")).toEqual([
        { request: askId, memberId: "shop", by, at: expect.any(Number), text: null },
      ]);
      expect((await f.op("kim", "deploy.ask_again", { request: askId })).error?.code).toBe("refused");
      expect(noes(f)).toHaveLength(1);
    },
  );
  scenario("an owner lets it ask again, which gives nothing by itself", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    later(f, 100);
    const wires = () => f.sql.exec("SELECT * FROM wires ORDER BY id").toArray();
    const before = wires();
    expect(await f.op("owner", "deploy.ask_again", { request: askId })).toMatchObject({ ok: true });
    expect([noes(f), wires(), made(f)]).toEqual([[], before, 0]);
    const [change] = f.sql.exec("SELECT summary FROM changes ORDER BY id DESC LIMIT 1").toArray();
    expect(change).toEqual({ summary: "deploy.ask_again shop app" });
    const next = await deploy(f, run(5));
    expect(next.askId).toEqual(expect.any(String));
    expect((await f.op("owner", "deploy.ask_again", { request: askId })).error?.code).toBe("not-found");
  });
  scenario(
    "somebody whose share asks reaches it with an approval, and reads no name of the map on its page",
    async (f) => {
      start(f);
      const { askId } = await deploy(f);
      await f.op("owner", "ask.answer", { askId, answer: "deny" });
      f.grant("kitshn", "bot", { id: "bots", asks: "owner" });
      f.changed();
      const send = () => f.op("bot", "deploy.ask_again", { request: askId });
      const asked = await send();
      expect(asked.askId, JSON.stringify(asked)).toEqual(expect.any(String));
      const page = JSON.stringify(await f.view("owner", asked.askId!));
      expect(page).toContain("acme/shop may ask again for something that not everybody here may see.");
      expect(page).not.toContain("Create Worker app");
      expect(page).toContain("This gives nothing by itself.");
      expect(noes(f)).toHaveLength(1);
      await f.approve("owner", asked.askId);
      expect(await send()).toMatchObject({ ok: true });
      expect(noes(f)).toEqual([]);
      expect((await f.op("bot", "deploy.ask_again", { request: "none" })).error?.code).toBe("not-found");
    },
  );
  scenario("the page names what it was when everybody who reads it reads the whole map", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    f.grant("kitshn", "bot", { id: "bots", asks: "owner" });
    f.grant("kitshn", "bot", { id: "reads", ops: ["state.read"] });
    f.changed();
    const asked = await f.op("bot", "deploy.ask_again", { request: askId });
    const page = JSON.stringify(await f.view("owner", asked.askId!));
    expect(page).toContain("acme/shop may ask again for this:");
    expect(page).toContain("Create Worker app");
  });
  scenario("an update brings the noes along from their requests, once", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    const all = "SELECT app, asked, caller, request, by_member, at FROM app_noes";
    const kept = f.sql.exec(all).toArray();
    expect(kept).toHaveLength(1);
    // As an older kitshn left it.
    f.sql.exec("DROP TABLE app_noes");
    f.update();
    expect(f.sql.exec(all).toArray()).toEqual(kept);
    // Nobody kept the words of its page, so the name of the app stands there.
    expect(f.sql.exec("SELECT text FROM app_noes").one().text).toBe("app");
    // One that ended does not come back with the next update, although its request is still there.
    f.sql.exec("DELETE FROM app_noes");
    f.update();
    expect(noes(f)).toEqual([]);
    // A later request that is open says more than the no before it.
    await deploy(f, run(9));
    f.sql.exec("DROP TABLE app_noes");
    f.update();
    expect(noes(f)).toEqual([]);
  });
  scenario("a no from an older kitshn holds for the same recipe", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    // It took in the whole recipe.
    const text = "deploy.ensure_card asked";
    const old = await askBinding(await f.askKey(), text, { key: "app", driver: "cf-worker", hostnames: [] });
    f.sql.exec("UPDATE app_noes SET asked=?", old);
    expect((await deploy(f, run(2))).error?.message).toContain(NO);
  });
  scenario("a share for this operation alone shows no app, machine or address", async (f) => {
    start(f);
    f.grant("garden", "kim");
    f.grant("garden", "shop", { id: "shops", level: "view" });
    f.grant("kitshn", "kim", { id: "kims", ops: ["deploy.ask_again"] });
    f.changed();
    const { askId } = await deploy(f, run(1), { hostnames: ["secret.example.com"] });
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    expect((await read(f, "kim"))[0]!.text).toBe("Something that you may not see all of.");
    expect((await read(f, "owner"))[0]!.text).toContain("secret.example.com");
    expect(await f.op("kim", "deploy.ask_again", { request: askId! })).toMatchObject({ ok: true });
  });
  for (const several of [false, true])
    scenario(`an update brings no no along that a later yes ended, several people: ${several}`, async (f) => {
      start(f);
      f.flags.enabled = several;
      f.changed();
      const first = await deploy(f, run(1), { hostnames: ["shop.example.com"] });
      const no = await f.op("owner", "ask.answer", { askId: first.askId, answer: "deny" });
      expect(no).toMatchObject({ ok: true });
      f.advance(1000);
      f.flags.enabled = true;
      f.changed();
      const { askId } = await deploy(f, run(2));
      await f.approve("owner", askId);
      expect(await deploy(f, run(2))).toMatchObject({ ok: true });
      f.sql.exec("DROP TABLE app_noes");
      f.update();
      expect(noes(f)).toEqual([]);
    });
  scenario("a no stays when an owner deletes the Member, which the next run brings back", async (f) => {
    start(f);
    const { askId } = await deploy(f);
    await f.op("owner", "ask.answer", { askId, answer: "deny" });
    expect(await f.op("owner", "member.delete", { memberId: "shop" })).toMatchObject({ ok: true });
    expect(noes(f)).toHaveLength(1);
    expect(await read(f, "owner")).toEqual([]);
    expect((await deploy(f, run(2))).error?.message).toContain(NO);
    // Who shows it on the Member that the repository has now, and an owner takes it back there.
    expect(await read(f, "owner")).toMatchObject([{ request: askId, memberId: "repo:acme/shop" }]);
    // Another repository that got the name later has none of it.
    const other = { ...REPO, oidcRepoId: "888", oidcRunId: "1" };
    await f.op("owner", "member.delete", { memberId: "repo:acme/shop" });
    expect((await deploy(f, other)).askId).toEqual(expect.any(String));
    expect(await read(f, "owner")).toEqual([]);
    // Neither has a new name of the same one another answer.
    const renamed = { ...run(3), externalId: "acme/store" };
    expect((await deploy(f, renamed)).error?.message).toContain(NO);
    expect(await read(f, "owner")).toMatchObject([{ request: askId, memberId: "repo:acme/store" }]);
    expect(await f.op("owner", "deploy.ask_again", { request: askId })).toMatchObject({ ok: true });
    const [change] = f.sql.exec("SELECT summary FROM changes ORDER BY id DESC LIMIT 1").toArray();
    expect(change).toEqual({ summary: "deploy.ask_again repo:acme/store app" });
    expect((await deploy(f, renamed)).askId).toEqual(expect.any(String));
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
scenario("the Map reads a no only for a repository that its viewer sees", async (f) => {
  const no = (repo: string, caller: string) =>
    keepNo(
      f.sql,
      { key: `${repo}:www`, asked: caller, what: "www" },
      { caller, request: `ask-${caller}`, by: "owner", at: 1 },
    );
  const read = () => {
    const graph = loadGraph(f.sql);
    const { sql, cost } = trackSql(f.sql);
    const list = noesFor(sql, graph, "owner" as MemberId, [...graph.members.values()], Date.now());
    return { list: list.map(({ request }) => request), rows: cost().rowsRead };
  };
  // No refusal: 1 to see that there is any, 2 for the one repository here, 2 to look its number up, and 2 to sort nothing.
  const none = { list: [], rows: 7 };
  no("90000", "gone");
  expect(read()).toEqual(none);
  for (let gone = 1; gone < 120; gone++) no(String(90_000 + gone), `gone-${gone}`);
  expect(read()).toEqual(none);
  no("777", "shop");
  // From before kitshn kept the number of a repository.
  putMember(f.sql, { kind: "leaf", id: "old", verifier: "repo", externalId: "acme/old", body: {} });
  no("555", "old");
  f.changed();
  expect(read().list.toSorted()).toEqual(["ask-old", "ask-shop"]);
});
