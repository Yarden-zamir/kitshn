// How many requests can be open, and which places stay free for people and for a Pause.
import { describe, expect, vi } from "vitest";
import { trackSql } from "../src/v3/db/cost.ts";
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

describe("new requests in one hour", () => {
  const MINUTE = 60_000;
  /** What one call read and wrote. */
  async function cost(f: Fixture, run: () => Promise<unknown>) {
    const plain = Object.getOwnPropertyDescriptor(f.storage, "sql");
    const { sql: value, cost } = trackSql(f.storage.sql);
    Object.defineProperty(f.storage, "sql", { value, configurable: true, enumerable: true });
    try {
      await run();
    } finally {
      if (plain) Object.defineProperty(f.storage, "sql", plain);
      else Reflect.deleteProperty(f.storage, "sql");
    }
    return cost();
  }
  const asked = async (f: Fixture, who: string, name: string) => {
    const result = await rename(f, who, name);
    expect(result).toMatchObject(ASKED);
    await f.op(who, "ask.cancel", { askId: result.askId });
  };
  const WAYS = [
    ["several approvers", setUp],
    [
      "one approver",
      (f: Fixture) => {
        f.grant("kitshn", "jo");
        for (const who of ["bot", "kim"]) f.grant("kitshn", who, { id: who + "s", asks: "jo" });
        f.changed();
      },
    ],
  ] as const;
  for (const [approvers, share] of WAYS)
    scenario(`${approvers}: 60 for each caller, also when they take them back`, async (f) => {
      share(f);
      vi.setSystemTime(Date.UTC(2027, 0, 5, 10, 0, 0));
      await asked(f, "bot", "Name 0");
      f.advance(10 * MINUTE + 1);
      for (let n = 1; n < 60; n++) await asked(f, "bot", "Name " + n);
      const often = {
        ok: false,
        error: {
          code: "refused",
          message: expect.stringMatching(/60 new requests in the last hour.*Ask again after 11:00 UTC\./),
        },
      };
      const refused = await cost(f, async () =>
        expect(await rename(f, "bot", "Name 60")).toMatchObject(often),
      );
      expect(refused.rowsWritten).toBe(0);
      expect(await rename(f, "kim", "Of somebody else")).toMatchObject(ASKED);

      f.advance(50 * MINUTE);
      // The first one is an hour old now, and its place is free again.
      const last = await rename(f, "bot", "Name 61");
      expect(last).toMatchObject(ASKED);
      // The one that is open is no new one.
      expect(await rename(f, "bot", "Name 61")).toMatchObject({ askId: last.askId });
      expect(await rename(f, "bot", "Name 62")).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(await pause(f, "bot")).toMatchObject(ASKED);
    });
  for (const [approvers, share] of WAYS)
    scenario(`${approvers}: 10 for a Pause, which count apart`, async (f) => {
      share(f);
      vi.setSystemTime(Date.UTC(2027, 0, 5, 10, 0, 0));
      for (let n = 0; n < 10; n++) {
        const result = await pause(f, "bot");
        expect(result).toMatchObject(ASKED);
        await f.op("bot", "ask.cancel", { askId: result.askId });
      }
      const refused = await pause(f, "bot");
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: "refused",
          message: expect.stringMatching(/10 new requests for a Pause.*Ask again after 11:00 UTC\.$/),
        },
      });
      expect(await rename(f, "bot", "Something else")).toMatchObject(ASKED);
      expect(await pause(f, "kim")).toMatchObject(ASKED);
      f.advance(60 * MINUTE);
      expect(await pause(f, "bot")).toMatchObject(ASKED);
      // Whoever may pause alone asks nobody.
      for (let n = 0; n < 11; n++)
        expect(await f.op("jo", "pause.set", { paused: n % 2 === 0 })).toMatchObject({ ok: true });
    });
  for (const [approvers, share] of WAYS)
    scenario(`${approvers}: what a page asks counts for that page, not for its visitor`, async (f) => {
      share(f);
      const press = (site: string, name: string) =>
        f.as(
          {
            memberId: "kim",
            siteButton: { cardId: "app", grantedBy: "owner" },
            pressed: { site, button: "Save" },
          },
          "card.set_data",
          { cardId: "app", name },
        );
      for (let n = 0; n < 60; n++) {
        const result = await press("site", "Name " + n);
        expect(result).toMatchObject(ASKED);
        await f.op("kim", "ask.cancel", { askId: result.askId });
      }
      expect(await press("site", "One more")).toMatchObject({
        error: { message: expect.stringMatching(/^This page made 60 new requests as you/) },
      });
      expect(await press("shop", "Of another page")).toMatchObject(ASKED);
      expect(await rename(f, "kim", "My own")).toMatchObject(ASKED);
    });
  for (const [approvers, share] of WAYS)
    scenario(
      `${approvers}: a page has 5 open requests at most, and none of its visitor's places`,
      async (f) => {
        share(f);
        const press = (name: string, site = "site", who = "kim") =>
          f.as(
            {
              memberId: who,
              siteButton: { cardId: "app", grantedBy: "owner" },
              pressed: { site, button: "Save" },
            },
            "card.set_data",
            { cardId: "app", name },
          );
        const [first] = [await press("Name 0")];
        for (let n = 1; n < 5; n++) expect(await press("Name " + n)).toMatchObject(ASKED);
        const refused = await cost(f, async () =>
          expect(await press("One more")).toMatchObject({
            ok: false,
            error: { message: expect.stringMatching(/^This page already has 5 open requests as you/) },
          }),
        );
        expect(refused.rowsWritten).toBe(0);
        // The same press finds its request, and another page or person has places of its own.
        expect(await press("Name 0")).toMatchObject({ askId: first.askId });
        expect(await press("Of another page", "shop")).toMatchObject(ASKED);
        expect(await press("Of somebody else", "site", "bot")).toMatchObject(ASKED);
        const own = share === setUp ? 32 : 10;
        for (let n = 0; n < own; n++) expect(await rename(f, "kim", "Name " + n)).toMatchObject(ASKED);
        expect(await rename(f, "kim", "One more")).toMatchObject({ ok: false, error: { code: "refused" } });
        // The page still has the places that it had, and one that is taken back is free again.
        await f.op("kim", "ask.cancel", { askId: first.askId });
        expect(await press("One more")).toMatchObject(ASKED);
      },
    );
  scenario("a refused newer deploy ends the older request: several approvers", async (f) => {
    const old = await f.deploy({ "index.html": "old" });
    expect(old).toMatchObject(ASKED);
    setUp(f);
    f.shareAll([{ id: "share", targetKind: "room", targetId: "garden", who: "bot", requirements: TWO }]);
    f.changed();
    for (let n = 0; n < 59; n++) await asked(f, "bot", "Name " + n);
    expect(await f.deploy({ "index.html": "new" })).toMatchObject({ error: { code: "refused" } });
    expect((await f.view("jo", old.askId!))!.state).toBe("stale");
  });
  scenario("a call that must not ask hears that, and not of the limit", async (f) => {
    setUp(f);
    for (let n = 0; n < 60; n++) await asked(f, "kim", "Name " + n);
    expect(
      await f.own("kim", "room.rename", { roomId: "garden", name: "Tab" }, { noAsk: true }),
    ).toMatchObject({ error: { code: "approval" } });
  });
});
