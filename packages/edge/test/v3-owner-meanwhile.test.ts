// One owner in place of an approver, while shares, people and the time change around the open request.
import { describe, expect } from "vitest";
import { addMemberEdge, getWire, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Answer, type Fixture, HOUR, approval, scenario } from "./two-approvals.ts";

const top = {
  targetKind: "room",
  targetId: "kitshn",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
};
const CARD = { targetKind: "card" };
const person = (f: Fixture, id: string, name = id, more: object = {}) =>
  putMember(f.sql, {
    id,
    kind: "leaf",
    verifier: "person",
    externalId: id + "@example.com",
    body: { name },
    ...more,
  } as never);
/** jo may share in Garden and holds nothing else there. bot asks jo. Maxine is the first owner. */
const setUp = (f: Fixture) => {
  f.unshare();
  person(f, "maxine", "Maxine");
  putWire(f.sql, { ...top, id: "aa-first", who: "maxine" } as never);
  f.grant("garden", "jo", { id: "jo", ops: ["wire.*"] });
  f.grant("garden", "bot", { id: "asks", asks: "jo" });
  f.changed();
};
const SHARE = {
  targetKind: "card",
  targetId: "app",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
  who: [{ memberId: "shop" }],
};
const share = (f: Fixture, more: object = {}, who = "bot") => f.op(who, "wire.share", { ...SHARE, ...more });
const app = (f: Fixture, more: object = {}) =>
  f.op("bot", "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver: "site",
    hostnames: ["web.example.com"],
    suggest: { room: "Garden" },
    ...more,
  });
const EVERYBODY = ["maxine", "max2", "owner", "jo", "kim"];
const able = async (f: Fixture, askId: string | undefined, among = EVERYBODY) => {
  const all: string[] = [];
  for (const who of askId ? among : [])
    if (
      (await f.view(who, askId!).catch(() => undefined))?.rows.some(({ actions }) =>
        actions.includes("approve"),
      )
    )
      all.push(who);
  return all;
};
const shares = (
  f: Fixture,
  id: string,
  targetId: string,
  requirements: readonly object[],
  more: object = {},
) => f.shareAll([{ id, who: "bot", targetId, targetKind: "room", requirements, ...more } as never]);
const state = async (f: Fixture, askId: string) => (await f.op("bot", "ask.read", { askId })).data.state;
const made = (f: Fixture) =>
  f.sql.exec("SELECT 1 FROM wires WHERE who='shop' AND target_id='app'").toArray().length;
/** The same call as today: combined approvals are off. */
const today = async (f: Fixture, call: () => Promise<Answer>) => {
  f.flags.enabled = false;
  f.changed();
  const answer = await call();
  const approver =
    answer.askId && f.sql.exec("SELECT approver FROM asks WHERE id=?", answer.askId).one()["approver"];
  if (answer.askId) f.sql.exec("DELETE FROM asks WHERE id=?", answer.askId);
  f.flags.enabled = true;
  f.changed();
  return { answer, approver };
};

describe("a share that asks two people now", () => {
  // Two people have to approve, and the two hold too little to do it.
  const TWO_POOR = [approval("jo"), approval("kim")];
  scenario("wire.share: the open request to an owner ends", async (f) => {
    setUp(f);
    const { askId } = await share(f);
    expect(await able(f, askId)).toEqual(["maxine"]);
    f.sql.exec("DELETE FROM wires WHERE id='asks'");
    shares(f, "two", "garden", TWO_POOR);
    f.changed();
    // Nobody is asked for the same call now.
    expect((await today(f, () => share(f, { level: "use" }))).answer.askId).toBeUndefined();
    expect((await share(f, { level: "use" })).askId).toBeUndefined();
    await f.approve("maxine", askId).catch(() => null);
    await f.settle();
    expect({ state: await state(f, askId!), made: made(f) }).toEqual({ state: "expired", made: 0 });
  });
  scenario("a new app: the open request to an owner ends", async (f) => {
    setUp(f);
    f.sql.exec("DELETE FROM wires WHERE id='jo'");
    f.changed();
    const { askId } = await app(f);
    expect(await able(f, askId)).toEqual(["maxine"]);
    f.sql.exec("DELETE FROM wires WHERE id='asks'");
    shares(f, "two", "garden", TWO_POOR);
    f.changed();
    expect(
      (await app(f, { cardId: "other", key: "other", hostnames: ["other.example.com"] })).askId,
    ).toBeUndefined();
    await f.approve("maxine", askId).catch(() => null);
    const again = await app(f);
    expect({ state: await state(f, askId!), ok: again.ok }).toEqual({ state: "expired", ok: false });
  });
});

