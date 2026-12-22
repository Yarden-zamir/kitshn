// A new app of a trusted repository asks once (`deploys/new-app`, #769): who gets the question, what a yes and a no do,
// and what the repository learns. `v3-new-app-callers.test.ts` checks who may ask, with signed tokens.
import { runInDurableObject } from "cloudflare:test";
import { DEPLOY_SET_ID, PRIVATE_ROOM_ID, type CardId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  putCard,
  putMember,
  putMeta,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card, legacyCard } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const ana = { verifier: "person", externalId: "ana@example.com" };
const bob = { verifier: "person", externalId: "bob@example.com" };
const robot = { verifier: "token", externalId: "robot" };
const SHOP = "repo:acme/shop";
const CARD = "app-shop-777-prod" as CardId;
/** A run of acme/shop. A push is attempt 1. */
const run = (id: number, attempt = 1, event = "push") => ({
  verifier: "repo",
  externalId: "acme/shop",
  oidcRepoId: "777",
  oidcRunId: String(id),
  oidcRunAttempt: String(attempt),
  oidcEvent: event,
  oidcRef: "refs/heads/main",
  oidcActor: "ana",
  oidcOwner: "acme",
});
const release = (letter: string) => ({ releaseDigest: letter.repeat(64) });

interface Answer {
  ok: boolean;
  askId?: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}
const send = (object: string, who: object, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
const op = async (object: string, who: object, name: string, body: unknown) =>
  (await (
    await send(object, who, `/op/${name}`, { method: "POST", body: JSON.stringify(body) })
  ).json()) as Answer;
const deploy = (object: string, who: object = run(1), extra = {}) =>
  op(object, who, "deploy.ensure_card", { key: "app", driver: "cf-worker", hostnames: [], ...extra });
/** The request that a deploy makes. */
async function asked(object: string, who: object = run(1), extra = {}) {
  const answer = await deploy(object, who, extra);
  expect(answer).toEqual({ ok: false, askId: expect.any(String) });
  return answer.askId!;
}
const respond = (object: string, askId: string, extra = {}, who: object = ana) =>
  op(object, who, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...extra,
  });
const deny = async (object: string, askId: string) =>
  expect(await op(object, ana, "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
interface View {
  state: string;
  text: string;
  effects: string[];
  approver: string;
  oneUse: boolean;
  replaced: boolean;
  newer: string | null;
}
const view = async (object: string, askId: string, who: object = ana) => {
  const response = await send(object, who, `/api/asks/${askId}`);
  return response.ok ? ((await response.json()) as View) : null;
};
const refused = (part: string) => ({
  ok: false,
  error: { code: "refused", message: expect.stringContaining(part) },
});
const count = (object: string) =>
  inDb(object, (sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM asks").one().n);
const pending = (object: string) =>
  inDb(object, (sql) =>
    sql
      .exec<{ id: string }>("SELECT id FROM asks WHERE state = 'pending'")
      .toArray()
      .map((row) => row.id),
  );
/** Every Wire of the repository, as `target level ops`. */
const wiresOfRepo = (object: string) =>
  inDb(object, (sql) =>
    [...loadGraph(sql).wires.values()]
      .filter((each) => each.who === SHOP)
      .map((each) => `${each.targetKind}:${each.targetId} ${each.level} ${each.ops?.join() ?? "all"}`)
      .sort(),
  );

/** ana controls the map. kitshn has never seen acme/shop. */
async function seed() {
  const object = crypto.randomUUID();
  await runInDurableObject(stub(object), (instance, state) => {
    const sql = state.storage.sql;
    putRoom(sql, { id: "deployments", parentRoomId: null, name: "Deployments" });
    putRoom(sql, { id: "team", parentRoomId: null, name: "Secret Team" });
    for (const [id, who] of [
      ["ana", ana],
      ["bob", bob],
      ["robot", robot],
    ] as const)
      putMember(sql, { id, kind: "leaf", ...who, body: { name: `The ${id}` } });
    putWire(sql, wire("w-owner", {}));
    instance.zoneNames = ["example.com"];
    syncZoneCards(sql, ["example.com"]);
  });
  return object;
}
/** The repository gets this Wire, as if it had called before. */
const wireRepo = (object: string, id: string, fields: object) =>
  inDb(object, (sql) => {
    putMember(sql, {
      id: SHOP,
      kind: "leaf",
      verifier: "repo",
      externalId: "acme/shop",
      body: { name: "acme/shop", repoId: "777" },
    });
    putWire(sql, wire(id, { who: SHOP, ...fields }));
  });
const addMachine = (object: string, id: string, joined = true) =>
  inDb(object, (sql) => {
    putCard(
      sql,
      legacyCard({
        id,
        kind: "place",
        placeId: null,
        roomId: "team",
        body: { name: id, machine: joined ? { clientId: `${id}.access` } : {} },
      }),
    );
    putMember(sql, { id: `leaf-${id}`, kind: "leaf", verifier: "place", externalId: id, body: {} });
    addMemberEdge(sql, DEPLOY_SET_ID, `leaf-${id}`);
  });

describe("who gets the question", () => {
  it("asks the owner once for a repository that kitshn has never seen, and the app is then live", async () => {
    const object = await seed();
    const hostnames = ["shop.example.com"];
    const askId = await asked(object, run(1), { hostnames });
    const request = (await view(object, askId))!;
    expect(request).toMatchObject({ approver: "ana", oneUse: true });
    // Nothing in it reads as access to the Room or the domain.
    expect(request.effects).toEqual([
      'Create Worker app "app" at shop.example.com.',
      "acme/shop has no app here yet. Check that the name is yours. Its GitHub number is 777.",
      "Give the deployer permanent control of the new card.",
    ]);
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
      refused("not-approver"),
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

  it("asks the owner for the machine when the repository already holds the Room", async () => {
    const object = await seed();
    await addMachine(object, "m-a");
    await wireRepo(object, "w-shop", { targetId: "deployments" });
    const askId = await asked(object, run(1), compose);
    expect(await respond(object, askId)).toMatchObject({ ok: true });
    expect(await deploy(object, run(1, 2), compose)).toMatchObject({ ok: true, data: { placeId: "m-a" } });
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
    const no = refused("the owner said no to this app");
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

  it("holds when kitshn starts the run again for another app", async () => {
    const object = await seed();
    const shop = await asked(object, run(1));
    await deny(object, await asked(object, run(1), { key: "admin" }));
    expect(await respond(object, shop)).toMatchObject({ ok: true });
    expect(await runInDurableObject(stub(object), (instance) => instance.reruns)).toEqual(["777 1"]);
    expect(await deploy(object, run(1, 2))).toMatchObject({ ok: true, data: { created: true } });
    expect(await deploy(object, run(1, 2), { key: "admin" })).toMatchObject(refused("the owner said no"));
    // The third attempt is by hand.
    await asked(object, run(1, 3), { key: "admin" });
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
    expect(await runInDurableObject(stub(object), (instance) => instance.reruns)).toEqual(["777 3"]);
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
    expect(await runInDurableObject(stub(object), (instance) => instance.reruns)).toEqual(["777 2"]);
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
