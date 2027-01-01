// Whoever decides about a request reads who gets something by it, also somebody whom they do not see on their own map. Where
// whoever asks reads the lines too, nobody stands there whom one of them does not see, and no number of them.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, deleteMember, putMember, putRoom, putWire, putValue } from "../src/v3/db/store.ts";
import { manifestOf } from "./site.ts";
import { approval, scenario, TWO, type Fixture } from "./two-approvals.ts";

const SAM = "e5eb75ff-41ef-40bf-9fa2-719401595014";
const FAMILY = "5d1f1f0e-3f3c-4c0b-9c37-0f3f3b7d2c11";
const sam = (f: Fixture) =>
  putMember(f.sql, {
    kind: "leaf",
    id: SAM,
    verifier: "person",
    externalId: "sam@example.com",
    body: { name: "Sam" },
  });
const samsShare = {
  id: "sams",
  who: SAM,
  targetKind: "card",
  targetId: "app",
  level: "use",
  ops: null,
  endsAt: null,
  asks: null,
  needsPasskey: false,
} as const;
const samUses = (f: Fixture) => putWire(f.sql, samsShare);
/** Kim's changes in the garden need a yes, among others of Jo, who sees nothing else. */
const WAYS = {
  "one approver": [{ kind: "approval", memberId: "jo", self: true }],
  "two approvers": TWO,
  "an approver and a passkey": [
    { kind: "approval", memberId: "jo", self: false },
    { kind: "verification", methods: ["access-passkey"], maxAgeMs: null },
  ],
} as const;
const kimAsks = (f: Fixture, requirements: (typeof WAYS)[keyof typeof WAYS]) =>
  f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements }]);
/** All that Jo reads about it. */
const joReads = async (f: Fixture, askId: string | undefined) => {
  const view = (await f.view("jo", askId!))!;
  expect(view.rows.some(({ actions }: { actions: readonly string[] }) => actions.includes("approve"))).toBe(
    true,
  );
  return JSON.stringify([view["text"], view["effects"], view["names"]]);
};

/** Kim confirms it too, and so reads the lines. */
const ALSO_KIM = "an approver and a passkey";
for (const [way, requirements] of Object.entries(WAYS)) {
  const names = way === ALSO_KIM ? /(somebody|people) whom you do not see/i : /Sam|Family/;
  scenario(`with ${way}, the Undo of a share that was taken away names the person`, async (f) => {
    kimAsks(f, requirements);
    sam(f);
    samUses(f);
    f.changed();
    const { data } = await f.own("owner", "wire.delete", { wireId: "sams" });
    const undo = await f.own("kim", "change.undo", { changeId: data.changeId });
    expect(undo.askId, JSON.stringify(undo)).toBeDefined();
    const page = await joReads(f, undo.askId);
    expect(page).toMatch(names);
    expect(page).not.toContain(SAM);
    expect(page).not.toContain("sam@example.com");
  });

  scenario(`with ${way}, a move names whoever gets something in the other Room`, async (f) => {
    kimAsks(f, requirements);
    sam(f);
    putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
    addMemberEdge(f.sql, FAMILY, SAM);
    putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: "garden" });
    f.changed();
    f.shareAll([{ id: "familys", targetId: "bed", who: FAMILY, requirements: [] }]);
    const { askId } = await f.own("kim", "card.move", { cardId: "app", toRoomId: "bed" });
    const page = await joReads(f, askId);
    expect(page).toMatch(names);
    for (const id of [SAM, FAMILY]) expect(page).not.toContain(id);
  });
}

