// The one person of a share holds too little for what a call shares, or may not add the new address. Then kitshn asks one
// owner for exactly this call. The caller has no share that names them, and learns nothing about them.
import { describe, expect } from "vitest";
import { addMemberEdge, getWire, putMember, putWire } from "../src/v3/db/store.ts";
import { type Answer, type Fixture, HOUR, TWO, approval, scenario } from "./two-approvals.ts";

const top = {
  targetKind: "room",
  targetId: "kitshn",
  level: "control",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
};
/** Maxine is the owner whom kitshn asks first, and "owner" comes after. bot may ask jo, who may share and holds nothing else. */
const setUp = (f: Fixture, jo: object = { ops: ["wire.*"] }) => {
  f.unshare();
  const max = {
    kind: "leaf",
    verifier: "person",
    externalId: "maxine@example.com",
    body: { name: "Maxine" },
  };
  putMember(f.sql, { id: "maxine", ...max } as never);
  putWire(f.sql, { ...top, id: "aa-first", who: "maxine" } as never);
  f.grant("garden", "jo", { id: "jo", ...jo });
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
const share = (f: Fixture, more: object = {}) => f.op("bot", "wire.share", { ...SHARE, ...more });
const made = (f: Fixture, who = "shop") =>
  f.sql.exec("SELECT 1 FROM wires WHERE who=? AND target_id='app'", who).toArray().length;
/** Who can say yes on the page, of everybody here. */
const asks = async (f: Fixture, { askId }: Answer) => {
  expect(askId).toBeTruthy();
  const all: string[] = [];
  for (const who of ["maxine", "owner", "jo", "kim"])
    if ((await f.view(who, askId!))?.rows.some(({ actions }) => actions.includes("approve"))) all.push(who);
  return all;
};

describe("whom it asks", () => {
  scenario("the first owner who can give it, and their yes makes the share", async (f) => {
    setUp(f);
    const asked = await share(f);
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
    expect(await asks(f, asked)).toEqual(["maxine"]);
    expect((await share(f)).askId).toBe(asked.askId);
    expect(await f.approve("maxine", asked.askId)).toEqual({ accepted: true });
    await f.settle();
    expect(made(f)).toBe(1);
    expect(await share(f)).toMatchObject({ ok: true });
    expect(f.requests()).toEqual(["consumed"]);
  });
  for (const [what, jo] of [
    ["jo may share, and not add people", {}],
    ["the caller shares alone, and may not add people", null],
  ] as const)
    scenario(`a new address: ${what}`, async (f) => {
      setUp(f, jo ?? {});
      if (jo === null) f.grant("garden", "bot", { id: "asks" });
      f.changed();
      const who = [{ create: { verifier: "person", externalId: "new@else.example" } }];
      const asked = await share(f, { who, level: "view" });
      expect(await asks(f, asked)).toEqual(["maxine"]);
      expect(await f.approve("maxine", asked.askId)).toEqual({ accepted: true });
      await f.settle();
      expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='new@else.example'").toArray()).toHaveLength(
        1,
      );
    });
  /** bot is a token of Maxine. */
  const hers = (f: Fixture) => {
    putMember(f.sql, { kind: "identity", id: "account", body: { name: "Max" } } as never);
    for (const id of ["maxine", "bot"]) addMemberEdge(f.sql, "account", id);
  };
  scenario("an owner for their own token, as a share allows it unless it says no", async (f) => {
    setUp(f);
    hers(f);
    f.changed();
    expect(await asks(f, await share(f))).toEqual(["maxine"]);
  });
  scenario("the next owner, where a share says that Maxine approves no request of their own", async (f) => {
    setUp(f);
    hers(f);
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
    expect(await asks(f, await share(f))).toEqual(["owner"]);
  });
  // The share of the token asks the Admins, and nobody of them for a request of their own.
  for (const [what, prepare] of [
    ["is a person in that group", () => {}],
    [
      "is a group with that person",
      (f: Fixture) => {
        putMember(f.sql, { kind: "set", id: "owners", body: { name: "Owners" } } as never);
        addMemberEdge(f.sql, "owners", "maxine");
        putWire(f.sql, { ...top, id: "aa-first", who: "owners" } as never);
      },
    ],
    [
      "is in that group with another login of theirs",
      (f: Fixture) => {
        f.sql.exec("DELETE FROM member_edges WHERE set_id='admins' AND member_id='maxine'");
        putMember(f.sql, {
          id: "max2",
          kind: "leaf",
          verifier: "person",
          externalId: "max2@example.com",
          body: {},
        } as never);
        addMemberEdge(f.sql, "account", "max2");
        addMemberEdge(f.sql, "admins", "max2");
      },
    ],
  ] as const)
    scenario(`the next owner, where the share says no to a group and the owner ${what}`, async (f) => {
      setUp(f);
      hers(f);
      f.sql.exec("DELETE FROM wires WHERE id='asks'");
      putMember(f.sql, { kind: "set", id: "admins", body: { name: "Admins" } } as never);
      for (const id of ["maxine", "jo"]) addMemberEdge(f.sql, "admins", id);
      f.shareAll([
        {
          id: "asks-admins",
          who: "bot",
          targetId: "garden",
          targetKind: "room",
          requirements: [{ kind: "approval", memberId: "admins", self: false }],
        } as never,
      ]);
      prepare(f);
      f.changed();
      expect(await asks(f, await share(f))).toEqual(["owner"]);
    });
  scenario("somebody who can answer, where the first owner is an agent", async (f) => {
    setUp(f);
    putMember(f.sql, {
      id: "robot",
      kind: "leaf",
      verifier: "token",
      externalId: "robot-client",
      body: {},
    } as never);
    putWire(f.sql, { ...top, id: "a-agent", who: "robot" } as never);
    f.changed();
    expect(await asks(f, await share(f))).toEqual(["maxine"]);
  });
  scenario("no owner, where another share asks two people who can give it together", async (f) => {
    setUp(f);
    putMember(f.sql, {
      id: "ann",
      kind: "leaf",
      verifier: "person",
      externalId: "ann@example.com",
      body: { name: "Ann" },
    } as never);
    for (const who of ["ann", "kim"]) f.grant("garden", who, { id: "holds-" + who });
    const first = await share(f);
    expect(await asks(f, first)).toEqual(["maxine"]);
    const requirements = [approval("ann"), approval("kim")];
    f.shareAll([{ id: "two", who: "bot", targetId: "garden", targetKind: "room", requirements }]);
    f.changed();
    // The open one ends, and the next call asks the two.
    expect((await f.op("bot", "ask.read", { askId: first.askId })).data).toMatchObject({ state: "expired" });
    const next = await share(f);
    expect(await asks(f, next)).toEqual(["kim"]);
    await f.approve("maxine", next.askId).catch(() => null);
    await f.approve("kim", next.askId);
    await f.settle();
    expect(made(f)).toBe(0);
    await f.approve("ann", next.askId);
    await f.settle();
    expect(made(f)).toBe(1);
  });
  scenario(
    "a new address and a group: the one of its people who may add people, and then an owner",
    async (f) => {
      setUp(f, {});
      putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } } as never);
      for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
      f.grant("garden", "kim", { id: "kims" });
      f.grant("garden", "bot", { id: "asks", asks: "team" });
      putWire(f.sql, { ...top, id: "adds", who: "kim", ops: ["member.*"] } as never);
      f.changed();
      const who = [{ create: { verifier: "person", externalId: "new@else.example" } }];
      const first = await share(f, { who, level: "view" });
      expect(await asks(f, first)).toEqual(["kim"]);
      // Kim may not add people any more, so the request ends, and an owner is asked.
      f.sql.exec("DELETE FROM wires WHERE id='adds'");
      f.changed();
      expect((await f.op("bot", "ask.read", { askId: first.askId })).data).toMatchObject({
        state: "expired",
      });
      const next = await share(f, { who, level: "view" });
      expect(await asks(f, next)).toEqual(["maxine"]);
      // And back: whoever a share names comes before an owner.
      putWire(f.sql, { ...top, id: "adds", who: "kim", ops: ["member.*"] } as never);
      f.changed();
      expect((await f.op("bot", "ask.read", { askId: next.askId })).data).toMatchObject({ state: "expired" });
      const last = await share(f, { who, level: "view" });
      expect(await f.approve("kim", last.askId)).toEqual({ accepted: true });
      await f.settle();
      expect(f.sql.exec("SELECT 1 FROM members WHERE external_id='new@else.example'").toArray()).toHaveLength(
        1,
      );
    },
  );
  /** bot may ask the team of jo and kim, and only kim may add people. */
  const team = (f: Fixture, self = true) => {
    setUp(f, {});
    putMember(f.sql, { kind: "set", id: "team", body: { name: "The team" } } as never);
    for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
    f.grant("garden", "kim", { id: "kims" });
    f.sql.exec("DELETE FROM wires WHERE id='asks'");
    const requirements = [{ kind: "approval", memberId: "team", self }];
    f.shareAll([{ id: "asks", who: "bot", targetId: "garden", targetKind: "room", requirements } as never]);
    putWire(f.sql, { ...top, id: "adds", who: "kim", ops: ["member.*"] } as never);
    f.changed();
  };
  const NEW = { who: [{ create: { verifier: "person", externalId: "new@else.example" } }], level: "view" };
  scenario(
    "a new address and a group: the caller reads the group, and only who can say yes hears of it",
    async (f) => {
      team(f);
      f.told.length = 0;
      const { askId } = await share(f, NEW);
      expect(f.told).toEqual(["kim"]);
      expect((await f.view("kim", askId!))!.rows.map(({ label }) => label)).toEqual(["The team"]);
      const read = JSON.stringify((await f.op("bot", "ask.read", { askId })).data);
      expect(read).toContain('"approverName":"The team"');
      expect(read).not.toMatch(/an owner|maxine/i);
      expect(await f.approve("jo", askId).catch(() => null)).not.toEqual({ accepted: true });
      expect(await f.approve("kim", askId)).toEqual({ accepted: true });
    },
  );
  for (const self of [true, false])
    scenario(
      `the one of the group for their own token, where the share ${self ? "allows" : "forbids"} it`,
      async (f) => {
        team(f, self);
        putMember(f.sql, { kind: "identity", id: "account", body: { name: "Kim" } } as never);
        for (const id of ["kim", "bot"]) addMemberEdge(f.sql, "account", id);
        f.changed();
        f.told.length = 0;
        expect(await asks(f, await share(f, NEW))).toEqual([self ? "kim" : "maxine"]);
        expect(f.told).toEqual([self ? "kim" : "maxine"]);
      },
    );
  scenario("nobody, where no owner can give it", async (f) => {
    setUp(f);
    // Both need an approval themselves now.
    putWire(f.sql, { ...top, id: "aa-first", who: "maxine", asks: "owner" } as never);
    hers(f);
    addMemberEdge(f.sql, "account", "owner");
    f.shareAll([
      {
        id: "strict",
        who: "bot",
        targetId: "shed",
        targetKind: "room",
        requirements: [{ kind: "approval", memberId: "owner", self: false }],
      } as never,
    ]);
    f.changed();
    const answer = await share(f);
    expect(answer).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(answer.askId).toBeUndefined();
    expect(JSON.stringify(answer)).not.toMatch(/maxine|"owner"/i);
    expect(f.requests()).toEqual([]);
  });
  scenario("nobody for somebody without a share, or whose share asks two people", async (f) => {
    setUp(f);
    expect((await f.op("kim", "wire.share", SHARE)).askId).toBeUndefined();
    f.sql.exec("DELETE FROM wires WHERE id='asks'");
    f.shareAll([{ id: "two", who: "bot", targetId: "garden", targetKind: "room", requirements: TWO }]);
    f.changed();
    expect((await share(f)).askId).toBeUndefined();
    expect(f.requests()).toEqual([]);
  });
});

