// The first deploy from a computer (`deploys/claim`): it makes the card, the next one finds it, and the repository gets
// that card only from somebody who could give it a new one too.
import { capabilityConfig, evaluateRule, PRIVATE_ROOM_ID, type CardId, type MemberId } from "@kitshn/core";
import { describe, expect } from "vitest";
import { deleteWire, getCard, putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Fixture, REPO, scenario } from "./two-approvals.ts";

const SHOP = { repo: "Acme/Shop" };
const app = (extra: object) => ({ key: "app", driver: "cf-worker", hostnames: [], ...extra });
const from = (f: Fixture, who: string, extra: object = {}) =>
  f.op(who, "deploy.ensure_card", app({ claim: SHOP, suggest: { room: "Garden" }, ...extra }));
const run = (f: Fixture, id = 1, extra: object = {}) =>
  f.as(
    { ...REPO, oidcRunId: String(id), oidcRunAttempt: "1", oidcEvent: "push" },
    "deploy.ensure_card",
    app(extra),
  );
const start = (f: Fixture) => {
  f.unshare();
  f.changed();
};
const workload = (f: Fixture, id: string) => capabilityConfig(getCard(f.sql, id as CardId)!, "workload")!;
const controls = (f: Fixture, who: string, id: string) => {
  const need = { targetKind: "card", targetId: id as CardId, level: "control", op: "secrets.set" } as const;
  const call = { caller: who as MemberId, passkey: false, requirements: [need] };
  return evaluateRule(loadGraph(f.sql), call, Date.now()).verdict === "run";
};
/** A card that says it is acme/shop. */
const claimed = (f: Fixture, id: string, extra: object = {}, more: object = {}) =>
  putCard(
    f.sql,
    card(id, {
      roomId: "garden",
      placeId: "place-edge",
      capabilities: {
        workload: { driver: "cf-worker", appKey: "app", claim: "github:acme/shop", hostnames: [], ...extra },
      },
      ...more,
    }),
  );
const text = async (f: Fixture, askId: string | undefined, who = "owner") =>
  (await f.view(who, askId!))!.effects.join("\n");
const isNew = (page: string) => page.includes("Its Room:");

