// A Pause that somebody asks for: what the page says, that nobody is asked to resume, and what it ends.
import { wholeMap } from "@kitshn/core";
import { changeText } from "@kitshn/core/change-text";
import { describe, expect } from "vitest";
import { getMeta } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { type Fixture, TWO, both, plainScenario as scenario } from "./two-approvals.ts";

const mode = (f: Fixture) => getMeta(f.sql, "pause_mode") ?? "off";
const answer = (f: Fixture, askId: string | undefined, duration = "once") =>
  f.op("jo", "ask.answer", { askId, answer: "approve", duration, targetScope: "card", opScope: "op" });
const setUp = (f: Fixture, several: boolean) => {
  f.grant("kitshn", "jo");
  if (several)
    f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
  else f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
  f.changed();
};
const page = async (f: Fixture, askId: string | undefined) => {
  const [own] = f.sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id=?", askId!).toArray();
  if (own) {
    const { headline, effects } = JSON.parse(own.spec) as { headline: string; effects: string[] };
    return [headline, ...effects];
  }
  const { decision } = (await f.view("jo", askId!))!;
  return [decision!.headline, ...decision!.lines.map(({ text }) => text)];
};

for (const [way, several] of [
  ["one approver", false],
  ["several", true],
] as const)
  describe(way, () => {
    for (const [what, input, title] of [
      ["a Pause", { paused: true }, "Pause kitshn"],
      ["a lockdown", { paused: true, lockdown: true }, "Put kitshn in lockdown"],
    ] as const)
      scenario(`${what} starts once, after everybody approved`, async (f) => {
        setUp(f, several);
        const ask = () => f.op("bot", "pause.set", input);
        const { askId } = await ask();
        const lines = await page(f, askId);
        expect(lines[0]).toBe(title);
        expect(lines).toContain(
          "What rests on approvals ends: open terminals and ports, unused codes, and what runs by itself.",
        );
        expect(lines).toContain(
          "Nobody can ask to resume. Only somebody who may do it without an approval can.",
        );
        expect(lines).toContain(
          "lockdown" in input ? "Public sites need a login too." : "Public sites stay up.",
        );
        expect(mode(f)).toBe("off");
        if (several) await both(f, askId);
        else expect(await answer(f, askId)).toMatchObject({ ok: true });
        expect(mode(f)).toBe("off");
        expect(await ask()).toMatchObject({ ok: true });
        expect(mode(f)).toBe("lockdown" in input ? "lockdown" : "pause");
        // The same approval starts no second one, and nobody is asked during a Pause.
        expect(await f.op("bot", "pause.set", { paused: false })).toMatchObject({ ok: false });
        expect(mode(f)).not.toBe("off");
        expect(await f.op("jo", "pause.set", { paused: false })).toMatchObject({ ok: true });
        expect(mode(f)).toBe("off");
        const again = await ask();
        expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(again.askId).not.toBe(askId);
      });
    scenario("nobody is asked to resume, also not before a Pause", async (f) => {
      setUp(f, several);
      const early = await f.op("bot", "pause.set", { paused: false });
      expect(early).toMatchObject({ ok: false });
      expect(early.askId).toBeUndefined();
      await f.op("jo", "pause.set", { paused: true });
      const late = await f.op("bot", "pause.set", { paused: false });
      expect(late).toMatchObject({ ok: false });
      expect(late.askId).toBeUndefined();
      expect(mode(f)).toBe("pause");
    });
    scenario("nobody is asked during a Pause to go from one kind to the other", async (f) => {
      setUp(f, several);
      await f.op("jo", "pause.set", { paused: true, lockdown: true });
      const less = await f.op("bot", "pause.set", { paused: true });
      expect(less).toMatchObject({ ok: false });
      expect(less.askId).toBeUndefined();
      expect(mode(f)).toBe("lockdown");
    });
  });

scenario(
  "an approval of a Pause for longer than once is refused, because it would let them resume too",
  async (f) => {
    setUp(f, false);
    const { askId } = await f.op("bot", "pause.set", { paused: true });
    expect(await answer(f, askId, "1h")).toMatchObject({ ok: false });
    expect(await answer(f, askId)).toMatchObject({ ok: true });
  },
);
scenario("a code that waits for its computer ends with a Pause that several people approved", async (f) => {
  setUp(f, true);
  const join = () => f.op("bot", "machine.join", { name: "Attic" });
  const asked = await join();
  await both(f, asked.askId);
  expect(await join()).toMatchObject({ ok: true });
  const pause = await f.op("bot", "pause.set", { paused: true });
  await both(f, pause.askId);
  expect(await f.op("bot", "pause.set", { paused: true })).toMatchObject({ ok: true });
  await f.op("jo", "pause.set", { paused: false });
  const read = await f.op("bot", "ask.read", { askId: asked.askId });
  expect(JSON.stringify(read.data)).toContain("gives no way in any more");
});

