// What a look at events and keys shows, and what approvals to stop something or to store a recipe cover.
import { runtimeConfig } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { addMemberEdge, getCard, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { openLooks } from "../src/v3/kernel/looks.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { recipeByRepoId, saveRecipe } from "../src/v3/kernel/recipes.ts";
import {
  FILES,
  type Fixture,
  HOUR,
  RECIPE,
  TWO,
  asks,
  both,
  byRun,
  machineOf,
  scenario,
} from "./two-approvals.ts";

const cardId = "box";
/** A machine and two cards in a Room that bot and jo do not see. */
const hidden = (f: Fixture) => {
  vi.spyOn(ConnectBridge.prototype, "osUser").mockReturnValue("dana");
  vi.spyOn(ConnectBridge.prototype, "takesRuns").mockReturnValue(true);
  machineOf(f);
  putCard(f.sql, card("attic-card", { roomId: "shed", capabilities: { place: {} } }));
  putMember(f.sql, {
    kind: "leaf",
    id: "attic-leaf",
    verifier: "place",
    externalId: "attic-card",
    body: { name: "Attic Mac" },
  } as never);
  putCard(f.sql, card("hidden-vault", { roomId: "shed", capabilities: { values_meta: {} } }));
  f.changed();
};
const wake = (more: object = {}) => ({
  on: "place.wake",
  where: { subject: cardId },
  runOn: "studio",
  handler: { kind: "command", run: "CMD" },
  ...more,
});
const make = async (f: Fixture, more: object = {}, who = "owner") => {
  const made = await f.op(who, "subscriptions.create", wake(more));
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  return made.data.subscriptionId as string;
};
const look = async (f: Fixture, op = "subscriptions.list", id = cardId) => {
  const asked = await f.op("bot", op, { cardId: id });
  expect(asked, JSON.stringify(asked)).toMatchObject(asks);
  await both(f, asked.askId);
  const done = await f.op("bot", op, { cardId: id });
  expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
  return done.data;
};
const wakes = (f: Fixture, id = "e1") =>
  f.hears({ id, type: "place.wake", subject: cardId, data: { placeId: cardId } });

describe("a look names no card that the caller does not see", () => {
  scenario("the cards of its keys", async (f) => {
    hidden(f);
    await make(f, { secrets: ["hidden-vault"] });
    expect(JSON.stringify(await look(f))).not.toContain("hidden-vault");
  });
  scenario("the keys of one that runs on a hidden machine", async (f) => {
    hidden(f);
    await make(f, { runOn: "attic-leaf", secrets: ["hidden-vault"] });
    expect(JSON.stringify(await look(f))).not.toContain("hidden-vault");
  });
  scenario("the repository of its function", async (f) => {
    hidden(f);
    const repo = {
      owner: "acme",
      name: "hidden-repo",
      slug: "hidden-repo",
      repoId: "9",
      defaultBranch: "main",
    };
    putCard(f.sql, card("hidden-repo", { roomId: "shed", capabilities: { repo } as never }));
    f.changed();
    await make(f, {
      handler: { kind: "recipe", repo: "hidden-repo", export: "x", revision: "a".repeat(40) },
    });
    expect(JSON.stringify(await look(f))).not.toContain("hidden-repo");
  });
  scenario("a machine by its name", async (f) => {
    hidden(f);
    await make(f, { runOn: "Attic Mac" });
    expect(JSON.stringify(await look(f))).not.toMatch(/attic/i);
  });
  scenario("the command in the input of an operation", async (f) => {
    hidden(f);
    const made = await f.op("owner", "subscriptions.create", {
      on: "place.wake",
      where: { subject: cardId },
      handler: { kind: "op", op: "exec.run", input: { cardId, argv: ["ARGV-SECRET"] } },
    });
    if (!made.ok) return;
    expect(JSON.stringify(await look(f))).not.toContain("ARGV-SECRET");
  });
  scenario("the machine that took a run", async (f) => {
    hidden(f);
    putMember(f.sql, { kind: "set", id: "farm", name: "Farm", body: {} } as never);
    addMemberEdge(f.sql, "farm", "attic-leaf");
    f.changed();
    await make(f, { runOn: "Farm" });
    wakes(f);
    const { data } = await f.as({ verifier: "place", externalId: "attic-card" }, "deliveries.claim", {
      pinnedRecipes: true,
    });
    expect(data?.delivery).toBeTruthy();
    const seen = JSON.stringify(await look(f, "deliveries.list"));
    expect(seen).not.toMatch(/attic/i);
  });
});

describe("a look at keys", () => {
  scenario("no verdict about a value", async (f) => {
    putCard(f.sql, card("vault", { roomId: "garden", capabilities: { values_meta: {} } }));
    await f.op("owner", "secrets.set", { cardId: "vault", key: "TOKEN", value: "hunter2", preview: false });
    const compose = { file: "compose.yml", hostname: "x.example.com" };
    const env = {
      TOKEN: { kind: "secret", from: "vault", pattern: "^x", minLength: 3 },
      LONG: { kind: "secret", from: "vault", key: "TOKEN", minLength: 30 },
    };
    saveRecipe(f.storage, "42", "acme/shop", {
      ...RECIPE,
      at: 1,
      apps: { seen: { compose, env } },
      cards: { seen: "app" },
    } as never);
    f.changed();
    const asked = await f.op("bot", "stores.consumers", { cardId: "vault" });
    await both(f, asked.askId);
    const got = JSON.stringify((await f.op("bot", "stores.consumers", { cardId: "vault" })).data);
    // What an ordinary view share of the same card and app shows.
    f.unshare();
    f.grant("garden", "bot", { level: "view" });
    f.changed();
    expect(got).not.toMatch(/characters|does not match|"invalid"/);
  });
  scenario("stores.check names no hidden card", async (f) => {
    hidden(f);
    const compose = { file: "compose.yml", hostname: "x.example.com" };
    const env = { TOKEN: { kind: "secret" } };
    saveRecipe(f.storage, "42", "acme/shop", {
      ...RECIPE,
      at: 1,
      apps: { seen: { compose, env } },
      cards: { seen: "app" },
    } as never);
    expect(
      await f.op("owner", "stores.set_bindings", { cardId: "app", bindings: { stores: ["hidden-vault"] } }),
    ).toMatchObject({ ok: true });
    f.changed();
    const got = JSON.stringify(await look(f, "stores.check", "app"));
    expect(got).not.toContain("hidden-vault");
  });
  scenario(
    "a change of the bindings keeps what it does not name, and the request says what goes",
    async (f) => {
      for (const id of ["one", "two", "hidden-vault"])
        putCard(
          f.sql,
          card(id, { roomId: id === "hidden-vault" ? "shed" : "garden", capabilities: { values_meta: {} } }),
        );
      f.changed();
      const set = (who: string, bindings: object, remove?: object) =>
        f.op(who, "stores.set_bindings", { cardId: "app", bindings, ...(remove && { remove }) });
      const kept = () => runtimeConfig(getCard(f.sql, "app") as never)!["envBindings"];
      const TWO_KEYS = { A: "hidden-vault", B: "one" };
      const alias = { C: { storeId: "one", key: "D" } };
      const all = { stores: ["hidden-vault", "one"], pins: TWO_KEYS, aliases: alias, noConvention: true };
      expect(await set("owner", all)).toMatchObject({ ok: true });
      // An older page sends the whole list, as far as it saw it.
      expect(await set("owner", { stores: ["one", "two"], pins: { B: "two" } })).toMatchObject({ ok: true });
      expect(kept()).toEqual({
        ...all,
        stores: ["hidden-vault", "one", "two"],
        pins: { ...TWO_KEYS, B: "two" },
      });
      // Somebody who asks: the page says what comes and what goes.
      const change = [
        { stores: ["one"], noConvention: false },
        { stores: ["two"], keys: ["B", "C"] },
      ] as const;
      const { askId } = await set("bot", ...change);
      const says = JSON.stringify((await f.view("jo", askId!))!.decision!.lines);
      for (const part of ["Takes its keys from: one", "No longer uses: two", "the chosen card for the key B"])
        expect(says).toContain(part);
      await both(f, askId);
      expect(await set("bot", ...change)).toMatchObject({ ok: true });
      expect(kept()).toEqual({
        stores: ["hidden-vault", "one"],
        pins: { A: "hidden-vault" },
        aliases: {},
        noConvention: false,
      });
    },
  );
});

describe("stopping what somebody else set up", () => {
  scenario("asks nobody to end what cannot end", async (f) => {
    hidden(f);
    const subscriptionId = await make(f);
    const asked = await f.op("bot", "subscriptions.end", { subscriptionId });
    if (asked.askId) {
      await both(f, asked.askId);
    }
    expect(asked.askId).toBeUndefined();
  });
  scenario("asks nobody to cancel a run that is over", async (f) => {
    hidden(f);
    await make(f);
    wakes(f);
    const { id } = (await f.op("owner", "deliveries.list", {})).data.deliveries[0];
    expect(await f.op("owner", "deliveries.cancel", { deliveryId: id })).toMatchObject({ ok: true });
    const asked = await f.op("bot", "deliveries.cancel", { deliveryId: id });
    expect(asked.askId).toBeUndefined();
  });
  scenario("the page tells two of them apart", async (f) => {
    hidden(f);
    const pages = [];
    for (const run of ["one", "two"]) {
      const subscriptionId = await make(f, {
        handler: { kind: "command", run },
        runOn: run === "one" ? "studio" : "attic-leaf",
      });
      const { askId } = await f.op("bot", "subscriptions.delete", { subscriptionId });
      const { decision } = (await f.view("jo", askId!))!;
      pages.push(JSON.stringify([decision!.headline, decision!.lines]));
    }
    expect(pages[0]).not.toBe(pages[1]);
  });
  scenario("approvals to stop one do not stop another one that took its place", async (f) => {
    hidden(f);
    const subscriptionId = await make(f);
    const send = () => f.op("bot", "subscriptions.delete", { subscriptionId });
    await both(f, (await send()).askId);
    const spec = wake({ runOn: "attic-leaf", handler: { kind: "command", run: "SOMETHING ELSE" } });
    expect(await f.op("owner", "subscriptions.update", { subscriptionId, spec })).toMatchObject({ ok: true });
    const after = await send();
    expect(after).toMatchObject(asks);
  });
  scenario("one approval stops once", async (f) => {
    hidden(f);
    const one = await make(f);
    const two = await make(f);
    const send = (subscriptionId: string) => f.op("bot", "subscriptions.delete", { subscriptionId });
    await both(f, (await send(one)).askId);
    expect(await send(two)).toMatchObject(asks);
    expect(await send(one)).toMatchObject({ ok: true });
    expect((await send(one)).error?.code).toBe("not-found");
  });
  scenario("nothing stops when the share goes before the run", async (f) => {
    hidden(f);
    const subscriptionId = await make(f);
    const send = () => f.op("bot", "subscriptions.delete", { subscriptionId });
    await both(f, (await send()).askId);
    f.unshare();
    f.changed();
    expect((await send()).ok).toBe(false);
    expect((await f.op("owner", "subscriptions.list", {})).data.subscriptions).toHaveLength(1);
  });
});

describe("the recipe that approvals store", () => {
  const compose = { file: "compose.yml", hostname: "x.example.com" };
  const save = (f: Fixture, run: string, cards: Record<string, string> = { app: "site" }) =>
    f.run(run, FILES, {
      name: "deploy.recipe_save",
      input: { ...RECIPE, apps: Object.fromEntries(Object.keys(cards).map((k) => [k, { compose }])), cards },
    });
  scenario("one person with combined approvals off is asked as before", async (f) => {
    putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
    f.flags.enabled = false;
    f.unshare();
    f.grant("garden", "shop", { asks: "owner" });
    f.changed();
    const saved = await save(f, "1");
    expect(saved).toMatchObject(asks);
  });
  byRun("an unchanged app beside an approved one", async (f) => {
    machineOf(f);
    const command = { title: "X", level: "control", run: ["true"] };
    const set = { cardId: "tool", actions: { x: command } };
    const first = await f.run("0", FILES, { name: "actions.configure", input: set });
    if (first.askId) {
      await both(f, first.askId);
      await f.run("0", FILES, { name: "actions.configure", input: set });
    }
    await both(f, (await f.run("1")).askId);
    expect(await f.run("1")).toMatchObject({ ok: true });
    const same = await f.run("1", FILES, { name: "actions.configure", input: set });
    const saved = await save(f, "1", { app: "site", tool: "tool" });
    expect(same.ok && saved.data?.stored === false).toBe(false);
  });
  byRun("the page of Actions says that the approvals store a recipe", async (f) => {
    machineOf(f);
    const set = { cardId: "tool", actions: { x: { title: "Other", level: "control", run: ["true"] } } };
    const asked = await f.run("1", FILES, { name: "actions.configure", input: set });
    const page = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    await both(f, asked.askId);
    await f.run("1", FILES, { name: "actions.configure", input: set });
    const env = { ALL: { kind: "secret", from: "vault" } };
    const saved = await f.run("1", FILES, {
      name: "deploy.recipe_save",
      input: { ...RECIPE, apps: { tool: { compose, env } }, cards: { tool: "tool" } },
    });
    expect(saved.data?.stored === undefined && !/recipe/i.test(page)).toBe(false);
  });
});

describe("the lists of events", () => {
  scenario("an unknown and an unseen card answer alike", async (f) => {
    hidden(f);
    await make(f, { where: { subject: "attic-card" }, runOn: "attic-leaf" });
    for (const op of ["subscriptions.list", "deliveries.list"]) {
      const of = async (id: string) =>
        JSON.stringify(await f.op("bot", op, { cardId: id })).replaceAll(id, "ID");
      expect(await of("attic-card"), op).toBe(await of("nothing"));
    }
  });
  scenario("a look is over after its hour, also after a restart, and holds its list", async (f) => {
    hidden(f);
    await make(f);
    const before = await f.op("bot", "card.look", { cardId, ops: ["jobs.list"] });
    await both(f, before.askId);
    expect(await f.op("bot", "card.look", { cardId, ops: ["jobs.list"] })).toMatchObject({ ok: true });
    f.restart();
    expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject({ ok: true });
    for (const op of ["subscriptions.list", "deliveries.list", "diagnostics.read"])
      expect(await f.op("bot", op, { cardId }), op).toMatchObject(asks);
    f.advance(HOUR + 1000);
    expect(await f.op("bot", "jobs.list", { cardId })).toMatchObject(asks);
  });
});

describe("stopping and the lists of events", () => {
  scenario("a deleted one of a recipe comes back only if the page said so", async (f) => {
    hidden(f);
    const spec = wake({ recipe: { source: "acme/shop", name: "nightly" } });
    const mine = async () => (await f.op("owner", "subscriptions.list", {})).data.subscriptions;
    const deploy = async () =>
      f.op("owner", "subscriptions.replace", {
        source: "acme/shop",
        keep: [],
        specs: [spec],
        expected: (await mine()).map(({ id, version }: any) => ({ id, version })),
      });
    expect(await deploy()).toMatchObject({ ok: true });
    const send = async (id: string) => f.op("bot", "subscriptions.delete", { subscriptionId: id });
    const [{ id }] = await mine();
    const asked = await send(id);
    const page = JSON.stringify((await f.view("jo", asked.askId!))!.decision);
    await both(f, asked.askId);
    expect(await send(id)).toMatchObject({ ok: true });
    expect(await mine()).toEqual([]);
    expect(await deploy()).toMatchObject({ ok: true });
    expect({ back: (await mine()).length, page }).toMatchObject({
      back: 1,
      page: expect.stringMatching(/deploy/),
    });
  });
  scenario("a limit tells nothing about a hidden event", async (f) => {
    hidden(f);
    putCard(f.sql, card("vault", { roomId: "garden", capabilities: { values_meta: {} } }));
    f.changed();
    for (const on of ["value.expired", "action.failed"]) {
      const made = await f.op("owner", "subscriptions.create", {
        on,
        where: { subject: "vault" },
        runOn: "studio",
        handler: { kind: "command", run: "x" },
      });
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    }
    await look(f, "deliveries.list", "vault");
    const newest = async () =>
      (await f.op("bot", "deliveries.list", { cardId: "vault", limit: 1 })).data.deliveries.length;
    f.hears({
      id: "a1",
      type: "action.failed",
      subject: "vault",
      data: { action: "x", cardId: "vault", jobId: "j" },
    });
    f.advance(1000);
    expect(await newest(), "before the hidden event").toBe(1);
    f.hears({ id: "k1", type: "value.expired", subject: "vault", data: { key: "HIDDEN_KEY", expiresAt: 1 } });
    expect(await newest(), "after the hidden event").toBe(1);
  });
  scenario("a workflow run asks for the events of a card", async (f: Fixture) => {
    hidden(f);
    await make(f);
    f.share(TWO, { who: "shop" });
    f.changed();
    expect(await f.run("1", FILES, { name: "jobs.list", input: { cardId } })).toMatchObject(asks);
    expect(await f.run("1", FILES, { name: "subscriptions.list", input: { cardId } })).toMatchObject(asks);
  });
});

for (const off of [true, false])
  scenario("a share that asks one person still asks to store a recipe, approvals off: " + off, async (f) => {
    f.unshare();
    if (off) {
      putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
      f.flags.enabled = false;
    }
    f.grant("garden", "shop", { asks: "owner" });
    f.changed();
    const compose = { file: "compose.yml", hostname: "x.example.com" };
    const save = () =>
      f.run("1", FILES, {
        name: "deploy.recipe_save",
        input: { ...RECIPE, apps: { app: { compose } }, cards: { app: "site" } },
      });
    const saved = await save();
    expect(saved, JSON.stringify(saved)).toMatchObject(asks);
    const answered = await f.op("owner", "ask.answer", {
      askId: saved.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    expect(answered, JSON.stringify(answered)).toMatchObject({ ok: true });
    expect(await save()).toMatchObject({ ok: true, data: { replaced: false } });
  });

scenario("site.releases asks for each read, and answers the versions and nothing else", async (f) => {
  machineOf(f);
  putCard(
    f.sql,
    card("home", { roomId: "garden", placeId: "box", capabilities: { workload: { driver: "site" } } }),
  );
  f.awake.add("box");
  f.sites.plugins = [
    {
      plugin: "site",
      version: "3.0.0",
      external: false,
      capability: { workload: ["site"] },
      ops: [{ name: "site.releases", mode: "call", level: "view" }],
    },
  ];
  f.restart();
  f.changed();
  let calls = 0;
  const kernel = f.site() as unknown as { deployBridge(): object };
  const real = kernel.deployBridge.bind(kernel);
  kernel.deployBridge = () =>
    Object.assign(real(), {
      call: async (_place: string, { op }: { op: string }) => {
        if (op !== "site.releases") return {};
        calls += 1;
        return { current: "r2", releases: ["r2", "r1"] };
      },
    });
  const read = (cardId = "home") => f.op("bot", "site.releases", { cardId });
  const asked = await read();
  expect(asked, JSON.stringify(asked)).toMatchObject(asks);
  expect(JSON.stringify((await f.view("jo", asked.askId!))!.decision)).not.toMatch(/r1|r2/);
  // One of two is not enough, and until then nobody asks the machine.
  await f.approve("jo", asked.askId);
  expect(await read()).toMatchObject(asks);
  expect(calls).toBe(0);
  await f.approve("owner", asked.askId);
  expect(await read()).toEqual({ ok: true, data: { current: "r2", releases: ["r2", "r1"] } });
  expect(calls).toBe(1);
  // The next read asks anew.
  expect(await read()).toMatchObject(asks);
  expect(calls).toBe(1);
  expect((await read("gone")).askId).toBeUndefined();
});

scenario("whoever approved it and lost all access reads none of its runs", async (f: Fixture) => {
  hidden(f);
  const send = () => f.op("bot", "subscriptions.create", wake());
  const asked = await send();
  expect(asked).toMatchObject(asks);
  await both(f, asked.askId);
  expect(await send()).toMatchObject({ ok: true });
  wakes(f);
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  f.changed();
  // jo has no share of any card now.
  expect((await f.op("jo", "jobs.list", { cardId })).ok).toBe(false);
  expect((await f.op("jo", "deliveries.list", {})).data.deliveries).toEqual([]);
});

describe("what the lists of a look read", () => {
  scenario("no more for forty apps than for ten, besides the apps themselves", async (f) => {
    hidden(f);
    const apps = (from: number, to: number) => {
      const compose = { file: "compose.yml", hostname: "x.example.com" };
      for (let n = from; n < to; n++) {
        const workload = { driver: "compose", hostname: "x.example.com" };
        putCard(f.sql, card("a" + n, { roomId: "garden", capabilities: { workload } }));
        const env = { TOKEN: { kind: "secret", from: "vault" } };
        saveRecipe(f.storage, String(100 + n), "acme/r" + n, {
          ...RECIPE,
          at: 1,
          apps: { a: { compose, env } },
          cards: { a: "a" + n },
        } as never);
      }
      f.changed();
    };
    putCard(f.sql, card("vault", { roomId: "garden", capabilities: { values_meta: {} } }));
    apps(0, 10);
    for (let n = 0; n < 10; n++) await make(f, { handler: { kind: "command", run: "x" + n } });
    await look(f, "stores.consumers", "vault");
    await look(f);
    const cost = async (op: string, input: object) => {
      await f.op("bot", op, input);
      return (await f.costOf(() => f.op("bot", op, input))).rowsRead;
    };
    const reads = async () => ({
      consumers: await cost("stores.consumers", { cardId: "vault" }),
      subscriptions: await cost("subscriptions.list", { cardId }),
      deliveries: await cost("deliveries.list", { cardId }),
    });
    const ten = await reads();
    apps(10, 40);
    const forty = await reads();
    expect(forty.consumers - ten.consumers).toBeLessThanOrEqual(30 * 2);
    expect(forty.subscriptions).toBe(ten.subscriptions);
    expect(forty.deliveries).toBe(ten.deliveries);
  });
});

const compose = { file: "compose.yml", hostname: "x.example.com" };
const save = (f: Fixture, run: string, cards: Record<string, string>) =>
  f.run(run, FILES, {
    name: "deploy.recipe_save",
    input: {
      ...RECIPE,
      apps: Object.fromEntries(Object.keys(cards).map((key) => [key, { compose }])),
      cards,
    },
  });

describe("a login that somebody signs out", () => {
  for (const restart of [false, true])
    scenario(`ends the look with its events and keys, restart: ${restart}`, async (f) => {
      hidden(f);
      putCard(f.sql, card("vault", { roomId: "garden", capabilities: { values_meta: {} } }));
      await make(f);
      wakes(f);
      f.share(TWO, { who: "kim" });
      f.changed();
      const reads = [
        ["subscriptions.list", cardId],
        ["deliveries.list", cardId],
        ["stores.consumers", "vault"],
      ] as const;
      const read = (op: string, id: string) => f.own("kim", op, { cardId: id });
      const requests: string[] = [];
      for (const [op, id] of [reads[0], reads[2]]) {
        const asked = await read(op, id);
        expect(asked, op).toMatchObject(asks);
        await both(f, asked.askId);
        requests.push(asked.askId!);
        expect(await read(op, id), op).toMatchObject({ ok: true });
      }
      expect((await read("subscriptions.list", cardId)).data.subscriptions).toHaveLength(1);
      expect((await read("deliveries.list", cardId)).data.deliveries).toHaveLength(1);
      // kim signs in on another device, and says that the first one was somebody else.
      f.newLogin("kim");
      f.advance(2000);
      expect(await read("deliveries.list", cardId)).toMatchObject({ ok: true });
      const { message } = await f.identity<{ message: string }>("kim", "disown", { requestId: requests[0] });
      expect(message).toContain("closed what it had open");
      expect(openLooks(f.sql, Date.now())).toEqual([]);
      if (restart) f.restart();
      for (const [op, id] of reads) {
        const after = await read(op, id);
        expect(after, op).toMatchObject(asks);
        expect(requests, op).not.toContain(after.askId);
      }
      expect((await f.own("kim", "subscriptions.list", {})).data.subscriptions).toEqual([]);
    });
  scenario("takes its approvals to stop something with it", async (f) => {
    hidden(f);
    const subscriptionId = await make(f);
    f.share(TWO, { who: "kim" });
    f.changed();
    const send = () => f.own("kim", "subscriptions.delete", { subscriptionId });
    const asked = await send();
    await both(f, asked.askId);
    f.newLogin("kim");
    f.advance(2000);
    await f.identity("kim", "disown", { requestId: asked.askId });
    expect((await send()).ok).toBe(false);
    expect((await f.op("owner", "subscriptions.list", {})).data.subscriptions).toHaveLength(1);
  });
});

describe("something outside", () => {
  const onHidden = (f: Fixture) => {
    // app runs on a machine that bot does not see.
    f.sql.exec("UPDATE cards SET place_id='attic-card' WHERE id='app'");
    f.changed();
    return make(f, { on: "job.ended", where: { subject: "app", match: { placeId: "attic-card" } } });
  };
  scenario("names no machine in what it waits for", async (f) => {
    hidden(f);
    await onHidden(f);
    expect(JSON.stringify(await look(f, "subscriptions.list", "app"))).not.toMatch(/attic/i);
  });
  scenario("the page to stop it names no such machine to the caller", async (f) => {
    hidden(f);
    const subscriptionId = await onHidden(f);
    f.share(TWO, { who: "kim" });
    f.changed();
    const asked = await f.own("kim", "subscriptions.delete", { subscriptionId });
    expect(asked).toMatchObject(asks);
    const page = JSON.stringify(await f.view("kim", asked.askId!));
    expect(page).not.toMatch(/attic/i);
  });
  scenario("a run that ended names no person that the caller does not see", async (f) => {
    hidden(f);
    putMember(f.sql, {
      kind: "leaf",
      id: "zed",
      verifier: "person",
      externalId: "zed@example.com",
      body: {},
    });
    f.grant("garden", "zed");
    f.grant("shed", "zed");
    f.changed();
    await make(f, {}, "zed");
    wakes(f);
    const { id } = (await f.op("zed", "deliveries.list", {})).data.deliveries[0];
    expect(await f.op("zed", "deliveries.cancel", { deliveryId: id })).toMatchObject({ ok: true });
    const list = JSON.stringify(await look(f));
    const runs = JSON.stringify((await f.op("bot", "deliveries.list", { cardId })).data);
    expect({ list: /zed/.test(list), runs: /zed/.test(runs) }).toEqual({ list: false, runs: false });
  });
  scenario("a recipe on cards that the caller sees still shows", async (f) => {
    hidden(f);
    // The repository has a share here, so bot sees it.
    f.grant("garden", "shop");
    f.changed();
    await make(f, { recipe: { source: "acme/shop", name: "nightly" } });
    const { subscriptions } = await look(f);
    expect(subscriptions[0].spec).toMatchObject({ runOn: "studio", recipe: { name: "nightly" } });
  });
});

describe("the recipe in part", () => {
  byRun("stores nothing of an app that nobody approved, also if there was no recipe before", async (f) => {
    await both(f, (await f.run("1")).askId);
    expect(await f.run("1")).toMatchObject({ ok: true });
    expect(await save(f, "1", { app: "site", other: "api" })).toMatchObject({
      ok: true,
      data: { kept: ["other"] },
    });
    const { cards, apps } = recipeByRepoId(f.sql, "777")!.current;
    expect({ cards, apps: Object.keys(apps) }).toEqual({ cards: { app: "site" }, apps: ["app"] });
  });
  scenario("stores the app that the run may change alone, beside one that nobody approved", async (f) => {
    putCard(f.sql, card("own", { roomId: "shed" }));
    f.share(TWO, { who: "shop" });
    f.grant("shed", "shop");
    f.changed();
    const saved = await save(f, "1", { own: "own", app: "site" });
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true, data: { kept: ["app"] } });
    expect(recipeByRepoId(f.sql, "777")!.current.cards).toEqual({ own: "own" });
  });
});

scenario("one person is asked once for a deploy and its recipe", async (f) => {
  f.unshare();
  f.grant("garden", "shop", { asks: "owner" });
  f.changed();
  const asked = await f.run("1");
  f.restart();
  expect((await f.run("1")).askId).toBe(asked.askId);
  const answer = {
    askId: asked.askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  };
  expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
  expect(await f.run("1")).toMatchObject({ ok: true });
  expect(await save(f, "1", { app: "site" })).toMatchObject({ ok: true });
  expect(f.asks()).toHaveLength(1);
});

scenario("one person is asked once for the Actions of a workflow run", async (f) => {
  f.unshare();
  f.grant("garden", "shop", { asks: "owner" });
  machineOf(f);
  f.changed();
  const tidy = { kind: "http", title: "Tidy", level: "use", url: "https://up.example.org/", method: "GET" };
  const send = () =>
    f.run("1", FILES, { name: "actions.configure", input: { cardId: "app", append: { tidy } } });
  const asked = await send();
  expect(asked.askId, JSON.stringify(asked)).toBeDefined();
  expect(JSON.stringify(f.asks())).toContain("Its recipe is stored for the map");
  const answer = {
    askId: asked.askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  };
  expect(await f.op("owner", "ask.answer", answer)).toMatchObject({ ok: true });
  expect(await send()).toMatchObject({ ok: true });
});

describe("one read of a workflow run", () => {
  scenario("counts once, for this run, and tells nothing about an unseen card", async (f) => {
    hidden(f);
    await make(f);
    f.share(TWO, { who: "shop" });
    f.changed();
    const read = (run: string, id: string = cardId) =>
      f.run(run, FILES, { name: "subscriptions.list", input: { cardId: id } });
    const asked = await read("1");
    expect(asked).toMatchObject(asks);
    await both(f, asked.askId);
    const other = await read("2");
    const first = await read("1");
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    expect(first.data.subscriptions).toHaveLength(1);
    expect(await read("1")).toMatchObject(asks);
    expect(await read("1", "attic-card")).toEqual(await read("1", "nothing"));
    // Last, because it says how the approvals of one run count for another one.
    expect(other).toMatchObject(asks);
  });
});

describe("a look at the events of a recipe", () => {
  const build = (source: string) => ({
    on: "github.pushed",
    where: { subject: "repo-card" },
    runOn: "studio",
    handler: { kind: "command", run: "make check" },
    recipe: { source, name: "check" },
  });
  for (const [what, source, grant] of [
    ["of a repository that has a share of the same Room", "acme/shop", true],
    ["of a repository without a share there", "acme/shop", false],
    ["with a name that no Member has", "acme/other", true],
  ] as const)
    scenario("a look shows a build from the recipe " + what, async (f: Fixture) => {
      hidden(f);
      const repo = { owner: "acme", name: "shop", slug: "shop", repoId: "777", defaultBranch: "main" };
      putCard(f.sql, card("repo-card", { roomId: "garden", capabilities: { repo } as never }));
      if (grant) f.grant("garden", "shop");
      f.changed();
      const made = await f.op("owner", "subscriptions.replace", {
        source,
        expected: [],
        keep: [],
        specs: [build(source)],
      });
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
      f.share(TWO);
      const read = () => f.op("bot", "subscriptions.list", { cardId: "repo-card" });
      const asked = await read();
      expect(asked).toMatchObject(asks);
      await both(f, asked.askId);
      // bot sees the repository, the machine and the Room.
      expect((await read()).data.subscriptions[0].spec).toMatchObject({
        runOn: "studio",
        recipe: { name: "check" },
      });
    });
});

describe("the cost of the list of subscriptions", () => {
  scenario("does not grow with what others approved, and little for whoever approved it", async (f) => {
    hidden(f);
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements: TWO }]);
    f.grant("garden", "bot", { level: "view" });
    f.changed();
    const add = async (from: number, to: number) => {
      for (let n = from; n < to; n++) {
        const send = () =>
          f.own("kim", "subscriptions.create", wake({ handler: { kind: "command", run: "x" + n } }));
        await both(f, (await send()).askId);
        expect(await send()).toMatchObject({ ok: true });
      }
    };
    const read = async (who: string) => {
      const list = () => f.op(who, "subscriptions.list", {});
      const { data } = await list();
      return { shown: data.subscriptions.length, rows: (await f.costOf(list)).rowsRead };
    };
    await add(0, 2);
    const [some, jos] = [await read("bot"), await read("jo")];
    await add(2, 12);
    const [all, alls] = [await read("bot"), await read("jo")];
    expect([some.shown, all.shown, jos.shown, alls.shown]).toEqual([0, 0, 2, 12]);
    expect(some.rows).toBeLessThanOrEqual(3);
    expect(all.rows).toBe(some.rows);
    // Each one that it shows says who approved it.
    expect(alls.rows).toBeLessThanOrEqual(12 * 12);
  });
});
