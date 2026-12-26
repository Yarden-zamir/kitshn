// A Pause ends every open request and every approval that nobody used yet, whoever looked at them meanwhile.
import { describe, expect } from "vitest";
import { getAsk, getMeta } from "../src/v3/db/store.ts";
import { type Fixture, TWO, both, scenario } from "./two-approvals.ts";

const mode = (f: Fixture) => getMeta(f.sql, "pause_mode") ?? "off";
const PAUSE = { paused: true };
const RESUME = { paused: false };
const input = { roomId: "garden", name: "Yard" };
const send = (f: Fixture) => f.op("bot", "room.rename", input);
const yes = (f: Fixture, askId: string | undefined, duration = "once") =>
  f.op("jo", "ask.answer", { askId, answer: "approve", duration, targetScope: "card", opScope: "op" });
const read = async (f: Fixture, askId: string | undefined, who = "bot") =>
  (await f.op(who, "ask.read", { askId })).data;
const HOW = "This request ended with a Pause, and nothing ran.";

for (const [way, several] of [
  ["one approver", false],
  ["several", true],
] as const)
  describe(way, () => {
    const setUp = (f: Fixture) => {
      f.grant("kitshn", "jo");
      if (several)
        f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
      else f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
      f.changed();
    };
    const approve = async (f: Fixture, askId: string | undefined) => {
      if (several) await both(f, askId);
      else expect(await yes(f, askId)).toMatchObject({ ok: true });
    };
    const state = async (f: Fixture, askId: string | undefined) => (await read(f, askId)).state;

    for (const approved of [false, true])
      for (const looks of [false, true])
        for (const pause of [PAUSE, { ...PAUSE, lockdown: true }])
          scenario(
            `ends one that is ${approved ? "approved" : "open"}, ${looks ? "seen" : "not seen"} during ${JSON.stringify(pause)}`,
            async (f) => {
              setUp(f);
              const { askId } = await send(f);
              if (approved) await approve(f, askId);
              expect(await f.op("jo", "pause.set", pause)).toMatchObject({ ok: true });
              if (looks) {
                expect(await read(f, askId)).toMatchObject({
                  state: "expired",
                  next: expect.stringContaining(HOW),
                  nextAction: { kind: "stop", reason: "changed" },
                });
                if (several) await f.view("jo", askId!);
              }
              expect(await send(f)).toMatchObject({ ok: false, error: { code: "paused" } });
              expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
              expect(await read(f, askId)).toMatchObject({
                state: "expired",
                next: expect.stringContaining(HOW),
              });
              // The same call asks anew, and needs everybody again.
              const again = await send(f);
              expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
              expect(again.askId).not.toBe(askId);
              await approve(f, again.askId);
              expect(await send(f)).toMatchObject({ ok: true });
            },
          );
    scenario("an unused approval of a Pause ends with the Pause of somebody else", async (f) => {
      setUp(f);
      const ask = () => f.op("bot", "pause.set", PAUSE);
      const { askId } = await ask();
      await approve(f, askId);
      await f.op("jo", "pause.set", PAUSE);
      await f.op("jo", "pause.set", RESUME);
      expect(await ask()).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(mode(f)).toBe("off");
    });
    scenario("a Pause that an approval starts uses it first, and ends the others", async (f) => {
      setUp(f);
      const other = await send(f);
      const { askId } = await f.op("bot", "pause.set", PAUSE);
      await approve(f, askId);
      expect(await f.op("bot", "pause.set", PAUSE)).toMatchObject({ ok: true });
      await f.op("jo", "pause.set", RESUME);
      expect(await state(f, askId)).toBe("approved");
      expect(await state(f, other.askId)).toBe("expired");
    });
    scenario("a step between Pause and Lockdown brings nothing back", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await approve(f, askId);
      for (const step of [{ ...PAUSE, lockdown: true }, PAUSE, RESUME])
        expect(await f.op("jo", "pause.set", step)).toMatchObject({ ok: true });
      expect(await send(f)).toMatchObject({ ok: false });
    });
    scenario("nobody approves during a Pause what was open before", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await f.op("jo", "pause.set", PAUSE);
      // It is out of their Inbox.
      if (several) expect(await f.view("jo", askId!)).toBeUndefined();
      else expect(await yes(f, askId)).toMatchObject({ ok: false });
      await f.op("jo", "pause.set", RESUME);
      expect(await send(f)).toMatchObject({ ok: false });
    });
    scenario("an approval opens nothing that still runs during a Pause", async (f) => {
      setUp(f);
      const drop = () => f.op("bot", "member.delete", { memberId: "kim" });
      const { askId } = await drop();
      await approve(f, askId);
      await f.op("jo", "pause.set", PAUSE);
      expect(await drop()).toMatchObject({ ok: false });
      expect(f.sql.exec("SELECT 1 FROM members WHERE id='kim'").toArray()).toHaveLength(1);
    });
    scenario("what ran before stays as it is", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await approve(f, askId);
      expect(await send(f)).toMatchObject({ ok: true });
      await f.op("jo", "pause.set", PAUSE);
      expect(await state(f, askId)).toBe("approved");
      await f.op("jo", "pause.set", RESUME);
      expect(await state(f, askId)).toBe("approved");
    });
    scenario("a Resume of a kitshn that goes on ends nothing", async (f) => {
      setUp(f);
      const { askId } = await send(f);
      await approve(f, askId);
      expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
      expect(await send(f)).toMatchObject({ ok: true });
    });
  });

scenario("an approval for a time gave a share, and that goes on after a Pause", async (f) => {
  f.grant("kitshn", "jo");
  f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
  f.changed();
  const { askId } = await send(f);
  expect(await yes(f, askId, "24h")).toMatchObject({ ok: true });
  await f.op("jo", "pause.set", PAUSE);
  await f.op("jo", "pause.set", RESUME);
  expect(getAsk(f.sql, askId as never)?.state).toBe("approved");
  expect(await send(f)).toMatchObject({ ok: true });
});
scenario("a request that kitshn cannot read keeps nobody from resuming", async (f) => {
  f.grant("kitshn", "jo");
  f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
  f.changed();
  const { askId } = await send(f);
  const other = await f.op("bot", "room.rename", { roomId: "garden", name: "Shed" });
  f.sql.exec("UPDATE request_parents SET frozen=json_set(frozen,'$.rowCount',7) WHERE id=?", askId!);
  await f.op("jo", "pause.set", PAUSE);
  expect(await f.op("jo", "pause.set", RESUME)).toMatchObject({ ok: true });
  expect(mode(f)).toBe("off");
  const closed = f.sql.exec("SELECT closed FROM request_parents WHERE id IN (?,?)", askId!, other.askId!);
  expect(closed.toArray()).toEqual([{ closed: "stale" }, { closed: "stale" }]);
});