scenario("the Undo of a deleted repository names it", async (f) => {
  f.shareAll([{ id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [approval("owner")] }]);
  const repo = {
    kind: "leaf",
    id: SAM,
    verifier: "repo",
    externalId: "acme/other",
    body: { name: "acme/other" },
  } as const;
  putMember(f.sql, repo);
  putWire(f.sql, { ...samsShare, level: "control" });
  putValue(f.sql, { cardId: "app", key: "TOKEN", value: "x", encrypted: false });
  f.changed();
  const { data } = await f.own("owner", "member.delete", { memberId: SAM });
  const { askId } = await f.own("kim", "change.undo", { changeId: data.changeId });
  const text = JSON.stringify((await f.view("owner", askId!))!["effects"]);
  expect(text).toMatch(/pull requests of .{0,3}acme\/other/);
  expect(text).not.toContain(`pull requests of ${SAM}`);
});

// Whoever asks chose what they sent, and not whom it reaches. So nothing that they read names somebody whom their map hides.
const ASKERS = {
  ...WAYS,
  "their own yes": [{ kind: "approval", memberId: "both", self: true }],
} as const;
const HIDDEN = ["Sam", "Family", SAM, FAMILY, "sam@example.com"];
/** Everything that this person can read about the request, by each way. */
async function reads(f: Fixture, who: string, id: string) {
  const own = async (name: string, input: object) => JSON.stringify(await f.own(who, name, input));
  return {
    inbox: JSON.stringify(await f.identity(who, "inbox", {})),
    opened: JSON.stringify(await f.view(who, id)),
    "ask.read": await own("ask.read", { askId: id }),
    "state.read": await own("state.read", {}),
    page: await (await f.page(who, id)).text(),
    activity: await (await f.post(who, "/api/history", null, {}, "GET")).text(),
  };
}
for (const [way, requirements] of Object.entries(ASKERS))
  for (const [what, send] of Object.entries({
    "a move": async (f: Fixture) => f.own("kim", "card.move", { cardId: "app", toRoomId: "bed" }),
    "an Undo": async (f: Fixture) => {
      const { data } = await f.own("owner", "wire.delete", { wireId: "sams" });
      return f.own("kim", "change.undo", { changeId: data.changeId });
    },
    "an Undo for a group": async (f: Fixture) => {
      const { data } = await f.own("owner", "wire.delete", { wireId: "familys" });
      return f.own("kim", "change.undo", { changeId: data.changeId });
    },
  }))
    scenario(`with ${way}, ${what} tells whoever asks nobody whom they do not see`, async (f) => {
      putMember(f.sql, { kind: "set", id: "both", body: { name: "both" } });
      for (const id of ["kim", "jo"]) addMemberEdge(f.sql, "both", id);
      kimAsks(f, requirements as never);
      sam(f);
      samUses(f);
      putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
      addMemberEdge(f.sql, FAMILY, SAM);
      putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: "garden" });
      f.changed();
      f.shareAll([{ id: "familys", targetId: "bed", who: FAMILY, requirements: [] }]);
      const answer = await send(f);
      expect(answer.askId, JSON.stringify(answer)).toBeDefined();
      const found: string[] = [];
      const look = async (when: string) => {
        for (const [where, text] of Object.entries(await reads(f, "kim", answer.askId!)))
          for (const name of HIDDEN) if (text.includes(name)) found.push(`${when}, ${where}: ${name}`);
      };
      for (const name of HIDDEN) if (JSON.stringify(answer).includes(name)) found.push(`answer: ${name}`);
      await look("open");
      const readsToo = way === ALSO_KIM || way === "their own yes";
      const names = readsToo ? /(somebody|people) whom you do not see/i : /Sam|Family/;
      expect(await joReads(f, answer.askId)).toMatch(names);
      expect(await f.approve("jo", answer.askId)).toEqual({ accepted: true });
      await look("after a yes");
      expect(await f.own("kim", "ask.cancel", { askId: answer.askId })).toMatchObject({ ok: true });
      await look("taken back");
      f.advance(8 * 24 * 60 * 60 * 1000);
      for (const who of ["kim", "jo"]) f.newLogin(who);
      await f.settle();
      expect(f.sql.exec("SELECT 1 FROM past_requests WHERE id=?", answer.askId!).toArray()).toHaveLength(1);
      await look("after a week");
      // Whoever decided still reads who it was.
      expect(JSON.stringify(await f.view("jo", answer.askId!))).toMatch(names);
      expect(found).toEqual([]);
    });