describe("it is good for this one call only", () => {
  const OTHERS: Record<string, readonly [string, object]> = {
    "another share": ["wire.share", { ...SHARE, targetId: "box" }],
    "the same share to somebody else": [
      "wire.share",
      { ...SHARE, who: [{ memberId: "kim" }], targetId: "box" },
    ],
    "a share of everything": ["wire.share", { ...SHARE, targetKind: "room", targetId: "kitshn" }],
    "a new Member": [
      "member.set",
      { memberId: null, kind: "leaf", name: "X", verifier: "person", externalId: "x@else.example" },
    ],
    "another Room": ["room.rename", { roomId: "shed", name: "X" }],
    "a card there": ["card.set_tags", { cardId: "box", tags: ["x"] }],
    "a Pause": ["pause.set", { paused: true }],
    "the map": ["state.read", {}],
  };
  scenario("the caller can do nothing more while it is open, and after it", async (f) => {
    setUp(f);
    const all = async () => {
      const out: Record<string, unknown> = {};
      for (const [what, [op, input]] of Object.entries(OTHERS)) {
        const { ok, error, askId, data } = await f.op("bot", op, input);
        out[what] = [
          ok,
          error,
          askId !== undefined,
          op === "state.read" && [data.rooms, data.cards, data.wires],
        ];
      }
      return out;
    };
    const rights = () =>
      f.sql
        .exec("SELECT id FROM wires ORDER BY id")
        .toArray()
        .map(({ id }) => id);
    const [before, had] = [await all(), rights()];
    const { askId } = await share(f);
    expect(await all()).toEqual(before);
    expect(rights()).toEqual(had);
    // No list of access has it, also not the one of an owner.
    const owner = await f.op("maxine", "state.read", {});
    expect(JSON.stringify(owner.data)).not.toContain("as-if:");
    await f.approve("maxine", askId);
    await f.settle();
    expect(made(f)).toBe(1);
    expect(await all()).toEqual(before);
    expect(rights()).toHaveLength(had.length + 1);
  });
});

