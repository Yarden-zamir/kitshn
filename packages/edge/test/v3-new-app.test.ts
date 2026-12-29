// A new app of a trusted repository asks once (`deploys/new-app`, #769): who gets the question, what a yes and a no do,
// and what the repository learns. `v3-new-app-callers.test.ts` checks who may ask, with signed tokens.
import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID, type AskId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  putCard,
  putMember,
  putMeta,
  putWire,
} from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { card } from "../src/v3/db/testkit.ts";
import { spendApproval } from "../src/v3/kernel/op.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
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
    expect(request).toMatchObject({ approver: "ana", oneUse: true });
    // Nothing in it reads as access to the Room or the domain.
    expect(shown(request)).toEqual([
      'Create Worker app "app" at shop.example.com.',
      "acme/shop has no app here yet. Check that the name is yours. Its GitHub number is 777.",
      "Give the deployer permanent control of the new card.",
    ]);
    expect(request.effects).toContain("Its recipe is stored for the map");
    expect(await wiresOfRepo(object)).toEqual([]);
    // The answer counts once, whatever the client sends.
    expect(await respond(object, askId, { duration: "forever" })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("one-time approval") },
    });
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
    expect((await view(object, second))!.effects.slice(0, 2)).toEqual([
      'Create Worker app "admin".',
      "acme/shop already has shop here, under the same GitHub number 777.",
    ]);
  });

  it("says what is true of the repository when the owner reads and answers", async () => {
    const object = await seed();
    const shop = await asked(object);
    const admin = await asked(object, run(1), { key: "admin" });
    const read = async (askId: string) => (await view(object, askId))!;
    const old = await read(admin);
    expect(old.effects[1]).toContain("has no app here yet");
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true });
    const now = await read(admin);
    expect(now.effects[1]).toBe("acme/shop already has shop here, under the same GitHub number 777.");
    // An answer to the page as it was does not count.
    expect(await respond(object, admin, { review: old.review })).toMatchObject(
      refused("This request changed."),
    );
    expect(await respond(object, admin, { review: now.review })).toMatchObject({ ok: true });
    // Each answered request keeps what its owner read.
    expect(await deploy(object, run(1, 3), { key: "admin" })).toMatchObject({ ok: true });
    expect((await read(admin)).effects[1]).toBe(now.effects[1]);
    expect((await read(shop)).effects[1]).toContain("has no app here yet");
  });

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
    expect((await view(object, await asked(object)))!.effects[1]).toContain("has no app here yet");
  });

  it("gives the approver only what the request said, also in another Room with other shares", async () => {
    const object = await seed();
    const askId = await asked(object);
    const answer = {
      room: { roomId: "team" },
      wires: [
        {
          who: { memberId: "bob" },
          level: "view",
          ops: null,
          needsPasskey: false,
          asks: null,
          expiresIn: null,
        },
      ],
    };
    expect(await respond(object, askId, answer)).toMatchObject({ ok: true });
    // The approval covers this recipe only.
    await asked(object, run(1, 2), { hostnames: ["shop.example.com"] });
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true, data: { roomId: "team" } });
    expect(await wiresOfRepo(object)).toEqual([`card:${CARD} control all`]);
  });

  it("asks nobody when the repository holds what the guide names", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    const app = { driver: "compose", hostnames: ["shop.example.com"] };
    const ops = ["deploy.ensure_card"];
    await wireRepo(object, "w-room", { targetId: "deployments", ops });
    // The Room alone is not enough for an address or a machine.
    await asked(object, run(1), app);
    await asked(object, run(1), { hostnames: app.hostnames, key: "edge" });
    const card = { targetKind: "card", ops };
    await wireRepo(object, "w-zone", { ...card, targetId: "zone-example_com", level: "use" });
    await wireRepo(object, "w-machine", { ...card, targetId: "m-a" });
    expect(await deploy(object, run(2), app)).toMatchObject({ ok: true, data: { created: true } });
    expect(await pending(object)).toHaveLength(1);
  });

  it("goes to the approver that a Wire names, under the rules of today", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "bob" });
    await inDb(object, (sql) => putWire(sql, wire("w-bob", { who: "bob", targetId: "deployments" })));
    const first = await asked(object);
    const request = (await view(object, first, bob))!;
    expect(request).toMatchObject({ approver: "bob", oneUse: false });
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
    // Now bob can say yes to all of it, so bob gets it.
    await inDb(object, (sql) => putWire(sql, wire("w-bob-room", { who: "bob", targetId: "deployments" })));
    const askId = await asked(object, run(1), { hostnames });
    expect(await view(object, askId, ana)).toBeNull();
    expect(await respond(object, askId, {}, bob)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), { hostnames })).toMatchObject({
      ok: true,
      data: { created: true },
    });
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
    expect(await view(object, askId, robot)).toBeNull();
    expect(await respond(object, askId, {}, robot)).toMatchObject(refused("Only a person"));
    expect(await op(object, robot, "ask.answer", { askId, answer: "deny" })).toMatchObject(
      refused("This request doesn't need your answer."),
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
    expect(answer).toMatchObject(refused("no machine of Deploy machines for runsOn any machine"));
    expect(await count(object)).toBe(0);
    // A LAN app also needs a machine that finished its join.
    await addMachine(object, "m-a", false);
    expect(await deploy(object, run(1), { ...compose, ingress: "lan" })).toMatchObject(
      refused("finished its join"),
    );
    expect(await count(object)).toBe(0);
  });

  it("asks the owner, who picks the machine", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    await addMachine(object, "m-b");
    const askId = await asked(object, run(1), compose);
    expect(await respond(object, askId, { choice: "m-b" })).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), compose)).toMatchObject({ ok: true, data: { placeId: "m-b" } });
    expect(await wiresOfRepo(object)).toEqual([`card:${CARD} control all`]);
  });

  it("offers no Windows machine for a Site, and says what it needs", async () => {
    const object = await seed();
    await addMachine(object, "m-win");
    await runInDurableObject(stub(object), (kernel) => void kernel.os.set("m-win", "win32 x64"));
    const site = { driver: "site", runsOn: "Deploy machines" };
    expect(await deploy(object, run(1), site)).toMatchObject(refused("A Site needs a Mac or Linux machine."));
    expect(await count(object)).toBe(0);
    await addMachine(object, "m-b");
    const askId = await asked(object, run(1), site);
    expect((await view(object, askId))!.choices!.map(({ id }) => id)).toEqual(["m-b"]);
    expect(await respond(object, askId, { choice: "m-win" })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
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

  it("offers, takes and uses only a machine that finished its join for a LAN app", async () => {
    const object = await seed();
    await addMachine(object, "m-a", false);
    await addMachine(object, "m-b");
    const lan = { ...compose, ingress: "lan" };
    const askId = await asked(object, run(1), lan);
    expect((await view(object, askId))!.choices!.map(({ id }) => id)).toEqual(["m-b"]);
    expect(await respond(object, askId, { choice: "m-a" })).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("m-a is not one of") },
    });
    // One machine fits, so the answer needs no choice.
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
    expect((await view(object, askId))!.choices).toEqual([]);
    expect(await respond(object, askId)).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("finished its join") },
    });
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

