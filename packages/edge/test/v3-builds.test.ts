// The builds of a repository ask once (`events/builds-ask-once`): who gets the question, what a yes makes, when it comes
// again, and what a repository may do with itself (`events/own-repo`).
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deleteWire, getCard, putCard, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { ownRepoId } from "../src/v3/kernel/placement.ts";
import type { WebhookFact } from "../src/v3/plugins/github-webhook.ts";
import { DEPLOY_SET_ID, type CardId, type MemberId } from "@kitshn/core";
import { inDb, stub, wire } from "./kernel.ts";
import {
  CARD,
  SHOP,
  addMachine,
  ana,
  asked,
  bob,
  count,
  deny,
  deploy,
  op,
  pending,
  refused,
  reruns,
  respond,
  run,
  seed,
  settled,
  shown,
  view,
  wireRepo,
  wiresOfRepo,
} from "./new-app.ts";

const SOURCE = "acme/shop";
const build = (over: object = {}) => ({
  on: "github.tagged",
  where: { subject: CARD },
  runOn: ["m-a", "m-b"],
  handler: { kind: "command", run: "make mac" },
  secrets: ["mac-signing"],
  recipe: { source: SOURCE, name: "mac" },
  ...over,
});
/** What `kitshn deploy` sends for its recipe, after the app is live. */
const sync = async (object: string, who: object = run(2), specs: object[] = [build()]) => {
  const { data } = await op(object, who, "subscriptions.list", {});
  const expected = ((data?.["subscriptions"] ?? []) as { id: string; version: number }[]).map(
    ({ id, version }) => ({ id, version }),
  );
  return op(object, who, "subscriptions.replace", { source: SOURCE, expected, keep: [], specs });
};
/** Whether a deploy that changes nothing has a share to ask for (`subscriptions.list`). */
const lacks = async (object: string, who: object = run(9)) =>
  (await op(object, who, "subscriptions.list", {})).data?.["lacks"] !== undefined;
const asks = async (object: string, who?: object, specs?: object[]) => {
  const answer = await sync(object, who, specs);
  expect(answer).toMatchObject({ ok: false, askId: expect.any(String) });
  return answer.askId!;
};
const yes = (object: string, askId: string, extra = {}, who: object = ana) =>
  respond(object, askId, extra, who);
const vault = (object: string, id: string) =>
  inDb(object, (sql) => putCard(sql, card(id, { roomId: "team", capabilities: { values_meta: {} } })));

/** What a yes to builds gives, and how somebody takes it back. */
const BUILT_ON = (where: string) =>
  `Each new version is built on ${where}, as the user of kitshn. Its code can do there what that user can.`;
const LASTS = expect.stringMatching(/^Approve: for good\. Take it back /);

const APP = `card:${CARD} control all`;
const RUN_A = `card:m-a control app.run.${CARD}@m-a_access`;
const RUN_B = `card:m-b control app.run.${CARD}@m-b_access`;
const STORE = `card:store-login control app.keys.${CARD}`;
const KEYS = `card:mac-signing control app.keys.${CARD}`;

const SHA = "d".repeat(40);
const tag = (repoId: string) =>
  ({
    kind: "tagged",
    repoId,
    repo: "acme/shop",
    owner: "acme",
    tag: "v1",
    sha: SHA,
  }) as unknown as WebhookFact;

let object: string;
/** acme/shop has its app. ana controls the map with two machines, which both sleep, and the keys. */
beforeEach(async () => {
  object = await seed();
  await respond(object, await asked(object));
  expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true });
  await addMachine(object, "m-a");
  await addMachine(object, "m-b");
  await vault(object, "mac-signing");
});

