// Random shares, with combined approvals off and on: with one approver, a share by a call asks the same people. The seed is
// fixed, so each run tests the same sets.
import { expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import { addMemberEdge, getAsk, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { type Answer, type Fixture, HOUR, fixture, settings } from "./two-approvals.ts";

const START = Date.now();
const rng = (seed: number) => () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
for (const block of Array.from({ length: 8 }, (_, i) => i + 13))
  it(`shares by a call, set ${block}`, { timeout: 60_000 }, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_o, state) => {
      const f: Fixture = await fixture(state);
      f.unshare();
      for (const id of ["lee", "ann"])
        putMember(f.sql, {
          id,
          kind: "leaf",
          verifier: "person",
          externalId: id + "@example.com",
          body: {},
        } as never);
      putMember(f.sql, { kind: "set", id: "team", body: { name: "team" } });
      for (const id of ["jo", "lee"]) addMemberEdge(f.sql, "team", id);
      const r = rng(1000 + block);
      const pick = <T>(of: readonly T[]) => of[Math.floor(r() * of.length)]!;
      const flip = (on: boolean) => {
        putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: on ? "on" : "off" }));
        f.flags.enabled = on;
        f.changed();
      };
      const PLACES = [
        ["card", "app"],
        ["room", "garden"],
        ["room", "kitshn"],
        ["room", "shed"],
      ] as const;
      const different: string[] = [];
      let asked = 0;
      for (let n = 0; n < 60; n++) {
        f.sql.exec("DELETE FROM wires WHERE id<>'admin'");
        const who = pick(["bot", "kim"]);
        const wires: object[] = [];
        const put = (wire: object) => {
          wires.push(wire);
          putWire(f.sql, wire as never);
        };
        for (const id of ["jo", "lee", "ann"])
          put({
            id: "h-" + id,
            who: id,
            targetKind: "room",
            targetId: "kitshn",
            level: r() < 0.8 ? "control" : "use",
            ops: r() < 0.75 ? null : pick([["wire.*"], ["wire.*", "card.*"]]),
            asks: null,
            needsPasskey: false,
            endsAt: r() < 0.85 ? null : START + HOUR,
          });
        const many = 1 + Math.floor(r() * 3);
        for (let i = 0; i < many; i++) {
          const [targetKind, targetId] = pick(PLACES);
          put({
            id: Math.floor(r() * 1e9).toString(36),
            who,
            targetKind,
            targetId,
            level: r() < 0.85 ? "control" : "use",
            ops: r() < 0.8 ? null : pick([["wire.*"], ["card.*"], ["wire.set", "wire.delete"]]),
            asks: r() < 0.1 ? null : pick(["jo", "lee", "ann", "team", "owner"]),
            needsPasskey: r() < 0.1,
            endsAt: r() < 0.9 ? null : Date.now() + HOUR,
          });
        }
        put({
          id: "kept",
          who: "shop",
          targetKind: "card",
          targetId: "app",
          level: "use",
          ops: null,
          asks: null,
          needsPasskey: false,
          endsAt: null,
        });
        const to = pick([
          ["card", "app"],
          ["room", "garden"],
        ] as const);
        const access = {
          targetKind: to[0],
          targetId: to[1],
          level: pick(["view", "use", "control"]),
          ops: pick([null, null, ["card.set_data"]]),
          asks: pick([null, null, "jo"]),
          needsPasskey: false,
          endsAt: pick([null, START + HOUR / 2]),
        };
        const [op, input] = pick([
          ["wire.share", { ...access, who: [{ memberId: "shop" }] }],
          [
            "wire.share",
            { ...access, who: [{ create: { verifier: "person", externalId: "new@example.com" } }] },
          ],
          ["wire.set", { ...access, wireId: null, who: "shop" }],
          ["wire.set", { ...access, targetKind: "card", targetId: "app", wireId: "kept", who: "shop" }],
          ["wire.delete", { wireId: "kept" }],
        ] as const) as readonly [string, object];
        const way = who === "kim" && op === "wire.share" && r() < 0.5 ? "own" : "op";
        f.newLogin("kim");
        const result = async (on: boolean) => {
          flip(on);
          f.sql.exec("DELETE FROM asks");
          f.sql.exec("DELETE FROM request_parents");
          f.newLogin("kim");
          const a: Answer = await f[on ? way : "op"](who, op, input);
          if (a.ok) {
            await undo(a);
            return "runs";
          }
          if (!a.askId)
            return (
              "no: " +
              (a.error?.code === "passkey"
                ? "passkey"
                : a.error?.message.replace(/ on (card|room):\S+/g, "").slice(0, 60))
            );
          const old = getAsk(f.sql, a.askId as never);
          const can: string[] = [];
          if (old) {
            const { spec } = f.sql.exec<{ spec: string }>("SELECT spec FROM asks").one();
            for (const by of ["ann", "jo", "lee", "owner"]) {
              if (
                (
                  await f.op(by, "ask.answer", {
                    askId: a.askId,
                    answer: "approve",
                    duration: "once",
                    targetScope: "card",
                    opScope: "op",
                  })
                ).ok
              )
                can.push(by);
              f.sql.exec("UPDATE asks SET state='pending', spec=?", spec);
            }
            return "asks " + old.approver + (can.length ? " (" + can.join() + ")" : " NOBODY");
          }
          for (const by of ["ann", "jo", "lee", "owner"])
            if ((await f.view(by, a.askId))?.rows.some(({ actions }) => actions.includes("approve")))
              can.push(by);
          return (
            "asks " +
            f.sql
              .exec<{ l: string }>(
                "SELECT json_extract(requirement,'$.label') AS l FROM request_rows WHERE parent=? ORDER BY 1",
                a.askId,
              )
              .toArray()
              .map(({ l }) => l)
              .join("+") +
            " (" +
            can.join() +
            ")"
          );
        };
        const undo = async (a: Answer) => {
          await f.op("owner", "change.undo", { changeId: a.data?.changeId });
        };
        const [off, on] = [await result(false), await result(true)];
        if (off.startsWith("asks")) asked++;
        // Where nobody could answer, or a login can verify now, there is nothing to keep.
        if (off.endsWith("NOBODY") || off === "no: passkey") continue;
        // The caller reads no name of an owner whom no share of theirs names.
        if (off === on || (off === "asks owner (owner)" && on === "asks an owner (owner)")) continue;
        // An approver gives only what they hold, also in time: a share that lasts longer than theirs asks an owner.
        const [, one] = /^asks (\w+)/.exec(off) ?? [];
        const held = wires.find((wire) => (wire as { id: string }).id === "h-" + one) as {
          endsAt?: number | null;
        };
        const longer = !!held?.endsAt && (access.endsAt === null || access.endsAt > held.endsAt);
        if (longer && on === "asks an owner (owner)") continue;
        different.push(
          [
            way,
            who,
            op,
            off + " => " + on,
            JSON.stringify(input),
            JSON.stringify(
              wires
                .map((w) => w as Record<string, unknown>)
                .map((w) => [w.id, w.who, w.targetId, w.level, w.ops, w.asks, w.needsPasskey, w.endsAt && 1]),
            ),
          ].join(" | "),
        );
      }
      expect(different).toEqual([]);
      // Else it would compare nothing.
      expect(asked).toBeGreaterThan(10);
    }),
  );
