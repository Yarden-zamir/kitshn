// A new app of a trusted repository asks once (`deploys/new-app`, #769): who gets the question, what a yes and a no do,
// and what the repository learns. `v3-new-app-callers.test.ts` checks who may ask, with signed tokens.
import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { addMemberEdge, getCard, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { card } from "../src/v3/db/testkit.ts";
import { inDb, stub, wire } from "./kernel.ts";
import {
  CARD,
  addMachine,
  ana,
  asked,
  bob,
  count,
  deny,
  deploy,
  onGitHub,
  op,
  pending,
  refused,
  release,
  reruns,
  respond,
  robot,
  run,
  seed,
  send,
  settled,
  shown,
  view,
  wireRepo,
  wiresOfRepo,
} from "./new-app.ts";

describe("who gets the question", () => {
  it("asks the owner once for a repository that kitshn has never seen, and the app is then live", async () => {
    const object = await seed();
    const hostnames = ["shop.example.com"];
    const askId = await asked(object, run(1), { hostnames });
    const request = (await view(object, askId))!;
    // Nothing in it reads as access to the Room or the domain.
    expect(shown(request)).toEqual([
      "Its name: shop",
      "Its Room: Deployments",
      "acme/shop has no app here yet. Check that the name is yours. Its GitHub number is 777.",
      "It runs on Cloudflare.",
      "Address: shop.example.com",
      expect.stringMatching(/^Who gets in through its Room: /),
      expect.stringMatching(/^acme\/shop gets control of this one app, for good\./),
      "Everyone who can push to main of acme/shop can do all of this.",
      expect.stringMatching(/^Approve: for good\./),
      expect.stringMatching(/^Approve once: /),
    ]);
    expect(request.effects).toContain("Its recipe is stored for the map");
    expect(await wiresOfRepo(object)).toEqual([]);
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), { hostnames })).toMatchObject({
      ok: true,
      data: { cardId: CARD, created: true, roomId: "deployments" },
    });
    // The new Card, and nothing on the Room or the domain.
    expect(await wiresOfRepo(object)).toEqual([`card:${CARD} control all`]);
    // Later deploys run. The next new app asks again, and the request names the first one.
    expect(await deploy(object, run(2), { hostnames })).toMatchObject({ ok: true, data: { created: false } });
    const second = await asked(object, run(2), { key: "admin" });
    expect((await view(object, second))!.effects).toContain(
      "acme/shop already has shop here, under the same GitHub number 777.",
    );
  });

  it.each(["before", "after"])(
    "keeps a yes to a second app that came %s the first app was live",
    async (when) => {
      const object = await seed();
      const shop = await asked(object);
      const admin = await asked(object, run(1), { key: "admin" });
      expect(await respond(object, shop)).toMatchObject({ ok: true });
      if (when === "before") expect(await respond(object, admin)).toMatchObject({ ok: true });
      await settled(object);
      expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true });
      if (when === "after") expect(await respond(object, admin)).toMatchObject({ ok: true });
      await settled(object);
      expect(await deploy(object, run(1, 3), { key: "admin" })).toMatchObject({ ok: true });
      // The page keeps what its owner read, though the repository has an app here by now.
      expect((await view(object, admin))!.effects.join()).toContain("has no app here yet");
    },
  );

  it("counts the number of the repository, not its name", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("old", {
          roomId: "team",
          capabilities: { workload: { driver: "cf-worker", repoId: "555", appKey: "app" } },
        }),
      ),
    );
    expect((await view(object, await asked(object)))!.effects.join()).toContain("has no app here yet");
  });

  it("asks nobody when the repository holds what the guide names", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    const app = { driver: "compose", hostnames: ["shop.example.com"] };
    const ops = ["deploy.ensure_card"];
    await wireRepo(object, "w-room", { targetId: "deployments", ops });
    // The Room alone is not enough for an address or a machine.
    const first = await asked(object, run(1), app);
    await asked(object, run(1), { hostnames: app.hostnames, key: "edge" });
    const card = { targetKind: "card", ops };
    await wireRepo(object, "w-zone", { ...card, targetId: "zone-example_com", level: "use" });
    await wireRepo(object, "w-machine", { ...card, targetId: "m-a" });
    expect(await deploy(object, run(2), app)).toMatchObject({ ok: true, data: { created: true } });
    expect(await view(object, first)).toBeNull();
  });

  it("goes to the approver that a Wire names, under the rules of today", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "bob" });
    await inDb(object, (sql) => putWire(sql, wire("w-bob", { who: "bob", targetId: "deployments" })));
    const first = await asked(object);
    const request = (await view(object, first, bob))!;
    expect(request.effects.join()).not.toContain("GitHub number");
    expect(await view(object, first, ana)).toBeNull();
    // Today, a push after a no asks again.
    expect(await op(object, bob, "ask.answer", { askId: first, answer: "deny" })).toMatchObject({ ok: true });
    expect(await asked(object, run(2))).not.toBe(first);
  });

  it("never gives the decision of a named approver to the owner", async () => {
    const object = await seed();
    // bob decides about the domain, and holds no Room.
    await wireRepo(object, "w-zone", {
      targetKind: "card",
      targetId: "zone-example_com",
      level: "use",
      asks: "bob",
    });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob", { who: "bob", targetKind: "card", targetId: "zone-example_com" })),
    );
    const hostnames = ["shop.example.com"];
    const answer = await deploy(object, run(1), { hostnames });
    expect(answer).toMatchObject(refused("approver cannot say yes to everything"));
    expect(answer.error!.message).toContain("Nobody was asked");
    expect(answer.error!.message).not.toMatch(/bob|ana|Deployments|Secret/);
    expect(await count(object)).toBe(0);
    // Also when bob holds the Room: the repository has no share that lets it ask for the Room.
    await inDb(object, (sql) => putWire(sql, wire("w-bob-room", { who: "bob", targetId: "deployments" })));
    expect(await deploy(object, run(1), { hostnames })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect(await count(object)).toBe(0);
  });

  it("asks nobody when only a machine or a limited owner controls the map", async () => {
    const object = await seed();
    // No change can take the last owner away (K-105), so only a damaged map gets here.
    await wireRepo(object, "w-shop", { targetId: "team", level: "view" });
    await inDb(object, (sql) => {
      putWire(sql, wire("w-owner", { who: "robot" }));
      putWire(sql, wire("w-ana-some", { ops: ["deploy.*"] }));
    });
    const answer = await deploy(object);
    expect(answer).toMatchObject(refused("no person here can say yes to everything"));
    expect(answer.error!.message).not.toMatch(/ana|robot|Deployments/);
    expect(await count(object)).toBe(0);
  });

  it("lets only a person of an owner group answer", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, { id: "owners", kind: "set", body: { name: "Owners" } });
      addMemberEdge(sql, "owners", "ana");
      addMemberEdge(sql, "owners", "robot");
      putWire(sql, wire("w-owner", { who: "owners" }));
    });
    const askId = await asked(object);
    expect(await respond(object, askId, {}, robot)).toMatchObject(refused("asks somebody else"));
    expect(await op(object, robot, "ask.answer", { askId, answer: "deny" })).toMatchObject(
      refused("asks somebody else"),
    );
    expect(await respond(object, askId)).toMatchObject({ ok: true });
  });

  it("asks nobody during a Pause", async () => {
    const object = await seed();
    expect(await op(object, ana, "pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(await deploy(object)).toMatchObject({ ok: false, error: { code: "paused" } });
    expect(await count(object)).toBe(0);
  });

  it("asks nobody for a card that the recipe names", async () => {
    const object = await seed();
    await inDb(object, (sql) => putCard(sql, card("theirs", { roomId: "team" })));
    for (const cardId of ["new-card", CARD, "theirs"])
      expect(await deploy(object, run(1), { cardId })).toMatchObject({
        ok: false,
        error: { code: "refused" },
      });
    expect(await count(object)).toBe(0);
  });
});