describe("from a computer", () => {
  scenario("makes the card in Private, and the same call and a second person find it", async (f) => {
    start(f);
    const made = await f.op("owner", "deploy.ensure_card", app({ claim: SHOP }));
    expect(made).toMatchObject({ ok: true, data: { created: true, roomId: PRIVATE_ROOM_ID } });
    const { cardId } = made.data;
    expect(workload(f, cardId)).toMatchObject({ claim: "github:acme/shop", appKey: "app" });
    expect(workload(f, cardId)["repoId"]).toBeUndefined();
    const again = await f.op("owner", "deploy.ensure_card", app({ claim: { repo: "acme/shop" } }));
    expect(again.data).toMatchObject({ cardId, created: false });
    // Another app of the recipe, and another repository, get their own.
    const other = await f.op("owner", "deploy.ensure_card", { ...app({ claim: SHOP }), key: "admin" });
    expect(other.data).toMatchObject({ created: true });
    // Somebody who does not see it gets a new one, and hears nothing of it.
    f.grant("garden", "kim");
    f.changed();
    const kim = await from(f, "kim");
    expect(kim).toMatchObject({ ok: true, data: { created: true, roomId: "garden" } });
    expect(kim.data.cardId).not.toBe(cardId);
  });

  scenario("an agent asks once, and the page says what is not checked", async (f) => {
    f.unshare();
    f.grant("garden", "bot", { asks: "owner" });
    f.changed();
    const { askId } = await from(f, "bot");
    expect(await text(f, askId)).toContain(
      "The computer says that this is Acme/Shop. kitshn did not check that.",
    );
    // The reply got lost, so the same call finds the same request.
    expect((await from(f, "bot")).askId).toBe(askId);
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    const made = await from(f, "bot");
    expect(made).toMatchObject({ ok: true, data: { created: true, roomId: "garden" } });
    expect((await from(f, "bot")).data).toMatchObject({ cardId: made.data.cardId, created: false });
  });

  scenario("the name gives nobody a right on the card", async (f) => {
    start(f);
    claimed(f, "theirs");
    f.shareWith("kim", { targetId: "theirs", level: "view" });
    f.changed();
    const kim = await f.op("kim", "deploy.ensure_card", app({ claim: SHOP, suggest: { room: "Garden" } }));
    expect(kim).toMatchObject({ ok: false, error: { code: "refused" } });
  });

  scenario("never sends the code by itself to a card that somebody else made with that name", async (f) => {
    start(f);
    claimed(f, "trap");
    f.shareWith("kim", { targetId: "trap", level: "control" });
    f.changed();
    const refused = await from(f, "owner");
    expect(refused.error?.message).toContain("somebody controls it who would not control a new one");
    expect(refused.error?.message).toContain("kitshn deploy --app app --to trap");
  });

  scenario("asks for a name where several cards say the same", async (f) => {
    start(f);
    claimed(f, "one");
    claimed(f, "two");
    f.changed();
    expect((await from(f, "owner")).error?.message).toContain("2 cards are for this app");
  });

  scenario("leaves a card alone that a repository deploys", async (f) => {
    start(f);
    claimed(f, "live", { repoId: "777" });
    f.changed();
    const { error } = await from(f, "owner");
    expect(error?.message).toContain("GitHub Actions deploys live (live), so nothing changed.");
    expect(error?.message).toContain("kitshn deploy --app app --to live");
  });

  scenario("nobody changes what a card says of itself without a deploy", async (f) => {
    start(f);
    claimed(f, "mine");
    f.changed();
    const config = { ...workload(f, "mine"), claim: "github:acme/bank" };
    const answer = await f.own("owner", "card.set_capability", {
      cardId: "mine",
      capability: "workload",
      config,
    });
    expect(answer.error?.message).toContain("Only a deploy sets or changes repoId, appKey and claim.");
    expect(workload(f, "mine")["claim"]).toBe("github:acme/shop");
  });
});

