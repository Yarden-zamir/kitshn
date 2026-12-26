// The third time that somebody asks for the same thing, the request offers a small share that ends by itself.
import { describe, expect } from "vitest";
import { getAsk } from "../src/v3/db/store.ts";
import { type Fixture, HOUR, TWO, both, scenario } from "./two-approvals.ts";

type Offer = {
  revision: string;
  offer: null | { id: string; count: number; label: string; expiresAt: number };
};
const temporary = <T>(f: Fixture, who: string, action: string, body: object = {}) =>
  f.identity<T>(who, "temporary", { installation: "home", viewer: who, action, ...body });
const offerOf = async (f: Fixture, who: string, request: string | undefined) =>
  temporary<Offer>(f, who, "offer", { request });
const rename = (f: Fixture, name: string, card = "app") =>
  f.op("bot", "card.set_data", { cardId: card, name });
const ran = async (f: Fixture, name: string, card = "app") => {
  const { askId } = await rename(f, name, card);
  await both(f, askId);
  expect(await rename(f, name, card)).toMatchObject({ ok: true });
};
const setUp = (f: Fixture) => {
  f.grant("kitshn", "jo");
  f.changed();
};

describe("the offer", () => {
  scenario("comes at the third time, for one operation on one card, and still asks the others", async (f) => {
    setUp(f);
    for (const name of ["one", "two"]) {
      const { askId } = await rename(f, name);
      expect((await offerOf(f, "jo", askId)).offer, name).toBeNull();
      await both(f, askId);
      expect(await rename(f, name)).toMatchObject({ ok: true });
    }
    const { askId } = await rename(f, "three");
    const { revision, offer } = await offerOf(f, "jo", askId);
    expect(offer).toMatchObject({ count: 3, label: expect.stringContaining("card.set_data") });
    const change = {
      request: askId,
      requestId: crypto.randomUUID(),
      id: offer!.id,
      revision,
      endsAt: Date.now() + HOUR,
    };
    const { binding, effects } = await temporary<{ binding: string; effects: string[] }>(
      f,
      "jo",
      "review",
      change,
    );
    expect(effects.length, JSON.stringify(effects)).toBeGreaterThan(0);
    expect(await temporary(f, "jo", "commit", { ...change, binding })).toEqual({ state: "committed" });
    f.changed();
    const asksWhom = async (asked: { askId?: string }) => {
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
      const seen = await f.view("owner", asked.askId!);
      expect(seen, JSON.stringify(asked)).toBeDefined();
      return seen!.rows.map(({ label }) => label).sort();
    };
    // Only the owner is asked now, as for a share with one approver.
    const { askId: next } = await rename(f, "four");
    expect(getAsk(f.sql, next as never)).toMatchObject({ approver: "owner", state: "pending" });
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("owner", "ask.answer", { askId: next, ...yes })).toMatchObject({ ok: true });
    expect(await rename(f, "four")).toMatchObject({ ok: true });
    // Another operation, and another card, ask both as before.
    expect(await asksWhom(await f.op("bot", "card.set_tags", { cardId: "app", tags: ["archived"] }))).toEqual(
      ["jo", "owner"],
    );
    expect(await asksWhom(await rename(f, "one", "api"))).toEqual(["jo", "owner"]);
  });
  scenario("does not come for another card, another operation, another caller or after a day", async (f) => {
    setUp(f);
    f.shareAll([{ id: "kims", targetKind: "room", targetId: "garden", who: "kim", requirements: TWO }]);
    f.changed();
    await ran(f, "one");
    await ran(f, "two");
    const none = async (asked: { askId?: string }) =>
      expect((await offerOf(f, "jo", asked.askId)).offer).toBeNull();
    await none(await rename(f, "three", "api"));
    await none(await f.op("bot", "card.set_tags", { cardId: "app", tags: ["archived"] }));
    await none(await f.op("kim", "card.set_data", { cardId: "app", name: "x" }));
    f.advance(25 * HOUR);
    await none(await rename(f, "three"));
  });
  scenario("does not come for a denied request, nor for somebody whom nobody asks", async (f) => {
    setUp(f);
    await ran(f, "one");
    await ran(f, "two");
    const { askId } = await rename(f, "three");
    const refused = await offerOf(f, "kim", askId);
    expect(refused.offer ?? null).toBeNull();
    const row = (await f.view("owner", askId!))!.rows.find(({ actions }) => actions.includes("deny"))!;
    await f.identity("owner", "respond", {
      response: { requestId: askId, rowId: row.id, nonce: row.nonce, action: "deny" },
    });
    expect((await offerOf(f, "jo", askId)).offer).toBeNull();
  });
  scenario("lasts a day at most, and gives nothing for another offer", async (f) => {
    setUp(f);
    await ran(f, "one");
    await ran(f, "two");
    const { askId } = await rename(f, "three");
    const { revision, offer } = await offerOf(f, "jo", askId);
    const change = { request: askId, requestId: crypto.randomUUID(), id: offer!.id, revision };
    const review = (more: object) =>
      temporary<{ binding?: string }>(f, "jo", "review", { ...change, endsAt: Date.now() + HOUR, ...more });
    expect((await review({})).binding).toBeTruthy();
    for (const more of [{ endsAt: Date.now() + 25 * HOUR }, { id: "x" }, { request: crypto.randomUUID() }])
      expect((await review(more)).binding, JSON.stringify(more)).toBeUndefined();
  });
});