describe("a new app on a machine", () => {
  const compose = { driver: "compose" };

  it("asks nobody when no machine fits", async () => {
    const object = await seed();
    const answer = await deploy(object, run(1), compose);
    const none = (message: string) => ({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining(message) },
    });
    expect(answer).toMatchObject(none("No machine of Deploy machines"));
    expect(await count(object)).toBe(0);
    // A LAN app also needs a machine that finished its join.
    await addMachine(object, "m-a", false);
    expect(await deploy(object, run(1), { ...compose, ingress: "lan" })).toMatchObject(
      none("finished its join"),
    );
    expect(await count(object)).toBe(0);
  });

  it("asks the owner, and runs on the machine that the page names", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    await addMachine(object, "m-b");
    const askId = await asked(object, run(1), compose);
    expect((await view(object, askId))!.effects.join()).toMatch(/It runs on the machine [^.]*m-a/);
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), compose)).toMatchObject({ ok: true, data: { placeId: "m-a" } });
    expect(await wiresOfRepo(object)).toEqual([`card:${CARD} control all`]);
  });

  it("offers no Windows machine for a Site, and says what it needs", async () => {
    const object = await seed();
    await addMachine(object, "m-win");
    await runInDurableObject(stub(object), (kernel) => void kernel.os.set("m-win", "win32 x64"));
    const site = { driver: "site", runsOn: "Deploy machines" };
    expect(await deploy(object, run(1), site)).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("A Site needs a Mac or Linux machine.") },
    });
    expect(await count(object)).toBe(0);
    await addMachine(object, "m-b");
    const askId = await asked(object, run(1), site);
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), site)).toMatchObject({ ok: true, data: { placeId: "m-b" } });
  });

  it("asks the owner for the machine when the repository already holds the Room", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    await wireRepo(object, "w-shop", { targetId: "deployments" });
    const askId = await asked(object, run(1), compose);
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), compose)).toMatchObject({ ok: true, data: { placeId: "m-a" } });
  });

  it("asks for and uses only a machine that finished its join for a LAN app", async () => {
    const object = await seed();
    await addMachine(object, "m-a", false);
    await addMachine(object, "m-b");
    const lan = { ...compose, ingress: "lan" };
    const askId = await asked(object, run(1), lan);
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), lan)).toMatchObject({ ok: true, data: { placeId: "m-b" } });
  });

  it("takes no machine that left its join after the request", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    const lan = { ...compose, ingress: "lan" };
    const askId = await asked(object, run(1), lan);
    await inDb(object, (sql) => {
      const machine = getCard(sql, "m-a")!;
      putCard(sql, {
        ...machine,
        capabilities: { place: { ...machine.capabilities.place!, config: { machine: {} } } },
      });
    });
    await respond(object, askId);
    expect(await deploy(object, run(1, 2), lan)).toMatchObject({ ok: false });
    expect(await inDb(object, (sql) => getCard(sql, CARD))).toBeNull();
  });

  it("runs a LAN app of a repository that holds every machine on the one that finished its join", async () => {
    const object = await seed();
    await addMachine(object, "m-a", false);
    await addMachine(object, "m-b");
    await wireRepo(object, "w-shop", {});
    expect(await deploy(object, run(1), { ...compose, ingress: "lan" })).toMatchObject({
      ok: true,
      data: { placeId: "m-b" },
    });
  });

  it("asks nobody when the named approver holds no fitting machine", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    await wireRepo(object, "w-shop", { targetKind: "card", targetId: "m-a", asks: "bob" });
    await inDb(object, (sql) => putWire(sql, wire("w-bob", { who: "bob", targetId: "deployments" })));
    expect(await deploy(object, run(1), compose)).toMatchObject(refused("approver cannot say yes"));
    expect(await count(object)).toBe(0);
  });
});

