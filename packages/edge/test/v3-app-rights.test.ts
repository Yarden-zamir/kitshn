// What a yes that lasts gives a new service on its machine: each new version of this one app, and nothing else there.
import { cardTarget, evaluateRule, type CardId, type MemberId } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { addMemberEdge, getCard, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { startNeed } from "../src/v3/kernel/app-rights.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { endOnce } from "../src/v3/kernel/preview-access.ts";
import { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { type Fixture, REPO, approval, scenario } from "./two-approvals.ts";

const DAY = 24 * 3_600_000;
const start = (f: Fixture, several = false) => {
  f.unshare();
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  for (const id of ["attic", "zoo"]) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    const leaf = { kind: "leaf", id: "m-" + id, verifier: "place", externalId: id, body: { name: id } };
    putMember(f.sql, leaf as never);
    if (id === "attic") addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
  if (several) {
    const requirements = [approval("jo"), approval("owner")];
    f.grant("kitshn", "jo", { id: "jo-all" });
    f.shareAll([
      { id: "both", targetKind: "room", targetId: "garden", requirements },
      { id: "both2", targetKind: "card", targetId: "attic", requirements },
    ]);
  } else {
    f.grant("garden", "bot", { id: "asks", asks: "owner" });
    f.grant("attic", "bot", { id: "asks-attic", targetKind: "card", asks: "owner" });
  }
  f.changed();
};
const app = (f: Fixture, cardId = "web") =>
  f.op("bot", "deploy.ensure_card", {
    cardId,
    key: cardId,
    driver: "service",
    hostnames: [],
    suggest: { room: "Garden" },
  });
const may = (f: Fixture, id: string, op: string) => {
  const requirements = [{ ...cardTarget(id as CardId), level: "control", op } as const];
  const call = { caller: "bot" as MemberId, passkey: false, requirements };
  return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
};
/** Whether the caller may start a version of this app on this machine without asking. */
const starts = (f: Fixture, id = "web", place = "attic") => {
  const need = startNeed(loadGraph(f.sql), "bot" as MemberId, place as CardId, id as CardId, Date.now());
  return may(f, id, "service.publish") && may(f, place, need.op!);
};
const onMachine = (f: Fixture) =>
  f.sql
    .exec("SELECT ops FROM wires WHERE id LIKE '%:app.%'")
    .toArray()
    .map(({ ops }) => ops);

for (const several of [false, true])
  describe(several ? "two approvers" : "one approver", () => {
    const yes = async (f: Fixture, askId: string | undefined) => {
      if (several) await f.approve("jo", askId);
      await f.approve("owner", askId);
    };
    scenario("each new version of this one service runs, and nothing else on the machine", async (f) => {
      start(f, several);
      const { askId } = await app(f);
      const page = (await f.view("owner", askId!))!.effects.join("\n");
      expect(page).toContain("Each new version of this app runs on the machine attic as the user of kitshn");
      expect(page.includes("deploys this app without asking any of you.")).toBe(several);
      await yes(f, askId);
      expect(await app(f)).toMatchObject({ ok: true });
      f.advance(30 * DAY);
      expect(starts(f)).toBe(true);
      // Neither any command there, nor another app, nor another machine.
      expect(
        ["exec.run", "exec.ssh", "events.run", "deploy.start"].filter((op) => may(f, "attic", op)),
      ).toEqual([]);
      expect(starts(f, "web", "zoo")).toBe(false);
      putCard(f.sql, card("other", { roomId: "garden", placeId: "attic" as never }));
      f.changed();
      expect(starts(f, "other")).toBe(false);
    });
    scenario("whoever takes the app back ends that too, also for a later app with this ID", async (f) => {
      start(f, several);
      await yes(f, (await app(f)).askId);
      expect(await app(f)).toMatchObject({ ok: true });
      expect(onMachine(f)).toHaveLength(1);
      expect(await f.op("owner", "wire.delete", { wireId: "w:web:deploy:bot" })).toMatchObject({ ok: true });
      expect(starts(f)).toBe(false);
      await f.settle();
      expect(onMachine(f)).toEqual([]);
      expect(getCard(f.sql, "web")).not.toBeNull();
    });
    scenario("another computer that takes over the machine gets none of it", async (f) => {
      start(f, several);
      const is = (clientId: string) => {
        const machine = { clientId, key: { kind: "public", publicKey: "x", fingerprint: clientId } };
        putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: { machine } } }));
        f.changed();
      };
      is("first.access");
      const { askId } = await app(f);
      // The open request ends too.
      is("second.access");
      const again = await app(f);
      expect(again.askId).not.toBe(askId);
      await yes(f, again.askId);
      expect(await app(f)).toMatchObject({ ok: true });
      expect([starts(f), onMachine(f).length]).toEqual([true, 1]);
      is("third.access");
      expect(starts(f)).toBe(false);
      await f.settle();
      // Only that it had the right, so that its next deploy may ask.
      expect(onMachine(f)).toEqual(['["app.before.web"]']);
      is("second.access");
      expect(starts(f)).toBe(false);
    });
    scenario("the review says that its code stops only where that is true", async (f) => {
      start(f, several);
      await yes(f, (await app(f)).askId);
      expect(await app(f)).toMatchObject({ ok: true });
      const review = async () => {
        const { revision } = await f.identity<{ revision: string }>("owner", "sharing/snapshot", {});
        const wires = [{ id: "w:web:deploy:bot", delete: true }];
        const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires };
        return JSON.stringify(await f.identity("owner", "sharing/review", proposal)).includes(
          "starts no more",
        );
      };
      expect(await review()).toBe(true);
      f.grant("attic", "bot", { id: "any", targetKind: "card", ops: ["exec.run"] });
      f.changed();
      expect(await review()).toBe(false);
      f.sql.exec("DELETE FROM wires WHERE id='any'");
      f.grant("garden", "bot", { id: "room" });
      f.changed();
      expect(await review()).toBe(false);
    });
    scenario(
      "the review says so too when a share only gives less, or when it is one of the Room",
      async (f) => {
        start(f, several);
        await yes(f, (await app(f)).askId);
        expect(await app(f)).toMatchObject({ ok: true });
        const review = async (wire: object): Promise<boolean> => {
          const { revision } = await f.identity<{ revision: string }>("owner", "sharing/snapshot", {});
          const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires: [wire] };
          const said = JSON.stringify(await f.identity("owner", "sharing/review", proposal));
          expect(said).toContain("effects");
          return said.includes("code starts no more on attic");
        };
        const own = {
          id: "w:web:deploy:bot",
          targetKind: "card",
          targetId: "web",
          who: "bot",
          level: "control",
          ops: null,
          endsAt: null,
          requirements: [],
        };
        expect(await review({ ...own, level: "view" })).toBe(true);
        expect(await review({ ...own, ops: ["compose.logs"] })).toBe(true);
        expect(await review({ ...own, requirements: [approval("owner")] })).toBe(true);
        expect(await review({ ...own, endsAt: Date.now() + DAY })).toBe(false);
        f.grant("garden", "bot", { id: "room" });
        f.changed();
        expect(await review({ ...own, level: "view" })).toBe(false);
        expect(await f.op("owner", "wire.delete", { wireId: own.id })).toMatchObject({ ok: true });
        expect(await review({ id: "room", delete: true })).toBe(true);
      },
    );
    scenario("once: one version, and then nothing stays on the machine", async (f) => {
      start(f, several);
      const { askId } = await app(f);
      if (several) await f.approve("jo", askId);
      await f.approveOnce("owner", askId!);
      expect(await app(f)).toMatchObject({ ok: true });
      expect(starts(f)).toBe(true);
      endOnce(f.sql, "web" as CardId, Date.now());
      f.changed();
      expect([starts(f), onMachine(f)]).toEqual([false, []]);
    });
  });

