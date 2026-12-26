// A Pause that somebody asks for, next to everything else that happens meanwhile.
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { expect } from "vitest";
import { getMeta } from "../src/v3/db/store.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import { type Fixture, TWO, approval, both, scenario } from "./two-approvals.ts";

const mode = (f: Fixture) => getMeta(f.sql, "pause_mode") ?? "off";
const yes = (f: Fixture, askId: string | undefined, duration = "once") =>
  f.op("jo", "ask.answer", { askId, answer: "approve", duration, targetScope: "card", opScope: "op" });
const one = (f: Fixture, more: object = {}) => {
  f.grant("kitshn", "jo");
  f.grant("kitshn", "bot", { id: "bots", asks: "jo", ...more });
  f.changed();
};
const several = (f: Fixture, more: object = {}) => {
  f.grant("kitshn", "jo");
  f.shareAll([
    { id: "share", targetKind: "room", targetId: "kitshn", who: "bot", requirements: TWO, ...more },
  ]);
  f.changed();
};
const PAUSE = { paused: true };
const LOCK = { paused: true, lockdown: true };

for (const [way, setUp] of [
  ["one approver", one],
  ["several", several],
] as const) {
  const approved = async (f: Fixture, input: object) => {
    const { askId } = await f.op("bot", "pause.set", input);
    if (setUp === several) await both(f, askId);
    else expect(await yes(f, askId)).toMatchObject({ ok: true });
    return askId!;
  };
  scenario(`${way}: an approval of a Pause from before never eases a Lockdown`, async (f) => {
    setUp(f);
    await approved(f, PAUSE);
    expect(await f.op("jo", "pause.set", LOCK)).toMatchObject({ ok: true });
    const answer = await f.op("bot", "pause.set", PAUSE);
    expect([mode(f), answer.ok]).toEqual(["lockdown", false]);
  });
  scenario(`${way}: an approval of a Lockdown from before does not change a Pause`, async (f) => {
    setUp(f);
    await approved(f, LOCK);
    expect(await f.op("jo", "pause.set", PAUSE)).toMatchObject({ ok: true });
    const answer = await f.op("bot", "pause.set", LOCK);
    expect([mode(f), answer.ok]).toEqual(["pause", false]);
  });
  scenario(
    `${way}: an unused approval still pauses once after a Pause and a Resume of the owner`,
    async (f) => {
      setUp(f);
      await approved(f, PAUSE);
      await f.op("jo", "pause.set", PAUSE);
      await f.op("jo", "pause.set", { paused: false });
      expect(await f.op("bot", "pause.set", PAUSE)).toMatchObject({ ok: true });
      await f.op("jo", "pause.set", { paused: false });
      expect(await f.op("bot", "pause.set", PAUSE)).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(mode(f)).toBe("off");
    },
  );
  scenario(`${way}: a share for pause.set alone`, async (f) => {
    setUp(f, { ops: ["pause.set"] });
    await approved(f, PAUSE);
    expect(await f.op("bot", "pause.set", PAUSE)).toMatchObject({ ok: true });
    const resume = await f.op("bot", "pause.set", { paused: false });
    expect([mode(f), resume.ok, resume.askId]).toEqual(["pause", false, undefined]);
  });
  scenario(`${way}: a lost reply`, async (f) => {
    setUp(f);
    const send = async (id: string) =>
      (await f.post("bot", "/op/pause.set", JSON.stringify(PAUSE), { "x-kitshn-request-id": id })).json<{
        ok: boolean;
        askId?: string;
        error?: { code: string };
      }>();
    const id = crypto.randomUUID();
    const { askId } = await send(id);
    if (setUp === several) await both(f, askId);
    else await yes(f, askId);
    expect(await send(id)).toMatchObject({ ok: true });
    expect(await send(id)).toMatchObject({ ok: true });
    expect(await send(crypto.randomUUID())).toMatchObject({ ok: false, error: { code: "paused" } });
    await f.op("jo", "pause.set", { paused: false });
    // The old call again says what it did, and pauses nothing.
    expect(await send(id)).toMatchObject({ ok: true });
    expect(mode(f)).toBe("off");
    if (setUp === several) {
      expect(f.requests()).toEqual(["consumed"]);
      expect(f.sql.exec("SELECT outcome FROM request_receipts").toArray()).toEqual([
        { outcome: "confirmed" },
      ]);
    }
  });
  scenario(`${way}: two calls at the same moment use the approval once`, async (f) => {
    setUp(f);
    await approved(f, PAUSE);
    const answers = await Promise.all([1, 2].map(() => f.op("bot", "pause.set", PAUSE)));
    expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
  });
  scenario(`${way}: an approver who lost the share`, async (f) => {
    setUp(f);
    await approved(f, PAUSE);
    f.sql.exec("DELETE FROM wires WHERE id='kitshn-jo'");
    f.changed();
    const answer = await f.op("bot", "pause.set", PAUSE);
    expect([mode(f), answer.ok]).toEqual(["off", false]);
  });
}

