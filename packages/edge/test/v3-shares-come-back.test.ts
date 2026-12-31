// An Undo that brings a share back, and a new Room that comes with shares: both give access, and both ask
// everybody whom the share of the caller names.
import { describe, expect } from "vitest";
import { getWire, putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Fixture, TWO, approval, scenario } from "./two-approvals.ts";

const kims = { targetKind: "card", targetId: "app", level: "use" };
/** kim could use the app, and an owner took that away. bot may ask to bring it back. */
const undone = async (f: Fixture, requirements: readonly object[] = [approval("jo")]) => {
  f.grant("app", "kim", { id: "kims", ...kims });
  f.shareAll([{ id: "asks", who: "bot", targetId: "garden", targetKind: "room", requirements }]);
  f.changed();
  const { data } = await f.op("owner", "wire.delete", { wireId: "kims" });
  return () => f.op("bot", "change.undo", { changeId: data.changeId });
};
const back = (f: Fixture) => getWire(f.sql, "kims") !== null;

describe("Undo of a share", () => {
  scenario("asks one person, who reads who gets it back, and brings it back once", async (f) => {
    const send = await undone(f);
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
    const { rows, effects } = (await f.view("jo", asked.askId!))!;
    expect(rows.map(({ label }) => label)).toEqual(["jo"]);
    expect(effects.join("\n")).toMatch(/kim .*use/);
    expect((await send()).askId).toBe(asked.askId);
    expect(back(f)).toBe(false);
    expect(await f.approve("jo", asked.askId)).toEqual({ accepted: true });
    expect(await send()).toMatchObject({ ok: true });
    expect(back(f)).toBe(true);
    expect((await send()).ok).toBe(false);
    expect(f.requests()).toEqual(["consumed"]);
  });
  for (const [why, change] of Object.entries({
    "jo controls it no more": (f: Fixture) => f.grant("garden", "jo", { id: "jo", level: "view" }),
    "the caller lost their share": (f: Fixture) => f.sql.exec("DELETE FROM wires WHERE id='asks'"),
    "a Pause began": (f: Fixture) => f.pause(true),
  }))
    scenario(`brings nothing back after ${why}`, async (f) => {
      const send = await undone(f);
      const { askId } = await send();
      await f.approve("jo", askId);
      change(f);
      f.changed();
      expect((await send()).ok).toBe(false);
      expect(back(f)).toBe(false);
    });
  scenario("asks both where two have to approve, and one of them is not enough", async (f) => {
    const send = await undone(f, TWO);
    const { askId } = await send();
    await f.approve("jo", askId);
    expect([(await send()).askId, back(f)]).toEqual([askId, false]);
    await f.approve("owner", askId);
    expect(await send()).toMatchObject({ ok: true });
    expect(back(f)).toBe(true);
  });
});

describe("a new Room with shares", () => {
  const room = (requestId: string, who: string[] = ["kim"]) => ({
    requestId,
    name: "Lab",
    parentRoomId: null,
    promoteWireIds: [],
    cards: [],
    wires: who.map((id) => ({
      who: id,
      level: "view",
      ops: null,
      needsPasskey: false,
      // Whoever asks passes on the condition of their own share.
      asks: "jo",
      endsAt: null,
    })),
  });
  const setUp = (f: Fixture, requirements: readonly object[]) => {
    f.grant("kitshn", "jo", { id: "jo" });
    f.shareAll([{ id: "asks", who: "bot", targetId: "kitshn", targetKind: "room", requirements }]);
    putCard(f.sql, card("plain", { roomId: "garden" }));
    f.changed();
  };
  const labs = (f: Fixture) =>
    f.sql
      .exec("SELECT w.who FROM rooms r LEFT JOIN wires w ON w.target_id=r.id WHERE r.name='Lab'")
      .toArray();
  scenario("asks one person for the Room and its shares, and makes both once", async (f) => {
    setUp(f, [approval("jo")]);
    const send = () => f.op("bot", "organize.createRoomAndMove", room("one"));
    const asked = await send();
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, identityRequest: true });
    expect((await f.view("jo", asked.askId!))!.effects.join("\n")).toMatch(/kim .*Lab/);
    expect(labs(f)).toEqual([]);
    expect(await f.approve("jo", asked.askId)).toEqual({ accepted: true });
    await f.settle();
    // Nobody has to send it again. Whoever does reads what was made.
    expect(labs(f)).toMatchObject([{ who: "kim" }]);
    const made = await send();
    expect(made).toMatchObject({ ok: true, data: { roomId: expect.any(String) } });
    expect(await send()).toEqual(made);
    expect(labs(f)).toHaveLength(1);
    const read = await f.op("bot", "ask.read", { askId: asked.askId });
    expect(read.data).toMatchObject({
      nextAction: { kind: "done" },
      next: expect.stringMatching(/^Approved\. The Room/),
    });
  });
  scenario("the yes counts for these shares only", async (f) => {
    setUp(f, [approval("jo")]);
    const { askId } = await f.op("bot", "organize.createRoomAndMove", room("one"));
    await f.approve("jo", askId);
    const other = await f.op("bot", "organize.createRoomAndMove", room("two", ["kim", "shop"]));
    expect(other).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(other.askId).not.toBe(askId);
    expect(labs(f)).toMatchObject([{ who: "kim" }]);
  });
  scenario("asks both where two have to approve, and one of them is not enough", async (f) => {
    setUp(f, TWO);
    const send = () => f.op("bot", "organize.createRoomAndMove", room("one"));
    const { askId } = await send();
    await f.approve("jo", askId);
    expect([(await send()).askId, labs(f)]).toEqual([askId, []]);
    await f.approve("owner", askId);
    expect(await send()).toMatchObject({ ok: true });
    expect(labs(f)).toHaveLength(1);
  });
  scenario("gives nobody more than whoever approves holds", async (f) => {
    setUp(f, [approval("jo")]);
    f.grant("kitshn", "jo", { id: "jo", level: "control", ops: ["room.create", "card.move"] });
    f.changed();
    const plan = room("one");
    const wires = plan.wires.map((wire) => ({ ...wire, level: "control", asks: null }));
    const asked = await f.op("bot", "organize.createRoomAndMove", { ...plan, wires });
    expect([asked.ok, asked.askId]).toEqual([false, undefined]);
    expect(labs(f)).toEqual([]);
  });
  for (const [who, level, ok] of [
    ["may give what they hold", "view", true],
    ["gives themselves nothing more than they hold", "control", false],
  ] as const)
    scenario(`whoever needs no approval ${who}`, async (f) => {
      f.unshare();
      const ops = ["room.create", "card.move", "wire.set", "wire.delete", "room.delete"];
      f.grant("kitshn", "kim", { id: "kims", level: "control", ops });
      if (ok) f.grant("kitshn", "kim", { id: "sees", level: "view" });
      f.changed();
      const plan = room("one");
      const wires = plan.wires.map((wire) => ({ ...wire, who: "kim", level, asks: null }));
      expect((await f.op("kim", "organize.createRoomAndMove", { ...plan, wires })).ok).toBe(ok);
      expect(labs(f)).toHaveLength(ok ? 1 : 0);
    });
});