// The same for a crowd: how many they are, whether it is one or several, and who of them comes first would tell something.
for (const size of [1, 2, 7])
  scenario(`whoever asks does not read that ${size} people whom they do not see get it`, async (f) => {
    kimAsks(f, WAYS["an approver and a passkey"]);
    putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
    for (let n = 0; n < size; n++) {
      const id = crypto.randomUUID();
      const login = {
        verifier: "person",
        externalId: `guest${n}@example.com`,
        body: { name: `Person ${n}` },
      } as const;
      putMember(f.sql, { kind: "leaf", id, ...login });
      addMemberEdge(f.sql, FAMILY, id);
    }
    putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: "garden" });
    f.changed();
    f.shareAll([{ id: "familys", targetId: "bed", who: FAMILY, requirements: [] }]);
    const { askId } = await f.own("kim", "card.move", { cardId: "app", toRoomId: "bed" });
    for (const who of ["kim", "jo"]) {
      const { effects, decision } = (await f.view(who, askId!))!;
      expect(effects).toEqual([
        "Move app → Bed",
        "People whom you do not see gain control on app.",
        "People whom you do not see can now control app through somebody whom you do not see",
      ]);
      expect(decision!.lines.map(({ text }) => text)).toEqual(effects);
    }
  });

scenario("a request that is over still names somebody who is deleted since", async (f) => {
  kimAsks(f, TWO);
  sam(f);
  samUses(f);
  f.changed();
  const { data } = await f.own("owner", "wire.delete", { wireId: "sams" });
  const { askId } = await f.own("kim", "change.undo", { changeId: data.changeId });
  expect(await f.approve("jo", askId)).toEqual({ accepted: true });
  expect(await f.own("kim", "ask.cancel", { askId: askId! })).toMatchObject({ ok: true });
  deleteMember(f.sql, SAM);
  f.changed();
  const { text, effects } = (await f.view("jo", askId!))!;
  expect(JSON.stringify([text, effects])).toContain("Sam gains use on app.");
});

scenario(
  "whoever asks reads what changes for themselves, also in a group with people whom they do not see",
  async (f) => {
    kimAsks(f, WAYS["an approver and a passkey"]);
    sam(f);
    putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
    for (const id of [SAM, "kim"]) addMemberEdge(f.sql, FAMILY, id);
    f.changed();
    const wire = { wireId: null, targetKind: "card", targetId: "site", who: FAMILY, level: "use" };
    const given = { ...wire, ops: null, endsAt: null, asks: null, needsPasskey: false };
    const { data } = await f.own("owner", "wire.set", given);
    const { askId } = await f.own("kim", "change.undo", { changeId: data.changeId });
    const own = "kim still has control on site, after a yes and with a passkey.";
    for (const who of ["kim", "jo"]) {
      const { effects } = (await f.view(who, askId!))!;
      expect(effects).toEqual(expect.arrayContaining([own, "People whom you do not see lose use on site."]));
      expect(effects.join()).not.toContain("Sam");
    }
  },
);

