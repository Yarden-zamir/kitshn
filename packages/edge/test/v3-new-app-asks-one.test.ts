// A new app whose approver is a group, or cannot give everything. One yes must come from somebody who holds all of it:
// the people of the share who do, or else one owner. The caller learns only that it is an owner.
import { describe, expect } from "vitest";
import { addMemberEdge, getCard, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Answer, type Fixture, TWO, approval, scenario } from "./two-approvals.ts";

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
const ZONE = "zone-example_com";
/** Maxine is the owner whom kitshn asks first, and "owner" comes after. kim controls Garden, and bot may ask kim there. */
const setUp = (f: Fixture, asks = "kim") => {
  f.unshare();
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  const max = {
    kind: "leaf",
    verifier: "person",
    externalId: "maxine@example.com",
    body: { name: "Maxine" },
  };
  putMember(f.sql, { id: "maxine", ...max } as never);
  putWire(f.sql, { ...top, id: "aa-first", who: "maxine" } as never);
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } } as never);
  for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
  f.grant("garden", "kim", { id: "kims" });
  f.grant("garden", "bot", { id: "asks", asks });
  f.changed();
};
const machines = (f: Fixture, ...ids: string[]) => {
  putMember(f.sql, { kind: "set", id: "label:deploy", body: { name: "Deploy machines" } } as never);
  for (const id of ids) {
    putCard(f.sql, card(id, { roomId: "shed", capabilities: { place: { name: id } } }));
    putMember(f.sql, {
      kind: "leaf",
      id: "m-" + id,
      verifier: "place",
      externalId: id,
      body: { name: id },
    } as never);
    addMemberEdge(f.sql, "label:deploy", "m-" + id);
  }
};
const app = (f: Fixture, more: object = {}, who = "bot") =>
  f.op(who, "deploy.ensure_card", {
    cardId: "web",
    key: "app",
    driver: "site",
    hostnames: ["web.example.com"],
    suggest: { room: "Garden" },
    ...more,
  });
/** Who can say yes on the page, of everybody here. */
const asked = async (f: Fixture, answer: Answer) => {
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
  const all: string[] = [];
  for (const who of ["maxine", "owner", "jo", "kim"])
    if ((await f.view(who, answer.askId!))?.rows.some(({ actions }) => actions.includes("approve")))
      all.push(who);
  return all;
};
const made = (f: Fixture) => f.sql.exec("SELECT place_id place FROM cards WHERE id='web'").toArray()[0];

