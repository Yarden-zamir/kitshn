// A request rests on the shares of its caller, on those of its approvers, and on the one that it replaces or removes. A
// change of one of these ends it. A share of anybody else leaves it open.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { describe, expect } from "vitest";
import { addMemberEdge, deleteWire, putCard, putMember } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { approval, approvesAsPage, type Fixture, scenario } from "./two-approvals.ts";

const APP = { targetKind: "card", targetId: "app" } as const;
const plain = { level: "view", ops: null, needsPasskey: false, asks: null, endsAt: null } as const;

/** What bot asks for, each about the card `app`. */
const ASKS = {
  "a new share (wire.set)": {
    op: "wire.set",
    input: { wireId: null, who: "kim", ...APP, ...plain, level: "use" },
  },
  "a new share (wire.share)": {
    op: "wire.share",
    input: { who: [{ memberId: "kim" }], ...APP, ...plain, level: "use" },
  },
  "another level (wire.set)": {
    op: "wire.set",
    input: { wireId: "of-kim", who: "kim", ...APP, ...plain, level: "use", asks: "jo" },
  },
  "the end of a share (wire.delete)": { op: "wire.delete", input: { wireId: "of-kim" } },
} as const;
type Ask = (typeof ASKS)[keyof typeof ASKS];

/** bot asks jo, who holds the Garden by a share of the Garden, of kitshn or of a group. */
const HOLDS = {
  "the Room": (f: Fixture) => f.grant("garden", "jo", { id: "of-jo" }),
  kitshn: (f: Fixture) => f.grant(KITSHN_ROOM_ID, "jo", { id: "of-jo" }),
  "a group": (f: Fixture) => {
    putMember(f.sql, { id: "team", kind: "set", body: { name: "Team" } });
    addMemberEdge(f.sql, "team", "jo");
    f.grant("garden", "team", { id: "of-jo" });
  },
} as const;
function start(f: Fixture, holds: (f: Fixture) => void) {
  deleteWire(f.sql, "jo");
  f.unshare();
  holds(f);
  putMember(f.sql, { id: "lee", kind: "leaf", verifier: "person", externalId: "lee@example.com", body: {} });
  putCard(f.sql, card("menu", { roomId: "garden" }));
  f.shareAll([
    {
      id: "of-bot",
      targetId: "garden",
      who: "bot",
      level: "control",
      requirements: [approval("jo")],
    } as never,
  ]);
  f.grant("app", "kim", { id: "of-kim", targetKind: "card", level: "view" });
  f.changed();
}
const asked = async (f: Fixture, { op, input }: Ask) => {
  const answer = await f.op("bot", op, input);
  expect(answer).toMatchObject({ askId: expect.any(String) });
  return answer.askId!;
};
const open = async (f: Fixture, id: string) => (await f.view("jo", id))?.state === "pending";

describe.each(Object.entries(ASKS))("%s", (_name, ask) => {
  describe("stays open", () => {
    const others: Record<string, (f: Fixture) => Promise<void> | void> = {
      "once jo said yes to a share of the card with somebody else": async (f) => {
        const input = { wireId: null, who: "lee", ...APP, ...plain };
        await approvesAsPage(f, "jo", await asked(f, { op: "wire.set", input } as never));
      },
      "while the card is shared with somebody else": (f) =>
        f.grant("app", "lee", { id: "of-lee", targetKind: "card", level: "use" }),
      "while its Room is shared with somebody else": (f) =>
        f.grant("garden", "lee", { id: "of-lee", level: "use" }),
      "while a share of somebody else ends": (f) => deleteWire(f.sql, "of-shop"),
    };
    for (const [what, change] of Object.entries(others))
      scenario(what, async (f) => {
        start(f, HOLDS["the Room"]);
        f.grant("app", "shop", { id: "of-shop", targetKind: "card", level: "view" });
        f.changed();
        const id = await asked(f, ask);
        expect(await open(f, id)).toBe(true);
        await change(f);
        f.changed();
        expect(await open(f, id)).toBe(true);
        await approvesAsPage(f, "jo", id);
      });
  });

  describe("ends", () => {
    for (const [by, holds] of Object.entries(HOLDS))
      scenario(`once the share that lets jo say yes changes: by ${by}`, async (f) => {
        start(f, holds);
        const id = await asked(f, ask);
        expect(await open(f, id)).toBe(true);
        f.sql.exec("UPDATE wires SET ends_at=? WHERE id='of-jo'", Date.now() + 3_600_000);
        f.changed();
        expect(await open(f, id)).toBe(false);
      });
    // A yes can need more than the right to approve, such as what an Undo gives back. So each share of an approver counts.
    scenario("once an approver gets another share there, also a small one", async (f) => {
      start(f, HOLDS["the Room"]);
      const id = await asked(f, ask);
      f.grant("app", "jo", { id: "of-jo-too", targetKind: "card", level: "view" });
      f.changed();
      expect(await open(f, id)).toBe(false);
    });
    scenario("once the share that lets bot ask changes", async (f) => {
      start(f, HOLDS["the Room"]);
      const id = await asked(f, ask);
      f.shareAll([
        {
          id: "of-bot",
          targetId: "garden",
          who: "bot",
          level: "control",
          requirements: [approval("owner")],
        } as never,
      ]);
      f.changed();
      expect(await open(f, id)).toBe(false);
    });
    if ("wireId" in ask.input && ask.input.wireId !== null)
      scenario("once the share that it is about changes", async (f) => {
        start(f, HOLDS["the Room"]);
        const id = await asked(f, ask);
        f.sql.exec("UPDATE wires SET ends_at=? WHERE id='of-kim'", Date.now() + 3_600_000);
        f.changed();
        expect(await open(f, id)).toBe(false);
      });
  });
});