describe("one request", () => {
  it("asks one person once for everything, and the same deploy then passes with exactly these shares", async () => {
    const files = ["release/*.dmg", "release/feed.yml"];
    const specs = [build({ files, prerelease: false })];
    const askId = await asks(object, run(2), specs);
    const page = (await view(object, askId))!;
    expect(page).toMatchObject({
      decision: { headline: "Run the builds of acme/shop on your machines", access: "forever" },
    });
    expect(shown(page)).toEqual([
      "acme/shop already has shop here, under the same GitHub number 777.",
      "Starts when somebody pushes a tag to acme/shop.",
      BUILT_ON("one of these machines: m-a, m-b"),
      "Its builds get all keys of: mac-signing",
      "Everyone who can push to acme/shop can change what runs there.",
      'Puts these files into the GitHub release of the tag: "release/*.dmg, release/feed.yml"',
      "If the tag has no release yet, kitshn makes a normal one once all files are there. Installers then get it as the latest.",
      LASTS,
    ]);
    expect(await yes(object, askId)).toMatchObject({ ok: true });
    // The run that waits starts again by itself.
    await settled(object);
    expect(await reruns(object)).toContain("777 2");
    expect(await sync(object, run(2, 2), specs)).toMatchObject({ ok: true, data: { changed: 1 } });
    expect(await lacks(object)).toBe(false);
    // The next deploy, and one with another command, ask nobody.
    const requests = await count(object);
    expect(await sync(object, run(3), specs)).toMatchObject({ ok: true, data: { changed: 0 } });
    const other = build({ handler: { kind: "command", run: "make all" } });
    expect(await sync(object, run(4), [other])).toMatchObject({ ok: true, data: { changed: 1 } });
    expect(await count(object)).toBe(requests);
    expect(await wiresOfRepo(object)).toEqual([APP, RUN_A, RUN_B, KEYS]);
  });

  it("keeps the request for a newer push, and a yes starts the newest run", async () => {
    const askId = await asks(object, run(2));
    expect(await asks(object, run(3))).toBe(askId);
    expect(await yes(object, askId)).toMatchObject({ ok: true });
    await settled(object);
    const again = await reruns(object);
    expect(again).toContain("777 3");
    expect(again).not.toContain("777 2");
  });

  it("names every start, a filter and the workflow of the fallback", async () => {
    const askId = await asks(object, run(2), [
      build({ secrets: undefined, where: { subject: CARD, match: { tag: "v1" } } }),
      build({
        on: "github.pushed",
        secrets: undefined,
        fallback: "mac-build.yml",
        recipe: { source: SOURCE, name: "main" },
      }),
    ]);
    const { effects } = (await view(object, askId))!;
    expect(effects).toContain("Starts when somebody pushes a tag to acme/shop, only if tag is v1.");
    expect(effects).toContain("Starts when somebody pushes to acme/shop.");
    expect(effects).toContain("GitHub runs the workflow mac-build.yml when no machine can.");
    expect(effects.join()).not.toContain("keys");
  });

  it("asks once more for a new key card only", async () => {
    await yes(object, await asks(object));
    expect(await sync(object, run(2, 2))).toMatchObject({ ok: true });
    await vault(object, "store-login");
    const more = [build({ secrets: ["mac-signing", "store-login"] })];
    const askId = await asks(object, run(4), more);
    expect(shown((await view(object, askId))!)).toEqual([
      "acme/shop already has shop here, under the same GitHub number 777.",
      "Starts when somebody pushes a tag to acme/shop.",
      "Its builds get all keys of: store-login",
      "Everyone who can push to acme/shop can change what runs there.",
      LASTS,
    ]);
    await yes(object, askId);
    expect(await sync(object, run(4, 2), more)).toMatchObject({ ok: true });
    expect(await wiresOfRepo(object)).toEqual([APP, RUN_A, RUN_B, KEYS, STORE]);
  });

  it("asks for a machine that joined later, and a no to it stops no build on the others", async () => {
    const set = [build({ runOn: DEPLOY_SET_ID })];
    await yes(object, await asks(object, run(2), set));
    expect(await sync(object, run(2, 2), set)).toMatchObject({ ok: true });
    await addMachine(object, "m-c");
    const online = (place: CardId) =>
      runInDurableObject(stub(object), (instance) => {
        instance.online.clear();
        instance.online.add(place);
      });
    // The next deploy of the repository learns that, and nobody else does.
    expect([await lacks(object), await lacks(object, ana)]).toEqual([true, false]);
    // Until somebody says yes, it is passed over like a machine that is gone.
    await online("m-c" as CardId);
    expect(await stub(object).githubWebhook("d-c", tag("777"))).toMatchObject({ deliveries: 1 });
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT state, error FROM deliveries WHERE event_id = 'd-c'").one(),
      ),
    ).toEqual({ state: "failed", error: "No machine is online that can run it." });
    await online("m-a" as CardId);
    expect(await stub(object).githubWebhook("d-a", tag("777"))).toMatchObject({ deliveries: 1 });
    // The change goes live at once, and the answer carries the request.
    const other = [build({ runOn: DEPLOY_SET_ID, handler: { kind: "command", run: "make all" } })];
    const answer = await sync(object, run(3), other);
    expect(answer).toMatchObject({ ok: true, data: { changed: 1, askId: expect.any(String) } });
    const askId = answer.data!["askId"] as string;
    const page = (await view(object, askId))!;
    expect(page.effects).toContain(BUILT_ON("the machine m-c"));
    expect(page.effects.join()).not.toMatch(/m-a|m-b|mac-signing/);
    // Nobody answers, and the same request waits.
    expect(await sync(object, run(4), other)).toMatchObject({ ok: true, data: { changed: 0, askId } });
    await deny(object, askId);
    const after = await sync(object, run(5), set);
    expect(after).toMatchObject({ ok: true, data: { changed: 1 } });
    expect(after.data).not.toHaveProperty("askId");
    // One more is another question. Its yes counts from the next event on.
    await addMachine(object, "m-d");
    const next = await sync(object, run(6), set);
    expect(await yes(object, next.data!["askId"] as string)).toMatchObject({ ok: true });
    // The share comes with the call, so the run that asked starts again and sends it.
    await settled(object);
    expect(await reruns(object)).toContain("777 6");
    expect(await sync(object, run(6, 2), set)).toMatchObject({ ok: true });
    await online("m-d" as CardId);
    expect(await stub(object).githubWebhook("d-d", tag("777"))).toMatchObject({ deliveries: 1 });
  });

  it("asks again when no machine of runOn may run it any more", async () => {
    await yes(object, await asks(object));
    expect(await sync(object, run(2, 2))).toMatchObject({ ok: true });
    await inDb(object, (sql) => {
      for (const each of loadGraph(sql).wires.values())
        if (each.who === SHOP && each.ops?.some((op) => op.startsWith("app.run."))) deleteWire(sql, each.id);
    });
    expect(await lacks(object)).toBe(true);
    expect((await view(object, await asks(object, run(4))))!.effects).toContain(
      BUILT_ON("one of these machines: m-a, m-b"),
    );
  });

  it("keeps every machine, also next to an app that runs on one of them", async () => {
    const app = { key: "api", driver: "compose" };
    const first = await asked(object, run(2), app);
    expect(await respond(object, first)).toMatchObject({ ok: true });
    expect(await deploy(object, run(2, 2), app)).toMatchObject({ ok: true, data: { placeId: "m-a" } });
    const askId = await asks(object, run(2, 2));
    expect(await yes(object, askId)).toMatchObject({ ok: true });
    expect(await sync(object, run(2, 3))).toMatchObject({ ok: true });
    expect(await wiresOfRepo(object)).toEqual(expect.arrayContaining([RUN_A, RUN_B, KEYS]));
  });

  it("holds a no for every run, also with another command, order or time limit", async () => {
    const request = await asks(object);
    await deny(object, request);
    const other = build({
      handler: { kind: "command", run: "make all" },
      runOn: ["m-b", "m-a"],
      timeout: 60_000,
    });
    expect(await sync(object, run(3))).toMatchObject(refused("somebody who may decide said no to this"));
    expect(await sync(object, run(4), [other])).toMatchObject(
      refused("somebody who may decide said no to this"),
    );
    for (const who of [run(3, 2), run(5, 1, "workflow_dispatch")])
      expect(await sync(object, who)).toMatchObject(refused("somebody who may decide said no to this"));
    await asks(object, run(6), [build({ secrets: undefined })]);
    expect(await op(object, ana, "deploy.ask_again", { request })).toMatchObject({ ok: true });
    await asks(object, run(7));
  });

  it("goes to the approver that a Wire names, for the machines that this person controls", async () => {
    await wireRepo(object, "w-asks", { targetKind: "card", targetId: "m-a", asks: "bob" });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", { who: "bob", targetKind: "card", targetId: "m-a" })),
    );
    const askId = await asks(object, run(2), [build({ secrets: undefined })]);
    expect(await view(object, askId, ana)).toBeNull();
    expect((await view(object, askId, bob))!.effects).toContain(BUILT_ON("the machine m-a"));
    expect(await yes(object, askId, {}, bob)).toMatchObject({ ok: true });
    expect(await sync(object, run(2, 2), [build({ secrets: undefined })])).toMatchObject({ ok: true });
    expect(await wiresOfRepo(object)).toContain(RUN_A);
    expect(await wiresOfRepo(object)).not.toContain(RUN_B);
  });
});

