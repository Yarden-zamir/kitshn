// The settings of the keys of a card (`values_meta`), written by somebody who does not see all of them.
import type { JsonObject } from "@kitshn/core";
import { describe, expect } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getCard, putCard, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type Answer, type Fixture, approval, scenario } from "./two-approvals.ts";

const KEYS = {
  DEPLOY_KEY: { description: "Signs a release", expiresAt: 1_900_000_000_000, allowInPreviews: false },
  FEED_TOKEN: { description: "Reads the feed", warnBeforeDays: 30 },
};
const BEFORE = { allowInPreviews: true, offlineCacheTtl: "24h", keys: KEYS };

for (const on of [false, true])
  describe(`with combined approvals ${on ? "on" : "off"}`, () => {
    const start = async (f: Fixture, share: object = { needsPasskey: true }) => {
      f.unshare();
      putCard(f.sql, card("keys", { roomId: "garden", capabilities: { values_meta: BEFORE } }));
      f.grant("garden", "kim", share);
      putMeta(
        f.sql,
        IDENTITY_SWITCH_KEY,
        JSON.stringify(on ? { state: "on", since: Date.now() + 1 } : { state: "off" }),
      );
      f.flags.enabled = on;
      f.changed();
    };
    const stored = (f: Fixture) => getCard(f.sql, "keys")?.capabilities.values_meta?.config;
    const send = (f: Fixture, op: string, input: object, passkey: boolean): Promise<Answer> =>
      f.onPage("kim", null, `/op/${op}`, { cardId: "keys", ...input }, { passkey });
    const set = (f: Fixture, config: JsonObject, passkey = true) =>
      send(f, "card.set_capability", { capability: "values_meta", config }, passkey);

    scenario("a write keeps every key and field that it leaves out", async (f) => {
      await start(f);
      for (const config of [
        // An older page: the whole list, of which it saw no key.
        { allowInPreviews: true, offlineCacheTtl: "24h", keys: { NEW: { description: "new" } } },
        // The command of the guide from before: one switch.
        { allowInPreviews: true },
        { keys: { NEW: { rotateUrl: "https://example.com/new" } } },
        { keys: {} },
        {},
      ])
        expect(await set(f, config), JSON.stringify(config)).toMatchObject({ ok: true });
      expect(stored(f)).toEqual({
        ...BEFORE,
        keys: { ...KEYS, NEW: { description: "new", rotateUrl: "https://example.com/new" } },
      });
    });

    scenario("only null takes a field or a key out", async (f) => {
      await start(f);
      const { allowInPreviews, expiresAt } = KEYS.DEPLOY_KEY;
      expect(
        await set(f, {
          offlineCacheTtl: null,
          keys: { DEPLOY_KEY: { description: null }, FEED_TOKEN: null },
        }),
      ).toMatchObject({ ok: true });
      expect(stored(f)).toEqual({
        allowInPreviews: true,
        keys: { DEPLOY_KEY: { allowInPreviews, expiresAt } },
      });
      for (const keys of [null, { DEPLOY_KEY: "x" }, { DEPLOY_KEY: { expiresAt: "soon" } }])
        expect((await set(f, { keys })).error?.code).toBe("invalid");
    });

    scenario("a page asks for the passkey, also for the first setting and for the removal", async (f) => {
      await start(f);
      const first = { keys: { FEED_TOKEN: { description: "Reads the news" } } };
      const remove = { capability: "values_meta" };
      expect((await set(f, first, false)).error?.code).toBe("passkey");
      expect((await send(f, "card.remove_capability", remove, false)).error?.code).toBe("passkey");
      expect(stored(f)).toEqual(BEFORE);
      expect(await set(f, first)).toMatchObject({ ok: true });
      expect(await send(f, "card.remove_capability", remove, true)).toMatchObject({ ok: true });
      expect(stored(f)).toBeUndefined();
    });

    scenario("a share of one key writes that key, and keeps the others without naming them", async (f) => {
      await start(f, { ops: ["card.set_capability", "secrets.read.FEED_TOKEN"] });
      const mine = await set(f, { keys: { FEED_TOKEN: { description: "Mine" } } }, false);
      expect(mine, JSON.stringify(mine)).toMatchObject({ ok: true });
      expect(stored(f)).toEqual({
        ...BEFORE,
        keys: { ...KEYS, FEED_TOKEN: { ...KEYS.FEED_TOKEN, description: "Mine" } },
      });
      for (const passkey of [false, true])
        for (const meta of [null, {}, KEYS.DEPLOY_KEY])
          expect((await set(f, { keys: { DEPLOY_KEY: meta } }, passkey)).error?.code).toBe("refused");
      expect(stored(f)).toMatchObject({ keys: { DEPLOY_KEY: KEYS.DEPLOY_KEY } });
    });

    scenario("History keeps the settings from before a removal, and Undo brings them back", async (f) => {
      await start(f);
      const gone = await set(f, { keys: { DEPLOY_KEY: null, FEED_TOKEN: null } });
      expect(stored(f)).toEqual({ ...BEFORE, keys: {} });
      const undo = { changeId: gone.data.changeId };
      expect(await f.onPage("kim", null, "/op/change.undo", undo, { passkey: true })).toMatchObject({
        ok: true,
      });
      expect(stored(f)).toEqual(BEFORE);
    });
  });