const letAsk = (object: string, request: string) => op(object, ana, "deploy.ask_again", { request });
describe("a no of the owner", () => {
  it("holds for each run, until the recipe asks for something else or an owner lets it ask again", async () => {
    const object = await seed();
    const first = await asked(object, run(1), release("a"));
    await deny(object, first);
    const no = refused("somebody who may decide said no to this");
    expect(await deploy(object, run(1), release("a"))).toMatchObject(no);
    const push = await deploy(object, run(2), release("b"));
    expect(push).toMatchObject(no);
    expect(push.error!.message).toContain(`kitshn op deploy.ask_again '{"request":"${first}"}'`);
    expect(await count(object)).toBe(1);
    // Another recipe is another question.
    const other = await asked(object, run(3), { ...release("c"), hostnames: ["shop.example.com"] });
    await deny(object, other);
    expect(await deploy(object, run(4), release("d"))).toMatchObject(no);
    // The run again, or the workflow with its button: kitshn cannot know who started it.
    for (const who of [run(4, 2), run(5, 1, "workflow_dispatch")])
      expect(await deploy(object, who, release("d"))).toMatchObject(no);
    expect(await letAsk(object, first)).toMatchObject({ ok: true });
    const again = await asked(object, run(6), release("e"));
    // A push with another recipe takes the place of that open request.
    const latest = await asked(object, run(7), { ...release("f"), hostnames: ["new.example.com"] });
    expect(await pending(object)).toEqual([latest]);
    expect(await view(object, again)).toMatchObject({ state: "stale" });
  });

  it("holds after an update that finds only its request, and does not come back once it ended", async () => {
    const object = await seed();
    await deny(object, await asked(object, run(1), release("a")));
    const noes = (change: string) =>
      runInDurableObject(stub(object), (_, { storage }) => {
        const all = () => storage.sql.exec("SELECT app, asked, request, by_member FROM app_noes").toArray();
        const before = all();
        storage.sql.exec(change);
        storage.sql.exec("UPDATE meta SET value='older' WHERE key='v3_additions'");
        migrateV3(storage);
        return { before, after: all() };
      });
    const { before, after } = await noes("DROP TABLE app_noes");
    expect(before).toHaveLength(1);
    expect(after).toEqual(before);
    expect(await deploy(object, run(2), release("b"))).toMatchObject(
      refused("somebody who may decide said no to this"),
    );
    expect((await noes("DELETE FROM app_noes")).after).toEqual([]);
  });

  it("holds when kitshn starts the run again for another app", async () => {
    const object = await seed();
    const shop = await asked(object, run(1));
    await deny(object, await asked(object, run(1), { key: "admin" }));
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true, data: { created: true } });
    expect(await deploy(object, run(1, 2), { key: "admin" })).toMatchObject(
      refused("somebody who may decide said no"),
    );
    expect(await deploy(object, run(1, 3), { key: "admin" })).toMatchObject(
      refused("somebody who may decide said no"),
    );
  });

  it("holds when kitshn starts the run again for two other apps", async () => {
    const object = await seed();
    const [shop, admin, front] = [
      await asked(object),
      await asked(object, run(1), { key: "admin" }),
      await asked(object, run(1), { key: "front" }),
    ];
    await deny(object, front);
    for (const [index, [askId, key]] of [[shop, "app"] as const, [admin, "admin"] as const].entries()) {
      expect(await respond(object, askId)).toMatchObject({ ok: true });
      await settled(object);
      expect(await reruns(object)).toHaveLength(index + 1);
      expect(await deploy(object, run(1, index + 2), { key })).toMatchObject({ ok: true });
      expect(await deploy(object, run(1, index + 2), { key: "front" })).toMatchObject(
        refused("somebody who may decide said no"),
      );
    }
  });

  it("does not outlive a later yes", async () => {
    const object = await seed();
    await deny(object, await asked(object, run(1), { hostnames: ["shop.example.com"] }));
    expect(await respond(object, await asked(object, run(1, 2)))).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 3))).toMatchObject({ ok: true });
    expect(await op(object, ana, "card.delete", { cardId: CARD })).toMatchObject({ ok: true });
    await asked(object, run(2), { hostnames: ["shop.example.com"] });
  });
});

