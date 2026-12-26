// What a Pause ends beside changes of the map: the same request ID, commands that start by themselves, shares and checks.
import { expect } from "vitest";
import { getMeta } from "../src/v3/db/store.ts";
import { type Fixture, TWO, both, machineOf, scenario } from "./two-approvals.ts";

const cycle = async (f: Fixture) => {
  for (const paused of [true, false])
    expect(await f.op("jo", "pause.set", { paused })).toMatchObject({ ok: true });
};
const one = (f: Fixture) => {
  f.grant("kitshn", "jo");
  f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
  f.changed();
};
const several = (f: Fixture) => {
  f.grant("kitshn", "jo");
  f.shareAll([{ id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO }]);
  f.changed();
};
const yes = (f: Fixture, askId: string | undefined) =>
  f.op("jo", "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });
for (const [way, setUp] of [
  ["one approver", one],
  ["several", several],
] as const)
  for (const approved of [false, true])
    scenario(
      `${way}, ${approved ? "approved" : "open"}: the same call with the same request ID asks anew`,
      async (f) => {
        setUp(f);
        const id = crypto.randomUUID();
        const send = async () =>
          (
            await f.post("bot", "/op/room.rename", JSON.stringify({ roomId: "garden", name: "Yard" }), {
              "x-kitshn-request-id": id,
            })
          ).json<{ ok: boolean; askId?: string }>();
        const { askId } = await send();
        if (approved) await (setUp === several ? both(f, askId) : yes(f, askId));
        await cycle(f);
        const again = await send();
        expect(again).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(again.askId).not.toBe(askId);
      },
    );
for (const pausedFor of [0, 5 * 60_000])
  scenario(
    `a detached command that everybody approved never starts after a Pause of ${pausedFor} ms`,
    async (f) => {
      several(f);
      machineOf(f);
      const { askId } = await f.op("bot", "exec.run", { cardId: "box", argv: ["ls"], detach: true });
      f.sites.offline = true;
      await both(f, askId);
      await f.op("jo", "pause.set", { paused: true });
      f.advance(pausedFor);
      await f.settle();
      f.sites.offline = false;
      await f.op("jo", "pause.set", { paused: false });
      for (let n = 0; n < 5; n++) {
        f.advance(60_000);
        await f.settle();
      }
      expect(f.sql.exec("SELECT 1 FROM jobs WHERE kind LIKE 'exec%' OR kind='run'").toArray()).toEqual([]);
      expect(f.sql.exec("SELECT 1 FROM run_restarts WHERE due IS NOT NULL").toArray()).toEqual([]);
      const { data } = await f.op("bot", "ask.read", { askId });
      expect(data.next).toContain("ended with a Pause");
    },
  );
scenario("two Resumes at once, and a Pause right behind them", async (f) => {
  one(f);
  await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" });
  await f.op("jo", "pause.set", { paused: true });
  const answers = await Promise.all(
    [false, false, true].map((paused) => f.op("jo", "pause.set", { paused })),
  );
  expect(answers.every(({ ok }) => ok)).toBe(true);
  expect(getMeta(f.sql, "pause_mode")).toBe("pause");
  await f.op("jo", "pause.set", { paused: false });
  // What somebody asks after the Resume stays open over a second Resume.
  const { askId } = await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" });
  await f.op("jo", "pause.set", { paused: false });
  expect((await f.op("bot", "ask.read", { askId })).data.state).toBe("pending");
});
scenario("a request for a share, and one to verify, end too", async (f) => {
  several(f);
  f.grant("garden", "kim", { needsPasskey: true });
  f.changed();
  const window = await f.own("kim", "room.rename", { roomId: "garden", name: "Yard" });
  expect(window.askId, JSON.stringify(window)).toBeDefined();
  await cycle(f);
  expect(await f.view("kim", window.askId!)).toMatchObject({ state: "stale", endedByPause: true });
  const again = await f.own("kim", "room.rename", { roomId: "garden", name: "Yard" });
  expect(again.askId).not.toBe(window.askId);
});
scenario("combined approvals off during the Pause and on again after it", async (f) => {
  several(f);
  const { askId } = await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" });
  await both(f, askId);
  await f.op("jo", "pause.set", { paused: true });
  f.flags.enabled = false;
  f.restart();
  expect(await f.op("jo", "pause.set", { paused: false })).toMatchObject({ ok: true });
  f.flags.enabled = true;
  f.restart();
  expect(f.requests()).toEqual(["stale"]);
  expect((await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" })).ok).toBe(false);
});
scenario("a release that started on approvals goes live after a Pause", async (f) => {
  await f.approved();
  const { data } = await f.deploy();
  await f.upload(data.revision);
  f.grant("kitshn", "jo");
  f.changed();
  await cycle(f);
  const live = await f.activate(data.revision);
  expect(live.ok).toBe(true);
});
