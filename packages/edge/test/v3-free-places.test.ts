// How many requests can be open, and which places stay free for people and for a Pause.
import { describe, expect } from "vitest";
import { type Fixture, TWO, scenario } from "./two-approvals.ts";

const FULL = { ok: false, error: { message: expect.stringContaining("Too many requests are open.") } };
const ASKED = { ok: false, askId: expect.any(String) };
const rename = (f: Fixture, who: string, name: string) =>
  f.op(who, "room.rename", { roomId: "garden", name });
const pause = (f: Fixture, who: string, lockdown = false) =>
  f.op(who, "pause.set", { paused: true, ...(lockdown ? { lockdown } : {}) });
const setUp = (f: Fixture) => {
  f.grant("kitshn", "jo");
  f.shareAll(
    ["bot", "kim"].map((who) => ({
      id: who + "s",
      targetKind: "room" as const,
      targetId: "kitshn",
      who,
      requirements: TWO,
    })),
  );
  f.changed();
};
/** Fills up to `open` requests, of callers that nobody asks as here. `ago`: they are over since. */
async function fill(f: Fixture, open: number, ago = 0) {
  const { askId } = await rename(f, "bot", "First");
  const have = f.sql.exec("SELECT 1 FROM request_parents WHERE closed IS NULL").toArray().length;
  for (let n = have; n < open; n++) {
    const id = crypto.randomUUID();
    const caller = "agent-" + Math.floor(n / 30);
    f.sql.exec(
      `INSERT INTO request_parents SELECT ?1, ?3, json_set(frozen,'$.id',?1,'$.origin.caller',?3,'$.origin.argsHash',?1,
        '$.expiresAt',expires_at-?4), attempt, expires_at-?4, closed, closed_at FROM request_parents WHERE id=?2`,
      id,
      askId!,
      caller,
      ago,
    );
  }
}

describe("the places of all requests", () => {
  scenario("an agent leaves the last ones to a Pause and to people", async (f) => {
    setUp(f);
    await fill(f, 231);
    expect(await rename(f, "bot", "The last of an agent")).toMatchObject(ASKED);
    expect(await rename(f, "bot", "One more")).toMatchObject(FULL);
    // It still finds the request that it has.
    expect(await rename(f, "bot", "The last of an agent")).toMatchObject(ASKED);
    expect(await pause(f, "bot")).toMatchObject(ASKED);
    expect(await rename(f, "kim", "Of a person")).toMatchObject(ASKED);
  });
  scenario("no agent takes one for people, also not for a Pause", async (f) => {
    setUp(f);
    await fill(f, 240);
    expect(await pause(f, "bot")).toMatchObject(FULL);
    expect(await rename(f, "kim", "Of a person")).toMatchObject(ASKED);
  });
  scenario("people leave the very last ones to a Pause", async (f) => {
    setUp(f);
    await fill(f, 248);
    expect(await rename(f, "kim", "Of a person")).toMatchObject(FULL);
    expect(await pause(f, "kim")).toMatchObject(ASKED);
    await fill(f, 256);
    expect(await pause(f, "kim", true)).toMatchObject(FULL);
    // Whoever may do it alone needs no place.
    expect(await pause(f, "jo")).toMatchObject({ ok: true });
  });
  scenario("one whose time is over takes none, also before the clean-up", async (f) => {
    setUp(f);
    await fill(f, 256, 25 * 60 * 60 * 1000);
    expect(await rename(f, "bot", "Another")).toMatchObject(ASKED);
  });
});

describe("the places of one caller", () => {
  scenario("several approvers: a Pause gets one more", async (f) => {
    setUp(f);
    for (let n = 0; n < 32; n++) expect(await rename(f, "bot", "Name " + n)).toMatchObject(ASKED);
    expect(await rename(f, "bot", "One more")).toMatchObject(FULL);
    expect(await pause(f, "bot")).toMatchObject(ASKED);
    expect(await pause(f, "bot", true)).toMatchObject(FULL);
    expect(await rename(f, "kim", "Of somebody else")).toMatchObject(ASKED);
  });
  scenario("one approver: a Pause gets one more", async (f) => {
    f.grant("kitshn", "jo");
    f.grant("kitshn", "bot", { id: "bots", asks: "jo" });
    f.changed();
    const full = { ok: false, error: { message: expect.stringContaining("10 pending Asks") } };
    for (let n = 0; n < 10; n++) expect(await rename(f, "bot", "Name " + n)).toMatchObject(ASKED);
    expect(await rename(f, "bot", "One more")).toMatchObject(full);
    expect(await pause(f, "bot")).toMatchObject(ASKED);
    expect(await pause(f, "bot", true)).toMatchObject(full);
  });
});
