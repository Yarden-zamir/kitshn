// Which way a call asks, and whom: the same with combined approvals off and on.
import { describe, expect, vi } from "vitest";
import { Refused } from "../src/v3/identity/session.ts";
import { Requests } from "../src/v3/requests/lifecycle.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { getAsk, putCard, putMember, putMeta } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { requestEnd } from "@kitshn/core/client";
import { type Answer, type Fixture, DAY, HOUR, TWO, approval, machineOf, scenario } from "./two-approvals.ts";

const turn = (f: Fixture, on: boolean) => {
  putMeta(
    f.sql,
    IDENTITY_SWITCH_KEY,
    JSON.stringify(on ? { state: "on", since: Date.now() + 1 } : { state: "off" }),
  );
  f.flags.enabled = on;
  f.changed();
};
const start = (f: Fixture, on: boolean) => {
  f.unshare();
  f.grant("garden", "jo", { id: "jo" });
  putMember(f.sql, {
    id: "lee",
    kind: "leaf",
    verifier: "person",
    externalId: "lee@example.com",
    body: {},
  } as never);
  f.grant("garden", "lee");
  f.grant("shed", "lee");
  turn(f, on);
};
/** Everybody whom the call asks, in either system. */
const whom = (f: Fixture, answer: Answer) => {
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: false, askId: expect.any(String) });
  const old = getAsk(f.sql, answer.askId as never);
  if (old) return [old.approver];
  const rows = f.sql.exec<{ who: string }>(
    "SELECT json_extract(requirement,'$.label') AS who FROM request_rows WHERE parent=? ORDER BY 1",
    answer.askId!,
  );
  return rows.toArray().map(({ who }) => who);
};
const isOld = (f: Fixture, { askId }: Answer) => getAsk(f.sql, askId as never) !== null;
const yes = (f: Fixture, askId: string | undefined) =>
  f.op("jo", "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });

for (const on of [false, true])
  describe(on ? "on: the same as off" : "off", () => {
    scenario("the nearest of two shares decides who is asked", async (f) => {
      start(f, on);
      f.grant("garden", "bot", { id: "a", asks: "jo" });
      f.shareWith("bot", { id: "b", targetId: "app", level: "control", asks: "lee" });
      f.changed();
      expect(whom(f, await f.op("bot", "card.set_data", { cardId: "app", name: "x" }))).toEqual(["lee"]);
    });
    scenario("one person who can give everything is enough", async (f) => {
      start(f, on);
      f.grant("garden", "bot", { id: "a", asks: "jo" });
      f.grant("garden", "bot", { id: "b", asks: "lee" });
      f.grant("shed", "bot", { id: "c", asks: "lee" });
      f.changed();
      expect(whom(f, await f.op("bot", "card.move", { cardId: "app", toRoomId: "shed" }))).toEqual(["lee"]);
    });
    scenario("a read asks nobody who approves only other reads", async (f) => {
      start(f, on);
      f.grant("garden", "bot", { id: "a", asks: "jo", ops: ["jobs.*"] });
      const requirements = [approval("lee"), approval("owner")];
      const ops = ["diagnostics.*"];
      f.shareAll([{ id: "m", targetId: "garden", targetKind: "room", who: "bot", ops, requirements }]);
      f.changed();
      expect(whom(f, await f.op("bot", "jobs.list", { cardId: "app" }))).toEqual(["jo"]);
    });
    scenario("a workflow run that asked goes on after the approval", async (f) => {
      start(f, on);
      f.grant("garden", "shop", { asks: "jo" });
      f.changed();
      const call = { name: "card.set_data", input: { cardId: "app", name: "by run" } };
      const { askId } = await f.run("5", undefined, call);
      expect(await yes(f, askId)).toMatchObject({ ok: true });
      await f.settle();
      expect(f.github.started).toEqual(["5"]);
      expect(await f.run("5", undefined, call)).toMatchObject({ ok: true });
    });
    scenario(
      `a person with a passkey login, and no login of kitshn, ${on ? "hears that they need one" : "reads the Jobs after the approval"}`,
      async (f) => {
        start(f, on);
        f.grant("garden", "kim", { asks: "jo", needsPasskey: true });
        f.changed();
        const read = () =>
          f.as({ memberId: "kim", passkey: true, passkeyAt: Date.now() }, "jobs.list", { cardId: "app" });
        const first = await read();
        // On, no request can hold a passkey that no login names.
        if (on) {
          expect(first.error!.message).toContain("This program has no login of kitshn");
          return expect(f.requests()).toEqual([]);
        }
        expect(await yes(f, first.askId)).toMatchObject({ ok: true });
        expect(await read()).toMatchObject({ ok: true });
      },
    );
  });

describe("a request from before", () => {
  const KINDS: Record<string, [string, object]> = {
    "a change": ["card.set_data", { cardId: "app", name: "x" }],
    "a read": ["jobs.list", { cardId: "app" }],
    "a value": ["values.set", { cardId: "api", key: "A", value: "1", preview: false }],
  };
  for (const [kind, [op, input]] of Object.entries(KINDS))
    for (const approved of [false, true])
      scenario(`${kind}, ${approved ? "approved" : "open"}: runs once on its own approval`, async (f) => {
        start(f, false);
        f.grant("garden", "bot", { asks: "jo" });
        f.changed();
        const send = () => f.op("bot", op, input);
        const { askId } = await send();
        if (approved) await yes(f, askId);
        turn(f, true);
        if (!approved) {
          expect((await send()).askId).toBe(askId);
          expect(await yes(f, askId)).toMatchObject({ ok: true });
        }
        expect(await send()).toMatchObject({ ok: true });
        const next = await send();
        expect(next.askId).not.toBe(askId);
        expect(isOld(f, next)).toBe(false);
      });
  for (const [kind, send] of Object.entries({
    reads: (f: Fixture, day: number) => f.op("bot", "jobs.list", { cardId: "c" + day }),
    deploys: (f: Fixture, day: number) => f.deploy({ "index.html": "v" + day }),
  }))
    scenario(`keeps other ${kind} with the ordinary requests for a day, and no longer`, async (f) => {
      start(f, false);
      f.grant("garden", "bot", { asks: "jo" });
      for (let day = 0; day < 5; day++) putCard(f.sql, card("c" + day, { roomId: "garden" }));
      f.changed();
      expect(isOld(f, await send(f, 0))).toBe(true);
      turn(f, true);
      const old = [];
      for (let day = 1; day < 5; day++) {
        f.advance(DAY - HOUR);
        old.push(isOld(f, await send(f, day)));
      }
      expect(old.slice(1)).toEqual([false, false, false]);
    });
});

scenario("a look opens these reads for an hour, for its caller and its Card only", async (f) => {
  start(f, true);
  f.grant("garden", "bot", { asks: "jo" });
  f.grant("garden", "kim", { asks: "jo" });
  f.changed();
  const read = (who = "bot", cardId = "app") => f.op(who, "jobs.list", { cardId });
  const { askId } = await read();
  expect((await f.view("jo", askId!))!.decision!.access).toEqual({ ms: HOUR });
  await f.approve("jo", askId);
  expect(await read()).toMatchObject({ ok: true });
  for (const other of [read("kim"), read("bot", "api"), f.op("bot", "secrets.list", { cardId: "app" })])
    expect(await other).toMatchObject({ ok: false, askId: expect.any(String) });
  f.advance(HOUR - 1000);
  expect(await read()).toMatchObject({ ok: true });
  f.advance(2000);
  expect(await read()).toMatchObject({ ok: false, askId: expect.any(String) });
});

for (const [way, requirements] of [
  ["one approver", [approval("owner")]],
  ["several", TWO],
] as const)
  scenario(
    `${way}: a command whose share goes while it waits for its machine says that it ended`,
    async (f) => {
      machineOf(f);
      f.share(requirements, { who: "kim" });
      f.changed();
      const { askId } = await f.own("kim", "action.run", { cardId: "tool", action: "x", detach: true });
      f.sites.offline = true;
      for (const each of requirements) await f.approve(each.memberId, askId!);
      await f.settle();
      const says = async () => {
        const page = (await f.view("owner", askId!))!;
        return [requestEnd(page, Date.now()), (await f.own("kim", "ask.read", { askId })).data.next];
      };
      expect((await says())[0]).toMatch(/^It could not start yet\. Its machine is offline\./);
      f.unshare();
      f.changed();
      const over = [
        "Everybody approved, but it could not start. Something that it decides on changed first. The next call asks again.",
        expect.stringContaining("Something that this request decides on changed"),
      ];
      expect(await says()).toEqual(over);
      // The next try finds out the same.
      f.advance(120_000);
      await f.settle();
      expect(await says()).toEqual(over);
    },
  );

scenario("a command that waits for Cloudflare says so, and starts once it answers", async (f) => {
  machineOf(f);
  f.share([approval("owner")], { who: "kim" });
  f.changed();
  const { askId } = await f.own("kim", "action.run", { cardId: "tool", action: "x", detach: true });
  const take = vi.spyOn(Requests.prototype, "take").mockImplementation(() => {
    throw new Refused({ reason: "approval-waits" });
  });
  await f.approve("owner", askId!);
  await f.settle();
  const says = async () => requestEnd((await f.view("owner", askId!))!, Date.now());
  expect(await says()).toMatch(
    /^It could not start yet\. kitshn can't reach Cloudflare to check an approval\./,
  );
  take.mockRestore();
  f.advance(120_000);
  await f.settle();
  expect((await f.view("owner", askId!))!.state).toBe("consumed");
});

scenario("a button of a page asks for no look, and one from before still answers it", async (f) => {
  f.unshare();
  f.grant("garden", "kim", { id: "asks", asks: "jo" });
  f.changed();
  const press = () =>
    f.as({ memberId: "kim", siteButton: { cardId: "app", grantedBy: "owner" } }, "jobs.list", {
      cardId: "app",
    });
  expect(await press()).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Do the same on the map of kitshn.") },
  });
  expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
  expect(f.requests()).toEqual([]);
  f.flags.enabled = false;
  f.changed();
  const { askId } = await press();
  expect(askId).toBeTruthy();
  f.flags.enabled = true;
  f.changed();
  expect((await press()).askId).toBe(askId);
});
scenario(
  "a plugin of a machine never asks: its own cards need no share, and nothing else is open to it",
  async (f) => {
    machineOf(f);
    f.unshare();
    // The machine itself may ask jo for everything here.
    f.grant("garden", "studio", { id: "asks", asks: "jo" });
    f.changed();
    const plugin = (op: string, input: object) =>
      f.as({ memberId: "studio", plugin: { name: "notes", placeId: "box" } }, op, input);
    const calls: [string, object][] = [
      ["room.rename", { roomId: "garden", name: "Yard" }],
      ["card.set_tags", { cardId: "app", tags: ["x"] }],
      ["card.set_data", { cardId: "app", name: "x" }],
      ["card.delete", { cardId: "app" }],
      ["exec.run", { cardId: "box", argv: ["ls"], detach: true }],
      ["jobs.list", { cardId: "app" }],
    ];
    for (const [op, input] of calls) {
      const answer = await plugin(op, input);
      expect(answer.ok, op).toBe(false);
      expect(answer.askId, op).toBeUndefined();
    }
    expect(f.requests()).toEqual([]);
    expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
    // The same machine without the plugin asks.
    const itself = { memberId: "studio" };
    expect(await f.as(itself, "room.rename", { roomId: "garden", name: "Yard" })).toMatchObject({
      identityRequest: true,
    });
  },
);
