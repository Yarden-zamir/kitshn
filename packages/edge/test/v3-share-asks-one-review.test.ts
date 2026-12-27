// Review of feat/share-asks-one at d4aeadc80. REPAIR: fails there, and passes with kitshn-share-one-repair.diff.
import { describe, expect } from "vitest";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { addMemberEdge, getAsk, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { sweepConnections } from "../src/v3/oauth/connections.ts";
import { type Fixture, HOUR, scenario } from "./two-approvals.ts";

const access = (more: object = {}) => ({
  targetKind: "card",
  targetId: "app",
  level: "view",
  ops: null,
  asks: null,
  needsPasskey: false,
  endsAt: null,
  ...more,
});
const CALLS = {
  "wire.share": { ...access(), who: [{ memberId: "shop" }] },
  "wire.set": { ...access(), wireId: null, who: "shop" },
  "wire.delete": { wireId: "kept" },
} as const;
type Op = keyof typeof CALLS;
const OPS = Object.keys(CALLS) as Op[];
/** jo controls the Room, and shop already has `use` of the app. */
const start = (f: Fixture, jo: object = {}) => {
  f.unshare();
  f.grant("garden", "jo", { id: "jo", ...jo });
  f.shareWith("shop", { id: "kept", targetId: "app", level: "use" });
};
const flip = (f: Fixture, on: boolean) => {
  putMeta(
    f.sql,
    IDENTITY_SWITCH_KEY,
    JSON.stringify(on ? { state: "on", since: Date.now() + 1 } : { state: "off" }),
  );
  f.flags.enabled = on;
  f.changed();
};
const shops = (f: Fixture) =>
  f.sql
    .exec<{ level: string }>("SELECT level FROM wires WHERE who='shop' AND target_id='app' ORDER BY level")
    .toArray()
    .map(({ level }) => level);
const DONE: Record<Op, string[]> = {
  "wire.share": ["use", "view"],
  "wire.set": ["use", "view"],
  "wire.delete": [],
};
const count = (f: Fixture) => [
  f.sql.exec("SELECT 1 FROM asks").toArray().length,
  f.sql.exec("SELECT 1 FROM request_parents").toArray().length,
];
const yes = (f: Fixture, who: string, askId: string | undefined) =>
  f.op(who, "ask.answer", { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" });

describe("REPAIR a call that cannot verify uses the share that asks somebody", () => {
  for (const op of [...OPS, "card.set_data"] as const)
    for (const [asks, passkey] of [
      ["a", "b"],
      ["b", "a"],
    ] as const)
      scenario(
        `${op}, the share with a passkey has the ${passkey === "a" ? "first" : "last"} ID`,
        async (f) => {
          start(f);
          f.grant("garden", "kim", { id: asks, asks: "jo" });
          f.grant("garden", "kim", { id: passkey, needsPasskey: true });
          f.changed();
          const asked = await f.op(
            "kim",
            op,
            op === "card.set_data" ? { cardId: "app", name: "x" } : CALLS[op],
          );
          expect(asked.askId, JSON.stringify(asked)).toBeTruthy();
          expect(await yes(f, "jo", asked.askId)).toMatchObject({ ok: true });
          await f.settle();
          if (op !== "card.set_data") expect(shops(f)).toEqual(DONE[op]);
        },
      );
});

describe("REPAIR wire.set asks nobody who cannot say yes, also where the caller holds what it gives", () => {
  for (const [name, input] of [
    ["a new share", { ...access({ level: "use" }), wireId: null, who: "shop" }],
    ["a lower one", { ...access(), wireId: "kept", who: "shop" }],
  ] as const)
    scenario(name, async (f) => {
      start(f, { level: "use" });
      f.grant("garden", "bot", { id: "calls", asks: "jo", ops: ["wire.*"] });
      putWire(f.sql, {
        ...access({ level: "use" }),
        id: "own",
        who: "bot",
        targetKind: "room",
        targetId: "garden",
      } as never);
      f.changed();
      const asked = await f.op("bot", "wire.set", input);
      expect(asked.askId, JSON.stringify(asked)).toBeUndefined();
      expect(asked.error!.message).toContain("approvals that nobody can give");
    });
});

describe("a change of a share that the caller holds itself asks jo, who may share", () => {
  for (const less of [false, true])
    for (const [name, input, after] of [
      ["lower", { ...access(), wireId: "kept", who: "shop" }, ["view"]],
      ["a new one", { ...access({ level: "use" }), wireId: null, who: "shop" }, ["use", "use"]],
    ] as const)
      scenario(`${name}, jo holds ${less ? "only wire.*" : "all"}`, async (f) => {
        start(f, less ? { ops: ["wire.*"] } : {});
        f.grant("garden", "bot", { id: "calls", asks: "jo", ops: ["wire.*"] });
        putWire(f.sql, {
          ...access({ level: "use" }),
          id: "own",
          who: "bot",
          targetKind: "room",
          targetId: "garden",
        } as never);
        f.changed();
        const { askId } = await f.op("bot", "wire.set", input);
        expect(await yes(f, "jo", askId)).toMatchObject({ ok: true });
        await f.settle();
        if (less) await f.op("bot", "wire.set", input);
        expect(shops(f)).toEqual(after);
      });
});

describe("a request from before keeps its page, runs once, and nothing asks beside it", () => {
  for (const op of OPS)
    for (const way of op === "wire.share" ? (["op", "own"] as const) : (["op"] as const))
      for (const when of ["open", "approved"])
        scenario(`${op}, ${way}, ${when}`, async (f) => {
          start(f);
          f.grant("garden", "kim", { id: "k", asks: "jo" });
          flip(f, false);
          const first = await f.op("kim", op, CALLS[op]);
          if (when === "approved") await yes(f, "jo", first.askId);
          f.advance(1000);
          flip(f, true);
          for (const who of ["kim", "jo"]) f.newLogin(who);
          const again = await f[way]("kim", op, CALLS[op]);
          expect(count(f)).toEqual([1, 0]);
          if (when === "open") {
            expect(again.askId).toBe(first.askId);
            expect(await yes(f, "jo", first.askId)).toMatchObject({ ok: true });
            await f[way]("kim", op, CALLS[op]);
          }
          await f.settle();
          expect(shops(f)).toEqual(DONE[op]);
          expect(count(f)).toEqual([1, 0]);
        });
});

describe("a group", () => {
  for (const op of OPS) {
    scenario(`${op}: only who holds enough can approve`, async (f) => {
      start(f);
      putMember(f.sql, {
        id: "lee",
        kind: "leaf",
        verifier: "person",
        externalId: "lee@example.com",
        body: {},
      } as never);
      putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } } as never);
      for (const who of ["jo", "lee"]) addMemberEdge(f.sql, "team", who);
      f.grant("garden", "lee", { id: "lee", level: "use" });
      f.grant("garden", "bot", { id: "calls", asks: "team" });
      f.changed();
      const { askId } = await f.op("bot", op, CALLS[op]);
      expect(count(f)).toEqual([0, 1]);
      expect(await yes(f, "lee", askId)).toMatchObject({ ok: false });
      expect(await yes(f, "jo", askId)).toMatchObject({ ok: true });
      await f.settle();
      expect(shops(f)).toEqual(DONE[op]);
    });
    scenario(`${op}: nobody approves their own request`, async (f) => {
      start(f);
      putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } } as never);
      for (const who of ["jo", "kim"]) addMemberEdge(f.sql, "team", who);
      f.grant("garden", "kim", { id: "k", asks: "team", self: false });
      f.changed();
      const { askId } = await f.op("kim", op, CALLS[op]);
      expect(await yes(f, "kim", askId)).toMatchObject({ ok: false });
      await f.settle();
      expect(shops(f)).toEqual(["use"]);
    });
  }
});

