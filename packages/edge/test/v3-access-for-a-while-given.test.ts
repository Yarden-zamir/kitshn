// What the share gives that a request offers (`identity/offer.ts`), and who may give it.
import type { MemberId } from "@kitshn/core";
import { canonicalJson } from "@kitshn/core/client";
import { describe, expect } from "vitest";
import { getAsk, getCard, putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { type Answer, type Fixture, HOUR, TWO, approval, both, scenario } from "./two-approvals.ts";

type Offer = {
  revision: string;
  offer: null | { count: number; expiresAt: number; scope: { who: string; ops: string[]; level: string } };
};
const offerOf = (f: Fixture, who: string, request: string | undefined) =>
  f.identity<Offer>(who, "offer", { installation: "home", viewer: who, request });
/** Gives it as the page does. */
const give = async (f: Fixture, who: string, { revision, offer }: Offer) => {
  const id = crypto.randomUUID();
  const wires = [{ ...offer!.scope, id, endsAt: Date.now() + HOUR }];
  const body = { viewer: who, revision, requestId: id, wires };
  const review = await f.identity<{ effects?: string[] }>(who, "sharing/review", body);
  return review.effects
    ? f.identity<{ state?: string; error?: object }>(who, "sharing/commit", review)
    : (review as { state?: string; error?: object });
};
const setUp = (f: Fixture) => {
  f.grant("kitshn", "jo");
  f.changed();
};
/** Whom a call asks now. */
const asksWhom = async (f: Fixture, asked: Answer) => {
  if (asked.ok) return [];
  expect(asked, JSON.stringify(asked)).toMatchObject({ askId: expect.any(String) });
  const ask = getAsk(f.sql, asked.askId as never);
  return ask ? [ask.approver] : (await f.view("owner", asked.askId!))!.rows.map(({ label }) => label).sort();
};
const rename = (f: Fixture, name: string) => f.op("bot", "card.set_data", { cardId: "app", name });
const third = async (f: Fixture, who = ["owner", "jo"]) => {
  for (const name of ["one", "two"]) {
    const { askId } = await rename(f, name);
    for (const each of who) await f.approve(each, askId);
    expect(await rename(f, name)).toMatchObject({ ok: true });
  }
  return (await rename(f, "three")).askId;
};
const shares = (f: Fixture) =>
  f.sql.exec("SELECT 1 FROM wires WHERE target_kind='card' AND target_id='app' AND who='bot'").toArray()
    .length;

describe("the offered share answers the request, or there is none", () => {
  const CALLS = {
    "secrets.read": (key: string) => ({ cardId: "api", key }),
    "values.read": (key: string) => ({ cardId: "api", key }),
    "secrets.inject": (key: string) => ({ cardId: "api", keys: [key] }),
  };
  for (const [name, input] of Object.entries(CALLS))
    scenario(`${name}`, async (f) => {
      setUp(f);
      const kind = name === "values.read" ? "values.set" : "secrets.set";
      for (const key of ["A", "B", "C"])
        expect(
          await f.op("owner", kind, { cardId: "api", key, value: "v" + key, preview: false }),
        ).toMatchObject({ ok: true });
      for (const key of ["A", "B"]) {
        await both(f, (await f.op("bot", name, input(key))).askId);
        expect(await f.op("bot", name, input(key))).toMatchObject({ ok: true });
      }
      const offered = await offerOf(f, "jo", (await f.op("bot", name, input("C"))).askId);
      // A share for the name of the operation would read no key.
      expect(offered.offer).toBeNull();
    });
  const files = (n: number) => ({ "index.html": "v" + n });
  scenario("a deploy, and an Action, which covers no other Action", async (f) => {
    setUp(f);
    const act = { title: "X", level: "use", run: ["x"], grantedBy: "owner" };
    const workload = { driver: "compose", hostname: "app.example.com" };
    const capabilities = { workload, actions: { restart: act, wipe: act } } as never;
    putCard(f.sql, card("app", { roomId: "garden", placeId: "box", capabilities }));
    f.changed();
    for (const n of [1, 2]) {
      await both(f, (await f.deploy(files(n))).askId);
      const { data } = await f.deploy(files(n));
      await f.upload(data.revision, files(n));
      expect(await f.activate(data.revision, files(n))).toMatchObject({ ok: true });
    }
    const deploys = await offerOf(f, "jo", (await f.deploy(files(3))).askId);
    expect(deploys.offer!.scope.ops).toEqual(["release.deploy"]);
    expect(await give(f, "jo", deploys)).toEqual({ state: "committed" });
    f.changed();
    expect(await asksWhom(f, await f.deploy(files(4)))).toEqual(["owner"]);

    const start = (action: string) => f.op("bot", "action.run", { cardId: "app", action, detach: true });
    for (let n = 0; n < 2; n++) {
      await both(f, (await start("restart")).askId);
      await f.done();
      await f.settle();
    }
    const { askId } = await start("restart");
    expect((await f.view("jo", askId!))!.op).toBe("action.restart");
    const acts = await offerOf(f, "jo", askId);
    expect(acts.offer!.scope.ops).toEqual(["action.restart"]);
    expect(await give(f, "jo", acts)).toEqual({ state: "committed" });
    f.changed();
    expect(await asksWhom(f, await start("restart"))).toEqual(["owner"]);
    expect(await asksWhom(f, await start("wipe"))).toEqual(["jo", "owner"]);
  });
});

scenario("a button of a page never becomes a right of its person outside that page", async (f) => {
  const button = {
    cardId: "panel",
    op: "site.kv_set",
    fixedInput: { key: "lamp" },
    allowInputKeys: ["value"],
    grantedBy: "owner",
  };
  const data = { workload: { driver: "site" }, data: { kv: true } } as never;
  putCard(f.sql, card("panel", { roomId: "garden", capabilities: data }));
  f.shareWith("kim", { id: "opens" });
  f.shareAll([{ id: "kims", targetKind: "card", targetId: "panel", who: "kim", requirements: TWO }]);
  const { capabilities } = getCard(f.sql, "site")!;
  const site = { workload: capabilities["workload"]!.config, data: { ops: { lamp: button } } } as never;
  putCard(f.sql, card("site", { roomId: "garden", capabilities: site }));
  setUp(f);
  const press = async (value: string) => {
    const caller = { leafId: "kim" as MemberId, passkey: false };
    const sent = { id: crypto.randomUUID(), config: canonicalJson(button as never) };
    const answer = await f.site().siteOpWithReceipt("site", "lamp", caller, { value } as never, sent);
    return (answer as { progress: { askId?: string } }).progress.askId;
  };
  for (const value of ["on", "off"]) {
    await both(f, await press(value));
    await f.settle();
  }
  // Neither the next press, nor kim's own first call: what the button did does not count for kim.
  const own = await f.op("kim", "site.kv_set", { cardId: "panel", key: "lamp", value: "on" });
  expect((await offerOf(f, "jo", own.askId)).offer).toBeNull();
  const offered = await offerOf(f, "jo", await press("on"));
  expect(offered.offer).toBeNull();
  // The button only ever writes "lamp". Here kim opens the door, without any page.
  const door = await f.op("kim", "site.kv_set", { cardId: "panel", key: "door", value: "open" });
  expect(await asksWhom(f, door)).toEqual(["jo", "owner"]);
});

describe("who may give it", () => {
  const grants: Record<string, { offers: boolean; of: [string, object][] }> = {
    "controls the whole Room": { offers: true, of: [["garden", { id: "jo" }]] },
    "holds card.* here and everything in the Shed": {
      offers: false,
      of: [
        ["garden", { id: "jo", ops: ["card.*", "state.read"] }],
        ["shed", {}],
      ],
    },
    "may share here only with kim": {
      offers: false,
      of: [
        ["garden", { id: "jo", ops: ["card.*", "state.read"] }],
        ["garden", { id: "jo-asks", asks: "kim" }],
        ["shed", {}],
      ],
    },
    "holds this operation and wire.set": {
      offers: false,
      of: [["garden", { id: "jo", ops: ["card.set_data", "wire.set", "state.read"] }]],
    },
  };
  for (const [name, { offers, of }] of Object.entries(grants))
    scenario("an approver who " + name, async (f) => {
      for (const [room, more] of of) f.grant(room, "jo", more);
      f.grant("garden", "kim");
      const requirements = [approval("jo"), approval("kim")];
      f.shareAll([{ id: "share", targetKind: "room", targetId: "garden", requirements }]);
      f.changed();
      const offered = await offerOf(f, "jo", await third(f, ["jo", "kim"]));
      expect(offered.offer !== null).toBe(offers);
    });
  const between: Record<string, (f: Fixture) => unknown> = {
    "a Pause": (f) => putMeta(f.sql, PAUSE_MODE_KEY, "pause"),
    "a lost right": (f) => f.sql.exec("DELETE FROM wires WHERE who='jo'"),
  };
  for (const [name, change] of Object.entries(between))
    scenario(`${name} ends the offer, also one that is on the screen`, async (f) => {
      setUp(f);
      const id = await third(f);
      const offered = await offerOf(f, "jo", id);
      expect(offered.offer).not.toBeNull();
      change(f);
      f.changed();
      expect((await give(f, "jo", offered)).error).toBeDefined();
      expect((await offerOf(f, "jo", id)).offer ?? null).toBeNull();
      expect(shares(f)).toBe(0);
    });
  scenario("a second tab makes no second share", async (f) => {
    setUp(f);
    const offered = await offerOf(f, "jo", await third(f));
    expect(await give(f, "jo", offered)).toEqual({ state: "committed" });
    expect((await give(f, "jo", offered)).error).toBeDefined();
    expect(shares(f)).toBe(1);
  });
  scenario("any change of a card elsewhere ends the offer that is on the screen", async (f) => {
    setUp(f);
    const id = await third(f);
    const offered = await offerOf(f, "jo", id);
    expect(await f.op("owner", "card.set_data", { cardId: "box", name: "Studio two" })).toMatchObject({
      ok: true,
    });
    const late = await give(f, "jo", offered);
    expect(late.error).toBeDefined();
    expect(await give(f, "jo", await offerOf(f, "jo", id))).toEqual({ state: "committed" });
  });
});