describe("one open request for each app", () => {
  it("ends the older request for a new push, and a yes starts the newest run", async () => {
    const object = await seed();
    const first = await asked(object, run(1), release("a"));
    const admin = await asked(object, run(1), { key: "admin" });
    const second = await asked(object, run(2), { ...release("b"), hostnames: ["shop.example.com"] });
    const third = await asked(object, run(3), release("c"));
    expect((await pending(object)).sort()).toEqual([admin, third].sort());
    for (const old of [first, second]) expect(await view(object, old)).toMatchObject({ state: "stale" });
    expect(await view(object, third)).toMatchObject({ state: "pending" });
    expect(await respond(object, first)).toMatchObject({ ok: false });
    expect(await respond(object, third)).toMatchObject({ ok: true });
    expect(await reruns(object)).toEqual(["777 3"]);
  });

  it("keeps one request when nothing changed, for the newest run", async () => {
    const object = await seed();
    const first = await asked(object, run(1), release("a"));
    // Another commit is no other app.
    expect(await asked(object, run(2), release("b"))).toBe(first);
    expect(await count(object)).toBe(1);
    expect(await respond(object, first)).toMatchObject({ ok: true });
    expect(await reruns(object)).toEqual(["777 2"]);
  });

  it("uses a yes for a newer push, so a busy repository gets its app", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1"));
    expect(await respond(object, await asked(object, run(1), release("a")))).toMatchObject({ ok: true });
    expect(await deploy(object, run(2), release("b"))).toMatchObject({ ok: true, data: { created: true } });
    expect(await count(object)).toBe(1);
    // Another recipe would be another question.
    const more = await seed();
    const first = await asked(more, run(1), release("a"));
    expect(await respond(more, first)).toMatchObject({ ok: true });
    expect(await asked(more, run(2), { ...release("b"), hostnames: ["shop.example.com"] })).not.toBe(first);
  });

  it("lets no late old run take the place of a newer one", async () => {
    const object = await seed();
    const newer = await asked(object, run(20), release("b"));
    expect(await deploy(object, run(9), release("a"))).toMatchObject(
      refused("a newer run of this repository"),
    );
    // Also when somebody starts the old run again.
    expect(await deploy(object, run(9, 2), release("a"))).toMatchObject(
      refused("a newer run of this repository"),
    );
    expect(await pending(object)).toEqual([newer]);
  });

  it("counts an unused yes like an open request", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("20"));
    const newer = await asked(object, run(20), release("b"));
    expect(await respond(object, newer)).toMatchObject({ ok: true });
    expect(await deploy(object, run(9), release("a"))).toMatchObject(
      refused("a newer run of this repository already asks"),
    );
    expect(await pending(object)).toEqual([]);
    expect(await deploy(object, run(20, 2), release("b"))).toMatchObject({
      ok: true,
      data: { created: true },
    });
  });

  it("lets no restart of an old run take the place of a newer request", async () => {
    const object = await seed();
    const shop = await asked(object, run(9));
    // Somebody starts run 9 again, it does not come to admin, and a newer push asks for admin.
    await onGitHub(object, (github) => github.attempts.set("9", 2));
    const newer = await asked(object, run(20), { key: "admin", ...release("b") });
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    await settled(object);
    expect(await deploy(object, run(9, 3), { key: "admin", ...release("a") })).toMatchObject(
      refused("a newer run of this repository"),
    );
    expect(await pending(object)).toEqual([newer]);
  });

  it.each([
    ["another branch", { oidcRef: "refs/heads/other" }],
    ["a tag", { oidcRef: "refs/tags/v1" }],
    ["a pull request", { oidcEvent: "pull_request", oidcRef: "refs/pull/1/merge", oidcPr: 1, preview: true }],
    ["another event", { oidcEvent: "workflow_dispatch" }],
  ])("gives a yes for a push to main to no run of %s", async (_name, other) => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1"));
    const first = await asked(object, run(1), release("a"));
    expect(await respond(object, first)).toMatchObject({ ok: true });
    const answer = await deploy(object, { ...run(2), ...other }, release("a"));
    expect(answer).toMatchObject({ ok: false });
    expect(await inDb(object, (sql) => getCard(sql, CARD))).toBeNull();
  });

  it("ends an older yes for a newer recipe, and leaves the request of another app", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1").add("2"));
    expect(await respond(object, await asked(object, run(1), release("a")))).toMatchObject({ ok: true });
    const admin = await asked(object, run(2), { key: "admin" });
    const newer = { ...release("b"), hostnames: ["shop.example.com"] };
    const second = await asked(object, run(2), newer);
    expect(await deploy(object, run(1, 2), release("a"))).toMatchObject(
      refused("a newer run of this repository already asks"),
    );
    expect((await pending(object)).sort()).toEqual([admin, second].sort());
    expect(await respond(object, second)).toMatchObject({ ok: true });
    expect(await deploy(object, run(2, 2), newer)).toMatchObject({
      ok: true,
      data: { created: true },
    });
    expect(await view(object, admin)).toMatchObject({ state: "pending" });
  });

  it("drops an older yes when the owner says yes to a newer recipe", async () => {
    const object = await seed();
    const newer = { ...release("b"), hostnames: ["shop.example.com"] };
    expect(await respond(object, await asked(object, run(1), release("a")))).toMatchObject({ ok: true });
    await settled(object);
    expect(await respond(object, await asked(object, run(2), newer))).toMatchObject({ ok: true });
    // The attempt that the first yes started comes late.
    expect(await deploy(object, run(1, 2), release("a"))).toMatchObject(
      refused("a newer run of this repository already asks"),
    );
    expect(await deploy(object, run(2, 2), newer)).toMatchObject({
      ok: true,
      data: { created: true },
    });
  });

  it.each(["an owner", "whom a share names"])(
    "takes no answer of %s for an app that came in another way",
    async (whom) => {
      const object = await seed();
      const named = whom !== "an owner";
      if (named) {
        await wireRepo(object, "w-shop", { targetId: "deployments", asks: "bob" });
        await inDb(object, (sql) => putWire(sql, wire("w-bob", { who: "bob", targetId: "deployments" })));
      }
      const askId = await asked(object);
      await inDb(object, (sql) =>
        putCard(
          sql,
          card("by-hand", {
            roomId: "team",
            capabilities: { workload: { driver: "cf-worker", repoId: "777", appKey: "app" } },
          }),
        ),
      );
      expect(await respond(object, askId, {}, named ? bob : ana)).toMatchObject({ ok: false });
    },
  );

  it("takes no answer to an older request for an app that came in another way", async () => {
    const object = await seed();
    const askId = await asked(object);
    // As kitshn wrote it before `makes`.
    await inDb(object, (sql) => {
      sql.exec(
        "UPDATE request_operation_refs SET projection=json_remove(projection,'$.makes') WHERE parent=?",
        askId,
      );
      const workload = { driver: "cf-worker", repoId: "777", appKey: "app" };
      putCard(sql, card("by-hand", { roomId: "team", capabilities: { workload } }));
    });
    expect(await respond(object, askId)).toMatchObject({ ok: false });
  });

  it("uses a yes for each branch and tag that its page names, and for no other run", async () => {
    const object = await seed();
    const trustedRefs = ["refs/heads/main", "refs/tags/v*"];
    const repo = { repo: "acme/shop", repoId: "777", trustedRefs };
    await inDb(object, (sql) => putCard(sql, card("repo", { roomId: "team", capabilities: { repo } })));
    await onGitHub(object, (github) => github.running.add("1"));
    const askId = await asked(object, run(1), release("a"));
    expect(shown((await view(object, askId))!).join()).toContain('push to "main, tag v*"');
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    const other = { ...run(2), oidcRef: "refs/heads/other" };
    expect(await deploy(object, other, release("b"))).toMatchObject({ ok: false });
    const tag = { ...run(3), oidcRef: "refs/tags/v1" };
    expect(await deploy(object, tag, release("b"))).toMatchObject({ ok: true, data: { created: true } });
  });

  it("holds more than ten pushes, also for an approver that a Wire names", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
    for (const [index, letter] of "0123456789abcdef".split("").entries())
      await asked(object, run(index + 1), release(letter));
    expect(await pending(object)).toHaveLength(1);
  });
});