describe("nobody is asked", () => {
  const nobody = async (answer: object, expected: object) => {
    const before = await pending(object);
    expect(answer).toMatchObject(expected);
    expect(await pending(object)).toEqual(before);
    expect(await wiresOfRepo(object)).toEqual([APP]);
  };
  it("when no one person can say yes to all of it, and the answer names what does not fit", async () => {
    // bob decides about the keys, and holds no machine.
    await wireRepo(object, "w-keys-ask", { targetKind: "card", targetId: "mac-signing", asks: "bob" });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-keys", { who: "bob", targetKind: "card", targetId: "mac-signing" })),
    );
    const before = await count(object);
    const refusal = await sync(object);
    expect(refusal).toMatchObject(
      refused("an approver for a build on m-a, then m-b, and that approver cannot"),
    );
    expect(refusal.error!.message).not.toContain("bob");
    // Two people with one store each.
    await vault(object, "store-login");
    await wireRepo(object, "w-store-ask", { targetKind: "card", targetId: "store-login", asks: "ana" });
    expect(await sync(object, run(2), [build({ secrets: ["mac-signing", "store-login"] })])).toMatchObject(
      refused("a build with the keys of store-login"),
    );
    expect(await count(object)).toBe(before);
  });
  it("when no machine is there", async () => {
    await nobody(
      await sync(object, run(2), [build({ runOn: "place:os-windows" })]),
      refused("no machine is in runOn"),
    );
  });
  it("for a card that holds no keys, or is not there", async () => {
    for (const secret of ["m-a", "gone"])
      await nobody(
        await sync(object, run(2), [build({ secrets: [secret] })]),
        refused(`secrets: ${secret} holds no keys here.`),
      );
  });
  it("for a function from another repository", async () => {
    const link = { repo: { repo: "acme/tools", repoId: "778" } };
    await inDb(object, (sql) => putCard(sql, card("tools", { roomId: "team", capabilities: link })));
    const revision = "d".repeat(40);
    const handler = { kind: "recipe", repo: "tools", export: "mac", revision };
    await nobody(
      await sync(object, run(2), [build({ handler, secrets: undefined })]),
      refused("github.mint_token on card tools"),
    );
  });
  it("for a build that kitshn refuses after the approval too", async () => {
    const spec = build({ on: "site.uploaded", secrets: undefined });
    await nobody(await sync(object, run(2), [spec]), refused("takes no uploads"));
  });
  it("for a run of a pull request", async () => {
    const preview = { ...run(2), preview: true, oidcEvent: "pull_request", oidcPr: 4 };
    await nobody(await sync(object, preview), refused("pull request run"));
  });
  it("for the card of another repository", async () => {
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("other", {
          roomId: "deployments",
          capabilities: { workload: { driver: "cf-worker", repoId: "778", appKey: "app" } },
        }),
      ),
    );
    await nobody(
      await sync(object, run(2), [build({ where: { subject: "other" } })]),
      refused("The subscriber lacks event:github.tagged"),
    );
  });
  it("for a person who may do all of it, or one who may not", async () => {
    // No token reads the code for somebody else until the card is linked, so no build could run.
    expect(await sync(object, ana)).toMatchObject(
      refused("names no GitHub repo. Deploy from its repository"),
    );
    const linked = { repo: { repo: "acme/shop", repoId: "777" } };
    await inDb(object, (sql) => putCard(sql, card("code", { roomId: "team", capabilities: linked })));
    expect(await sync(object, ana, [build({ where: { subject: "code" } })])).toMatchObject({ ok: true });
    await nobody(await sync(object, bob), refused("The subscriber lacks"));
  });
});

