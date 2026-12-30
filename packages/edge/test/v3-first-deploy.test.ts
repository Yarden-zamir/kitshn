// The answer to a first deploy (#721): what the approver changed holds, also when that approval no longer counts.
import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { DEPLOY_SET_ID, NO_ASK_HEADER, type CardId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  putCard,
  putMember,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const ana = { verifier: "person", externalId: "ana@example.com" };
const shop = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
const SHOP = "repo:acme/shop";
const CARD = "app-shop-777-prod" as CardId;
const input = {
  key: "app",
  driver: "site",
  hostnames: [],
  suggest: { room: "Deployments", wires: [{ who: { kind: "everyone" }, level: "view" }] },
};

interface Answer {
  ok: boolean;
  askId?: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}
async function op(object: string, who: object, name: string, body: unknown, headers = {}) {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        ...headers,
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
  return (await response.json()) as Answer;
}
const deploy = (object: string, extra = {}, headers = {}) =>
  op(object, shop, "deploy.ensure_card", { ...input, ...extra }, headers);
/** The Ask that a deploy waits for. */
async function asked(object: string, extra = {}) {
  const answer = await deploy(object, extra);
  expect(answer).toEqual({ ok: false, askId: expect.any(String) });
  expect(await appOf(object)).toBeNull();
  return answer.askId!;
}
/** For good while the request allows that, which gives the repo lasting access. A request that comes again is once. */
const respond = async (object: string, askId: string, extra = {}) =>
  op(object, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: (await askView(object, askId)).oneUse ? "once" : "forever",
    targetScope: "room",
    opScope: "level",
    ...extra,
  });
