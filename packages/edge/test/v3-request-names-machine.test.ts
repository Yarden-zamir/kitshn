// A request that gives a machine something is about the computer that it is when somebody asks. The Member of a machine stays
// when the machine goes, and when somebody connects another computer as it, so the Member alone does not say it.
import { newMachineKey } from "@kitshn/core/machine";
import { describe, expect } from "vitest";
import { addMemberEdge, putMember, putWire } from "../src/v3/db/store.ts";
import { type Answer, approval, type Fixture, HOUR, machineOf, scenario } from "./two-approvals.ts";

const access = {
  targetKind: "card",
  targetId: "site",
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
};
const share = (who: object) => ({ ...access, endsAt: null, who: [who] });
const GIVES: Readonly<Record<string, readonly [op: string, input: object]>> = {
  "a share with the machine": ["wire.share", share({ machine: "box" })],
  "a share with an agent on it": ["wire.share", share({ memberId: "agent" })],
  "a share with a group that holds it": ["wire.share", share({ memberId: "crew" })],
  "a Wire": ["wire.set", { ...access, endsAt: null, wireId: null, who: "studio" }],
};

/** Connects another computer as the machine, as an owner and `kitshn join` do. */
async function connectAgain(f: Fixture) {
  let made = 0;
  f.sites.cloudflare = (async (method: string, path: string) => {
    const id = "cf-" + ++made;
    if (path.endsWith("/token")) return "tunnel-token";
    return method === "GET" ? [] : { id, client_id: id + ".access", client_secret: "secret" };
  }) as never;
  const code = await f.own("owner", "machine.join", { placeId: "box" });
  expect(code, JSON.stringify(code)).toMatchObject({ ok: true });
  const { x: publicKey } = await newMachineKey();
  const joined = await f.site().publicJoin(
    new Request("https://home.example.com/join/exchange", {
      method: "POST",
      body: JSON.stringify({ code: code.data.token, publicKey }),
    }),
  );
  expect(joined.status).toBe(200);
}
const CHANGES: Readonly<Record<string, (f: Fixture) => Promise<void>>> = {
  "another computer is the machine": connectAgain,
  "the machine is gone": async (f) => {
    for (const cardId of ["tool", "app", "box"]) {
      const deleted = await f.own("owner", "card.delete", { cardId });
      expect(deleted, JSON.stringify(deleted)).toMatchObject({ ok: true });
    }
  },
};
const given = (f: Fixture) =>
  f.sql.exec("SELECT id FROM wires WHERE target_id='site' AND who IN ('studio','agent','crew')").toArray()
    .length;