describe("what somebody without a share learns", () => {
  it.each(["compose", "service"])("a first deploy of a %s app names no machine", async (driver) => {
    const object = await seed();
    await addMachine(object, "m-secret");
    const kim = { verifier: "person", externalId: "kim@example.com" };
    await inDb(object, (sql) =>
      putMember(sql, { id: "kim-here", kind: "leaf", ...kim, body: { name: "Kim" } }),
    );
    const answer = await deploy(object, kim, { cardId: "kims", driver, hostnames: ["shop.example.com"] });
    expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(JSON.stringify(answer)).not.toContain("m-secret");
  });
});

describe("what the repository learns", () => {
  it("reads its own request without a Room, a person or another app", async () => {
    const object = await seed();
    await addMachine(object, "m-secret");
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("old", {
          roomId: "team",
          capabilities: { workload: { driver: "cf-worker", repoId: "777", appKey: "old" } },
        }),
      );
      // Private is a Room that only the owner sees.
      expect(getCard(sql, "old")!.roomId).not.toBe(PRIVATE_ROOM_ID);
    });
    const who = run(1);
    const suggest = { wires: [{ who: { kind: "email", email: bob.externalId }, level: "view" }] };
    const askId = await asked(object, who, { driver: "compose", suggest });
    const read = async () =>
      (
        await Promise.all([
          view(object, askId, who),
          op(object, who, "ask.read", { askId }),
          op(object, who, "state.read", {}),
          send(object, who, "/api/asks/mine").then((response) => response.text()),
          send(object, who, "/api/history").then((response) => response.text()),
        ])
      )
        .map((part) => JSON.stringify(part))
        .join("\n");
    const hidden = /The ana|"ana"|The bob|bob@|Deployments|deployments|Secret Team|m-secret|\bold\b/;
    const open = await read();
    expect(open).toContain(askId);
    expect(open).not.toMatch(hidden);
    await deny(object, askId);
    const closed = await read();
    expect(closed).not.toMatch(hidden);
    // The owner reads all of it.
    expect(JSON.stringify(await view(object, askId))).toMatch(/The ana.*Deployments/);
  });
});

