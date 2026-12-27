// A share by a call asks the same way, whether it needs one person or several. Whoever calls, and whatever the call is.
// Where the one person holds too little, one owner is asked (`v3-owner-instead.test.ts`).
import { describe, expect } from "vitest";
import { putMember, putWire } from "../src/v3/db/store.ts";
import { type Answer, type Fixture, HOUR, TWO, approval, scenario } from "./two-approvals.ts";

const APP = { memberId: "app1", verifier: "oauth", externalId: "client-1" };
const access = () => ({
  targetKind: "card",
  targetId: "app",
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
});
const CALLS = {
  "wire.share": () => ({ ...access(), who: [{ memberId: "shop" }] }),
  "wire.set": () => ({ ...access(), wireId: null, who: "shop" }),
  "wire.delete": () => ({ wireId: "old" }),
} as const;
type Op = keyof typeof CALLS;
type Send = (f: Fixture, op: Op, input?: object) => Promise<Answer>;
const WHO: Record<string, readonly [member: string, send: Send, ops: readonly Op[]]> = {
  "an agent": [
    "bot",
    (f, op, i) => f.op("bot", op, i ?? CALLS[op]()),
    ["wire.share", "wire.set", "wire.delete"],
  ],
  "a person, by the CLI": [
    "kim",
    (f, op, i) => f.op("kim", op, i ?? CALLS[op]()),
    ["wire.share", "wire.set", "wire.delete"],
  ],
  // The map edits shares with a review of its own (`isSharing`).
  "a person on the map": ["kim", (f, op, i) => f.own("kim", op, i ?? CALLS[op]()), ["wire.share"]],
  "a connected app": [
    "app1",
    (f, op, i) => f.as(APP, op, i ?? CALLS[op]()) as Promise<Answer>,
    ["wire.share", "wire.set"],
  ],
};
const setUp = (f: Fixture, who: string, requirements: readonly object[], jo: object = {}) => {
  f.unshare();
  f.grant("garden", "jo", { id: "jo", ...jo });
  putMember(f.sql, { ...APP, id: "app1", kind: "leaf", body: {} } as never);
  f.sql.exec(
    `INSERT INTO oauth_connections (id, client_id, client_name, redirect_host, member_id, granted_by, state,
       generation, refresh_hash, renewed_at, created_at, expires_at)
     VALUES ('c1', 'client-1', 'Notes', 'app.example', 'app1', 'owner', 'connected', 1, ?, 1, 1, ?)`,
    "b".repeat(64),
    Date.now() + 6 * HOUR,
  );
  if (requirements.length > 0)
    f.shareAll([{ id: "calls", targetId: "garden", targetKind: "room", who, requirements }]);
  f.changed();
};
const wires = (f: Fixture) =>
  f.sql.exec("SELECT id FROM wires WHERE who='shop' AND target_id='app'").toArray().length;
