// What a yes that lasts gives the builds of a new app: its machines and its keys, and nothing else there.
import { cardTarget, evaluateRule, type CardId, type MemberId } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { addMemberEdge, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { ProductionKitshnV3 } from "../src/v3/worker.ts";
import { type Fixture, REPO, approval, scenario } from "./two-approvals.ts";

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
const onMachine = (f: Fixture) =>
  f.sql
    .exec("SELECT ops FROM wires WHERE id LIKE '%:app.%'")
    .toArray()
    .map(({ ops }) => ops as string);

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
  scenario("another computer that takes over the machine gets none of it", async (f) => {
    begin(f);
    const is = (clientId: string) => {
      const machine = { clientId, key: { kind: "public", publicKey: "x", fingerprint: clientId } };
      putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: { machine } } }));
      f.changed();
    };
    is("first.access");
    await f.approve("owner", (await deploy(f)).askId);
    expect(await deploy(f)).toMatchObject({ ok: true });
    const { id } = f.sql.exec<{ id: string }>(ID).one();
    const attic = () => onMachine(f).filter((ops) => ops.includes(`.${id}`) && !ops.includes("keys"));
    expect(attic()).toContain(`["app.run.${id}@first_access"]`);
    is("second.access");
    await f.settle();
    // Only that it had the right.
    expect(attic()).toContain(`["app.before.${id}"]`);
    expect(attic().join()).not.toContain("first_access");
  });
  scenario(
    "whoever looks at the access of the machine and of the keys sees it, in each way, and can end it",
    async (f) => {
      begin(f);
      const machine = {
        clientId: "first-1a2b.access",
        key: { kind: "public", publicKey: "x", fingerprint: "first" },
      };
      putCard(f.sql, card("attic", { roomId: "shed", capabilities: { place: { machine } } }));
      f.changed();
      await f.approve("owner", (await deploy(f)).askId);
      expect(await deploy(f)).toMatchObject({ ok: true });
      const { id } = f.sql.exec<{ id: string }>(ID).one();
      const right = `app.run.${id}@first-1a2b_access`;
      const read = { _passive: true } as const;
      for (const [on, op] of [
        [{ cardId: "attic" }, right],
        [{ cardId: "signing" }, "app.keys." + id],
        [{ roomId: "shed" }, right],
      ] as const) {
        // An agent, and a person with their login.
        const plain = await f.op("owner", "state.access", { ...read, ...on });
        const signed = await f.own("owner", "state.access", { ...read, ...on });
        for (const answer of [plain, signed]) {
          expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
          expect(JSON.stringify(answer.data)).toContain(op);
        }
        // Both answers have the same shape. Only a login learns the number of the map, and what its passkey could show.
        const { revision: _, ...data } = signed.data;
        expect(data).toEqual(plain.data);
      }
      // `wire.set` takes neither a new one with this name nor a change of this one.
      const wireId = `w:attic:app.run.${id}`;
      const share = {
        targetKind: "card",
        targetId: "attic",
        who: "shop",
        level: "control",
        ops: [right],
      } as const;
      const conditions = { asks: null, needsPasskey: false, endsAt: null };
      for (const each of [null, wireId])
        expect(await f.own("owner", "wire.set", { wireId: each, ...share, ...conditions })).toMatchObject({
          ok: false,
          error: { code: "invalid" },
        });
      const call = { op: "wire.delete", input: { wireId } };
      const { effects } = await f.identity<{ effects: string[] }>("owner", "sharing/review", {
        viewer: "owner",
        call,
      });
      expect(effects).toEqual(["acme/shop loses this share: control on attic, run the code of one app."]);
      expect(await f.own("owner", "wire.delete", { wireId })).toMatchObject({ ok: true });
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
    expect(says).toContain("Anyone on the internet gets view on");
    expect([says.includes("on its machine"), says.includes("the port of")], says).toEqual([
      onMachine,
      onMachine,
    ]);
  }
});