scenario("another name while a request waits changes no line that somebody read", async (f) => {
  kimAsks(f, TWO);
  sam(f);
  putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
  addMemberEdge(f.sql, FAMILY, SAM);
  putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: "garden" });
  f.changed();
  f.shareAll([{ id: "familys", targetId: "bed", who: FAMILY, requirements: [] }]);
  const { askId } = await f.own("kim", "card.move", { cardId: "app", toRoomId: "bed" });
  const first = (await f.view("jo", askId!))!;
  f.sql.exec("UPDATE members SET body=json_patch(body,?) WHERE id=?", '{"name":"Robin"}', SAM);
  f.changed();
  const next = (await f.view("jo", askId!))!;
  expect(next.effects).toEqual(first.effects);
  // It waits with the same words. Once it runs, kitshn compares them with what it does, and asks again.
  for (const who of ["jo", "owner"]) expect(await f.approve(who, askId)).toEqual({ accepted: true });
  const again = await f.own("kim", "card.move", { cardId: "app", toRoomId: "bed" });
  expect(again.askId).toBeTruthy();
  expect(again.askId).not.toBe(askId);
  expect(JSON.stringify((await f.view("jo", again.askId!))!.effects)).toContain("Robin");
});

// Whoever asks reads no line when they ask, and then could: no line with names may open for them.
const LATER: Readonly<Record<string, (f: Fixture) => void>> = {
  "is in the group that decides": (f) => addMemberEdge(f.sql, "deciders", "kim"),
  "are an owner": (f) => f.grant("kitshn", "kim"),
  "have to confirm it too": (f) => kimAsks(f, WAYS[ALSO_KIM]),
  "have to confirm it too, besides the group": (f) =>
    f.shareAll([
      {
        id: "kims",
        targetId: "garden",
        who: "kim",
        requirements: [approval("deciders"), WAYS[ALSO_KIM][1]],
      },
    ]),
  "may give it to themselves": (f) =>
    f.shareAll([
      {
        id: "kims",
        targetId: "garden",
        who: "kim",
        requirements: [{ ...approval("deciders"), self: true }],
      },
    ]),
};
for (const [what, change] of Object.entries(LATER))
  for (const answered of [false, true])
    scenario(
      `whoever asks reads no name later either, where they ${what}${answered ? ", after a yes" : ""}`,
      async (f) => {
        putMember(f.sql, { kind: "set", id: "deciders", body: { name: "Deciders" } });
        addMemberEdge(f.sql, "deciders", "jo");
        f.shareAll([
          {
            id: "kims",
            targetId: "garden",
            who: "kim",
            requirements: [approval("deciders"), approval("owner")],
          },
        ]);
        sam(f);
        samUses(f);
        f.changed();
        const { data } = await f.own("owner", "wire.delete", { wireId: "sams" });
        const { askId } = await f.own("kim", "change.undo", { changeId: data.changeId });
        expect(JSON.stringify((await f.view("jo", askId!))!.effects)).toContain("Sam");
        if (answered) expect(await f.approve("owner", askId)).toEqual({ accepted: true });
        change(f);
        f.changed();
        // An owner sees Sam anyway.
        const text = what === "are an owner" ? "" : JSON.stringify(await reads(f, "kim", askId!));
        const view = await f.view("kim", askId!);
        // The request ends and is written anew, or they still only wait.
        const waits = view?.state === "pending" && view.effects.length === 0;
        expect({
          ok: waits || view?.state === "stale",
          sam: text.includes("Sam"),
          id: text.includes(SAM),
        }).toEqual({ ok: true, sam: false, id: false });
      },
    );

scenario(
  "whoever asks and then comes into the group that decides still only waits for the others",
  async (f) => {
    putMember(f.sql, { kind: "set", id: "deciders", body: { name: "Deciders" } });
    addMemberEdge(f.sql, "deciders", "jo");
    const requirements = [{ ...approval("deciders"), self: true }];
    f.shareAll([{ id: "kims", targetId: "garden", who: "kim", requirements }]);
    sam(f);
    samUses(f);
    f.changed();
    const { data } = await f.own("owner", "wire.delete", { wireId: "sams" });
    const { askId } = await f.own("kim", "change.undo", { changeId: data.changeId });
    expect((await f.view("kim", askId!))!.effects).toEqual([]);
    addMemberEdge(f.sql, "deciders", "kim");
    f.changed();
    const view = (await f.view("kim", askId!))!;
    const decides = view.rows.some(({ actions }) => actions.includes("approve"));
    expect([view.state, decides, view.effects.join().includes("Sam")]).toEqual(["pending", false, false]);
  },
);