it("a deploy leaves what the same person applied on two machines alone", async () => {
  await inDb(object, (sql) =>
    putCard(
      sql,
      card("code", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "777" } } }),
    ),
  );
  const of = (repo?: string) =>
    build({ where: { subject: "code" }, recipe: { ...(repo && { repo }), source: SOURCE, name: "mac" } });
  const replace = (repo?: string) =>
    op(object, ana, "subscriptions.replace", {
      ...(repo && { repo }),
      source: SOURCE,
      expected: [],
      keep: [],
      specs: [of(repo)],
    });
  for (const scope of ["m-a", "m-b", undefined])
    expect(await replace(scope)).toMatchObject({ ok: true, data: { changed: 1 } });
  const { data } = await op(object, ana, "subscriptions.list", {});
  expect(data!["subscriptions"]).toHaveLength(3);
});

/** What the machine gets for the build that it claims now. */
async function credentials(object: string, externalId: string) {
  const box = { verifier: "place", externalId };
  const { delivery } = (await op(object, box, "deliveries.claim", { pinnedRecipes: true })).data as {
    delivery: { deliveryId: string; attempt: number };
  };
  const { deliveryId, attempt } = delivery;
  return op(object, box, "deliveries.credentials", { deliveryId, attempt });
}

it("takes the keys that an app holds itself, and an empty vault", async () => {
  const api = { workload: { driver: "cf-worker" } };
  await inDb(object, (sql) => putCard(sql, card("api", { roomId: "team", capabilities: api })));
  const specs = [build({ secrets: ["api", "mac-signing"] })];
  // The app itself holds no key yet.
  expect(await sync(object, run(2), specs)).toMatchObject(refused("secrets: api holds no keys here."));
  const key = { cardId: "api", key: "TOKEN", value: "s3cret", preview: false };
  expect(await op(object, ana, "secrets.set", key)).toMatchObject({ ok: true });
  const askId = await asks(object, run(2), specs);
  const { effects } = (await view(object, askId))!;
  expect(effects).toContainEqual(expect.stringMatching(/^Its builds get all keys of: .*\bapi\b/));
  expect(effects.join()).not.toContain("s3cret");
  await yes(object, askId);
  expect(await sync(object, run(2, 2), specs)).toMatchObject({ ok: true });
  await runInDurableObject(stub(object), (instance) => instance.online.add("m-a"));
  expect(await stub(object).githubWebhook("d-key", tag("777"))).toMatchObject({ deliveries: 1 });
  expect(await credentials(object, "m-a")).toMatchObject({
    ok: true,
    data: { secrets: { TOKEN: "s3cret" }, secretKeys: ["TOKEN"] },
  });
});

it("gives a function the code of its deploy and the commit of its event, with one token for each repository", async () => {
  const linked = (repo: string, repoId: string) => ({ repo: { repo, repoId } });
  await inDb(object, (sql) => {
    putCard(sql, card("code", { roomId: "team", capabilities: linked("acme/shop", "777") }));
    putCard(sql, card("tools", { roomId: "team", capabilities: linked("acme/tools", "778") }));
  });
  await runInDurableObject(stub(object), (instance) => instance.online.add("m-a"));
  const calls = () => runInDurableObject(stub(object), (instance) => instance.githubCalls.splice(0));
  for (const [repo, code, asked] of [
    ["code", undefined, ["777 token read"]],
    ["tools", { token: "t" }, ["777 token read", "778 token read"]],
  ] as const) {
    const handler = { kind: "recipe", repo, export: "build", revision: "d".repeat(40) };
    const spec = build({ handler, secrets: undefined, where: { subject: "code" }, runOn: "m-a" });
    const { recipe: _, ...own } = spec as Record<string, unknown>;
    const made = await op(object, ana, "subscriptions.create", own);
    expect(made).toMatchObject({ ok: true });
    await calls();
    await stub(object).githubWebhook(`d-${repo}`, tag("777"));
    const { data } = await credentials(object, "m-a");
    expect(data!["repo"]).toMatchObject({ token: "t" });
    if (code === undefined) expect(data).not.toHaveProperty("code");
    else expect(data!["code"]).toMatchObject(code);
    expect(await calls()).toEqual(asked);
    await op(object, ana, "subscriptions.delete", { subscriptionId: made.data!["subscriptionId"] });
  }
});