describe("the builds of a repository", () => {
  const run = (id: number) => ({ ...REPO, oidcRunId: String(id), oidcRunAttempt: "1", oidcEvent: "push" });
  const build = (more: object = {}) => ({
    on: "github.tagged",
    where: {},
    runOn: ["attic", "zoo"],
    handler: { kind: "command", run: "make" },
    secrets: ["signing"],
    ...more,
  });
  const begin = (f: Fixture) => {
    start(f);
    f.sql.exec("DELETE FROM wires WHERE id LIKE 'asks%'");
    putCard(f.sql, card("signing", { roomId: "shed", capabilities: { values_meta: {} } }));
    f.changed();
  };
  const deploy = (f: Fixture, id = 1, builds: object[] | null = [build()]) =>
    f.as(run(id), "deploy.ensure_card", {
      key: "app",
      driver: "cf-worker",
      hostnames: [],
      ...(builds ? { builds } : {}),
    });
  const ID = "SELECT id FROM cards WHERE id LIKE 'app-shop%'";
  const sync = async (f: Fixture, id: number, more: object = {}) => {
    const { id: cardId } = f.sql.exec<{ id: string }>(ID).one();
    const spec = {
      ...build(more),
      where: { subject: cardId },
      recipe: { source: "acme/shop", name: "mac" },
    };
    const { data } = await f.as(run(id), "subscriptions.list", {});
    const expected = data.subscriptions.map(({ id, version }: any) => ({ id, version }));
    return f.as(run(id), "subscriptions.replace", { source: "acme/shop", expected, keep: [], specs: [spec] });
  };
  /** What the repository may do on a machine and with the keys, outside of its app. */
  const outside = (f: Fixture) =>
    [
      ["attic", "exec.run"],
      ["attic", "events.run"],
      ["signing", "secrets.read.*"],
    ].filter(([id, op]) => {
      const requirements = [{ ...cardTarget(id as CardId), level: "control", op: op! } as const];
      const call = { caller: "shop" as MemberId, passkey: false, requirements };
      return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
    });
  const text = async (f: Fixture, askId: string | undefined) =>
    (await f.view("owner", askId!))!.effects.join("\n");

  scenario("one yes to the new app covers them, and gives the repository nothing else there", async (f) => {
    begin(f);
    const { askId } = await deploy(f, 1, [
      build({ files: ["shop.dmg"], prerelease: false, fallback: "mac.yml" }),
    ]);
    const page = await text(f, askId);
    expect(page).toContain("Puts these files into the GitHub release of the tag: shop.dmg");
    expect(page).toContain("GitHub runs the workflow mac.yml when no machine can.");
    expect(page).toContain("is built on one of these machines: attic, zoo, as the user of kitshn");
    expect(page).toContain("Its builds get all keys of: signing");
    await f.approve("owner", askId);
    expect(
      await deploy(f, 1, [build({ files: ["shop.dmg"], prerelease: false, fallback: "mac.yml" })]),
    ).toMatchObject({ ok: true });
    expect(await sync(f, 1)).toMatchObject({ ok: true, data: { changed: 1 } });
    // Another command of the same build is nothing new.
    const other = { handler: { kind: "command", run: "make all" } };
    expect(await sync(f, 2, other)).toMatchObject({ ok: true, data: { changed: 1 } });
    expect(f.requests()).toEqual(["consumed"]);
    expect(outside(f)).toEqual([]);
    expect(onMachine(f)).toHaveLength(3);
    // Whoever takes the app back ends the builds too.
    const { id } = f.sql.exec<{ id: string }>(ID).one();
    const { revision } = await f.identity<{ revision: string }>("owner", "sharing/snapshot", {});
    const wires = [{ id: `w:${id}:deploy:shop`, delete: true }];
    const proposal = { viewer: "owner", revision, requestId: crypto.randomUUID(), wires };
    const review = JSON.stringify(await f.identity("owner", "sharing/review", proposal));
    expect(review).toContain("Its code starts no more on ");
    expect(review).toContain("Its builds get no more keys of ");
    expect(review).toContain("What runs already goes on until somebody stops it.");
    expect(await f.op("owner", "wire.delete", { wireId: `w:${id}:deploy:shop` })).toMatchObject({ ok: true });
    await f.settle();
    expect(onMachine(f)).toEqual([]);
    expect((await sync(f, 3)).ok).toBe(false);
  });
  scenario(
    "a build runs on that machine and gets the key, and neither once the app is taken back",
    async (f) => {
      vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
      begin(f);
      await f.approve("owner", (await deploy(f)).askId);
      expect(await deploy(f)).toMatchObject({ ok: true });
      expect(await sync(f, 1)).toMatchObject({ ok: true });
      const key = { cardId: "signing", key: "KEY", value: "of-the-vault", preview: false };
      expect(await f.op("owner", "values.set", key)).toMatchObject({ ok: true });
      const { id } = f.sql.exec<{ id: string }>(ID).one();
      f.awake.add("attic");
      const tag = (n: number, repo = "acme/shop") =>
        f.hears({
          id: `t${n}`,
          type: "github.tagged",
          subject: id,
          data: { repo, repoId: "777", cardId: id, tag: `v${n}`, sha: "d".repeat(40) },
        });
      const attic = { verifier: "place", externalId: "attic" };
      const claim = async () =>
        (await f.as(attic, "deliveries.claim", { pinnedRecipes: true })).data?.delivery ?? null;
      tag(1);
      const first = await claim();
      expect(first).toMatchObject({ event: { type: "github.tagged" } });
      const read = () =>
        f.as(attic, "deliveries.credentials", { deliveryId: first.deliveryId, attempt: first.attempt });
      // GitHub is not here, so its token comes from this test. The keys are read as in a real run.
      type Internal = { internalOp(caller: unknown, name: string, input: unknown): Promise<unknown> };
      const map = ProductionKitshnV3.prototype as unknown as Internal;
      const real = map.internalOp;
      vi.spyOn(map, "internalOp").mockImplementation(function (this: Internal, caller, name, input) {
        const token = { token: "t", expiresAt: "x", defaultBranch: "main", repo: "acme/shop" };
        return name === "github.mint_token"
          ? Promise.resolve({ result: { ok: true, data: token }, events: [] })
          : real.call(this, caller, name, input);
      });
      expect(await read()).toMatchObject({ ok: true, data: { secrets: { KEY: "of-the-vault" } } });
      // Somebody gave the repository away. Its number stays, and its new owner has no yes of anybody.
      tag(3, "other/shop");
      expect(await claim()).toBeNull();
      expect(f.sql.exec("SELECT error FROM deliveries WHERE event_id='t3'").one().error).toContain(
        "has another owner on GitHub now: other/shop",
      );
      await f.op("owner", "wire.delete", { wireId: `w:${id}:deploy:shop` });
      expect((await read()).ok).toBe(false);
      tag(2);
      expect(await claim()).toBeNull();
    },
  );
  scenario(
    "a repository with another owner gets the app by a share, and its builds by a new yes",
    async (f) => {
      begin(f);
      await f.approve("owner", (await deploy(f)).askId);
      await deploy(f);
      expect(await sync(f, 1)).toMatchObject({ ok: true });
      const { id } = f.sql.exec<{ id: string }>(ID).one();
      const theirs = (n: number) => ({ ...run(n), externalId: "other/shop", oidcOwner: "other" });
      const again = (n: number) =>
        f.as(theirs(n), "deploy.ensure_card", { key: "app", driver: "cf-worker", hostnames: [] });
      expect((await again(2)).ok).toBe(false);
      putMember(f.sql, {
        kind: "leaf",
        id: "repo:other/shop",
        verifier: "repo",
        externalId: "other/shop",
        body: { name: "other/shop", repoId: "777" },
      } as never);
      f.grant(id, "repo:other/shop", { id: "theirs", targetKind: "card" });
      f.changed();
      expect(await again(3)).toMatchObject({ ok: true, data: { cardId: id } });
      const theirBuilds = () =>
        f.as(theirs(3), "subscriptions.replace", {
          source: "other/shop",
          expected: [],
          keep: [],
          specs: [{ ...build(), where: { subject: id }, recipe: { source: "other/shop", name: "mac" } }],
        });
      const { askId } = await theirBuilds();
      expect(await text(f, askId)).toContain(
        "Everyone who can push to other/shop can change what runs there.",
      );
      await f.approve("owner", askId);
      expect(await theirBuilds()).toMatchObject({ ok: true, data: { changed: 1 } });
    },
  );
  scenario("once: they do not start by themselves", async (f) => {
    begin(f);
    const { askId } = await deploy(f);
    expect(await text(f, askId)).toContain("It gives no shares, and starts no builds.");
    await f.approveOnce("owner", askId!);
    expect(await deploy(f)).toMatchObject({ ok: true });
    expect(onMachine(f)).toEqual([]);
  });
  scenario("the no of a person whom a share names holds for builds, and not for a new app", async (f) => {
    begin(f);
    f.grant("kitshn", "jo", { id: "jo-all" });
    f.changed();
    await f.approve("owner", (await deploy(f, 1, null)).askId);
    expect(await deploy(f, 1, null)).toMatchObject({ ok: true });
    f.grant("attic", "shop", { id: "asks-jo", targetKind: "card", asks: "jo" });
    f.grant("garden", "shop", { id: "asks-jo-too", asks: "jo" });
    f.changed();
    const asked = await sync(f, 1, { secrets: undefined, runOn: ["attic"] });
    expect(asked.askId, JSON.stringify(asked)).toEqual(expect.any(String));
    expect(await f.op("jo", "ask.answer", { askId: asked.askId, answer: "deny" })).toMatchObject({
      ok: true,
    });
    const next = await sync(f, 2, { secrets: undefined, runOn: ["attic"] });
    expect(next.error?.message).toContain("somebody who may decide said no to this");
    const app = (id: number) =>
      f.as(run(id), "deploy.ensure_card", {
        key: "second",
        driver: "cf-worker",
        hostnames: [],
        suggest: { room: "Garden" },
      });
    const first = await app(3);
    expect(await f.op("jo", "ask.answer", { askId: first.askId, answer: "deny" })).toMatchObject({
      ok: true,
    });
    const again = await app(4);
    expect(again.askId, JSON.stringify(again)).toEqual(expect.any(String));
    expect(again.askId).not.toBe(first.askId);
  });
  scenario("from an older command line they ask on a page of their own, and a no holds", async (f) => {
    begin(f);
    const first = await deploy(f, 1, null);
    await f.approve("owner", first.askId);
    expect(await deploy(f, 1, null)).toMatchObject({ ok: true });
    const asked = await sync(f, 1);
    expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
    expect(await text(f, asked.askId)).toContain("Its builds get all keys of: signing");
    await f.op("owner", "ask.answer", { askId: asked.askId, answer: "deny" });
    expect((await sync(f, 2)).error?.message).toContain("somebody who may decide said no to this");
    // Something else is another question.
    const other = await sync(f, 3, { secrets: undefined });
    expect(other.askId).toEqual(expect.any(String));
    await f.approve("owner", other.askId);
    expect(await sync(f, 3, { secrets: undefined })).toMatchObject({ ok: true });
    expect([onMachine(f).length, outside(f)]).toEqual([2, []]);
    expect(await sync(f, 4, { secrets: undefined, handler: { kind: "command", run: "x" } })).toMatchObject({
      ok: true,
    });
  });
});

scenario("the review of a share speaks of a machine and a port only where the card has them", async (f) => {
  for (const [targetId, onMachine] of [
    ["app", true],
    ["site", false],
  ] as const) {
    const { viewer, revision } = await f.identity<{ viewer: string; revision: string }>(
      "owner",
      "sharing/snapshot",
      {},
    );
    const wire = { id: crypto.randomUUID(), who: "everyone", targetKind: "card", targetId, level: "view" };
    const wires = [{ ...wire, ops: null, endsAt: null, requirements: [] }];
    const proposal = { viewer, revision, requestId: crypto.randomUUID(), wires };
    const { effects } = await f.identity<{ effects: string[] }>("owner", "sharing/review", proposal);
    const says = effects.join(" ");
    expect(says).toContain("Who can open its address");
    expect([says.includes("on its machine"), says.includes("its port")], says).toEqual([
      onMachine,
      onMachine,
    ]);
  }
});