describe("a no of the owner", () => {
  it("holds for each push, until somebody starts a run by hand or the recipe asks for something else", async () => {
    const object = await seed();
    const first = await asked(object, run(1), release("a"));
    await deny(object, first);
    const no = refused("the owner said no to this");
    expect(await deploy(object, run(1), release("a"))).toMatchObject(no);
    const push = await deploy(object, run(2), release("b"));
    expect(push).toMatchObject(no);
    expect(push.error!.message).toContain("Start the run again by hand, or change what the recipe asks for");
    expect(await count(object)).toBe(1);
    // Another recipe is another question.
    const other = await asked(object, run(3), { ...release("c"), hostnames: ["shop.example.com"] });
    await deny(object, other);
    expect(await deploy(object, run(4), release("d"))).toMatchObject(no);
    // By hand: the run again, or the workflow.
    const again = await asked(object, run(4, 2), release("d"));
    await deny(object, again);
    expect(await deploy(object, run(4, 2), release("d"))).toMatchObject(no);
    expect(await deploy(object, run(5), release("e"))).toMatchObject(no);
    const byHand = await asked(object, run(6, 1, "workflow_dispatch"), release("e"));
    // A push while that request is open takes its place.
    const latest = await asked(object, run(7), release("f"));
    expect(await pending(object)).toEqual([latest]);
    expect(await view(object, byHand)).toMatchObject({ replaced: true, newer: latest });
  });

  it("holds after an update that finds only its request, and does not come back once it ended", async () => {
    const object = await seed();
    await deny(object, await asked(object, run(1), release("a")));
    const noes = (change: string) =>
      runInDurableObject(stub(object), (_, { storage }) => {
        const all = () =>
          storage.sql
            .exec("SELECT app, asked, request, by_member, run, attempt, text FROM app_noes")
            .toArray();
        const before = all();
        storage.sql.exec(change);
        storage.sql.exec("UPDATE meta SET value='older' WHERE key='v3_additions'");
        migrateV3(storage);
        return { before, after: all() };
      });
    const { before, after } = await noes("DROP TABLE app_noes");
    expect(before).toHaveLength(1);
    expect(after).toEqual(before);
    expect(await deploy(object, run(2), release("b"))).toMatchObject(refused("the owner said no to this"));
    expect((await noes("DELETE FROM app_noes")).after).toEqual([]);
  });

  it("holds when kitshn starts the run again for another app", async () => {
    const object = await seed();
    const shop = await asked(object, run(1));
    await deny(object, await asked(object, run(1), { key: "admin" }));
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    expect(await reruns(object)).toEqual(["777 1"]);
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true, data: { created: true } });
    expect(await deploy(object, run(1, 2), { key: "admin" })).toMatchObject(refused("the owner said no"));
    // The third attempt is by hand.
    await asked(object, run(1, 3), { key: "admin" });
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
        refused("the owner said no"),
      );
    }
    // Attempts 2 and 3 are the ones of kitshn. Attempt 4 is not.
    await asked(object, run(1, 4), { key: "front" });
  });

  it("ends for a start by hand before the next one of kitshn", async () => {
    const object = await seed();
    const shop = await asked(object);
    await deny(object, await asked(object, run(1), { key: "admin" }));
    // Attempt 2 is by hand and never comes to admin. Attempt 3 is the one of kitshn.
    await onGitHub(object, (github) => github.attempts.set("1", 2));
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    await settled(object);
    await asked(object, run(1, 3), { key: "admin" });
  });

  it("counts no attempt that GitHub refused to start", async () => {
    const object = await seed();
    const shop = await asked(object);
    await deny(object, await asked(object, run(1), { key: "admin" }));
    await onGitHub(object, (github) => github.failures.push("running"));
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    await settled(object);
    await asked(object, run(1, 2), { key: "admin" });
  });

  it("does not outlive a later yes", async () => {
    const object = await seed();
    await deny(object, await asked(object, run(1)));
    expect(await respond(object, await asked(object, run(1, 2)))).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 3))).toMatchObject({ ok: true });
    expect(await op(object, ana, "card.delete", { cardId: CARD })).toMatchObject({ ok: true });
    await asked(object, run(2));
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
    // Each older page names the newest request.
    for (const old of [first, second])
      expect(await view(object, old)).toMatchObject({ state: "expired", replaced: true, newer: third });
    expect(await view(object, third)).toMatchObject({ state: "pending", replaced: false, newer: null });
    expect(await op(object, ana, "ask.read", { askId: first })).toMatchObject({
      data: { next: "A newer request for the same app took the place of this one." },
    });
    expect(await respond(object, first)).toMatchObject({ ok: false, error: { code: "invalid" } });
    expect(await respond(object, third)).toMatchObject({ ok: true });
    expect(await reruns(object)).toEqual(["777 3"]);
  });

  it("shows one notification for each app on a phone, and it says what somebody wants", async () => {
    const object = await seed();
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => {
      putMeta(sql, VAPID_META_KEY, jwk);
      const keys = { p256dh: "p-key", auth: "a-key" };
      const endpoint = "https://push.example.com/phone";
      writeDevices(sql, "ana", [{ id: "phone", endpoint, keys, label: null, createdAt: 1 }]);
    });
    const ids = [
      await asked(object, run(1), release("a")),
      await asked(object, run(2), release("b")),
      await asked(object, run(2), { key: "admin" }),
    ];
    const pushes = () => runInDurableObject(stub(object), (instance) => [...instance.pushes]);
    await expect.poll(async () => (await pushes()).length).toBe(3);
    const push = (id: string | undefined, key: string) => ({
      id: `ask:${id}`,
      tag: `ask:777:${key}`,
      title: "acme/shop wants to deploy an app to Room Deployments",
    });
    expect((await pushes()).map((each) => each.message)).toMatchObject([
      push(ids[0], "app"),
      push(ids[1], "app"),
      push(ids[2], "admin"),
    ]);
  });

  it("keeps one request when nothing changed, for the newest run", async () => {
    const object = await seed();
    const first = await asked(object, run(1), release("a"));
    expect(await asked(object, run(2), release("a"))).toBe(first);
    expect(await respond(object, first)).toMatchObject({ ok: true });
    expect(await reruns(object)).toEqual(["777 2"]);
  });

  it("lets no late old run take the place of a newer one", async () => {
    const object = await seed();
    const newer = await asked(object, run(20), release("b"));
    expect(await deploy(object, run(9), release("a"))).toMatchObject(
      refused("a newer run of this repository"),
    );
    expect(await pending(object)).toEqual([newer]);
    // Somebody starts the old run again on purpose.
    expect(await pending(object)).not.toContain(await asked(object, run(9, 2), release("a")));
  });

  it("counts an unused yes like an open request", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("20"));
    const newer = await asked(object, run(20), release("b"));
    expect(await respond(object, newer)).toMatchObject({ ok: true });
    expect(await deploy(object, run(9), release("a"))).toMatchObject(
      refused("a newer run of this repository already has the approval"),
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

  it("ends every other request and unused yes when the app comes", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1").add("2"));
    const first = await asked(object, run(1), release("a"));
    expect(await respond(object, first)).toMatchObject({ ok: true });
    const admin = await asked(object, run(2), { key: "admin" });
    const second = await asked(object, run(2), release("b"));
    expect(await deploy(object, run(1, 2), release("a"))).toMatchObject({
      ok: true,
      data: { created: true },
    });
    // The request for the other app stays.
    expect(await pending(object)).toEqual([admin]);
    expect(await view(object, second)).toMatchObject({
      state: "expired",
      exists: true,
      replaced: false,
      run: { state: "byHand", url: "https://github.com/acme/shop/actions/runs/2" },
    });
    const late = {
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("This app exists already") },
    };
    expect(await respond(object, second)).toMatchObject(late);
    expect(await op(object, ana, "ask.answer", { askId: second, answer: "deny" })).toMatchObject(late);
    // Who may not answer it learns nothing about the app.
    expect((await respond(object, second, {}, bob)).error!.message).not.toContain("exists");
    expect(await op(object, ana, "ask.read", { askId: second })).toMatchObject({
      data: { next: expect.stringContaining("The app exists now") },
    });
    // The newer build deploys with no question.
    expect(await deploy(object, run(2, 2), release("b"))).toMatchObject({
      ok: true,
      data: { created: false },
    });
  });

  it("drops an older yes when the owner says yes to a newer push", async () => {
    const object = await seed();
    expect(await respond(object, await asked(object, run(1), release("a")))).toMatchObject({ ok: true });
    await settled(object);
    expect(await respond(object, await asked(object, run(2), release("b")))).toMatchObject({ ok: true });
    // The attempt that the first yes started comes late.
    expect(await deploy(object, run(1, 2), release("a"))).toMatchObject(
      refused("a newer run of this repository already has the approval"),
    );
    expect(await deploy(object, run(2, 2), release("b"))).toMatchObject({
      ok: true,
      data: { created: true },
    });
  });

  it("takes no answer for an app that came in another way", async () => {
    const object = await seed();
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
    expect(await respond(object, askId)).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("This app exists already") },
    });
  });

  it("holds more than ten pushes, also for an approver that a Wire names", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
    for (const [index, letter] of "0123456789abcdef".split("").entries())
      await asked(object, run(index + 1), release(letter));
    expect(await pending(object)).toHaveLength(1);
  });

  it("does not end the only request when the new one cannot be made", async () => {
    const object = await seed();
    for (let index = 0; index < 10; index++) await asked(object, run(1), { key: `app-${index}` });
    expect(await deploy(object, run(1), { key: "app-x" })).toMatchObject(refused("10 pending Asks"));
    expect(await pending(object)).toHaveLength(10);
    // A place is free for a newer request of the same app.
    await asked(object, run(2), { key: "app-1", ...release("a") });
    expect(await pending(object)).toHaveLength(10);
  });

  it("links a newer request only for who may read it", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "bob" });
    const first = await asked(object, run(1), release("a"));
    await inDb(object, (sql) => deleteWire(sql, "w-shop"));
    const second = await asked(object, run(2), release("b"));
    expect(await view(object, first, bob)).toMatchObject({ replaced: true, newer: null });
    expect(await view(object, first, run(2))).toMatchObject({ replaced: true, newer: second });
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
    expect(closed).toContain("Start the run again by hand");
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
    await deny(object, await asked(object, run(1)));
    // Somebody starts the run by hand, and the owner says yes this time. Nobody used that yet.
    expect(await respond(object, await asked(object, run(1, 2)))).toMatchObject({ ok: true });
    await pauseAndResume(object);
    // The next push asks.
    await asked(object, run(2));
  });
  it("the same without a Pause: the later yes counts", async () => {
    const object = await seed();
    await onGitHub(object, (github) => github.running.add("1"));
    await deny(object, await asked(object, run(1)));
    expect(await respond(object, await asked(object, run(1, 2)))).toMatchObject({ ok: true });
    expect(await deploy(object, run(2))).toMatchObject({ ok: true });
  });
  for (const duration of ["once", "24h"])
    it(`a first deploy approved ${duration} and not used opens nothing to everyone after a Pause`, async () => {
      const object = await seed();
      await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
      await onGitHub(object, (github) => github.running.add("1"));
      const suggest = {
        ...release("a"),
        suggest: { wires: [{ who: { kind: "everyone" }, level: "view" }] },
      };
      const first = await deploy(object, run(1), suggest);
      expect(first, JSON.stringify(first)).toMatchObject({ askId: expect.any(String) });
      const answer = await respond(object, first.askId!, { duration });
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      await pauseAndResume(object);
      const after = await deploy(object, run(1, 2), suggest);
      // The share that a longer approval gave may still deploy, but nobody approved that the app opens to everyone.
      const opened = await inDb(object, (sql) =>
        sql.exec("SELECT 1 FROM wires WHERE who='everyone'").toArray(),
      );
      expect(opened).toEqual([]);
      if (duration === "once") expect(after).toMatchObject({ ok: false, askId: expect.any(String) });
    });
  for (const pause of [false, true])
    it(`the page of the next request says what the approver took away, ${pause ? "also after" : "without"} a Pause`, async () => {
      const object = await seed();
      await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
      await onGitHub(object, (github) => github.running.add("1"));
      const suggest = { suggest: { wires: [{ who: { kind: "everyone" }, level: "view" }] } };
      const first = await asked(object, run(1), { ...release("a"), ...suggest });
      expect(await respond(object, first, { wires: [] })).toMatchObject({ ok: true });
      if (pause) await pauseAndResume(object);
      const next = await asked(object, run(2), { ...release("b"), ...suggest });
      expect((await view(object, next))!.effects.join()).toContain("An earlier approval");
    });
});