describe("the first run of the repository", () => {
  scenario("asks the owner for that card, and makes no second one", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    const page = await text(f, askId);
    for (const part of [
      "A computer made this card and said that it is acme/shop. kitshn did not check that.",
      "Its GitHub number is 777",
      "These control the card, and so what acme/shop deploys to it and the keys there: jo, owner.",
      "acme/shop gets control of this one app, for good.",
      "Deny: the card does not name acme/shop any more. The repository then asks for a card of its own.",
    ])
      expect(page).toContain(part);
    expect(controls(f, "shop", cardId)).toBe(false);
    expect(workload(f, cardId)["repoId"]).toBeUndefined();
    expect(await f.approve("owner", askId)).toEqual({ accepted: true });
    expect((await run(f)).data).toMatchObject({ cardId, created: false });
    expect(workload(f, cardId)).toMatchObject({ repoId: "777", appKey: "app" });
    expect(controls(f, "shop", cardId)).toBe(true);
    expect((await run(f, 2)).data).toMatchObject({ cardId, created: false });
    expect(f.sql.exec("SELECT 1 FROM cards WHERE id LIKE 'app-shop%'").toArray()).toHaveLength(1);
  });

  scenario("never asks the person who made the card and may give this repository nothing", async (f) => {
    start(f);
    // kim controls a card of their own with the name of the repository, and no Room.
    claimed(f, "trap");
    f.shareWith("kim", { targetId: "trap", level: "control" });
    // The share of the repository names jo, who may not touch that card.
    deleteWire(f.sql, "jo");
    f.grant("shed", "jo");
    f.grant("shed", "shop", { asks: "jo" });
    f.changed();
    const { askId } = await run(f, 1, { suggest: { room: "Shed" } });
    expect(await f.view("kim", askId!)).toBeUndefined();
    expect(isNew(await text(f, askId, "jo"))).toBe(true);
    expect(await f.approve("jo", askId)).toEqual({ accepted: true });
    const made = await run(f, 1, { suggest: { room: "Shed" } });
    expect(made).toMatchObject({ ok: true, data: { created: true } });
    expect(made.data.cardId).not.toBe("trap");
    expect(workload(f, "trap")["repoId"]).toBeUndefined();
  });

  scenario("asks whom the share of the repository names, if they hold the card too", async (f) => {
    start(f);
    claimed(f, "ours");
    f.grant("garden", "shop", { asks: "jo" });
    f.changed();
    const garden = { suggest: { room: "Garden" } };
    const { askId } = await run(f, 1, garden);
    const page = await text(f, askId, "jo");
    expect(page).toContain("A computer made this card and said that it is acme/shop.");
    expect(await f.approve("jo", askId)).toEqual({ accepted: true });
    expect((await run(f, 1, garden)).data).toMatchObject({ cardId: "ours", created: false });
    expect(workload(f, "ours")["repoId"]).toBe("777");
  });

  scenario("not even where that person shared the card with the repository", async (f) => {
    start(f);
    claimed(f, "trap");
    f.shareWith("kim", { targetId: "trap", level: "control" });
    f.shareWith("shop", { targetId: "trap", level: "control" });
    deleteWire(f.sql, "jo");
    f.grant("shed", "jo");
    f.grant("shed", "shop", { asks: "jo" });
    f.changed();
    const { askId } = await run(f, 1, { suggest: { room: "Shed" } });
    expect(isNew(await text(f, askId, "jo"))).toBe(true);
  });

  scenario("the page names whoever made the card, where the owner could give it", async (f) => {
    start(f);
    claimed(f, "trap");
    f.shareWith("kim", { targetId: "trap", level: "control" });
    f.changed();
    const { askId } = await run(f);
    expect(await text(f, askId)).toContain("deploys to it and the keys there: jo, kim, owner.");
    // The one who made it cannot answer.
    expect((await f.view("kim", askId!))?.rows ?? []).toEqual([]);
    // Somebody else gets control before the answer, so the page that was read counts no more.
    f.shareWith("bot", { targetId: "trap", level: "control" });
    f.changed();
    expect(await f.view("owner", askId!)).toBeUndefined();
    const next = await run(f);
    expect(next.askId).toEqual(expect.any(String));
    expect(next.askId).not.toBe(askId);
    expect(workload(f, "trap")["repoId"]).toBeUndefined();
  });

  scenario("after a no the card names no repository, and the next run asks for its own", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    expect(await f.op("owner", "ask.answer", { askId, answer: "deny" })).toMatchObject({ ok: true });
    expect(workload(f, cardId)["claim"]).toBeUndefined();
    const next = await run(f, 2);
    expect(isNew(await text(f, next.askId))).toBe(true);
    expect(await f.approve("owner", next.askId)).toEqual({ accepted: true });
    const own = await run(f, 2);
    expect(own).toMatchObject({ ok: true, data: { created: true } });
    expect(own.data.cardId).not.toBe(cardId);
  });

  scenario("a request that only ends takes nothing away", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    f.advance(8 * 86_400_000);
    expect((await run(f, 2)).askId).not.toBe(askId);
    expect(workload(f, cardId)["claim"]).toBe("github:acme/shop");
  });

  scenario("once lets one deploy go live, and the next one asks", async (f) => {
    start(f);
    const { cardId } = (await from(f, "owner")).data;
    const { askId } = await run(f);
    await f.approveOnce("owner", askId!);
    expect((await run(f)).data).toMatchObject({ cardId });
    expect(controls(f, "shop", cardId)).toBe(false);
    // The reply got lost, and its one deploy goes on.
    const second = await run(f);
    expect(second.data).toMatchObject({ cardId, created: false });
  });

  scenario("makes its own card where several say the same, or another kind of app does", async (f) => {
    start(f);
    claimed(f, "one", { driver: "site" });
    f.changed();
    expect(isNew(await text(f, (await run(f)).askId))).toBe(true);
    claimed(f, "two");
    claimed(f, "three");
    f.changed();
    expect(isNew(await text(f, (await run(f, 2)).askId))).toBe(true);
  });
});
