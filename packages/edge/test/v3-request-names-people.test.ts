// Whoever decides about a request reads who gets something by it, also somebody whom they do not see on their own map. An ID
// says nothing to them.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { addMemberEdge, deleteMember, putMember, putRoom, putWire, putValue } from "../src/v3/db/store.ts";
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

for (const [way, requirements] of Object.entries(WAYS)) {
  scenario(`with ${way}, the Undo of a share that was taken away names the person`, async (f) => {
    kimAsks(f, requirements);
    sam(f);
    samUses(f);
    f.changed();
    const { data } = await f.own("owner", "wire.delete", { wireId: "sams" });
    const undo = await f.own("kim", "change.undo", { changeId: data.changeId });
    expect(undo.askId, JSON.stringify(undo)).toBeDefined();
    const page = await joReads(f, undo.askId);
    expect(page).toContain("Sam");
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
    expect(page).toMatch(/Sam|Family/);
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
    mine: await (await f.page(who, "mine")).text(),
    pending: await (await f.page(who, "pending")).text(),
    activity: await own("history.list", {}),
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
      expect(await joReads(f, answer.askId)).toMatch(/Sam|Family/);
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
      expect(JSON.stringify(await f.view("jo", answer.askId!))).toMatch(/Sam|Family/);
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
    const [kim, jo] = [(await f.view("kim", askId!))!, (await f.view("jo", askId!))!];
    expect(kim.effects).toEqual([
      "Move app → Bed",
      "People whom you do not see gain control on app.",
      "People whom you do not see can now control app through people whom you do not see",
    ]);
    expect(kim.decision!.lines.map(({ text }) => text)).toEqual(kim.effects);
    expect(jo.effects.join()).toContain(size > 3 ? "7 people gain control on app." : '"Person 0"');
    expect(jo.effects.join()).toContain("through Family");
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