describe("a share for a time, and a Pause", () => {
  it("the share of an approval for a time goes on, and its approver can still take it back", async () => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
    await onGitHub(object, (github) => github.running.add("1"));
    const suggest = { suggest: { wires: [{ who: { kind: "everyone" }, level: "view" }] } };
    const first = await asked(object, run(1), { ...release("a"), ...suggest });
    expect(await respond(object, first, { duration: "24h" })).toMatchObject({ ok: true });
    const given = () =>
      inDb(object, (sql) =>
        sql.exec<{ id: string }>("SELECT id FROM wires WHERE ends_at IS NOT NULL").toArray(),
      );
    expect(await given()).toHaveLength(1);
    const before = await wiresOfRepo(object);
    await pauseAndResume(object);
    expect(await wiresOfRepo(object)).toEqual(before);
    const after = await deploy(object, run(1, 2), { ...release("a"), ...suggest });
    expect(after).toMatchObject({ ok: true });
    expect(await op(object, ana, "ask.answer", { askId: first, answer: "revoke" })).toMatchObject({
      ok: true,
    });
    // The share of the approval goes. The one from before it stays, and so does the one of the new app.
    expect(await given()).toEqual([]);
  });
  // A first deploy finds its approval, and uses it in a later transaction.
  it.each([false, true])("uses its approval only if no Pause came in between: %s", async (pause) => {
    const object = await seed();
    await wireRepo(object, "w-shop", { targetId: "deployments", asks: "ana" });
    await onGitHub(object, (github) => github.running.add("1"));
    const askId = (await asked(object, run(1))) as AskId;
    expect(await respond(object, askId, { duration: "24h" })).toMatchObject({ ok: true });
    if (pause) await pauseAndResume(object);
    const spend = () => inDb(object, (sql) => spendApproval(sql, askId, Date.now()));
    if (pause) await expect(spend()).rejects.toThrow("Run it again");
    else await spend();
  });
});