// The pages about Members write their own numbers.
const PASSKEY = WAYS[ALSO_KIM][1];
const CHANGES_OF_MEMBERS: Readonly<
  Record<string, (f: Fixture, ids: readonly string[]) => Promise<readonly [string, object]>>
> = {
  "the Undo of who came into a group": async (f, ids) => {
    const { data } = await f.own("owner", "member.set", { kind: "set", memberId: FAMILY, add: ids });
    return ["change.undo", { changeId: data.changeId }];
  },
  "the Undo of who left a group": async (f, ids) => {
    await f.own("owner", "member.set", { kind: "set", memberId: FAMILY, add: ids });
    const { data } = await f.own("owner", "member.set", { kind: "set", memberId: FAMILY, remove: ids });
    return ["change.undo", { changeId: data.changeId }];
  },
  "the Undo of a deleted group": async (f, ids) => {
    await f.own("owner", "member.set", { kind: "set", memberId: FAMILY, add: ids });
    const { data } = await f.own("owner", "member.delete", { memberId: FAMILY });
    return ["change.undo", { changeId: data.changeId }];
  },
};
for (const [what, prepare] of Object.entries(CHANGES_OF_MEMBERS)) {
  const pages = new Map<number, string>();
  for (const size of [1, 2, 7])
    scenario(`${what} does not tell whoever asks and confirms that it is about ${size}`, async (f) => {
      putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
      const ids = Array.from({ length: size }, () => crypto.randomUUID());
      for (const [n, id] of ids.entries()) {
        const login = { verifier: "person", externalId: `guest${n}@example.com` } as const;
        putMember(f.sql, { kind: "leaf", id, ...login, body: { name: `Person ${n}` } });
      }
      f.changed();
      f.shareAll([
        {
          id: "kims",
          targetId: KITSHN_ROOM_ID,
          who: "kim",
          requirements: [{ ...approval("owner"), self: false }, PASSKEY],
        },
        { id: "familys", targetId: "garden", who: FAMILY, requirements: [approval("owner")] },
      ]);
      const [op, input] = await prepare(f, ids);
      const { askId, ...rest } = await f.own("kim", op, input);
      expect(askId, JSON.stringify(rest)).toBeDefined();
      const { effects, decision } = (await f.view("kim", askId!))!;
      const text = JSON.stringify([decision!.headline, effects]);
      expect(text).toContain("whom you do not see");
      expect(text).not.toMatch(/Person|\d+ (people|person|more|login)/);
      pages.set(size, text.replaceAll(/\d\d:\d\d:\d\d/g, ""));
      expect(new Set(pages.values()).size, [...pages.values()].join("\n")).toBe(1);
    });
}

