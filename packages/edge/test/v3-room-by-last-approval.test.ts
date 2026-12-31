// A new Room that the last approval makes: with its cards and shares or not at all, and what people read about it.
import { requestEnd } from "@kitshn/core";
import { expect } from "vitest";
import { getCard, getRoom, getWire, putCard, putRoom, putWire, type Wire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { both, type Fixture, plainScenario, scenario, TWO } from "./two-approvals.ts";

const OP = "organize.createRoomAndMove";
const terms = { ops: null, needsPasskey: false, asks: null, endsAt: null } as const;
const plan = (more: object = {}) => ({
  requestId: "one",
  name: "Lab",
  parentRoomId: null,
  promoteWireIds: ["direct"],
  cards: [
    { cardId: "app", fromRoomId: "garden" },
    { cardId: "note", fromRoomId: "old" },
  ],
  wires: [
    { who: "shop", level: "use", ...terms },
    { who: "bot", level: "view", ...terms },
  ],
  ...more,
});
/** Kim may do everything after two approvals. The Folder Old holds only the card "note", so it goes with the change. */
const ready = (f: Fixture) => {
  f.grant("kitshn", "jo", { id: "jos" });
  f.shareAll([{ id: "kims", targetId: "kitshn", who: "kim", requirements: TWO }]);
  putRoom(f.sql, { id: "old", name: "Old", parentRoomId: "garden" });
  putCard(f.sql, card("note", { roomId: "old" }));
  f.grant("garden", "bot", { id: "bots", level: "view" });
  const direct = { id: "direct", targetKind: "card", targetId: "app", who: "shop", level: "use", ...terms };
  putWire(f.sql, direct as Wire);
  f.changed();
};
const ask = async (f: Fixture) => {
  const { askId } = await f.own("kim", OP, plan());
  expect(askId).toBeDefined();
  return askId!;
};
const labs = (f: Fixture) => f.sql.exec<{ id: string }>("SELECT id FROM rooms WHERE name='Lab'").toArray();
const untouched = (f: Fixture) => {
  expect(labs(f)).toEqual([]);
  expect(getRoom(f.sql, "old")).not.toBeNull();
  expect(getWire(f.sql, "direct")).not.toBeNull();
  expect([getCard(f.sql, "app")?.roomId, getCard(f.sql, "note")?.roomId]).toEqual(["garden", "old"]);
};

for (const [table, when] of [
  ["rooms", "INSERT"],
  ["wires", "INSERT"],
  ["cards", "UPDATE"],
  ["changes", "INSERT"],
] as const)
  scenario(`makes no half of it when kitshn cannot write ${table}, and all of it later`, async (f) => {
    ready(f);
    const askId = await ask(f);
    f.sql.exec(`CREATE TRIGGER full BEFORE ${when} ON ${table} BEGIN SELECT RAISE(ABORT,'full'); END`);
    await both(f, askId);
    await f.settle();
    untouched(f);
    f.sql.exec("DROP TRIGGER full");
    f.advance(120_000);
    await f.settle();
    const [{ id }] = labs(f) as [{ id: string }];
    expect([getCard(f.sql, "app")?.roomId, getCard(f.sql, "note")?.roomId]).toEqual([id, id]);
    expect([getRoom(f.sql, "old"), getWire(f.sql, "direct")]).toEqual([null, null]);
  });

for (const when of ["before the last yes", "after it"] as const)
  scenario(`ends with a clear reason when it would do something else, ${when}`, async (f) => {
    ready(f);
    const askId = await ask(f);
    await f.approve("jo", askId);
    const late = when === "after it";
    if (late) {
      // kitshn could not make it at once, and tries again.
      f.sql.exec("CREATE TRIGGER full BEFORE INSERT ON rooms BEGIN SELECT RAISE(ABORT,'full'); END");
      await f.approve("owner", askId);
      await f.settle();
      f.sql.exec("DROP TRIGGER full");
    }
    // The Folder is not empty any more, so it would stay.
    putCard(f.sql, card("extra", { roomId: "old" }));
    f.changed();
    // Whoever has not said yes yet is not asked any more.
    if (!late) expect(await f.view("owner", askId)).toBeUndefined();
    f.advance(120_000);
    await f.settle();
    untouched(f);
    const why = "Something that this request decides on changed, so nobody can approve it any more.";
    const page = (await f.view("kim", askId))!;
    expect(page.state).toBe("stale");
    expect(requestEnd(page, Date.now())).toContain(late ? why : "Something changed");
    expect((await f.own("kim", OP, plan())).error?.message).toContain(why);
    // It does not come back once the card is gone again.
    f.sql.exec("DELETE FROM cards WHERE id='extra'");
    f.changed();
    f.advance(120_000);
    await f.settle();
    untouched(f);
  });

scenario("a call that names the request of another Room gets neither of them", async (f) => {
  ready(f);
  const askId = await ask(f);
  await both(f, askId);
  await f.settle();
  const page = await f.browser("kim");
  const other = plan({ requestId: "two", name: "Other", promoteWireIds: [], cards: [] });
  const answer = await page("/op/" + OP, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Kitshn-Identity": "1",
      "x-kitshn-request-parent": askId,
    },
    body: JSON.stringify(other),
  });
  expect(await answer.json()).toMatchObject({ ok: false, error: { code: "refused" } });
  expect(labs(f)).toHaveLength(1);
});

plainScenario("an approver reads that somebody loses a card only where that is so", async (f) => {
  ready(f);
  const texts = async (askId: string) =>
    (await f.view("jo", askId))!.decision!.lines.map(({ text }) => text).join("\n");
  const both = await texts(await ask(f));
  // The shares of the new Room give both of them what they can see and use now.
  expect(both).toContain("bot gains view on the Room Lab and all in it.");
  expect(both).toContain("bot goes from control to view on app and note.");
  expect(both).not.toMatch(/no longer (see|use)/);
  const { askId } = await f.own("kim", OP, plan({ requestId: "none", promoteWireIds: [], wires: [] }));
  const none = await texts(askId!);
  expect(none).toContain("bot loses control on app and note.");
  expect(none).toContain("bot can no longer see app and note");
});

scenario(
  "a request from before the update still waits for its caller, who makes the same Room again",
  async (f) => {
    ready(f);
    const askId = await ask(f);
    // As the older kitshn kept it: nothing starts by itself.
    f.sql.exec(
      "UPDATE request_operation_refs SET projection=json_remove(projection,'$.start') WHERE parent=?",
      askId,
    );
    f.update();
    await both(f, askId);
    await f.settle();
    untouched(f);
    expect((await f.view("kim", askId))!.state).toBe("ready");
    // A page that loaded anew sends another request ID, and nobody is asked twice.
    expect(await f.own("kim", OP, plan({ requestId: "after" }))).toMatchObject({ ok: true });
    expect(labs(f)).toHaveLength(1);
  },
);
