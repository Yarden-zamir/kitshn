// kitshn sends an approved share or command itself, once everybody said yes. Whoever asked may hold their own part only
// with a passkey. What they proved when they asked counts for that one call, and only while their login goes on.
import { KITSHN_ROOM_ID, requestEnd, VIEW_HEADER } from "@kitshn/core";
import { describe, expect } from "vitest";
import { deleteWire } from "../src/v3/db/store.ts";
import { accessToken } from "./access.ts";
import {
  type Answer,
  type Fixture,
  HOUR,
  approval,
  kimVerifies,
  machineOf,
  scenario,
} from "./two-approvals.ts";

type Send = (name: string, input: unknown, view?: string) => Promise<Answer>;
const step = async () => ({
  "cf-access-jwt-assertion": await accessToken("step", { email: "kim@example.com" }),
});
const share = (who: object = { create: { verifier: "person", externalId: "new@example.com" } }) => ({
  targetKind: "card",
  targetId: "app",
  who: [who],
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
});
/** kim holds the Garden, only with a passkey. A new address needs somebody who may add people. */
const setUp = (f: Fixture) => {
  f.unshare();
  f.grant("garden", "kim", { needsPasskey: true });
  f.changed();
};
const onPage = async (f: Fixture): Promise<Send> => {
  const browser = await f.browser("kim");
  return async (name, input, view) => {
    const headers = { ...(await step()), ...(view && { [VIEW_HEADER]: view }) };
    const body = JSON.stringify(input);
    return (await browser("/op/passkey/" + name, { method: "POST", body, headers })).json<Answer>();
  };
};
/** The command line has no passkey of its own. Its person verified for another call a moment ago. */
const byCommandLine = async (f: Fixture): Promise<Send> => {
  const { askId } = await f.own("kim", "wire.share", share({ memberId: "jo" }));
  await kimVerifies(f, askId!);
  return (name, input, view) => f.own("kim", name, input, view ? { view } : {});
};
const CALLERS = { "a person on the page": onPage, "a login of the command line": byCommandLine };
const guests = (f: Fixture) =>
  f.sql
    .exec("SELECT level FROM wires JOIN members ON members.id=who WHERE external_id='new@example.com'")
    .toArray();
const asked = async (send: Send) => {
  const answer = await send("wire.share", share());
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
  return answer.askId!;
};

for (const [who, login] of Object.entries(CALLERS))
  describe(who, () => {
    for (const wait of [0, 3 * HOUR])
      scenario(`the last yes makes the share, also ${wait / HOUR} hours later`, async (f) => {
        setUp(f);
        const send = await login(f);
        const id = await asked(send);
        // A login of Cloudflare goes on for a day.
        f.sql.exec("UPDATE auth_sessions SET expires=expires+?", 24 * HOUR);
        f.advance(wait);
        await f.approve("owner", id);
        await f.settle();
        expect(guests(f)).toEqual([{ level: "view" }]);
        expect(requestEnd((await f.view("owner", id))!, Date.now())).toBe(
          "Everybody approved, and it went ahead.",
        );
      });

    const CHANGES: Record<string, (f: Fixture, id: string) => unknown> = {
      "their login was signed out": async (f, id) => {
        f.newLogin("kim");
        f.advance(2000);
        await f.identity("kim", "disown", { requestId: id });
      },
      "their share ended": (f) => deleteWire(f.sql, "garden-kim"),
      "their share gives less": (f) => f.grant("garden", "kim", { needsPasskey: true, level: "use" }),
      "their share asks somebody besides": (f) =>
        f.grant("garden", "kim", { needsPasskey: true, asks: "jo" }),
      "they proved it with a device that their share does not take any more": (f, id) => {
        f.sql.exec(
          "UPDATE request_operation_refs SET projection=json_set(projection,'$.proved.lately','native') WHERE parent=?",
          id,
        );
        deleteWire(f.sql, "garden-kim");
        const access = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
        f.share([access], { who: "kim" });
      },
      "their share wants a newer passkey": (f) => {
        deleteWire(f.sql, "garden-kim");
        f.share([{ kind: "verification", methods: ["access-passkey"], maxAgeMs: 60_000 }], { who: "kim" });
      },
    };
    for (const [what, change] of Object.entries(CHANGES))
      scenario(`nothing is made if ${what} before the yes`, async (f) => {
        setUp(f);
        const id = await asked(await login(f));
        await change(f, id);
        f.changed();
        await f.approve("owner", id).catch(() => undefined);
        await f.settle();
        expect(guests(f)).toEqual([]);
      });

    scenario("it opens no other call", async (f) => {
      setUp(f);
      const id = await asked(await login(f));
      f.sql.exec("UPDATE auth_sessions SET expires=expires+?", 24 * HOUR);
      f.advance(HOUR);
      await f.approve("owner", id);
      await f.settle();
      expect(guests(f)).toHaveLength(1);
      const other = await f.own("kim", "wire.share", share({ memberId: "jo" }));
      expect(other, JSON.stringify(other)).toMatchObject({ ok: false });
      expect(f.sql.exec("SELECT 1 FROM wires WHERE target_id='app' AND who='jo'").toArray()).toEqual([]);
    });

    // Nobody starts these but the one who asked, so the page or the command line sends them again.
    for (const [name, input] of Object.entries({
      "card.set_data": { cardId: "site", notes: "new" },
      "card.move": { cardId: "site", toRoomId: "shed" },
      "room.create": { name: "Annex", parentRoomId: "garden" },
    }))
      scenario(`${name} through a view that asks somebody first runs once they send it again`, async (f) => {
        setUp(f);
        f.grant("shed", "kim", { needsPasskey: true });
        const view = { id: "view:map", who: "view:map", targetId: KITSHN_ROOM_ID, targetKind: "room" };
        f.shareAll([{ ...view, requirements: [approval("owner")] }]);
        f.changed();
        const send = await login(f);
        const { askId } = await send(name, input, view.id);
        expect(askId).toEqual(expect.any(String));
        await f.approve("owner", askId);
        expect(await send(name, input, view.id)).toMatchObject({ ok: true });
      });

    scenario("a command through a view that asks somebody first starts with the yes", async (f) => {
      setUp(f);
      machineOf(f);
      const view = { id: "view:map", who: "view:map", targetId: KITSHN_ROOM_ID, targetKind: "room" };
      f.shareAll([{ ...view, requirements: [approval("owner")] }]);
      f.changed();
      const call = { cardId: "tool", action: "x", detach: true };
      const answer = await (await login(f))("action.run", call, view.id);
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, identityRequest: true });
      await f.approve("owner", answer.askId);
      await f.settle();
      expect(f.sql.exec("SELECT caller FROM jobs WHERE card_id='tool'").toArray()).toEqual([
        { caller: "kim" },
      ]);
    });
  });

describe("an agent", () => {
  scenario("never has a passkey, so a share that needs one asks nobody and makes nothing", async (f) => {
    f.unshare();
    f.grant("garden", "bot", { needsPasskey: true });
    f.changed();
    expect(await f.op("bot", "wire.share", share())).toMatchObject({ ok: false, error: {} });
    expect(f.requests()).toEqual([]);
  });
  scenario("whose share needs none gets what the last yes makes", async (f) => {
    f.unshare();
    f.grant("garden", "bot");
    f.changed();
    const { askId } = await f.op("bot", "wire.share", share());
    await f.approve("owner", askId);
    await f.settle();
    expect(guests(f)).toEqual([{ level: "view" }]);
  });
});