describe("with a login of kitshn in the browser", () => {
  const PASSKEY = { kind: "verification", methods: ["access-passkey"] } as const;
  const start = (f: Fixture, ...shares: object[]) => {
    f.unshare();
    putCard(f.sql, card("keys", { roomId: "garden", capabilities: { values_meta: BEFORE } }));
    f.shareAll(shares.map((more, at) => ({ id: `s${at}`, targetId: "garden", who: "kim", ...more })));
    f.changed();
  };
  const set = (f: Fixture, config: JsonObject) =>
    f.own("kim", "card.set_capability", { cardId: "keys", capability: "values_meta", config });

  for (const maxAgeMs of [null, 600_000])
    scenario(
      `a share asks for its passkey before anybody reads why (${maxAgeMs ?? "any age"})`,
      async (f) => {
        start(f, { requirements: [{ ...PASSKEY, maxAgeMs }] });
        expect((await set(f, { keys: { FEED_TOKEN: { description: "n" } } })).error?.code).toBe("passkey");
        const remove = { cardId: "keys", capability: "values_meta" };
        expect((await f.own("kim", "card.remove_capability", remove)).error?.code).toBe("passkey");
        expect(f.requests()).toEqual([]);
        const first = { cardId: "keys", capability: "values_meta", config: { keys: { NEW: {} } } };
        expect(
          await f.onPage("kim", null, "/op/card.set_capability", first, { passkey: true }),
        ).toMatchObject({
          ok: true,
        });
      },
    );

  scenario("a request says how many keys lose settings, and names none of them", async (f) => {
    start(
      f,
      { requirements: [], ops: ["secrets.list"] },
      { requirements: [approval("jo")], ops: ["card.set_capability"] },
    );
    const { askId } = await set(f, {
      keys: { DEPLOY_KEY: null, FEED_TOKEN: { warnBeforeDays: null }, NEW: { description: "x" } },
    });
    const page = (await f.view("jo", askId!))!.effects;
    expect(page).toContain("Removes settings of 2 keys.");
    expect(page.join()).not.toMatch(/DEPLOY_KEY|FEED_TOKEN/);
  });

  scenario("a request says when the code of a pull request can get keys after it", async (f) => {
    start(
      f,
      { requirements: [], ops: ["secrets.list"] },
      { requirements: [approval("jo")], ops: ["card.set_capability"] },
    );
    const says = async (config: JsonObject) =>
      (await f.view("jo", (await set(f, config)).askId!))!.effects.filter(
        (line) => !line.startsWith("Settings"),
      );
    const rest =
      "Pull request previews can get each key of the card that has no setting of its own for them.";
    expect(await says({ allowInPreviews: null })).toEqual(["Removes from the card: allowInPreviews", rest]);
    expect(await says({ allowInPreviews: true })).toEqual([rest]);
    expect(await says({ offlineCacheTtl: null })).toEqual(["Removes from the card: offlineCacheTtl"]);
    expect(await says({ keys: { DEPLOY_KEY: { allowInPreviews: true } } })).toEqual([
      "Pull request previews can get 1 key.",
    ]);
    expect(await says({ keys: { DEPLOY_KEY: null } })).toEqual([
      "Removes settings of 1 key.",
      "For 1 key, the setting of the card says whether pull request previews get them.",
    ]);
    expect(await says({ keys: { DEPLOY_KEY: { description: null } } })).toEqual([
      "Removes settings of 1 key.",
    ]);
    expect(await says({ allowInPreviews: false })).toEqual([]);
  });
});