describe("History of a Pause", () => {
  const entries = (f: Fixture) =>
    f.sql
      .exec<{ id: number; member: string; summary: string }>(
        "SELECT id, member, summary FROM changes WHERE summary GLOB 'pause.set *' ORDER BY id",
      )
      .toArray();
  const words = (f: Fixture) =>
    entries(f).map(
      ({ member, summary }) =>
        `${member}: ${changeText(summary, wholeMap(loadGraph(f.sql)), { full: String, clock: String })}`,
    );
  scenario("says who paused, locked down and resumed, also while kitshn is paused", async (f) => {
    setUp(f, false);
    for (const input of [{ paused: true }, { paused: true, lockdown: true }, { paused: false }])
      expect(await f.op("jo", "pause.set", input)).toMatchObject({ ok: true });
    // The same state again is no news.
    await f.op("jo", "pause.set", { paused: false });
    expect(words(f)).toEqual(["jo: Paused kitshn", "jo: Put kitshn in lockdown", "jo: Resumed kitshn"]);
    const [first] = entries(f);
    expect(await f.op("jo", "change.undo", { changeId: String(first!.id) })).toMatchObject({ ok: false });
    // Then its row in History has no button for it either (`undoable` in history.ts).
    const blocked = f.sql.exec(
      "SELECT 1 FROM changes WHERE summary GLOB 'pause.set *' AND undo_blocked IS NOT NULL",
    );
    expect(blocked.toArray()).toHaveLength(3);
    expect(mode(f)).toBe("off");
  });
  for (const [way, several, who] of [
    ["one approver", false, "jo"],
    ["several", true, "jo and owner"],
  ] as const)
    scenario(`says who approved it: ${way}`, async (f) => {
      setUp(f, several);
      const { askId } = await f.op("bot", "pause.set", { paused: true });
      expect(entries(f)).toEqual([]);
      if (several) await both(f, askId);
      else await answer(f, askId);
      expect(await f.op("bot", "pause.set", { paused: true })).toMatchObject({ ok: true });
      expect(words(f)).toEqual([`bot: Paused kitshn, approved by ${who}`]);
    });
  scenario("kitshn pauses also when it cannot write that", async (f) => {
    setUp(f, false);
    f.sql.exec("CREATE TRIGGER full BEFORE INSERT ON changes BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(await f.op("jo", "pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(mode(f)).toBe("pause");
    expect(entries(f)).toEqual([]);
  });
});

describe("an owner whose share needs a passkey", () => {
  const ana = (f: Fixture, input: object, passkey: boolean) =>
    f.as(
      { verifier: "person", externalId: "jo@example.com", passkey, issuedAt: Math.floor(Date.now() / 1000) },
      "pause.set",
      input,
    );
  const start = (f: Fixture) => {
    f.grant("kitshn", "jo", { needsPasskey: true });
    f.changed();
  };
  for (const [what, before, input, after] of [
    ["starts a Pause", null, { paused: true }, "pause"],
    ["starts a lockdown", null, { paused: true, lockdown: true }, "lockdown"],
    ["resumes a Pause", { paused: true }, { paused: false }, "off"],
    ["resumes a lockdown", { paused: true, lockdown: true }, { paused: false }, "off"],
  ] as const)
    scenario(`${what}: first the passkey, then it happens`, async (f) => {
      start(f);
      if (before) expect(await f.op("owner", "pause.set", before)).toMatchObject({ ok: true });
      const was = mode(f);
      expect(await ana(f, input, false)).toMatchObject({
        ok: false,
        error: { code: "passkey" },
      });
      expect(mode(f)).toBe(was);
      const done = await ana(f, input, true);
      expect(done, JSON.stringify(done)).toMatchObject({ ok: true });
      expect(mode(f)).toBe(after);
    });
  scenario("somebody who needs an approval after the passkey too makes no request to resume", async (f) => {
    f.grant("kitshn", "jo", { needsPasskey: true, asks: "owner" });
    f.changed();
    for (const passkey of [false, true]) {
      const { ok, askId } = await ana(f, { paused: false }, passkey);
      expect({ ok, askId }).toEqual({ ok: false, askId: undefined });
    }
    expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
  });
});
