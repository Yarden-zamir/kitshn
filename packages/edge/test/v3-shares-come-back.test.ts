// An Undo that brings a share back, and a new Room that comes with shares: both give access, and both ask one person.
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
  scenario("asks nobody where several have to approve", async (f) => {
    const send = await undone(f, TWO);
    const answer = await send();
    expect([answer.ok, answer.askId]).toEqual([false, undefined]);
    expect(answer.error?.message).toContain("Ask an owner");
    expect(f.requests()).toEqual([]);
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
    expect(await send()).toMatchObject({ ok: true });
    expect(labs(f)).toMatchObject([{ who: "kim" }]);
    await send();
    expect(labs(f)).toHaveLength(1);
  });
  scenario("the yes counts for these shares only", async (f) => {
    setUp(f, [approval("jo")]);
    const { askId } = await f.op("bot", "organize.createRoomAndMove", room("one"));
    await f.approve("jo", askId);
    const other = await f.op("bot", "organize.createRoomAndMove", room("two", ["kim", "shop"]));
    expect(other).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(other.askId).not.toBe(askId);
    expect(labs(f)).toEqual([]);
  });
  scenario("asks nobody where several have to approve", async (f) => {
    setUp(f, TWO);
    const answer = await f.op("bot", "organize.createRoomAndMove", room("one"));
    expect([answer.ok, answer.askId]).toEqual([false, undefined]);
    expect(f.requests()).toEqual([]);
  });
});