describe("no owner where the people of the shares can give all of it together", () => {
  scenario(
    "wire.share: one share asks jo, who holds too little, and another asks two who hold enough",
    async (f) => {
      setUp(f);
      person(f, "ann");
      f.grant("garden", "ann", { id: "anns" });
      f.grant("garden", "kim", { id: "kims" });
      shares(f, "two", "garden", [approval("ann"), approval("kim")]);
      f.changed();
      expect(await able(f, (await share(f)).askId, [...EVERYBODY, "ann"])).toEqual(["kim", "ann"]);
    },
  );
  scenario("a new app: on one of its machines two people can", async (f) => {
    setUp(f);
    person(f, "ann");
    putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
    for (const id of ["attic", "zoo"]) {
      putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
      putMember(f.sql, {
        kind: "leaf",
        id: "m-" + id,
        verifier: "place",
        externalId: id,
        body: { name: id },
      } as never);
      addMemberEdge(f.sql, "label:deploy", "m-" + id);
      f.grant(id, "bot", { id: "asks-" + id, asks: "jo", ...CARD });
    }
    f.grant("garden", "bot", { id: "asks" });
    f.grant("attic", "ann", { id: "anns", ...CARD });
    f.grant("attic", "kim", { id: "kims", ...CARD });
    shares(f, "two", "attic", [approval("ann"), approval("kim")], CARD);
    f.changed();
    const asked = await app(f, { driver: "compose", hostnames: [] });
    expect(await able(f, asked.askId, [...EVERYBODY, "ann"])).toEqual(["kim", "ann"]);
  });
});

describe("whom it asks", () => {
  for (const [what, call] of [
    ["wire.share", share],
    ["a new app", app],
  ] as const)
    scenario(`somebody who can answer, where the first owner is an agent: ${what}`, async (f) => {
      setUp(f);
      const helper = { verifier: "token", externalId: "helper-client" };
      putMember(f.sql, { kind: "leaf", id: "helper", ...helper, body: { name: "helper" } } as never);
      putWire(f.sql, { ...top, id: "a-agent", who: "helper" } as never);
      f.changed();
      const { askId } = await call(f);
      expect(askId).toBeTruthy();
      const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      const agent = await f.as(helper, "ask.answer", yes);
      expect({ people: await able(f, askId), agent: agent.ok, why: agent.error?.message }).not.toMatchObject({
        people: [],
        agent: false,
      });
    });
});

describe("an Undo that gives access back", () => {
  scenario("is not approved by the one who gets the access", async (f) => {
    setUp(f);
    f.grant("garden", "kim", { id: "kims" });
    f.grant("app", "kim", { id: "back", targetKind: "card", level: "use" });
    f.grant("garden", "bot", { id: "asks", asks: "kim" });
    f.changed();
    const { data } = await f.op("owner", "wire.delete", { wireId: "back" });
    const undo = () => f.op("bot", "change.undo", { changeId: data.changeId });
    const old = await today(f, undo);
    const now = await undo();
    const asked = await able(f, now.askId);
    expect({
      asked,
      same: now.askId === undefined && now.error?.message === old.answer.error?.message,
      old: old.approver,
    }).toMatchObject(old.approver ? { asked: [old.approver] } : { same: true });
  });
});