describe("its own repository", () => {
  // "0": a new kitshn. "1": one that came from a version that did not count, or where somebody deleted an app.
  it.each(["0", "1"])(
    "is known again with the next deploy of an app that does not say whose it is, %s",
    async (deleted) => {
      const other = { ...run(3), externalId: "acme/tools", oidcRepoId: "778" };
      const config = () =>
        inDb(
          object,
          (sql) => getCard(sql, CARD)!.capabilities["workload"]!.config as Record<string, unknown>,
        );
      await inDb(object, (sql) => {
        const {
          repoId: _repoId,
          appKey: _appKey,
          ...old
        } = getCard(sql, CARD)!.capabilities["workload"]!.config;
        const shop = getCard(sql, CARD)!;
        putCard(sql, { ...shop, capabilities: { workload: { version: 1, config: old, grantedBy: null } } });
        putMeta(sql, "apps_deleted", deleted);
      });
      expect(await sync(object)).toMatchObject(refused("events.run on no machine"));
      // Neither a preview nor another repository that names the card says it.
      const preview = { ...run(2), preview: true, oidcEvent: "pull_request", oidcPr: 4 };
      expect(await deploy(object, preview)).toMatchObject({ ok: true, data: { cardId: CARD } });
      await deploy(object, other, { cardId: CARD });
      expect(await config()).not.toHaveProperty("repoId");
      expect(await deploy(object, run(2))).toMatchObject({
        ok: true,
        data: { cardId: CARD, created: false },
      });
      expect(await config()).toMatchObject({ driver: "cf-worker", repoId: "777", appKey: "app" });
      await yes(object, await asks(object, run(3)));
      expect(await sync(object, run(3, 2))).toMatchObject({ ok: true, data: { changed: 1 } });
      expect(await stub(object).githubWebhook("d-old", tag("777"))).toMatchObject({ cards: 1 });
    },
  );

  it("sends a tag to the card of its app with no link", async () => {
    await yes(object, await asks(object));
    expect(await sync(object, run(2, 2))).toMatchObject({ ok: true });
    await runInDurableObject(stub(object), (instance) => instance.online.add("m-b"));
    expect(await stub(object).githubWebhook("d-1", tag("777"))).toMatchObject({ cards: 1, deliveries: 1 });
    // The machine gets the code of the repository, by its number, although the card names none.
    expect(await credentials(object, "m-b")).toMatchObject({
      ok: true,
      data: { repo: { fullName: "acme/shop", token: "t", defaultBranch: "main" } },
    });
    expect(await runInDurableObject(stub(object), (instance) => [...instance.githubCalls])).toEqual([
      "777 token read",
    ]);
    // The same name with another number is another repository.
    expect(await stub(object).githubWebhook("d-2", tag("778"))).toMatchObject({ cards: 0, deliveries: 0 });
  });

  it("shows the commits of an app without a link only to who controls it", async () => {
    await inDb(object, (sql) =>
      putWire(sql, wire("w-view", { who: "bob", targetKind: "card", targetId: CARD, level: "view" })),
    );
    const mine = {
      on: "github.tagged",
      handler: { kind: "op", op: "files.delete", input: { cardId: CARD, path: null } },
    };
    expect(
      await op(object, bob, "subscriptions.create", { ...mine, where: { subject: CARD } }),
    ).toMatchObject(refused("event:github.tagged"));
    // A share of the Room says nothing about each app in it.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-room", { who: "bob", targetId: "deployments", level: "view" })),
    );
    const room = { ...mine, where: { subject: { room: "deployments" } } };
    expect(await op(object, bob, "subscriptions.create", room)).toMatchObject({ ok: true });
    expect(await stub(object).githubWebhook("d-3", tag("777"))).toMatchObject({ cards: 1, deliveries: 0 });
    // Only a link to this repository shows them. One to another repository does not.
    const link = (repoId: string) =>
      inDb(object, (sql) => {
        const workload = { driver: "cf-worker", repoId: "777", appKey: "app" };
        const capabilities = { workload, repo: { repo: "acme/other", repoId } };
        putCard(sql, card(CARD, { roomId: "deployments", capabilities }));
      });
    await link("778");
    expect(await stub(object).githubWebhook("d-7", tag("777"))).toMatchObject({ cards: 1, deliveries: 0 });
    await link("777");
    expect(await stub(object).githubWebhook("d-8", tag("777"))).toMatchObject({ cards: 1, deliveries: 1 });
  });

  it("needs no share for its own workflows, and gives nobody else a token through its app", async () => {
    // All that is left to the repository is to hear of its tags.
    await inDb(object, (sql) => {
      for (const each of loadGraph(sql).wires.values()) if (each.who === SHOP) deleteWire(sql, each.id);
      const ops = ["event:github.tagged"];
      putWire(sql, wire("w-hears", { who: SHOP, targetKind: "card", targetId: CARD, ops }));
      putWire(sql, wire("w-app", { who: "bob", targetKind: "card", targetId: CARD }));
    });
    const start = (cardId: string) => ({ op: "github.dispatch", input: { cardId, workflow: "ci.yml" } });
    const own = build({ handler: { kind: "op", ...start(CARD) }, runOn: undefined, secrets: undefined });
    expect(await sync(object, run(2), [own])).toMatchObject({ ok: true });
    expect(await stub(object).githubWebhook("d-4", tag("777"))).toMatchObject({ deliveries: 1 });
    const calls = () => runInDurableObject(stub(object), (instance) => [...instance.githubCalls]);
    await expect.poll(calls).toEqual(["777 ci.yml"]);
    // The repository itself, outside a subscription, and a person who controls the app need what they needed before.
    expect(await op(object, run(2), "github.dispatch", start(CARD).input)).toMatchObject({ ok: false });
    for (const permission of ["read", "write"])
      expect(await op(object, bob, "github.mint_token", { cardId: CARD, permission })).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("no repo capability") },
      });
    expect(await calls()).toEqual(["777 ci.yml"]);
  });

  it("needs no share for the fallback of its builds and for their checks", async () => {
    await inDb(object, (sql) => {
      for (const each of loadGraph(sql).wires.values()) if (each.who === SHOP) deleteWire(sql, each.id);
      const on = (id: string, targetId: string, ops: string[]) =>
        putWire(sql, wire(id, { who: SHOP, targetKind: "card", targetId, ops }));
      on("w-hears", CARD, ["event:github.tagged"]);
      on("w-runs", "m-a", ["events.run"]);
    });
    const own = build({ runOn: "m-a", secrets: undefined, fallback: "mac.yml" });
    expect(await sync(object, run(2), [own])).toMatchObject({ ok: true, data: { changed: 1 } });
    // Its machine sleeps.
    expect(await stub(object).githubWebhook("d-f", tag("777"))).toMatchObject({ deliveries: 1 });
    const kept = await inDb(object, (sql) =>
      sql
        .exec(
          "SELECT target, json_extract(record, '$.silent') AS silent FROM deliveries JOIN commit_checks ON run = id",
        )
        .one(),
    );
    expect(kept).toEqual({ target: "edge-fallback", silent: null });
  });

  it("gives a token for a release only to the machine that holds a run with files, for the repository of its tag", async () => {
    const machine = (id: string) => ({ verifier: "place", externalId: id });
    const token = (id: string, lease: { deliveryId: string; attempt: number }) =>
      op(object, machine(id), "deliveries.credentials", { ...lease, release: true });
    const claim = async (id: string) =>
      (await op(object, machine(id), "deliveries.claim", {})).data!["delivery"] as {
        deliveryId: string;
        attempt: number;
        files?: string[];
        prerelease?: boolean;
      };
    const calls = () => runInDurableObject(stub(object), (instance) => [...instance.githubCalls]);
    await runInDurableObject(stub(object), (instance) => void instance.online.add("m-a").add("m-b"));
    await wireRepo(object, "w-a", { targetKind: "card", targetId: "m-a", ops: ["events.run"] });
    const files = ["release/*.dmg"];
    const spec = build({ secrets: undefined, runOn: "m-a", files, prerelease: false });
    expect(await sync(object, run(2), [spec])).toMatchObject({ ok: true });
    await stub(object).githubWebhook("d-7", tag("777"));
    const { deliveryId, attempt, ...lease } = await claim("m-a");
    expect(lease).toMatchObject({ files, prerelease: false });
    const held = { deliveryId, attempt };
    expect(await token("m-a", held)).toMatchObject({
      ok: true,
      data: { secrets: {}, repo: { fullName: "acme/shop" } },
    });
    // It may write the contents, and no more.
    expect(await calls()).toEqual(["777 token release"]);
    for (const [id, fence] of [
      ["m-b", held],
      ["m-a", { ...held, attempt: attempt + 1 }],
    ] as const)
      expect(await token(id, fence)).toMatchObject(refused("Fenced"));
    // The repository itself gets it only through such a run.
    expect(
      await op(object, run(2), "github.mint_token", { cardId: CARD, permission: "release" }),
    ).toMatchObject({ ok: false });
    await op(object, machine("m-a"), "deliveries.complete", {
      ...held,
      outcome: { _tag: "exited", code: 0, signal: null, release: { problem: "No." } },
    });
    expect(await token("m-a", held)).toMatchObject(refused("Fenced"));
    expect(await sync(object, run(2), [{ ...spec, files: undefined }])).toMatchObject({
      error: { code: "invalid", message: expect.stringContaining("prerelease") },
    });
    const without = { ...spec, files: undefined, prerelease: undefined };
    expect(await sync(object, run(2), [without])).toMatchObject({ ok: true });
    await stub(object).githubWebhook("d-8", tag("777"));
    const plain = await claim("m-a");
    expect(await token("m-a", { deliveryId: plain.deliveryId, attempt: plain.attempt })).toMatchObject(
      refused("puts no files into a release"),
    );
    expect(await calls()).toEqual(["777 token release"]);
  });

  it("needs control of the card from anybody else who puts files into its release", async () => {
    await inDb(object, (sql) => {
      const repo = { repo: "bob/lib", repoId: "888" };
      putCard(sql, card("lib", { roomId: "team", capabilities: { repo } }));
      putWire(sql, wire("w-lib", { who: "bob", targetKind: "card", targetId: "lib", level: "use" }));
      putWire(sql, wire("w-run", { who: "bob", targetKind: "card", targetId: "m-a", ops: ["events.run"] }));
    });
    const spec = (files?: string[]) => ({
      ...build({ secrets: undefined, recipe: undefined, runOn: "m-a", files }),
      where: { subject: "lib" },
    });
    const subscribe = (files?: string[]) => op(object, bob, "subscriptions.create", spec(files));
    expect(await subscribe()).toMatchObject({ ok: true });
    expect(await subscribe(["*.dmg"])).toMatchObject(refused("github.mint_token on lib"));
    await inDb(object, (sql) =>
      putWire(sql, wire("w-lib", { who: "bob", targetKind: "card", targetId: "lib", level: "control" })),
    );
    expect(await subscribe(["*.dmg"])).toMatchObject({ ok: true });
  });

  it("applies the trust settings of the card that is linked to the repository", async () => {
    const trusted = async (id: string, sender = "ann") => {
      const request = {
        ...tag("777"),
        kind: "pr_synced",
        pr: 7,
        action: "opened",
        baseRef: "main",
        headRef: "x",
        headSha: SHA,
        fork: false,
        author: "ann",
        authorId: "99",
        headOwner: { login: "acme", id: "7" },
        sender: { login: sender, id: "98" },
      } as unknown as WebhookFact;
      await stub(object).githubWebhook(id, request);
      return inDb(object, (sql) =>
        sql
          .exec<{ trusted: number }>("SELECT json_extract(event,'$.data.trusted') AS trusted FROM deliveries")
          .toArray()
          .map((row) => row.trusted === 1),
      );
    };
    const any = build({
      on: "github.pr_synced",
      handler: { kind: "op", op: "github.dispatch", input: { cardId: CARD, workflow: "ci.yml" } },
      runOn: undefined,
      secrets: undefined,
    });
    expect(await sync(object, run(2), [any])).toMatchObject({ ok: true });
    expect(await trusted("d-5")).toEqual([true]);
    await inDb(object, (sql) => {
      const repo = {
        repo: "acme/shop",
        repoId: "777",
        blockedActors: ["eve"],
        previewTrust: "strict",
        trustedActors: ["ann"],
      };
      putCard(sql, card("code", { roomId: "team", capabilities: { repo } }));
    });
    // The commits of somebody whom the card does not trust start nothing, also in a pull request of ann.
    expect(await trusted("d-6", "eve")).toEqual([true]);
    expect(await trusted("d-7", "helper[bot]")).toEqual([true]);
    expect(await trusted("d-8")).toEqual([true, true]);
  });

  it("says on the page of a token which machines run the code that it can change", async () => {
    await wireRepo(object, "w-a", { targetKind: "card", targetId: "m-a", ops: ["events.run"] });
    const page = async (permission: string) => {
      await inDb(object, (sql) =>
        putWire(sql, wire("w-bob", { who: "bob", targetKind: "card", targetId: CARD, asks: "ana" })),
      );
      const { askId } = await op(object, bob, "github.mint_token", { cardId: CARD, permission });
      return shown((await view(object, askId!))!).join("\n");
    };
    expect(await page("write")).not.toContain("starts commands");
    expect(await sync(object, run(2), [build({ secrets: undefined, runOn: "m-a" })])).toMatchObject({
      ok: true,
    });
    for (const permission of ["write", "release"])
      expect(await page(permission)).toContain(
        "This repository starts commands on: m-a. Whoever changes its code can change what runs there.",
      );
    expect(await page("read")).not.toContain("starts commands");
  });

  it("names no machine on the page of a token that its approver does not see", async () => {
    await wireRepo(object, "w-a", { targetKind: "card", targetId: "m-a", ops: ["events.run"] });
    const dana = { verifier: "person", externalId: "dana@example.com" };
    await inDb(object, (sql) => {
      putMember(sql, { id: "dana", kind: "leaf", ...dana, body: { name: "The dana" } });
      putWire(sql, wire("w-dana", { who: "dana", targetKind: "card", targetId: CARD }));
      putWire(sql, wire("w-bob", { who: "bob", targetKind: "card", targetId: CARD, asks: "dana" }));
    });
    await sync(object, run(2), [build({ secrets: undefined, runOn: "m-a" })]);
    const { askId } = await op(object, bob, "github.mint_token", { cardId: CARD, permission: "write" });
    const page = shown((await view(object, askId!, dana))!).join("\n");
    expect(page).toContain("starts commands on: 1 machine that you do not see.");
    expect(page).not.toContain("m-a");
  });

  it("lets only a deploy say which repository an app belongs to", async () => {
    await inDb(object, (sql) => putWire(sql, wire("w-team", { who: "bob", targetId: "team", ops: null })));
    const create = (capabilities: object) =>
      op(object, bob, "card.create", { name: "Fake", roomId: "team", placeId: null, capabilities });
    const only = refused("Only a deploy sets or changes repoId, appKey and claim.");
    const claim = { driver: "cf-worker", repoId: "777", appKey: "api" };
    expect(await create({ workload: claim })).toMatchObject(only);
    expect(await create({ "external:thing": { repoId: "777" } })).toMatchObject(only);
    const made = await create({ workload: { driver: "cf-worker" } });
    expect(made).toMatchObject({ ok: true });
    const { cardId } = made.data as { cardId: string };
    const set = (id: string, capability: string, config: object, who: object = bob) =>
      op(object, who, "card.set_capability", { cardId: id, capability, config });
    expect(await set(cardId, "workload", claim)).toMatchObject(only);
    expect(await set(cardId, "external:thing", { appKey: "api" })).toMatchObject(only);
    // bob listens to all cards of the Room. The app of the repository is still the only one that hears of its tags.
    const listens = {
      on: "github.tagged",
      where: { subject: { room: "team" } },
      handler: { kind: "op", op: "files.delete", input: { cardId, path: null } },
    };
    expect(await op(object, bob, "subscriptions.create", listens)).toMatchObject({ ok: true });
    expect(await stub(object).githubWebhook("d-9", tag("777"))).toMatchObject({ cards: 1, deliveries: 0 });
    // The same values may stay.
    const config = await inDb(
      object,
      (sql) => getCard(sql, CARD)!.capabilities["workload"]!.config as object,
    );
    expect(await set(CARD, "workload", config, ana)).toMatchObject({ ok: true });
    expect(await set(CARD, "workload", { ...config, repoId: "778" }, ana)).toMatchObject(only);
    expect(await stub(object).githubWebhook("d-10", tag("778"))).toMatchObject({ cards: 0 });
    expect(await stub(object).githubWebhook("d-11", tag("777"))).toMatchObject({ cards: 1 });
  });

  it("is the one with the same number, whatever the name or a link says", () =>
    runInDurableObject(stub(object), (_, state) => {
      const { sql } = state.storage;
      const own = (id: string) => ownRepoId(loadGraph(sql), SHOP as MemberId, id);
      const put = (id: string, capabilities: object, links: object[] = []) =>
        putCard(sql, card(id, { roomId: "deployments", capabilities, links } as never));
      expect(own(CARD)).toBe("777");
      put("linked", { repo: { repo: "old/name", repoId: "777" } });
      put("by-name", { repo: { repo: "acme/shop" } });
      put("moved", {
        repo: { repo: "acme/shop", repoId: "778" },
        workload: { driver: "site", repoId: "777" },
      });
      expect(["linked", "by-name", "moved", "m-a", "gone"].map(own)).toEqual(["777", null, null, null, null]);
      putMember(sql, {
        id: "again",
        kind: "leaf",
        verifier: "repo",
        externalId: "acme/again",
        body: { name: "x" },
      });
      expect(ownRepoId(loadGraph(sql), "again" as MemberId, "by-name")).toBeNull();
    }));
});