describe("whom it asks", () => {
  scenario("a group: the one of its people who can give all of it", async (f) => {
    setUp(f, "team");
    f.grant(ZONE, "kim", { id: "zone", ...CARD });
    f.changed();
    const first = await app(f);
    expect(await asked(f, first)).toEqual(["kim"]);
    expect(await f.approve("kim", first.askId)).toEqual({ accepted: true });
    expect(await app(f)).toMatchObject({ ok: true, data: { created: true } });
  });
  scenario("a group that can give it only together: an owner", async (f) => {
    setUp(f, "team");
    f.grant(ZONE, "jo", { id: "zone", ...CARD });
    f.changed();
    expect(await asked(f, await app(f))).toEqual(["maxine"]);
  });
  scenario("somebody who cannot give the address: an owner, whose yes makes the app", async (f) => {
    setUp(f);
    const first = await app(f);
    expect(await asked(f, first)).toEqual(["maxine"]);
    expect((await app(f)).askId).toBe(first.askId);
    expect(await f.approve("maxine", first.askId)).toEqual({ accepted: true });
    expect(await app(f)).toMatchObject({ ok: true, data: { created: true } });
    expect(f.requests()).toEqual(["consumed"]);
  });
  scenario("somebody who controls nothing any more: an owner", async (f) => {
    setUp(f);
    f.sql.exec("DELETE FROM wires WHERE id='kims'");
    f.changed();
    expect(await asked(f, await app(f))).toEqual(["maxine"]);
  });
  scenario("the approver comes before an owner, on the machine that they can give", async (f) => {
    setUp(f);
    machines(f, "attic", "zoo");
    f.grant("zoo", "kim", { id: "machine", ...CARD });
    f.changed();
    const compose = { driver: "compose", hostnames: [] };
    f.grant(ZONE, "kim", { id: "zone", ...CARD });
    f.changed();
    const first = await app(f, compose);
    expect(await asked(f, first)).toEqual(["kim"]);
    expect(await f.approve("kim", first.askId)).toEqual({ accepted: true });
    expect(await app(f, compose)).toMatchObject({ ok: true });
    expect(made(f)).toEqual({ place: "zoo" });
  });
  scenario("no machine of the approver: an owner", async (f) => {
    setUp(f);
    machines(f, "attic");
    f.changed();
    expect(await asked(f, await app(f, { driver: "compose", hostnames: [] }))).toEqual(["maxine"]);
  });
  for (const all of [true, false])
    scenario(
      `a suggested share ${all ? "that both of a group" : "that only one of them"} can give`,
      async (f) => {
        setUp(f, "team");
        f.grant("garden", "jo", { id: "jos", ...(all ? {} : { ops: ["deploy.*"] }) });
        for (const who of ["jo", "kim"]) f.grant(ZONE, who, { id: "zone-" + who, ...CARD });
        f.changed();
        const wires = [{ who: { kind: "everyone" }, level: "view" }];
        const first = await app(f, { suggest: { room: "Garden", wires } });
        expect(await asked(f, first)).toEqual(["jo", "kim"]);
        const page = (await f.view("jo", first.askId!))!.effects.join("\n");
        expect(page.includes("it gives more than the deploy holds there")).toBe(!all);
        expect(await f.approve("jo", first.askId)).toEqual({ accepted: true });
        expect(await app(f, { suggest: { room: "Garden", wires } })).toMatchObject({ ok: true });
        const shares = f.sql.exec("SELECT 1 FROM wires WHERE who='everyone' AND target_id='web'").toArray();
        expect(shares).toHaveLength(all ? 1 : 0);
      },
    );
  scenario("the next owner, where a share says that Maxine approves no request of their own", async (f) => {
    setUp(f);
    putMember(f.sql, { kind: "identity", id: "account", body: { name: "Max" } } as never);
    for (const id of ["maxine", "bot"]) addMemberEdge(f.sql, "account", id);
    f.shareAll([
      {
        id: "strict",
        who: "bot",
        targetId: "shed",
        targetKind: "room",
        requirements: [{ kind: "approval", memberId: "maxine", self: false }],
      } as never,
    ]);
    f.changed();
    expect(await asked(f, await app(f))).toEqual(["owner"]);
  });
  scenario("a service, where another person decides about running things on its machine: both", async (f) => {
    setUp(f);
    machines(f, "attic");
    f.grant("attic", "jo", { id: "jos", ...CARD });
    f.grant("attic", "bot", { id: "machine", asks: "jo", ...CARD });
    f.changed();
    const service = { driver: "service", hostnames: [] };
    const first = await app(f, service);
    expect(await asked(f, first)).toEqual(["jo", "kim"]);
    expect(await f.approve("kim", first.askId)).toEqual({ accepted: true });
    expect((await app(f, service)).ok).toBe(false);
    expect(await f.approve("jo", first.askId)).toEqual({ accepted: true });
    expect(await app(f, service)).toMatchObject({ ok: true, data: { placeId: "attic" } });
  });
  scenario("nobody for a service on a machine where the caller may ask for nothing", async (f) => {
    setUp(f);
    machines(f, "attic");
    f.changed();
    expect(await app(f, { driver: "service", hostnames: [] })).toMatchObject({ error: { code: "refused" } });
    expect(f.requests()).toEqual([]);
  });
  scenario("nobody for somebody without a share there", async (f) => {
    setUp(f);
    const answer = await app(f, {}, "jo");
    expect(answer.askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  });
});

describe("nobody gets a new right to ask", () => {
  for (const asks of [TWO, [approval("owner")]])
    for (const machine of ["attic", "both"])
      scenario(`a share of ${machine} that asks ${asks.length}, and none of the Room: refused`, async (f) => {
        setUp(f);
        machines(f, "attic", "zoo");
        f.sql.exec("DELETE FROM wires WHERE id='asks'");
        const on = machine === "both" ? ["attic", "zoo"] : [machine];
        f.shareAll(
          on.map((targetId) => ({ id: "m-" + targetId, who: "bot", targetId, ...CARD, requirements: asks })),
        );
        for (const id of on) f.grant(id, "jo", { id: "jo-" + id, ...CARD });
        f.changed();
        const answers = [];
        for (const on of [false, true]) {
          f.flags.enabled = on;
          f.changed();
          const answer = await app(f, { driver: "compose", hostnames: [] });
          expect(answer.askId, JSON.stringify(answer)).toBeUndefined();
          answers.push(answer.ok);
        }
        expect(answers).toEqual([false, false]);
        expect(f.requests()).toEqual([]);
      });
  scenario("two shares that ask two people for the Room and the address: refused as before", async (f) => {
    setUp(f);
    f.grant(ZONE, "bot", { id: "asks2", asks: "jo", ...CARD });
    const answers = [];
    for (const on of [false, true]) {
      f.flags.enabled = on;
      f.changed();
      answers.push(await app(f));
    }
    expect(answers[0]).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(answers[1]).toEqual(answers[0]);
    expect(f.requests()).toEqual([]);
  });
  const SHARES: Record<string, (f: Fixture) => void> = {
    "a machine only": (f) => f.grant("attic", "bot", { id: "asks", asks: "kim", ...CARD }),
    "an address only": (f) => f.grant(ZONE, "bot", { id: "asks", asks: "kim", ...CARD }),
    "both, and no Room": (f) => {
      f.grant("attic", "bot", { id: "asks", asks: "kim", ...CARD });
      f.grant(ZONE, "bot", { id: "asks2", asks: "kim", ...CARD });
    },
  };
  for (const [what, share] of Object.entries(SHARES))
    for (const driver of ["site", "compose", "service"])
      scenario(`a share of ${what}: a new ${driver} is refused as before`, async (f) => {
        setUp(f);
        machines(f, "attic");
        for (const on of ["attic", ZONE]) f.grant(on, "kim", { id: "kim-" + on, ...CARD });
        f.sql.exec("DELETE FROM wires WHERE id='asks'");
        share(f);
        const more = { driver, ...(driver === "service" ? { hostnames: [] } : {}) };
        for (const [room, target] of [
          ["Garden", "garden"],
          ["No such Room", "private"],
        ]) {
          const { askId, error } = await app(f, { ...more, suggest: { room } });
          expect(askId, JSON.stringify(error)).toBeUndefined();
          expect(error!.message).toContain(`needs control on room:${target}`);
          expect(error!.message.match(/card:attic/g)?.length ?? 0).toBeLessThan(2);
        }
        expect(f.requests()).toEqual([]);
        expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
      });
});

describe("the shares of the recipe, with an owner in place", () => {
  const wires = [{ who: { kind: "email", email: "new@else.example" }, level: "view" }];
  const more = { suggest: { room: "Garden", wires } };
  const added = (f: Fixture) =>
    f.sql.exec("SELECT 1 FROM members WHERE external_id='new@else.example'").toArray().length;
  scenario("a new address: the owner may add people, so it gets the share", async (f) => {
    setUp(f);
    const first = await app(f, more);
    expect(await asked(f, first)).toEqual(["maxine"]);
    expect(added(f)).toBe(0);
    expect(await f.approve("maxine", first.askId)).toEqual({ accepted: true });
    expect(await app(f, more)).toMatchObject({ ok: true, data: { created: true, skipped: [] } });
    expect(added(f)).toBe(1);
  });
  scenario("an owner whose own share needs a passkey: the page says that the share stays out", async (f) => {
    setUp(f);
    putWire(f.sql, { ...top, id: "aa-first", who: "maxine", needsPasskey: true } as never);
    f.changed();
    const first = await app(f, more);
    expect(await asked(f, first)).toEqual(["maxine"]);
    const page = (await f.view("maxine", first.askId!))!;
    expect(page.effects.join("\n")).toContain("a new Member needs control on kitshn");
    // Their yes needs the passkey too, so one without it makes nothing.
    expect(await f.approve("maxine", first.askId).catch(() => null)).not.toEqual({ accepted: true });
    expect((await app(f, more)).askId).toBe(first.askId);
    expect(added(f)).toBe(0);
  });
});

describe("an open request keeps its machine, and ends with it", () => {
  const compose = { driver: "compose", hostnames: ["web.example.com"] };
  const CHANGES: Record<string, (f: Fixture) => unknown> = {
    "it is gone": (f) => f.sql.exec("DELETE FROM cards WHERE id='attic'"),
    "it is no machine for deploys any more": (f) =>
      f.sql.exec("DELETE FROM member_edges WHERE member_id='m-attic'"),
    "somebody else controls it now": (f) => {
      f.sql.exec("DELETE FROM wires WHERE id='on-attic'");
      f.grant("attic", "jo", { id: "jos", ...CARD });
    },
  };
  for (const [why, change] of Object.entries(CHANGES))
    scenario(`when ${why}`, async (f) => {
      setUp(f);
      machines(f, "attic", "zoo");
      f.grant(ZONE, "kim", { id: "zone", ...CARD });
      f.grant("attic", "kim", { id: "on-attic", ...CARD });
      f.changed();
      const first = await app(f, compose);
      expect(await asked(f, first)).toEqual(["kim"]);
      f.grant("zoo", "kim", { id: "on-zoo", ...CARD });
      f.changed();
      expect((await app(f, compose)).askId).toBe(first.askId);
      expect((await f.view("kim", first.askId!))!.effects.join()).toContain("attic");
      await change(f);
      f.changed();
      expect((await f.op("bot", "ask.read", { askId: first.askId })).data).toMatchObject({
        state: "expired",
      });
      expect(await f.approve("kim", first.askId).catch(() => null)).not.toEqual({ accepted: true });
      const next = await app(f, compose);
      expect(next.askId).not.toBe(first.askId);
      expect(await asked(f, next)).toEqual(["kim"]);
      expect(await f.approve("kim", next.askId)).toEqual({ accepted: true });
      expect(await app(f, compose)).toMatchObject({ ok: true, data: { placeId: "zoo" } });
    });
});

scenario("the caller can do nothing more while it is open, and after it", async (f) => {
  setUp(f);
  const OTHERS: Record<string, readonly [string, object]> = {
    "another Room": ["room.rename", { roomId: "shed", name: "X" }],
    "a card elsewhere": ["card.set_tags", { cardId: "box", tags: ["x"] }],
    "a new Member": ["member.set", { memberId: null, kind: "set", name: "X" }],
    "a share of everything": ["wire.share", { ...top, who: [{ memberId: "bot" }] }],
    "the map": ["state.read", {}],
  };
  const all = async () => {
    const out: Record<string, unknown> = {};
    for (const [what, [op, input]] of Object.entries(OTHERS)) {
      const { ok, error, askId, data } = await f.op("bot", op, input);
      out[what] = [ok, error, askId !== undefined, op === "state.read" && [data.rooms, data.wires]];
    }
    return out;
  };
  const rights = () =>
    f.sql
      .exec("SELECT id FROM wires ORDER BY id")
      .toArray()
      .map(({ id }) => id);
  const [before, had] = [await all(), rights()];
  const { askId } = await app(f);
  expect(await all()).toEqual(before);
  const owner = await f.op("maxine", "state.read", {});
  expect(JSON.stringify(owner.data)).not.toContain("as-if:");
  await f.approve("maxine", askId);
  expect(await all()).toEqual(before);
  expect(await app(f)).toMatchObject({ ok: true });
  expect(await all()).toEqual(before);
  // Only control of its own app came with it.
  expect(rights().filter((id) => !had.includes(id))).toEqual([expect.stringMatching(/^w:.+:deploy:bot$/)]);
  // The next app asks anew.
  const next = await app(f, { cardId: "other", key: "other", hostnames: ["other.example.com"] });
  expect(await asked(f, next)).toEqual(["maxine"]);
  expect(next.askId).not.toBe(askId);
});

describe("it ends", () => {
  const CHANGES: Record<string, readonly [(f: Fixture) => unknown, string[] | null]> = {
    "its owner controls not everything any more": [
      (f) => putWire(f.sql, { ...top, id: "aa-first", who: "maxine", ops: ["deploy.*"] } as never),
      ["owner"],
    ],
    "kim holds enough now": [(f) => f.grant(ZONE, "kim", { id: "zone", ...CARD }), ["kim"]],
    "the share asks somebody else who holds enough": [
      (f) => f.grant("garden", "bot", { id: "asks", asks: "owner" }),
      ["owner"],
    ],
    "its shares ask people who can give all of it together": [
      (f) => {
        f.shareWith("jo", { targetId: ZONE });
        f.share(TWO, { targetId: ZONE, level: "use", ...CARD });
      },
      ["owner", "jo", "kim"],
    ],
    "the caller has no share any more": [(f) => f.sql.exec("DELETE FROM wires WHERE id='asks'"), null],
  };
  for (const [why, [change, next]] of Object.entries(CHANGES))
    scenario(`when ${why}`, async (f) => {
      setUp(f);
      const { askId } = await app(f);
      await change(f);
      f.changed();
      expect((await f.op("bot", "ask.read", { askId })).data).toMatchObject({ state: "expired" });
      expect(await f.approve("maxine", askId).catch(() => null)).not.toEqual({ accepted: true });
      const again = await app(f);
      if (next) expect(await asked(f, again)).toEqual(next);
      else expect(again.askId).toBeUndefined();
      expect(made(f)).toBeUndefined();
    });
});

scenario('the caller reads "an owner", and no name and no ID', async (f) => {
  setUp(f);
  const seen: string[] = [];
  const first = await app(f);
  const look = async () => {
    for (const read of [
      f.op("bot", "ask.read", { askId: first.askId }),
      f.op("bot", "state.read", {}),
      app(f),
    ])
      seen.push(JSON.stringify(await read));
    seen.push(await (await f.page("bot", first.askId!)).text());
    seen.push(await (await f.page("bot", "../history")).text());
  };
  seen.push(JSON.stringify(first));
  await look();
  await f.approve("maxine", first.askId);
  await look();
  for (const text of seen) expect(text).not.toMatch(/maxine|aa-first|as-if:/i);
  expect(seen[1]).toContain('"approverName":"an owner"');
});

scenario("32 open requests of one caller", async (f) => {
  setUp(f);
  const send = (n: number) =>
    app(f, { cardId: "web-" + n, key: "app" + n, hostnames: [`w${n}.example.com`] });
  for (let n = 1; n <= 32; n++) expect((await send(n)).askId, String(n)).toBeTruthy();
  expect(await send(33)).toMatchObject({ ok: false, error: { code: "refused" } });
  expect(f.requests()).toHaveLength(32);
});

scenario("a request from before stops nobody from asking anew", async (f) => {
  setUp(f, "team");
  f.grant(ZONE, "kim", { id: "zone", ...CARD });
  f.flags.enabled = false;
  f.changed();
  const first = await app(f);
  expect(first.askId).toBeTruthy();
  f.flags.enabled = true;
  f.changed();
  const again = await app(f);
  expect(again.askId).toBeTruthy();
  expect(again.askId).not.toBe(first.askId);
  const yes = { askId: again.askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("kim", "ask.answer", yes)).toMatchObject({ ok: true });
  expect(await app(f)).toMatchObject({ ok: true, data: { created: true } });
  expect(f.requests()).toEqual(["consumed"]);
});

scenario(
  "the update ends a request from before, and tells whoever asked to send the call again",
  async (f) => {
    setUp(f, "team");
    f.grant(ZONE, "kim", { id: "zone", ...CARD });
    f.flags.enabled = false;
    f.changed();
    const { askId } = await app(f);
    f.flags.enabled = true;
    f.update();
    const read = async (who: string) => (await f.op(who, "ask.read", { askId })).data;
    expect(await read("bot")).toMatchObject({
      state: "expired",
      next: expect.stringContaining("Send the same call again"),
      nextAction: { kind: "resubmit", reason: "changed" },
    });
    expect(await read("kim")).toMatchObject({ state: "expired", nextAction: { kind: "stop" } });
    const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("kim", "ask.answer", yes)).toMatchObject({ ok: false });
    expect((await app(f)).askId).not.toBe(askId);
  },
);

