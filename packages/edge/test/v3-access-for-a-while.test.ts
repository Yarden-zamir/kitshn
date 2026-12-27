// The third time that somebody asks for the same thing, the request offers a small share that ends by itself.
import { describe, expect, vi } from "vitest";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { getAsk, putCard, putRoom } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Fixture, HOUR, TWO, both, machineOf, scenario } from "./two-approvals.ts";

type Offer = {
  revision: string;
  offer: null | { count: number; expiresAt: number; scope: { ops: string[] } };
};
const offerOf = (f: Fixture, who: string, request: string | undefined) =>
  f.identity<Offer>(who, "offer", { installation: "home", viewer: who, request });
/** Gives the offered share, as the page does: the way of any other share. */
const give = async (f: Fixture, who: string, { revision, offer }: Offer, ms: number) => {
  const id = crypto.randomUUID();
  const wires = [{ ...offer!.scope, id, endsAt: Date.now() + ms }];
  const review = await f.identity<{ effects: string[] }>(who, "sharing/review", {
    viewer: who,
    revision,
    requestId: id,
    wires,
  });
  expect(review.effects?.length, JSON.stringify(review)).toBeGreaterThan(0);
  const commit = () => f.identity<{ state: string; parent?: string }>(who, "sharing/commit", review);
  return { answer: await commit(), commit };
};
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
    const offered = await offerOf(f, "jo", askId);
    expect(offered.offer).toMatchObject({ count: 3, scope: { who: "bot", ops: ["card.set_data"] } });
    expect((await give(f, "jo", offered, HOUR)).answer).toEqual({ state: "committed" });
    f.changed();
    const asksWhom = async (asked: { askId?: string }) => {
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
      const seen = await f.view("owner", asked.askId!);
      expect(seen, JSON.stringify(asked)).toBeDefined();
      return seen!.rows.map(({ label }) => label).sort();
    };
    // Only the owner is asked now, as for a share with one approver.
    const { askId: next } = await rename(f, "four");
    expect(await asksWhom({ askId: next, ok: false } as never)).toEqual(["owner"]);
    await f.everybody(next);
    expect(await rename(f, "four")).toMatchObject({ ok: true });
    // Another operation, and another card, ask both as before.
    expect(await asksWhom(await f.op("bot", "card.set_tags", { cardId: "app", tags: ["archived"] }))).toEqual(
      ["jo", "owner"],
    );
    expect(await asksWhom(await rename(f, "one", "api"))).toEqual(["jo", "owner"]);
  });
  scenario("does not come for another card, another operation, another caller or after a week", async (f) => {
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
    f.advance(6 * 24 * HOUR);
    await f.done();
    const late = await rename(f, "three");
    expect((await offerOf(f, "jo", late.askId)).offer).toMatchObject({ count: 3 });
    f.advance(24 * HOUR);
    await none(await rename(f, "four"));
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
  scenario("lasts a day at most, and answers only its own person", async (f) => {
    setUp(f);
    await ran(f, "one");
    await ran(f, "two");
    const { askId } = await rename(f, "three");
    const { offer } = await offerOf(f, "jo", askId);
    expect(offer!.expiresAt).toBe(Date.now() + 24 * HOUR);
    const post = (more: object) =>
      f.identity<Partial<Offer>>("jo", "offer", {
        installation: "home",
        viewer: "jo",
        request: askId,
        ...more,
      });
    for (const more of [{ viewer: "owner" }, { installation: "other" }, { request: "x" }, { more: 1 }])
      expect((await post(more)).offer, JSON.stringify(more)).toBeUndefined();
  });
  scenario("does not come for an approver who needs somebody else to share", async (f) => {
    // jo changes cards alone, so jo can approve that for bot. For anything else, such as a share, jo needs the owner.
    f.grant("garden", "jo", { id: "jo", ops: ["card.*", "state.read"] });
    f.grant("garden", "jo", { asks: "owner" });
    f.changed();
    await ran(f, "one");
    await ran(f, "two");
    const { askId } = await rename(f, "three");
    expect((await offerOf(f, "jo", askId)).offer).toBeNull();
    expect((await offerOf(f, "owner", askId)).offer).toMatchObject({ count: 3 });
  });
  scenario("says the same after another change of the map only while it does the same", async (f) => {
    setUp(f);
    await ran(f, "one");
    await ran(f, "two");
    const { askId } = await rename(f, "three");
    const id = crypto.randomUUID();
    const endsAt = Date.now() + HOUR;
    const read = async () => {
      const { revision, offer } = await offerOf(f, "jo", askId);
      const wires = [{ ...offer!.scope, id, endsAt }];
      const proposal = { viewer: "jo", revision, requestId: id, wires };
      return {
        scope: offer!.scope,
        ...(await f.identity<{ effects: string[] }>("jo", "sharing/review", proposal)),
      };
    };
    type Given = { state: string; error?: { reason: string } };
    const commit = (shown: Awaited<ReturnType<typeof read>>) => {
      const { scope: _, ...review } = shown;
      return f.identity<Given>("jo", "sharing/commit", review);
    };
    const first = await read();
    // Another Room changes nothing about this share, but it is another map.
    putRoom(f.sql, { id: "new", name: "New", parentRoomId: null });
    f.changed();
    expect(await commit(first)).toMatchObject({ state: "stale", error: { reason: "changed" } });
    const second = await read();
    expect([second.scope, second.effects]).toEqual([first.scope, first.effects]);
    // The card has another address now, and the share says so.
    const other = { workload: { driver: "compose", hostname: "other.example.com" } };
    putCard(f.sql, card("app", { name: "two", roomId: "garden", placeId: "box", capabilities: other }));
    f.changed();
    expect(await commit(second)).toMatchObject({ state: "stale", error: { reason: "changed" } });
    const third = await read();
    expect(third.effects).not.toEqual(first.effects);
    // The refused ones left nothing behind, so the same ID still counts once.
    expect(await commit(third)).toEqual({ state: "committed" });
  });
  scenario("covers commands on one machine, and the open request ends or goes on", async (f) => {
    setUp(f);
    machineOf(f);
    f.changed();
    const done = { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    vi.spyOn(ConnectBridge.prototype, "startJob").mockResolvedValue(done);
    const send = (name: string) =>
      f.op("bot", "exec.run", { cardId: "box", argv: ["echo", name], detach: true });
    for (const name of ["one", "two"]) {
      await both(f, (await send(name)).askId);
      await f.done();
    }
    const { askId } = await send("three");
    const offered = await offerOf(f, "jo", askId);
    expect(offered.offer).toMatchObject({ count: 3 });
    expect((await give(f, "jo", offered, HOUR / 4)).answer).toEqual({ state: "committed" });
    f.changed();
    // Another command asks the owner only, for a quarter of an hour.
    const other = await send("four");
    expect(other).toMatchObject({ ok: false, askId: expect.any(String) });
    const asked = await f.view("owner", other.askId!);
    expect(asked?.rows.map(({ label }) => label) ?? [getAsk(f.sql, other.askId as never)?.approver]).toEqual([
      "owner",
    ]);
    f.advance(HOUR / 4 + 1000);
    f.changed();
    const later = await send("five");
    expect(later, JSON.stringify(later)).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(getAsk(f.sql, later.askId as never)).toBeNull();
  });
});
