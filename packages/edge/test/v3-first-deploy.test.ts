// The answer to a first deploy (#721): what the approver changed holds, also when that approval no longer counts.
import { NO_ASK_HEADER, type CardId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { addMemberEdge, deleteWire, getCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { inDb, testEnv, wire } from "./kernel.ts";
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
  expect(answer).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(await appOf(object)).toBeNull();
  return answer.askId!;
}
const ONCE = { without: "shares" };
const respond = async (object: string, askId: string, extra = {}) =>
  op(object, ana, "ask.answer", { askId, answer: "approve", ...extra });
async function approve(object: string, askId: string, extra = {}) {
  expect(await respond(object, askId, extra)).toMatchObject({ ok: true });
}
/** Where the app runs and who has a Wire on it, or null while it does not exist. */
const appOf = (object: string) =>
  inDb(object, (sql) => {
    const app = getCard(sql, CARD);
    if (app === null) return null;
    const wires = loadGraph(sql).wiresOn.get(`card:${CARD}`) ?? [];
    return { roomId: app.roomId, placeId: app.placeId, who: wires.map((each) => each.who).sort() };
  });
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
  const release = (letter: string) => ({ releaseDigest: letter.repeat(64) });

  it("gives the shares that the page names, and none after Approve once", async () => {
    for (const [answer, app] of [
      [{}, OPEN],
      [ONCE, CLOSED],
    ] as const) {
      const object = await seed();
      await approve(object, await asked(object), answer);
      expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
      expect(await appOf(object)).toEqual(app);
    }
  });

  it("gives no share that the approver left out, also when the repo gets access of its own", async () => {
    for (const newer of ["a", "b"]) {
      const object = await seed();
      await approve(object, await asked(object, release("a")), ONCE);
      await allowRepo(object);
      expect(await deploy(object, release(newer))).toMatchObject({
        ok: true,
        data: { skipped: ["the shares: an approver approved this once"] },
      });
      expect(await appOf(object)).toEqual(CLOSED);
    }
  });

  it("goes by the newest answer", async () => {
    const object = await seed();
    await approve(object, await asked(object), ONCE);
    // A request that ends later is newer.
    await scheduler.wait(5);
    await approve(object, await asked(object, { unlimitedUploads: true }));
    await allowRepo(object);
    expect(await deploy(object, { unlimitedUploads: true })).toMatchObject({
      ok: true,
      data: { created: true },
    });
    expect(await appOf(object)).toEqual(OPEN);
  });

  it("asks again when the shares of the Room change, also between the second request and its answer", async () => {
    const object = await seed();
    await approve(object, await asked(object), ONCE);
    await shareRoom(object, "bob");
    const second = await asked(object);
    // The same request waits. It never piles up.
    expect(await asked(object)).toBe(second);
    await shareRoom(object, "eve");
    await respond(object, second, ONCE);
    const third = await asked(object);
    expect(third).not.toBe(second);
    await approve(object, third, ONCE);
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

  it("never deploys around the answer when the call may not ask", async () => {
    const object = await seed();
    const quiet = { [NO_ASK_HEADER]: "1" };
    const refused = { ok: false, error: { code: "approval" } };
    expect(await deploy(object, {}, quiet)).toMatchObject(refused);
    await approve(object, await asked(object), ONCE);
    expect(await deploy(object, {}, quiet)).toMatchObject(refused);
    expect(await appOf(object)).toBeNull();
  });

  it("asks again after a denial, and for an app that was deleted", async () => {
    const object = await seed();
    // A deleted Site keeps its id for a while. A Worker does not.
    const app = { driver: "cf-worker" };
    const first = await asked(object, app);
    expect(await respond(object, first, { answer: "deny" })).toMatchObject({ ok: true });
    const second = await asked(object, app);
    expect(second).not.toBe(first);
    await approve(object, second);
    expect(await deploy(object, app)).toMatchObject({ ok: true, data: { created: true } });
    const gone = await op(object, ana, "card.delete", { cardId: CARD });
    expect(gone).toMatchObject({ ok: true });
    // A machine can still hold the data of the old app, so the new one gets another ID, and the same one each time.
    const fourth = await asked(object, app);
    expect(await asked(object, app)).toBe(fourth);
    await approve(object, fourth, ONCE);
    const again = await deploy(object, app);
    expect(again).toMatchObject({ ok: true, data: { created: true } });
    expect(again.data!["cardId"]).not.toBe(CARD);
    expect((await deploy(object, app)).data).toMatchObject({ created: false, cardId: again.data!["cardId"] });
  });

  it("takes no answer after the repo lost its access, and asks anew once it may ask", async () => {
    const object = await seed();
    const first = await asked(object);
    await inDb(object, (sql) => deleteWire(sql, "w-shop"));
    expect(await respond(object, first)).toMatchObject({ ok: false });
    // No Wire names an approver now, so the owner gets it.
    const toOwner = await asked(object);
    expect(toOwner).not.toBe(first);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop", { targetId: "deployments", who: SHOP, asks: "approvers" })),
    );
    expect(await respond(object, toOwner)).toMatchObject({ ok: false });
    await approve(object, await asked(object), ONCE);
    expect(await deploy(object)).toMatchObject({ ok: true, data: { created: true } });
    expect(await appOf(object)).toEqual(CLOSED);
  });
});