describe("what the caller reads", () => {
  /** Everything that kitshn says to them: the request, the map, History, their inbox and the same call again. */
  const reads = async (f: Fixture, who: string, askId: string, call: () => Promise<Answer>) => {
    const out: Record<string, string> = {
      read: JSON.stringify(await f.op(who, "ask.read", { askId })),
      list: JSON.stringify(await f.op(who, "ask.list", {}).catch(() => null)),
      map: JSON.stringify(await f.op(who, "state.read", {})),
      page: await (await f.page(who, askId)).text(),
      history: await (await f.page(who, "../history")).text(),
      again: JSON.stringify(await call()),
    };
    if (who !== "bot") out["inbox"] = JSON.stringify(await f.identity(who, "inbox", { opened: askId }));
    return out;
  };
  const ENDS: Record<string, (f: Fixture, askId: string) => unknown> = {
    approve: (f, askId) => f.approve("maxine", askId),
    "the owner is one no more": (f) =>
      putWire(f.sql, { ...top, id: "aa-first", who: "maxine", level: "view" } as never),
    "the owner left": (f) => {
      f.sql.exec("DELETE FROM wires WHERE id='aa-first'");
      f.sql.exec("DELETE FROM member_edges WHERE member_id='maxine'");
      f.sql.exec("DELETE FROM members WHERE id='maxine'");
    },
    "the owner takes it back": (f, askId) => f.op("maxine", "ask.cancel", { askId }),
    "a Pause": (f) => f.pause(true),
    "its time is over": (f) => f.advance(25 * HOUR),
  };
  for (const [why, end] of Object.entries(ENDS))
    for (const group of [false, true])
      scenario(`no name of the owner${group ? ", who is a group," : ""} after: ${why}`, async (f) => {
        setUp(f);
        if (group) {
          putMember(f.sql, { kind: "set", id: "the-bosses", body: { name: "Bosses" } } as never);
          addMemberEdge(f.sql, "the-bosses", "maxine");
          putWire(f.sql, { ...top, id: "aa-first", who: "the-bosses" } as never);
        }
        f.grant("garden", "kim", { id: "kims", asks: "jo" });
        f.changed();
        const calls: Record<string, () => Promise<Answer>> = {
          bot: () => share(f),
          kim: () => share(f, { who: [{ memberId: "jo" }] }, "kim"),
          app: () => app(f),
        };
        for (const [key, call] of Object.entries(calls)) {
          const who = key === "app" ? "bot" : key;
          const { askId } = await call();
          expect(askId, key).toBeTruthy();
          for (const when of ["open", "over"]) {
            if (when === "over") {
              await end(f, askId!);
              f.changed();
              await f.settle().catch(() => null);
            }
            for (const [where, text] of Object.entries(await reads(f, who, askId!, call)))
              expect(text, `${key}, ${when}: ${where}`).not.toMatch(/maxine|bosses|aa-first|as-if:/i);
          }
          if (why === "a Pause") f.pause(false);
          if (!getWire(f.sql, "aa-first") || why.includes("no more") || why.includes("time")) break;
        }
      });
});

scenario(
  "a call that somebody else sends finds nothing of the request, and the share is made once",
  async (f) => {
    setUp(f);
    const { askId } = await share(f);
    await f.approve("maxine", askId);
    await Promise.all([f.settle(), share(f), share(f)]);
    await f.settle();
    expect(made(f)).toBe(1);
    // Removed by an owner, it does not come back on the same yes.
    f.sql.exec("DELETE FROM wires WHERE who='shop'");
    f.changed();
    const next = await share(f);
    expect({ made: made(f), other: next.askId !== undefined && next.askId !== askId }).toEqual({
      made: 0,
      other: true,
    });
  },
);

describe("a repository that asks for a new app", () => {
  const more = {
    cardId: undefined,
    key: "app",
    driver: "site",
    hostnames: ["web.example.com"],
    suggest: { room: "Garden" },
  };
  scenario("reads no name of an owner", async (f) => {
    setUp(f);
    person(f, "kim", "Kimberley");
    f.grant("garden", "shop", { id: "shops", asks: "kim" });
    f.changed();
    const { cardId: _, ...input } = more;
    const call = () => f.run("9001", undefined, { name: "deploy.ensure_card", input });
    const old = await today(f, call);
    expect(old.answer.askId, JSON.stringify(old.answer)).toBeTruthy();
    const { askId } = await call();
    expect(await able(f, askId)).toEqual(["maxine"]);
    const text = JSON.stringify(
      (await f.run("9001", undefined, { name: "ask.read", input: { askId } })).data,
    );
    const at = text.search(/maxine|kimberley|"kim"/i);
    expect(at < 0 ? "" : text.slice(Math.max(0, at - 90), at + 60)).toBe("");
  });
});