describe("it ends", () => {
  const CHANGES: Record<string, (f: Fixture) => unknown> = {
    "its owner controls not everything any more": (f) =>
      putWire(f.sql, { ...top, id: "aa-first", who: "maxine", ops: ["wire.*", "member.*"] } as never),
    "the share of its owner is over": (f) => {
      putWire(f.sql, { ...top, id: "aa-first", who: "maxine", endsAt: Date.now() + HOUR } as never);
      f.advance(2 * HOUR);
    },
    "its owner needs an approval": (f) =>
      putWire(f.sql, { ...top, id: "aa-first", who: "maxine", asks: "owner" } as never),
    "jo holds enough now": (f) => f.grant("garden", "jo", { id: "jo" }),
    "the caller has no share any more": (f) => f.sql.exec("DELETE FROM wires WHERE id='asks'"),
    "the share of the caller asks two people now": (f) => {
      f.sql.exec("DELETE FROM wires WHERE id='asks'");
      f.shareAll([{ id: "two", who: "bot", targetId: "garden", targetKind: "room", requirements: TWO }]);
    },
  };
  for (const [why, change] of Object.entries(CHANGES))
    scenario(`when ${why}`, async (f) => {
      setUp(f);
      const { askId } = await share(f);
      expect(getWire(f.sql, "aa-first")).toBeTruthy();
      await change(f);
      f.changed();
      expect((await f.op("bot", "ask.read", { askId })).data).toMatchObject({ state: "expired" });
      expect(await f.approve("maxine", askId).catch(() => null)).not.toEqual({ accepted: true });
      await f.settle();
      expect(made(f)).toBe(0);
    });
});