const yes = (f: Fixture, askId: string | undefined): Promise<Answer> =>
  f.op("owner", "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });

/** The input of these does not say whom they give something to. */
const BACK: Readonly<Record<string, (f: Fixture) => Promise<readonly [op: string, input: object]>>> = {
  "Undo of a deleted share": (f) => undoOf(f, "studio"),
  "Undo of a deleted share with a group": (f) => undoOf(f, "crew"),
  "Undo of leaving a group": async (f) => {
    f.shareAll([{ id: "bots", who: "bot", targetId: "kitshn", requirements: [approval("owner")] }]);
    putWire(f.sql, { ...access, endsAt: null, id: "gone", who: "crew" } as never);
    f.changed();
    const crew = { memberId: "crew", kind: "set", name: "Crew", memberIds: [] };
    const { data } = await f.op("owner", "member.set", crew);
    return ["change.undo", { changeId: data.changeId }];
  },
  "Undo of a deleted agent": async (f) => {
    f.shareAll([{ id: "bots", who: "bot", targetId: "kitshn", requirements: [approval("owner")] }]);
    const agent = {
      kind: "leaf",
      id: "agent",
      verifier: "place",
      externalId: "box/t3:one",
      body: {},
    } as const;
    putMember(f.sql, agent);
    putWire(f.sql, { ...access, endsAt: null, id: "gone", who: "agent" } as never);
    f.changed();
    const { data } = await f.op("owner", "member.delete", { memberId: "agent" });
    return ["change.undo", { changeId: data.changeId }];
  },
  "a new Room with a share": async (f) => {
    f.shareAll([{ id: "bots", who: "bot", targetId: "kitshn", requirements: [approval("owner")] }]);
    const { targetKind: _kind, targetId: _id, ...terms } = access;
    const wires = [{ ...terms, asks: "owner", endsAt: null, who: "studio" }];
    const cards = [{ cardId: "site", fromRoomId: "garden" }];
    const plan = { requestId: "pair", name: "Pair", parentRoomId: null, cards, wires, promoteWireIds: [] };
    return ["organize.createRoomAndMove", plan];
  },
};
async function undoOf(f: Fixture, who: string) {
  putWire(f.sql, { ...access, endsAt: null, id: "gone", who } as never);
  f.changed();
  const { data } = await f.op("owner", "wire.delete", { wireId: "gone" });
  return ["change.undo", { changeId: data.changeId }] as const;
}
for (const combined of [true, false])
  for (const [name, prepare] of Object.entries(BACK))
    for (const another of [false, true])
      scenario(
        `${name}, combined approvals ${combined ? "on" : "off"}: ${another ? "another computer gets nothing" : "the same one gets it"}`,
        async (f) => {
          f.flags.enabled = combined;
          machineOf(f);
          putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
          addMemberEdge(f.sql, "crew", "studio");
          f.share([approval("owner")]);
          f.changed();
          const [op, input] = await prepare(f);
          f.changed();
          const inCrew =
            "'crew' AND EXISTS (SELECT 1 FROM member_edges WHERE set_id='crew' AND member_id='studio')";
          const all = () =>
            f.sql
              .exec(`SELECT id FROM wires WHERE id<>'other' AND (who IN ('studio','agent') OR who=${inCrew})`)
              .toArray().length;
          const { askId } = await f.op("bot", op, input);
          expect([typeof askId, all()]).toEqual(["string", 0]);
          if (another) await connectAgain(f);
          // Something else that the machine gets meanwhile is no reason to ask again.
          else
            putWire(f.sql, { ...access, endsAt: null, id: "other", targetId: "api", who: "studio" } as never);
          f.changed();
          expect(await yes(f, askId)).toMatchObject({ ok: !another });
          const again = await f.op("bot", op, input);
          expect([again.ok, all()], JSON.stringify(again)).toEqual(another ? [false, 0] : [true, 1]);
        },
      );

for (const combined of [true, false])
  describe(`with combined approvals ${combined ? "on" : "off"}`, () => {
    for (const [name, [op, input]] of Object.entries(GIVES)) {
      const start = async (f: Fixture) => {
        f.flags.enabled = combined;
        machineOf(f);
        const agent = {
          kind: "leaf",
          id: "agent",
          verifier: "place",
          externalId: "box/t3:one",
          body: {},
        } as const;
        putMember(f.sql, agent);
        putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
        addMemberEdge(f.sql, "crew", "studio");
        f.share([approval("owner")]);
        f.changed();
        const { askId } = await f.op("bot", op, input);
        expect(askId).toBeTruthy();
        return askId;
      };
      scenario(`${name}: nothing changed, so the yes gives it`, async (f) => {
        const askId = await start(f);
        expect(await yes(f, askId)).toMatchObject({ ok: true });
        await f.op("bot", op, input);
        expect(given(f)).toBe(1);
      });
      for (const [what, change] of Object.entries(CHANGES)) {
        scenario(`${name}: ${what} before the yes`, async (f) => {
          const askId = await start(f);
          await change(f);
          f.changed();
          expect(await yes(f, askId)).toMatchObject({ ok: false });
          expect(given(f)).toBe(0);
          const again = await f.op("bot", op, input);
          expect(again.ok).toBe(false);
          expect(again.askId).not.toBe(askId);
        });
        // The yes is kept where the share could not be written, and the next call writes it.
        scenario(`${name}: ${what} between the yes and the write`, async (f) => {
          const askId = await start(f);
          f.sql.exec("CREATE TRIGGER stop BEFORE INSERT ON wires BEGIN SELECT RAISE(ABORT,'stop'); END");
          await yes(f, askId);
          f.sql.exec("DROP TRIGGER stop");
          expect(given(f)).toBe(0);
          await change(f);
          f.changed();
          const again = await f.op("bot", op, input);
          expect(again.ok).toBe(false);
          expect(again.askId).not.toBe(askId);
          f.advance(HOUR / 60);
          f.changed();
          expect(given(f)).toBe(0);
        });
      }
    }
  });
