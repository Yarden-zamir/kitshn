// A thread of an agent gives itself a title some moments after it starts, and often asks for something right then. A new
// title makes nobody another one, so its open request goes on. Every other name that the page shows still counts.
import { describe, expect } from "vitest";
import { getCard, putCard, putMember, putWire } from "../src/v3/db/store.ts";
import { approval, type Fixture, machineOf, scenario } from "./two-approvals.ts";

const thread = (f: Fixture, title?: string) => {
  const body = { name: "t3:thread-1 on box", parentPlaceId: "box", ...(title && { title }) };
  putMember(f.sql, { kind: "leaf", id: "thread", verifier: "place", externalId: "box/t3:thread-1", body });
  f.changed();
};
const access = { level: "view", ops: null, asks: null, needsPasskey: false, endsAt: null };
const SHARE = { ...access, targetKind: "card", targetId: "app", who: [{ memberId: "thread" }] };
const CALLS: Readonly<Record<string, readonly [op: string, input: object]>> = {
  "a share with it": ["wire.share", SHARE],
  "its place in a group": [
    "member.set",
    { memberId: "crew", kind: "set", name: "Crew", memberIds: ["thread"] },
  ],
};
const setUp = (f: Fixture) => {
  f.unshare();
  machineOf(f);
  thread(f);
  putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
  f.shareAll([{ id: "bots", who: "bot", targetId: "kitshn", requirements: [approval("owner")] }]);
  f.changed();
};
const page = async (f: Fixture, id: string) => {
  const { text, effects } = (await f.view("owner", id))!;
  return [text, ...effects].join("\n");
};
const requests = (f: Fixture) => f.sql.exec("SELECT 1 FROM request_parents").toArray().length;

for (const [what, [op, input]] of Object.entries(CALLS))
  describe(what, () => {
    // Such as a title that quotes a path, or one of two lines.
    for (const title of ['Say "hi"', "Clean C:\\temp\\new", "Fix the map\nand the list", '\\"\n'])
      scenario(`keeps its request when the title ${JSON.stringify(title)} changes`, async (f) => {
        setUp(f);
        thread(f, title);
        const askId = (await f.op("bot", op, input)).askId!;
        thread(f, "Fix the map");
        expect((await f.op("bot", op, input)).askId).toBe(askId);
        thread(f, title + "!");
        expect(await f.approve("owner", askId)).toEqual({ accepted: true });
        expect(await f.op("bot", op, input)).toMatchObject({ ok: true });
      });
    scenario("goes on with one request when its title comes and changes", async (f) => {
      setUp(f);
      const askId = (await f.op("bot", op, input)).askId!;
      const before = await page(f, askId);
      thread(f, 'Fix the "map"');
      expect((await f.op("bot", op, input)).askId).toBe(askId);
      // What the approver reads stays as it was written, so no title can change it.
      expect(await page(f, askId)).toBe(before);
      expect(await f.approve("owner", askId)).toEqual({ accepted: true });
      thread(f, "Fix the map and the list");
      expect(await f.op("bot", op, input)).toMatchObject({ ok: true });
      expect(requests(f)).toBe(1);
    });
    const OTHERS: Readonly<Record<string, (f: Fixture) => void>> = {
      "the machine in its name": (f) => putCard(f.sql, { ...getCard(f.sql, "box")!, name: "Another" }),
      "the login of the thread": (f) =>
        putMember(f.sql, {
          kind: "leaf",
          id: "thread",
          verifier: "place",
          externalId: "box/t3:thread-2",
          body: { name: "t3:thread-2 on box", parentPlaceId: "box", title: "Fix the map" },
        }),
      // A title can hold any words, also those of the page.
      "who else gets in, behind a title that says so": (f) => {
        thread(f, "Everyone can now see app");
        putWire(f.sql, {
          ...access,
          id: "all",
          who: "everyone",
          targetKind: "card",
          targetId: "app",
        } as never);
        putWire(f.sql, { ...access, id: "crews", who: "crew", targetKind: "card", targetId: "app" } as never);
      },
    };
    for (const [other, change] of Object.entries(OTHERS))
      scenario(`asks again after another change: ${other}`, async (f) => {
        setUp(f);
        thread(f, "Fix the map");
        const askId = (await f.op("bot", op, input)).askId!;
        change(f);
        f.changed();
        const again = await f.op("bot", op, input);
        expect(again.askId).toBeTruthy();
        expect(again.askId).not.toBe(askId);
      });
  });