describe("a connected app, whose owner is asked because jo holds too little", () => {
  for (const op of ["wire.share", "wire.set"] as const)
    for (const at of ["before", "after"])
      scenario(`${op}: its connection ends ${at} the approval`, async (f) => {
        start(f, { ops: ["wire.*"] });
        const app = { memberId: "app1", verifier: "oauth", externalId: "client-1" };
        putMember(f.sql, { ...app, id: "app1", kind: "leaf", body: {} } as never);
        f.sql.exec(
          `INSERT INTO oauth_connections (id, client_id, client_name, redirect_host, member_id, granted_by, state,
             generation, refresh_hash, renewed_at, created_at, expires_at)
           VALUES ('c1', 'client-1', 'Notes', 'app.example', 'app1', 'owner', 'connected', 1, ?, 1, 1, ?)`,
          "b".repeat(64),
          Date.now() + 6 * HOUR,
        );
        f.grant("garden", "app1", { id: "calls", asks: "jo" });
        f.changed();
        const { askId } = await f.as(app, op, { ...CALLS[op], level: "control" });
        expect(getAsk(f.sql, askId as never)).toMatchObject({ approver: "owner" });
        const end = () => {
          f.sql.exec("UPDATE oauth_connections SET expires_at=?", Date.now() - 1);
          sweepConnections(f.sql, Date.now());
          f.changed();
        };
        if (at === "before") end();
        await yes(f, "owner", askId);
        if (at === "after") end();
        await f.settle();
        expect(shops(f)).toEqual(at === "before" ? ["use"] : ["control", "use"]);
      });
});