scenario(
  "an open request that kitshn cannot read ends too, gives nothing, and stops no update",
  async (f) => {
    setUp(f, "team");
    f.grant(ZONE, "kim", { id: "zone", ...CARD });
    f.flags.enabled = false;
    f.changed();
    const { askId } = await app(f);
    f.sql.exec("UPDATE asks SET spec='{}' WHERE id=?", askId!);
    f.flags.enabled = true;
    f.update();
    expect(f.sql.exec("SELECT state FROM asks WHERE id=?", askId!).one()).toEqual({ state: "expired" });
    const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect(await f.op("kim", "ask.answer", yes)).toMatchObject({ ok: false });
    expect(await app(f)).toMatchObject({ ok: false, askId: expect.any(String) });
  },
);

scenario("a yes that kitshn cannot read runs nothing", async (f) => {
  setUp(f, "team");
  f.grant(ZONE, "kim", { id: "zone", ...CARD });
  f.flags.enabled = false;
  f.changed();
  const { askId } = await app(f);
  const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("kim", "ask.answer", yes)).toMatchObject({ ok: true });
  f.sql.exec("UPDATE asks SET spec='{}' WHERE id=?", askId!);
  f.flags.enabled = true;
  f.update();
  expect((await app(f)).ok).toBe(false);
  expect(getCard(f.sql, "web")).toBeNull();
});

scenario("the update leaves a request alone where combined approvals are off", async (f) => {
  setUp(f, "team");
  f.grant(ZONE, "kim", { id: "zone", ...CARD });
  f.flags.enabled = false;
  f.changed();
  const { askId } = await app(f);
  f.update();
  expect((await f.op("bot", "ask.read", { askId })).data).toMatchObject({ state: "pending" });
});