const pauseAndResume = async (object: string) => {
  for (const paused of [true, false])
    expect(await op(object, ana, "pause.set", { paused })).toMatchObject({ ok: true });
};
describe("a Pause", () => {
  it("an older no of the owner does not come back when a Pause ends a later yes", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1"));
    const no = await asked(object, run(1));
    await deny(object, no);
    await letAsk(object, no);
    // The owner says yes this time. Nobody used that yet.
    expect(await respond(object, await asked(object, run(1, 2)))).toMatchObject({ ok: true });
    await pauseAndResume(object);
    // The next push asks.
    await asked(object, run(2));
  });
  it("a first deploy approved and not used opens nothing to everyone after a Pause", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
    await onGitHub(object, (github) => github.running.add("1"));
    const suggest = {
      ...release("a"),
      suggest: { wires: [{ who: { kind: "everyone" }, level: "view" }] },
    };
    const first = await deploy(object, run(1), suggest);
    expect(first, JSON.stringify(first)).toMatchObject({ askId: expect.any(String) });
    const answer = await respond(object, first.askId!);
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
    await pauseAndResume(object);
    const after = await deploy(object, run(1, 2), suggest);
    const opened = await inDb(object, (sql) =>
      sql.exec("SELECT 1 FROM wires WHERE who='everyone'").toArray(),
    );
    expect(opened).toEqual([]);
    expect(after).toMatchObject({ ok: false, askId: expect.any(String) });
  });
});