describe("what the caller learns", () => {
  for (const end of ["approve", "deny"] as const)
    scenario(`"an owner" everywhere, and no name and no ID (${end})`, async (f) => {
      setUp(f);
      // kim asks as a person, so the page and History are theirs to read too.
      f.grant("garden", "kim", { id: "kims", asks: "jo" });
      f.changed();
      const seen: Record<string, string> = {};
      const look = async (who: string, askId: string, when: string) => {
        const at = async (what: string, read: Promise<unknown>) =>
          (seen[`${who}, ${when}: ${what}`] = JSON.stringify(await read));
        await at("ask.read", f.op(who, "ask.read", { askId }));
        await at("state.read", f.op(who, "state.read", {}));
        await at(
          "the same call",
          f.op(who, "wire.share", { ...SHARE, who: [{ memberId: who === "bot" ? "shop" : "jo" }] }),
        );
        await at(
          "GET /api/asks",
          f.page(who, askId).then((page) => page.text()),
        );
        await at(
          "GET /api/history",
          f.page(who, "../history").then((page) => page.text()),
        );
        if (who === "kim") await at("the page", f.view(who, askId));
      };
      for (const who of ["bot", "kim"]) {
        const input = { ...SHARE, who: [{ memberId: who === "bot" ? "shop" : "jo" }] };
        const asked = await f.op(who, "wire.share", input);
        seen[`${who}: the answer`] = JSON.stringify(asked);
        await look(who, asked.askId!, "open");
        await f.identity("maxine", "respond", {
          response: await (async () => {
            const row = (await f.view("maxine", asked.askId!))!.rows[0]!;
            return { requestId: asked.askId, rowId: row.id, nonce: row.nonce, action: end };
          })(),
        });
        await f.settle();
        await look(who, asked.askId!, "over");
      }
      for (const [where, text] of Object.entries(seen))
        expect(text, where).not.toMatch(/maxine|aa-first|as-if:/i);
      expect(seen["bot, open: ask.read"]).toContain('"approverName":"an owner"');
      expect(seen["kim, open: the page"]).toContain('"label":"an owner"');
      expect(seen["kim, over: GET /api/history"]).toContain("an owner");
    });
});