describe("an approver who has to hold what the change gives", () => {
  for (const [what, change] of Object.entries({
    "loses the share that holds it": (f: Fixture) => deleteWire(f.sql, "holds"),
    "holds it for an hour only": (f: Fixture) =>
      f.sql.exec("UPDATE wires SET ends_at=? WHERE id='holds'", Date.now() + 3_600_000),
  }))
    scenario(`an Undo does not wait for somebody who ${what}`, async (f) => {
      deleteWire(f.sql, "jo");
      f.unshare();
      const ops = ["card.*", "change.*"];
      putCard(f.sql, card("plain", { roomId: "shed" }));
      f.grant("plain", "shop", { id: "direct", targetKind: "card", level: "view" });
      f.grant(KITSHN_ROOM_ID, "kim", { id: "says-yes", ops });
      f.grant(KITSHN_ROOM_ID, "kim", { id: "holds", level: "view" });
      f.grant(KITSHN_ROOM_ID, "bot", { id: "asks", ops, asks: "kim" });
      f.changed();
      const gone = await f.op("owner", "card.delete", { cardId: "plain" });
      const undo = () => f.op("bot", "change.undo", { changeId: gone.data.changeId });
      const { askId } = await undo();
      expect((await f.view("kim", askId!))?.state).toBe("pending");
      change(f);
      f.changed();
      // Their yes cannot bring the card back any more, so the same call asks an owner.
      expect((await f.view("kim", askId!))?.state).not.toBe("pending");
      const again = await undo();
      expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
      await approvesAsPage(f, "owner", again.askId!);
      expect(await undo()).toMatchObject({ ok: true });
    });

  // What a group gives is on another card than the group, so nothing that the request rests on changes.
  for (const when of ["before", "after"])
    scenario(
      `the yes of somebody who holds too little does not keep an owner out: ${when} the yes`,
      async (f) => {
        deleteWire(f.sql, "jo");
        f.unshare();
        const ops = ["member.*", "change.*"];
        putMember(f.sql, {
          id: "lee",
          kind: "leaf",
          verifier: "person",
          externalId: "lee@example.com",
          body: {},
        });
        putMember(f.sql, { id: "team", kind: "set", body: { name: "Team" } });
        addMemberEdge(f.sql, "team", "lee");
        f.grant("app", "team", { id: "of-team", targetKind: "card", level: "view" });
        f.grant(KITSHN_ROOM_ID, "kim", { id: "says-yes", ops });
        f.grant("app", "kim", { id: "holds", targetKind: "card", level: "view" });
        f.grant(KITSHN_ROOM_ID, "bot", { id: "asks", ops, asks: "kim" });
        f.changed();
        const leaves = { memberId: "team", kind: "set", name: "Team", remove: ["lee"] };
        const { data } = await f.op("owner", "member.set", leaves);
        const undo = () => f.op("bot", "change.undo", { changeId: data.changeId });
        const { askId } = await undo();
        const lose = () => {
          deleteWire(f.sql, "holds");
          f.changed();
        };
        if (when === "before") lose();
        await approvesAsPage(f, "kim", askId!);
        if (when === "after") lose();
        const next = await undo();
        expect(next).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(next.askId).not.toBe(askId);
        // The same call again waits for the same owner.
        expect((await undo()).askId).toBe(next.askId);
        await approvesAsPage(f, "owner", next.askId!);
        expect(await undo()).toMatchObject({ ok: true });
      },
    );
});