scenario(
  "an open request ends when somebody reads it during a Pause, as the page says, and can be sent again",
  async (f) => {
    several(f);
    const { askId } = await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" });
    expect((await f.view("jo", askId!))?.state).toBe("pending");
    await f.op("jo", "pause.set", PAUSE);
    await f.view("jo", askId!);
    await f.op("jo", "pause.set", { paused: false });
    expect((await f.view("jo", askId!))?.state).toBe("stale");
    const again = await f.op("bot", "room.rename", { roomId: "garden", name: "Yard" });
    expect((await f.view("jo", again.askId!))?.state).toBe("pending");
  },
);
scenario("an owner with a login of kitshn resumes", async (f) => {
  f.grant("kitshn", "jo");
  f.changed();
  await f.op("owner", "pause.set", PAUSE);
  expect(await f.own("jo", "pause.set", { paused: false })).toMatchObject({ ok: true });
  expect(mode(f)).toBe("off");
});
scenario("an owner whose share needs a verification verifies before a Pause", async (f) => {
  f.shareAll([
    {
      id: "kim",
      targetId: KITSHN_ROOM_ID,
      who: "kim",
      requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 }],
    },
  ]);
  f.changed();
  const asked = await f.own("kim", "pause.set", PAUSE);
  expect(asked).toMatchObject({ ok: false, identityRequest: true, askId: expect.any(String) });
  expect(mode(f)).toBe("off");
});
scenario("callers that nobody may be asked for", async (f) => {
  several(f, { who: "kim" });
  const none = async (caller: object, input: object = PAUSE) => {
    const answer = await f.as(caller, "pause.set", input).catch((error: unknown) => ({ ok: false, error }));
    expect(answer.ok).toBe(false);
    expect((answer as { askId?: string }).askId).toBeUndefined();
  };
  await none({ memberId: "kim", plugin: "secrets" });
  await none({ memberId: "kim", siteButton: "site" });
  await none({ memberId: "kim", preview: true });
  await none({ memberId: "kim", cause: { eventId: "x", depth: 1 } });
  await none({ memberId: "everyone" });
  await none({ memberId: "everyone" }, { paused: false });
  expect(f.requests()).toEqual([]);
});
scenario("a visitor with no login learns nothing", async (f) => {
  several(f);
  const visit = async (input: object) => {
    const response = await f.site().fetch(
      new Request("https://home.example.com/public/op/pause.set", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CALLER_HEADER]: JSON.stringify({
            verifier: "everyone",
            externalId: "*",
            preview: false,
            passkey: false,
          }),
        },
        body: JSON.stringify(input),
      }),
    );
    return [response.status, (await response.text()).slice(0, 200)];
  };
  const nobody = [403, expect.stringContaining("No member holds everyone:*.")];
  expect([await visit(PAUSE), await visit({ paused: false })]).toEqual([nobody, nobody]);
  expect(mode(f)).toBe("off");
});
scenario("the caller approves too, and still needs the other one", async (f) => {
  f.grant("kitshn", "jo");
  f.shareAll([
    { id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements: [approval("owner"), approval("jo")] },
  ]);
  f.changed();
  const asked = await f.own("kim", "pause.set", PAUSE);
  expect(asked).toMatchObject({ ok: false, askId: expect.any(String) });
  await both(f, asked.askId);
  expect(await f.own("kim", "pause.set", PAUSE, { parent: asked.askId! })).toMatchObject({ ok: true });
  expect(mode(f)).toBe("pause");
  expect(await f.own("kim", "pause.set", { paused: false })).toMatchObject({ ok: false });
  expect(f.requests()).toEqual(["consumed"]);
});
scenario(
  "a Lockdown ends the day in which new versions of a page need no approval, and the page says so",
  async (f) => {
    several(f);
    const said = async (input: object) => {
      const { askId } = await f.op("bot", "pause.set", input);
      return (await f.view("jo", askId!))!.decision!.lines.map(({ text }) => text);
    };
    const day = "Each approval of new versions of a page for a day ends.";
    const open = "An open request to several people can end too. Then somebody has to ask again.";
    expect(await said(LOCK)).toEqual(expect.arrayContaining([day, open]));
    const pause = await said(PAUSE);
    expect(pause).toContain(open);
    expect(pause).not.toContain(day);
  },
);
const RESUME = { paused: false };

