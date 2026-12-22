// The answer to a first deploy (#721): what the approver changed holds, also when that approval no longer counts.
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
import { legacyCard } from "../src/v3/db/testkit.ts";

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
const respond = (object: string, askId: string, extra = {}) =>
  op(object, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "forever",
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
  return (await response.json()) as { effects: string[] };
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
      error: { code: "refused", message: expect.stringContaining("The effects changed") },
    });
    const third = await asked(object);
    expect(third).not.toBe(second);
    await approve(object, third, { wires: [] });
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(CLOSED);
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
    expect(await deploy(object, {}, quiet)).toMatchObject({ ok: false, error: { code: "refused" } });
    await aDayLater(object);
    expect(await deploy(object, {}, quiet)).toMatchObject({ ok: false, error: { code: "refused" } });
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
    expect(await op(object, ana, "card.delete", { cardId: CARD })).toMatchObject({ ok: true });
    await asked(object, app);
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

  it("goes to the approver that the repo has now, else to the earlier one, and says when nobody is left", async () => {
    const object = await seed();
    await approve(object, await asked(object), { wires: [] });
    await aDayLater(object);
    const approver = async () => {
      const askId = await asked(object);
      return inDb(
        object,
        (sql) => sql.exec("SELECT approver FROM asks WHERE id = ?", askId).one()["approver"],
      );
    };
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-runs", { targetId: "deployments", who: "bob" }));
      putWire(sql, wire("w-shop", { targetId: "deployments", who: SHOP, asks: "bob" }));
    });
    expect(await approver()).toBe("bob");
    await inDb(object, (sql) => deleteWire(sql, "w-shop"));
    expect(await approver()).toBe("approvers");
    await inDb(object, (sql) => {
      sql.exec("DELETE FROM member_edges WHERE set_id = 'approvers'");
    });
    expect(await deploy(object)).toMatchObject({
      ok: false,
      error: { code: "refused", message: expect.stringContaining("nobody can answer a new one") },
    });
    expect(await appOf(object)).toBeNull();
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
    expect(await deploy(object)).toMatchObject({ ok: false, error: { code: "refused" } });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop", { targetId: "deployments", who: SHOP, asks: "approvers" })),
    );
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
          putCard(
            sql,
            legacyCard({
              id,
              kind: "place",
              placeId: null,
              roomId: "team",
              body: { name: id, machine: { order } },
            }),
          );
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