describe("the limits count", () => {
  scenario("the last places stay free for people and for a Pause", async (f) => {
    setUp(f);
    f.grant("garden", "kim", { id: "kims", asks: "jo" });
    f.changed();
    const { askId } = await share(f);
    const open = () => f.requests().length;
    for (let n = open(); n < 232; n++)
      f.sql.exec(
        `INSERT INTO request_parents SELECT ?1, ?3, json_set(frozen,'$.id',?1,'$.origin.caller',?3,'$.origin.argsHash',?1),
          attempt, expires_at, closed, closed_at FROM request_parents WHERE id=?2`,
        crypto.randomUUID(),
        askId!,
        "agent-" + Math.floor(n / 30),
      );
    expect(await share(f, { endsAt: Date.now() + HOUR })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Too many requests are open.") },
    });
    expect((await share(f)).askId).toBe(askId);
    const person = await f.op("kim", "wire.share", { ...SHARE, who: [{ memberId: "bot" }] });
    expect(await asks(f, person)).toEqual(["maxine"]);
  });
  scenario("32 open requests of one caller", async (f) => {
    setUp(f);
    const send = (n: number) => share(f, { endsAt: Date.now() + n * HOUR });
    for (let n = 1; n <= 32; n++) expect((await send(n)).askId, String(n)).toBeTruthy();
    expect(await send(33)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(f.requests()).toHaveLength(32);
  });
  scenario("60 new requests in an hour, also those that were taken back", async (f) => {
    setUp(f);
    for (let n = 1; n <= 60; n++) {
      const { askId } = await share(f, { endsAt: Date.now() + n * HOUR });
      expect(askId, String(n)).toBeTruthy();
      expect(await f.op("bot", "ask.cancel", { askId })).toMatchObject({ ok: true });
    }
    expect(await share(f, { endsAt: Date.now() + 61 * HOUR })).toMatchObject({
      error: { message: expect.stringContaining("60 new requests in the last hour") },
    });
  });
});

scenario("a request from before is answered where it was made, and nothing asks beside it", async (f) => {
  setUp(f);
  f.flags.enabled = false;
  const first = await share(f);
  expect(first.askId).toBeTruthy();
  f.flags.enabled = true;
  f.changed();
  expect((await share(f)).askId).toBe(first.askId);
  expect(f.requests()).toEqual([]);
  const yes = { askId: first.askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await f.op("maxine", "ask.answer", yes)).toMatchObject({ ok: true });
  await f.settle();
  expect(made(f)).toBe(1);
  expect(f.requests()).toEqual([]);
});