for (const combined of [true, false])
  scenario(`a person with a login, one approver, other combined shares: ${combined}`, async (f) => {
    if (!combined) f.unshare();
    f.grant("kitshn", "jo");
    f.grant("kitshn", "kim", { asks: "jo" });
    f.changed();
    const { askId, identityRequest } = await f.own("kim", "pause.set", PAUSE);
    expect(askId).toBeDefined();
    if (identityRequest) await f.approve("jo", askId);
    else expect(await yes(f, askId)).toMatchObject({ ok: true });
    await f.op("jo", "pause.set", LOCK);
    for (const more of [{}, { parent: askId! }])
      for (const input of [PAUSE, RESUME]) {
        expect((await f.own("kim", "pause.set", input, more)).ok).toBe(false);
        expect(mode(f)).toBe("lockdown");
      }
  });
for (const first of ["bot", "jo"])
  scenario(`an approved Pause and a Lockdown of the owner at the same moment, ${first} first`, async (f) => {
    f.grant("kitshn", "jo");
    f.grant("kitshn", "bot", { asks: "jo" });
    f.changed();
    expect(await yes(f, (await f.op("bot", "pause.set", PAUSE)).askId)).toMatchObject({ ok: true });
    const calls = { bot: () => f.op("bot", "pause.set", PAUSE), jo: () => f.op("jo", "pause.set", LOCK) };
    await Promise.all(first === "bot" ? [calls.bot(), calls.jo()] : [calls.jo(), calls.bot()]);
    expect(mode(f)).toBe("lockdown");
  });
for (const [what, end] of [
  ["deleted", (f: Fixture) => f.sql.exec("DELETE FROM wires WHERE id='kitshn-kim'")],
  ["limited", (f: Fixture) => f.grant("kitshn", "kim", { level: "view" })],
] as const)
  scenario(`a share that is ${what} while the call runs lets nobody pause or resume`, async (f) => {
    f.grant("kitshn", "kim");
    f.changed();
    for (const [input, before] of [
      [PAUSE, "off"],
      [RESUME, "pause"],
    ] as const) {
      f.grant("kitshn", "kim");
      f.changed();
      if (before === "pause") await f.op("owner", "pause.set", PAUSE);
      const going = f.as({ memberId: "kim" }, "pause.set", input);
      end(f);
      f.changed();
      const answer = await going;
      expect([answer.ok, answer.askId, mode(f)]).toEqual([false, undefined, before]);
    }
  });
scenario("a share whose time is over", async (f) => {
  f.grant("kitshn", "kim", { endsAt: Date.now() + 1000 });
  f.changed();
  f.advance(1001);
  expect((await f.op("kim", "pause.set", PAUSE)).ok).toBe(false);
  expect(mode(f)).toBe("off");
});