it("stops for another owner on GitHub, until that repository gets the app and a yes to its builds", async () => {
  await yes(object, await asks(object));
  expect(await sync(object, run(2, 2))).toMatchObject({ ok: true, data: { changed: 1 } });
  await runInDurableObject(stub(object), (instance) => {
    instance.online.add("m-a" as CardId);
  });
  const given = { ...(tag("777") as object), repo: "other/shop", owner: "other" } as unknown as WebhookFact;
  const heard = async (id: string) => {
    await stub(object).githubWebhook(id, given);
    // A machine asks for its work, and kitshn checks each build then.
    const place = { verifier: "place", externalId: "m-a" };
    for (let i = 0; i < 2; i++) await op(object, place, "deliveries.claim", { pinnedRecipes: true });
    return inDb(object, (sql) =>
      sql
        .exec<{ state: string; error: string | null }>(
          "SELECT state, error FROM deliveries WHERE event_id = ? ORDER BY state",
          id,
        )
        .toArray(),
    );
  };
  const stopped = {
    state: "dead",
    error: expect.stringContaining("another owner on GitHub now: other/shop"),
  };
  expect(await heard("t-1")).toEqual([stopped]);
  const theirs = (id: number, attempt = 1) => ({
    ...run(id, attempt),
    externalId: "other/shop",
    oidcOwner: "other",
  });
  const specs = [build({ recipe: { source: "other/shop", name: "mac" } })];
  const resync = (who: object) =>
    op(object, who, "subscriptions.replace", { source: "other/shop", expected: [], keep: [], specs });
  expect(await deploy(object, theirs(3))).toEqual(refused("control"));
  const share = {
    targetKind: "card",
    targetId: CARD,
    who: "repo:other/shop",
    level: "control",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  expect(await op(object, ana, "wire.set", { wireId: null, ...share })).toMatchObject({ ok: true });
  expect(await deploy(object, theirs(4))).toMatchObject({ ok: true, data: { cardId: CARD } });
  const { askId } = await resync(theirs(4));
  await yes(object, askId!);
  expect(await resync(theirs(4, 2))).toMatchObject({ ok: true, data: { changed: 1 } });
  const both = await heard("t-2");
  expect(both).toHaveLength(2);
  // The builds of the earlier owner stay stopped.
  expect(both.filter(({ state }) => state === "dead")).toHaveLength(1);
  expect(both.filter(({ state }) => state !== "dead")).toHaveLength(1);
});