// Kim has to confirm these, and so reads the lines. They say the same for two hidden people as for nine.
const given = { ops: null, endsAt: null, asks: null, needsPasskey: false };
const everywhere = { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", ...given };
const crewOn = (targetId: string) => ({ targetKind: "card", targetId, level: "use", ...given });
const undoOf = async (f: Fixture, op: string, input: object) => {
  const { data } = await f.own("owner", op, input);
  return ["change.undo", { changeId: data.changeId }] as const;
};
type Sent = readonly [op: string, input: object];
const CONFIRMED: Readonly<Record<string, (f: Fixture, hidden: readonly string[]) => Promise<Sent>>> = {
  "a share with a group": async () => ["wire.set", { wireId: null, who: "crew", ...crewOn("app") }],
  "all of kitshn for a group": async () => ["wire.set", { wireId: null, who: "crew", ...everywhere }],
  "a share by the other call": async () => ["wire.share", { who: [{ memberId: "crew" }], ...crewOn("app") }],
  "a move": async () => ["card.move", { cardId: "app", toRoomId: "bed" }],
  "an Undo that takes them out": async (f, add) =>
    undoOf(f, "member.set", { memberId: "judges", kind: "set", add }),
  "an Undo that brings them back": async (f, remove) =>
    undoOf(f, "member.set", { memberId: "crew", kind: "set", remove }),
  "new files of a page": async () => [
    "release.deploy",
    {
      cardId: "site",
      manifest: { ...(await manifestOf({ "index.html": "x" }, { hostnames: [] })), key: "site" },
    },
  ],
};
for (const [what, prepare] of Object.entries(CONFIRMED))
  for (const size of [2, 9])
    scenario(
      `whoever confirms ${what} reads nobody of ${size} whom they do not see, and no number`,
      async (f) => {
        f.shareAll([
          {
            id: "kims",
            targetId: KITSHN_ROOM_ID,
            who: "kim",
            requirements: [{ ...approval("owner"), self: false }, WAYS[ALSO_KIM][1]],
          },
        ]);
        const hidden = Array.from({ length: size }, (_, n) => `aaaaaaa${n}-0000-4000-8000-000000000000`);
        for (const [n, id] of hidden.entries()) {
          const login = { verifier: "person", externalId: `hidden${n}@example.com` } as const;
          putMember(f.sql, { kind: "leaf", id, ...login, body: { name: `Hidden ${n}` } });
        }
        for (const [id, name] of [
          ["crew", "Crew"],
          ["judges", "Judges"],
        ] as const) {
          putMember(f.sql, { kind: "set", id, body: { name } });
          addMemberEdge(f.sql, id, "kim");
        }
        for (const id of hidden) addMemberEdge(f.sql, "crew", id);
        putRoom(f.sql, { id: "bed", name: "Bed", parentRoomId: null });
        f.changed();
        f.shareAll([
          { id: "crews", targetId: "bed", who: "crew", requirements: [] },
          {
            id: "crews-page",
            targetKind: "card",
            targetId: "site",
            who: "crew",
            level: "view",
            requirements: [],
          },
          { id: "bots", targetKind: "card", targetId: "api", who: "bot", requirements: [approval("judges")] },
        ]);
        f.changed();
        const { askId } = await f.own("kim", ...(await prepare(f, hidden)));
        const { text, effects, decision } = (await f.view("kim", askId!))!;
        const page = JSON.stringify([text, effects, decision]);
        expect(effects).not.toEqual([]);
        expect(page).not.toMatch(/hidden|aaaaaaa/i);
        // Twice would tell that they are two.
        for (const line of effects) expect(line.split("somebody whom you do not see").length).toBeLessThan(3);
        for (const count of [size, size + 1, size + 2, size + 3]) expect(page).not.toContain(`${count} `);
      },
    );

// Whoever asks put them into the call, so their names are no news.
for (const [op, people] of [
  ["wire.set", { wireId: null, who: SAM }],
  ["wire.share", { who: [{ memberId: SAM }] }],
  ["wire.share", { who: [{ memberId: SAM }, { memberId: FAMILY }] }],
] as const)
  scenario(
    `whoever confirms a share reads whom they named: ${op} with ${people.who.length === 2 ? "two" : "one"}`,
    async (f) => {
      f.shareAll([
        {
          id: "kims",
          targetId: KITSHN_ROOM_ID,
          who: "kim",
          requirements: [{ ...approval("owner"), self: false }, WAYS[ALSO_KIM][1]],
        },
      ]);
      sam(f);
      putMember(f.sql, { kind: "set", id: FAMILY, body: { name: "Family" } });
      f.changed();
      const { askId } = await f.own("kim", op, { ...people, ...crewOn("app") });
      const page = (await f.view("kim", askId!))!.effects.join("\n");
      expect(page).toContain("Sam");
      if (people.who.length === 2) expect(page).toContain("Family");
      expect(page).not.toMatch(/whom you do not see/i);
    },
  );