async function approve(object: string, askId: string, extra = {}) {
  expect(await respond(object, askId, extra)).toMatchObject({ ok: true });
}
async function askView(object: string, askId: string, who: object = ana) {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/api/asks/${askId}`, {
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
  return (await response.json()) as { effects: string[]; oneUse: boolean };
}
/** Where the app runs and who has a Wire on it, or null while it does not exist. */
const appOf = (object: string) =>
  inDb(object, (sql) => {
    const app = getCard(sql, CARD);
    if (app === null) return null;
    const wires = loadGraph(sql).wiresOn.get(`card:${CARD}`) ?? [];
    return { roomId: app.roomId, placeId: app.placeId, who: wires.map((each) => each.who).sort() };
  });
/** The approval was made more than a day ago. The access that it gave still runs. */
const aDayLater = (object: string) =>
  inDb(
    object,
    (sql) => void sql.exec("UPDATE asks SET expires_at = ? WHERE state = 'approved'", Date.now() - 1),
  );
const shareRoom = (object: string, who: string) =>
  inDb(object, (sql) => putWire(sql, wire(`w-${who}`, { targetId: "deployments", who, level: "view" })));
const allowRepo = (object: string, targetId = "deployments") =>
  inDb(object, (sql) => putWire(sql, wire(`w-shop-runs-${targetId}`, { targetId, who: SHOP })));

/** ana owns kitshn. The repo may ask her, through the set Approvers, to deploy into Deployments. */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "deployments", parentRoomId: null, name: "Deployments" });
    putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
    for (const [id, verifier, externalId] of [
      ["ana", ana.verifier, ana.externalId],
      ["bob", "person", "bob@example.com"],
      ["eve", "person", "eve@example.com"],
      [SHOP, shop.verifier, shop.externalId],
    ] as const)
      putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
    putMember(sql, { id: "approvers", kind: "set", body: { name: "Approvers" } });
    addMemberEdge(sql, "approvers", "ana");
    putWire(sql, wire("w-owner", {}));
    putWire(sql, wire("w-shop", { targetId: "deployments", who: SHOP, asks: "approvers" }));
  });
  return object;
}
const CLOSED = { roomId: "deployments", placeId: "place-edge", who: [SHOP] };
const OPEN = { ...CLOSED, who: ["everyone", SHOP] };

describe("a first deploy keeps what the approver changed (#721)", () => {
  it("asks again when the deploy starts more than a day after the approval", async () => {
    const object = await seed();
    const first = await asked(object);
    await approve(object, first, { wires: [] });
    await aDayLater(object);
    const second = await asked(object);
    expect(second).not.toBe(first);
    await approve(object, second, { duration: "once", wires: [] });
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(CLOSED);
  });

  it("asks again when the shares of the Room change, also between the second request and its answer", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    await shareRoom(object, "bob");
    const second = await asked(object);
    // The same request waits. It never piles up.
    expect(await asked(object)).toBe(second);
    await shareRoom(object, "eve");
    expect(await respond(object, second, { wires: [] })).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("decides on changed") },
    });
    const third = await asked(object);
    expect(third).not.toBe(second);
    await approve(object, third, { wires: [] });
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(CLOSED);
  });

  it("ends the older request also where the limit of an hour refuses the newer one", async () => {
    const object = await seed();
    const first = await asked(object);
    await inDb(
      object,
      (sql) =>
        void sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60)
           INSERT INTO asks(id,caller,shape,target,spec,args_hash,approver,state,created_at,expires_at)
           SELECT 'taken-'||i,caller,shape,target,'{}','taken-'||i,approver,'denied',created_at,expires_at FROM asks,n WHERE id=?`,
          first,
        ),
    );
    // The same request again is no new one.
    expect(await asked(object)).toBe(first);
    expect(await deploy(object, { hostnames: ["new.example.com"] })).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("60 new requests in the last hour") },
    });
    expect(await respond(object, first)).toMatchObject({ ok: false });
    expect(await appOf(object)).toBeNull();
  });

  it("deploys at once with lasting access and no earlier answer, and redeploys the app at once", async () => {
    const object = await seed();
    await allowRepo(object);
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(OPEN);
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: false } });
  });

  it("deploys at once after a day when the approver changed nothing", async () => {
    const object = await seed();
    await approve(object, await asked(object));
    await aDayLater(object);
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(OPEN);
  });

  it("asks again for a new release, which the earlier answer does not cover", async () => {
    const object = await seed();
    await approve(object, await asked(object, { releaseDigest: "a".repeat(64) }), { wires: [] });
    await asked(object, { releaseDigest: "b".repeat(64) });
  });

  it("never deploys around the answer when the call may not ask", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    const quiet = { [NO_ASK_HEADER]: "1" };
    expect(await deploy(object, {}, quiet)).toMatchObject({ ok: false, error: { code: "approval" } });
    await aDayLater(object);
    expect(await deploy(object, {}, quiet)).toMatchObject({ ok: false, error: { code: "approval" } });
    expect(await appOf(object)).toBeNull();
    expect(await inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM asks").one()["n"])).toBe(1);
  });

  it("keeps the Room of a one-time answer when the repo gets access of its own", async () => {
    const object = await seed();
    const once = { duration: "once", room: { roomId: "team" } };
    await approve(object, await asked(object), once);
    await allowRepo(object);
    const second = await asked(object);
    expect((await askView(object, second)).effects).toContain(
      "An earlier approval chose the Room. It no longer counts, so choose again.",
    );
    await approve(object, second, once);
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true, roomId: "team" } });
  });

  it("asks again after a denial, and for an app that was deleted", async () => {
    const object = await seed();
    // A deleted Site keeps its id for a while. A Worker does not.
    const app = { driver: "cf-worker" };
    await approve(object, await asked(object, app), { wires: [] });
    await aDayLater(object);
    const second = await asked(object, app);
    expect(await op(object, ana, "ask.answer", { askId: second, answer: "deny" })).toMatchObject({
      ok: true,
    });
    const third = await asked(object, app);
    expect(third).not.toBe(second);
    await approve(object, third, { wires: [] });
    expect(await deploy(object, app)).toMatchObject({ ok: true, data: { created: true } });
    const gone = await op(object, ana, "card.delete", { cardId: CARD });
    expect(gone).toMatchObject({ ok: true });
    // A machine can still hold the data of the old app, so the new one gets another ID, and the same one each time.
    const fourth = await asked(object, app);
    expect(await asked(object, app)).toBe(fourth);
    await approve(object, fourth, { wires: [] });
    const again = await deploy(object, app);
    expect(again).toMatchObject({ ok: true, data: { created: true } });
    expect(again.data!["cardId"]).not.toBe(CARD);
    expect((await deploy(object, app)).data).toMatchObject({ created: false, cardId: again.data!["cardId"] });
  });

  it("tells the approver what the earlier approval left out, and the repo learns nothing", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    await aDayLater(object);
    const second = await asked(object);
    const text = "An earlier approval left out everyone (view). It no longer counts, so choose again.";
    expect((await askView(object, second)).effects).toContain(text);
    expect((await askView(object, second, shop)).effects).toEqual([]);
  });

  /** Who gets the request that a deploy makes now. */
  async function approverOf(object: string) {
    const askId = await asked(object);
    return inDb(object, (sql) => sql.exec("SELECT approver FROM asks WHERE id = ?", askId).one()["approver"]);
  }
  const NOBODY = {
    ok: false,
    error: { code: "refused", message: expect.stringContaining("nobody can answer a new one") },
  };

  it("goes to the approver that the repo has now, else to the earlier one, and says when nobody is left", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    await aDayLater(object);
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-runs", { targetId: "deployments", who: "bob" }));
      putWire(sql, wire("w-shop", { targetId: "deployments", who: SHOP, asks: "bob" }));
    });
    expect(await approverOf(object)).toBe("bob");
    await inDb(object, (sql) => deleteWire(sql, "w-shop"));
    expect(await approverOf(object)).toBe("approvers");
    await inDb(object, (sql) => {
      sql.exec("DELETE FROM member_edges WHERE set_id = 'approvers'");
    });
    expect(await deploy(object)).toMatchObject(NOBODY);
    expect(await appOf(object)).toBeNull();
  });

  it("goes only to somebody who can approve it now", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    await aDayLater(object);
    expect(await approverOf(object)).toBe("approvers");
    // bob is the owner now. ana still approves for the repo, but holds nothing that she could approve.
    await inDb(object, (sql) => putWire(sql, wire("w-owner", { who: "bob" })));
    expect(await deploy(object)).toMatchObject(NOBODY);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-bob", { targetId: "deployments", who: SHOP, asks: "bob" })),
    );
    expect(await approverOf(object)).toBe("bob");
    await inDb(object, (sql) => {
      deleteWire(sql, "w-shop");
      deleteWire(sql, "w-shop-bob");
    });
    expect(await deploy(object)).toMatchObject(NOBODY);
    // A passkey may still be missing. The approver confirms with it on the page.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-ana-passkey", { targetId: "deployments", who: "ana", needsPasskey: true })),
    );
    expect(await approverOf(object)).toBe("approvers");
  });

  it("gives the repo no second access when it asks again", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    await aDayLater(object);
    const second = await asked(object);
    const onRoom = () =>
      inDb(object, (sql) =>
        loadGraph(sql)
          .wiresOn.get("room:deployments")!
          .map((each) => each.id),
      );
    const before = await onRoom();
    expect((await askView(object, second)).oneUse).toBe(true);
    expect(await respond(object, second, { duration: "forever", wires: [] })).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("one-time approval") },
    });
    await approve(object, second, { duration: "once", wires: [] });
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await onRoom()).toEqual(before);
  });

  describe("the newest approval of a suggestion decides", () => {
    const release = (letter: string) => ({ releaseDigest: letter.repeat(64) });

    it("deploys at once when the approver took the share back in", async () => {
      const object = await seed();
      await approve(object, await asked(object, release("a")), { wires: [] });
      await approve(object, await asked(object, release("b")));
      await aDayLater(object);
      expect(await deploy(object, release("b"))).toMatchObject({ ok: true, data: { created: true } });
      expect(await appOf(object)).toEqual(OPEN);
    });

    it("takes the same shares in another order for the same suggestion", async () => {
      const object = await seed();
      const shares = ["bob", "eve"].map((name) => ({ who: { kind: "member", name }, level: "view" }));
      const inOrder = (wires: object[]) => ({ suggest: { room: "Deployments", wires } });
      await approve(object, await asked(object, inOrder(shares)), { wires: [] });
      await approve(object, await asked(object, inOrder(shares.toReversed())));
      await aDayLater(object);
      expect(await deploy(object, inOrder(shares))).toMatchObject({ ok: true, data: { created: true } });
      expect(await appOf(object)).toEqual({ ...CLOSED, who: ["bob", "eve", SHOP] });
    });

    it("asks again when the approver only approved another suggestion since", async () => {
      const object = await seed();
      await approve(object, await asked(object), { wires: [] });
      await approve(object, await asked(object, { suggest: { room: "Deployments" } }));
      await aDayLater(object);
      await asked(object);
    });

    it("goes by the time of the answer, not of the request", async () => {
      const object = await seed();
      // Only a recipe that names its card keeps two requests open.
      const older = await asked(object, { ...release("a"), cardId: CARD });
      const newer = await asked(object, { ...release("b"), cardId: CARD });
      await approve(object, newer, { duration: "once" });
      await scheduler.wait(5);
      await approve(object, older, { duration: "once", wires: [] });
      await allowRepo(object);
      await asked(object, release("c"));
    });

    it("does not count an approval that was withdrawn", async () => {
      const object = await seed();
      await approve(object, await asked(object, release("a")), { duration: "once", wires: [] });
      await scheduler.wait(5);
      const second = await asked(object, release("b"));
      await approve(object, second);
      expect(await op(object, ana, "ask.answer", { askId: second, answer: "revoke" })).toMatchObject({
        ok: true,
      });
      await allowRepo(object);
      await asked(object, release("b"));
    });
  });

  it("takes no answer after the repo lost its access, and asks anew once it may ask", async () => {
    const object = await seed();
    await approve(object, await asked(object), { duration: "once", wires: [] });
    await allowRepo(object);
    const second = await asked(object);
    await inDb(object, (sql) => {
      deleteWire(sql, "w-shop-runs-deployments");
      deleteWire(sql, "w-shop");
    });
    expect(await respond(object, second, { duration: "once", wires: [] })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    // No Wire names an approver now, so the owner gets it, and still reads what the earlier approval changed.
    const toOwner = await asked(object);
    expect((await askView(object, toOwner)).effects.slice(1, 3)).toEqual([
      expect.stringContaining("has no app here yet"),
      expect.stringContaining("An earlier approval left out everyone"),
    ]);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop", { targetId: "deployments", who: SHOP, asks: "approvers" })),
    );
    expect(await respond(object, toOwner, { wires: [] })).toMatchObject({ ok: false });
    const third = await asked(object);
    await approve(object, third, { duration: "once", wires: [] });
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(CLOSED);
  });

  it("asks again with the domain in the same request", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance, state) => {
      instance.zoneNames = ["example.com"];
      syncZoneCards(state.storage.sql, ["example.com"]);
    });
    const hostnames = ["shop.example.com"];
    await approve(object, await asked(object, { hostnames }), { wires: [] });
    await aDayLater(object);
    const second = await asked(object, { hostnames });
    // The approval page folds all but the first lines.
    expect((await askView(object, second)).effects[0]).toContain("An earlier approval left out everyone");
    await approve(object, second, { duration: "once", wires: [] });
    expect(await deploy(object, { hostnames })).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(CLOSED);
  });

  describe("on a machine", () => {
    const compose = { driver: "compose" };
    /** Alpha comes first, so the repo would take it. */
    async function seedMachines(direct: readonly string[]) {
      const object = await seed();
      await inDb(object, (sql) => {
        for (const [order, id] of ["m-a", "m-b"].entries()) {
          putCard(sql, card(id, { roomId: "team", capabilities: { place: { machine: { order } } } }));
          putMember(sql, { id: `leaf-${id}`, kind: "leaf", verifier: "place", externalId: id, body: {} });
          addMemberEdge(sql, DEPLOY_SET_ID, `leaf-${id}`);
        }
        for (const id of direct)
          putWire(sql, wire(`w-shop-${id}`, { targetKind: "card", targetId: id, who: SHOP }));
      });
      return object;
    }

    it("asks again when the deploy would take another machine than the approver chose", async () => {
      const object = await seedMachines(["m-a"]);
      await approve(object, await asked(object, compose), { choice: "m-b" });
      await aDayLater(object);
      const second = await asked(object, compose);
      expect((await askView(object, second)).effects).toContain(
        "An earlier approval chose the machine. It no longer counts, so choose again.",
      );
      await approve(object, second, { duration: "once", choice: "m-b" });
      expect(await deploy(object, compose)).toMatchObject({
        ok: true,
        data: { created: true, placeId: "m-b" },
      });
    });

    it("deploys at once when it takes the machine that the approver chose", async () => {
      const object = await seedMachines([]);
      await approve(object, await asked(object, compose), { choice: "m-b" });
      await aDayLater(object);
      expect(await deploy(object, compose)).toMatchObject({
        ok: true,
        data: { created: true, placeId: "m-b" },
      });
    });

    it("goes only to somebody who can approve one of the machines", async () => {
      const object = await seedMachines(["m-a"]);
      await approve(object, await asked(object, compose), { choice: "m-a", wires: [] });
      await aDayLater(object);
      await asked(object, compose);
      // ana keeps the Room, and bob owns the machines.
      await inDb(object, (sql) => {
        putWire(sql, wire("w-owner", { who: "bob" }));
        putWire(sql, wire("w-ana-room", { targetId: "deployments", who: "ana" }));
      });
      expect(await deploy(object, compose)).toMatchObject(NOBODY);
      await inDb(object, (sql) =>
        putWire(sql, wire("w-ana-m-b", { targetKind: "card", targetId: "m-b", who: "ana" })),
      );
      await approve(object, await asked(object, compose), { choice: "m-b", wires: [] });
      expect(await deploy(object, compose)).toMatchObject({ ok: true, data: { placeId: "m-b" } });
    });

    it("keeps the shares that the approver removed", async () => {
      const object = await seedMachines([]);
      await approve(object, await asked(object, compose), { choice: "m-b", wires: [] });
      await aDayLater(object);
      await approve(object, await asked(object, compose), { choice: "m-a", wires: [] });
      expect(await deploy(object, compose)).toMatchObject({ ok: true, data: { created: true } });
      expect(await appOf(object)).toEqual({ roomId: "deployments", placeId: "m-a", who: [SHOP] });
    });
  });
});