const old = (f: Fixture) => f.sql.exec("SELECT 1 FROM asks").toArray().length;
const fresh = (f: Fixture) => f.sql.exec("SELECT 1 FROM request_parents").toArray().length;
const yes = (f: Fixture, who: string, askId: string | undefined) =>
  f.op(who, "ask.answer", { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" });

for (const [name, [member, send, ops]] of Object.entries(WHO))
  describe(name, () => {
    for (const op of ops)
      for (const several of [false, true])
        scenario(`${op}, ${several ? "two people" : "one person"}`, async (f) => {
          setUp(f, member, several ? TWO : [approval("jo")]);
          if (op === "wire.delete") {
            putWire(f.sql, { ...access(), id: "old", who: "shop" } as never);
            f.changed();
          }
          const before = wires(f);
          const asked = await send(f, op);
          expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
          expect([old(f), fresh(f)]).toEqual([0, 1]);
          // The same call again waits for the same request.
          expect((await send(f, op)).askId).toBe(asked.askId);
          expect(await f.approve("jo", asked.askId)).toEqual({ accepted: true });
          if (several) {
            await f.settle();
            expect(wires(f)).toBe(before);
            expect(await f.approve("owner", asked.askId)).toEqual({ accepted: true });
          }
          await f.settle();
          expect(wires(f)).toBe(op === "wire.delete" ? 0 : 1);
          await send(f, op);
          await f.settle();
          expect(wires(f)).toBe(op === "wire.delete" ? 0 : 1);
        });

    for (const op of ops.filter((o) => o !== "wire.delete")) {
      scenario(`${op}: the one person holds too little, so an owner is asked`, async (f) => {
        setUp(f, member, [approval("jo")], { ops: ["wire.*"] });
        const input = { ...CALLS[op](), level: "control" };
        const asked = await send(f, op, input);
        expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
        expect([old(f), fresh(f)]).toEqual([0, 1]);
        expect(await f.approve("jo", asked.askId).catch(() => null)).not.toEqual({ accepted: true });
        await f.settle();
        expect(wires(f)).toBe(0);
        expect(await f.approve("owner", asked.askId)).toEqual({ accepted: true });
        await f.settle();
        expect(wires(f)).toBe(1);
      });
      // Several shares of the caller that all cover the call.
      scenario(`${op}: a share that asks one beside a share that asks two`, async (f) => {
        setUp(f, member, TWO);
        f.grant("garden", member, { id: "easy", asks: "jo" });
        f.changed();
        const asked = await send(f, op);
        expect([old(f), fresh(f)], JSON.stringify(asked)).toEqual([0, 1]);
        expect((await f.view("jo", asked.askId!))!.rows.map(({ label }) => label)).toEqual(["jo"]);
      });
      scenario(
        `${op}: the one share asks somebody who holds too little, the other two who hold all`,
        async (f) => {
          setUp(f, member, TWO);
          putMember(f.sql, {
            id: "kim2",
            kind: "leaf",
            verifier: "person",
            externalId: "kim2@example.com",
            body: {},
          } as never);
          f.grant("garden", "kim2", { id: "kim2", ops: ["wire.*"] });
          f.grant("garden", member, { id: "easy", asks: "kim2" });
          f.changed();
          const asked = await send(f, op, { ...CALLS[op](), level: "control" });
          expect([old(f), fresh(f)], JSON.stringify(asked)).toEqual([0, 1]);
          // No owner takes their place: the two of the other share can give it together.
          for (const who of ["owner", "jo"]) {
            expect(wires(f)).toBe(0);
            await f.approve(who, asked.askId);
            await f.settle();
          }
          expect(wires(f)).toBe(1);
        },
      );
      for (const near of [false, true])
        scenario(
          `${op}: two shares that ask two, ${near ? "the nearer" : "the farther"} one with too little`,
          async (f) => {
            setUp(f, member, []);
            putMember(f.sql, {
              id: "lee",
              kind: "leaf",
              verifier: "person",
              externalId: "lee@example.com",
              body: {},
            } as never);
            f.grant("garden", "lee", { ops: ["wire.*"] });
            const weak = [approval("jo"), approval("lee")];
            f.shareAll([
              { id: "n", targetId: "app", targetKind: "card", who: member, requirements: near ? weak : TWO },
              {
                id: "r",
                targetId: "garden",
                targetKind: "room",
                who: member,
                requirements: near ? TWO : weak,
              },
            ]);
            f.changed();
            const asked = await send(f, op, { ...CALLS[op](), level: "control" });
            expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
            for (const who of ["owner", "jo"])
              expect(await f.approve(who, asked.askId)).toEqual({ accepted: true });
            await f.settle();
            expect(wires(f)).toBe(1);
          },
        );
    }
  });

for (const on of [false, true])
  for (const op of ["wire.share", "wire.set"] as const)
    scenario(
      `${op}: a request ends once its approver holds too little, and an owner is asked (${on ? "on" : "off"})`,
      async (f) => {
        setUp(f, "bot", []);
        f.grant("garden", "bot", { id: "calls", asks: "jo" });
        f.flags.enabled = on;
        f.changed();
        const send = () => f.op("bot", op, { ...CALLS[op](), level: "control" });
        const first = await send();
        expect(first.identityRequest ?? false, JSON.stringify(first)).toBe(on);
        f.grant("garden", "jo", { id: "jo", ops: ["wire.*"] });
        f.changed();
        expect((await f.op("bot", "ask.read", { askId: first.askId })).data.state).toBe("expired");
        const next = await send();
        expect(next.askId).not.toBe(first.askId);
        expect(next.identityRequest ?? false).toBe(on);
        await yes(f, "owner", next.askId);
        await f.settle();
        expect(wires(f)).toBe(1);
      },
    );
