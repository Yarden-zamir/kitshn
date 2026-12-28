// The random test of who gives what (`v3-gives-what-it-holds.test.ts`) with the requests that people really answer: one
// person, several people together, and people with a second login. Each map is a kitshn of its own, so it tries fewer.
// A longer run by hand: GIVES=200,7,0 pnpm --filter @kitshn/edge run test test/v3-gives-with-approvals.test.ts
import type { WireRequirement } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { random } from "../../core/src/testkit.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { oldRequests } from "../src/v3/kernel/old-requests.ts";
import { CALLS, given, HOUR, ids, inputOf, loginRow, NOW, OPS, read, type Rng, Steps } from "./gives.ts";
import { approval, type Fixture, fixture, settings } from "./two-approvals.ts";

const { GIVES = "" } = settings as { GIVES?: string };
const [maps = 24, start = 1, first = 0] = GIVES.split(",").filter(Boolean).map(Number);
const CHANGES = 8;
/** The changes that gave somebody more in the first runs. The others prepare the map for them. */
const GIVING = ["card.move", "room.move", "member.set", "change.undo", "organize.createRoomAndMove"];
const OTHERS = Object.keys(CALLS).filter((op) => !GIVING.includes(op) && op !== "device.invite");
const PEOPLE = ["owner", "jo", "kim"];
/** Two logins of one person each: the second one of jo is no person, and the one of kim can do a little. */
const SECOND = { jo: "jos-phone", kim: "kims-phone" };

function deal(f: Fixture, rng: Rng, several: boolean) {
  const { sql } = f;
  f.unshare();
  sql.exec("DELETE FROM wires WHERE id<>'admin'");
  store.putRoom(sql, { id: "nook", name: "Nook", parentRoomId: "garden" });
  for (const id of ["one", "two"])
    store.putCard(sql, card(id, { roomId: rng.pick(["garden", "shed", "nook"]) }));
  for (const [who, id] of Object.entries(SECOND)) {
    store.putMember(sql, { id, kind: "leaf", verifier: "token", externalId: id, body: { name: id } });
    store.putMember(sql, { id: "account-" + who, kind: "identity", body: { name: who } });
    for (const login of [who, id]) store.addMemberEdge(sql, "account-" + who, login);
  }
  for (const id of ["crew", "team"]) {
    store.putMember(sql, { id, kind: "set", body: { name: id } });
    for (const who of [...PEOPLE, "bot"]) if (rng.chance(0.4)) store.addMemberEdge(sql, id, who);
  }
  const share = (id: string, who: string, requirements: readonly WireRequirement[]) => {
    const target = rng.pick(["kitshn", "kitshn", "garden", "shed", "nook"]);
    const scope = {
      id,
      who,
      targetKind: "room" as const,
      targetId: target,
      level: "control" as const,
      ops: rng.chance(0.4) ? null : rng.chance(0.4) ? ["*"] : [rng.pick(OPS), rng.pick(OPS), rng.pick(OPS)],
      endsAt: rng.chance(0.7) ? null : NOW + HOUR * rng.int(1, 5),
    };
    const [only] = requirements;
    if (requirements.length > 1) return store.insertExtendedWire(sql, scope, requirements);
    const asks = only?.kind === "approval" ? only.memberId : null;
    store.putWire(sql, { ...scope, asks, needsPasskey: false });
  };
  for (const who of [...PEOPLE.slice(1), "crew", "team", SECOND.kim]) share("holds-" + who, who, []);
  for (const who of ["bot", "bot", "kim"]) {
    const asked = [
      rng.pick([...PEOPLE, "team"]),
      ...(several && rng.chance(0.6) ? [rng.pick(["owner", "jo", "kim", "crew"])] : []),
    ];
    share(`asks-${who}-${rng.int(1, 1e9)}`, who, rng.chance(0.25) ? [] : [...new Set(asked)].map(approval));
  }
}

const logins = (sql: SqlStorage, who: string) =>
  ids(sql, "members", "kind='leaf'")
    .map((id) => loginRow(sql, id)!)
    .find(({ externalId }) => externalId === (who === "bot" ? "bot-client" : who + "@example.com"));

async function tried(map: number, several: boolean, ran: Map<string, number>): Promise<string | null> {
  return await runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
    const f = await fixture(state, "");
    const { sql } = f;
    oldRequests.unnamed = () => {};
    const rng = random(start * 100_000 + map);
    deal(f, rng, several);
    f.flags.enabled = several;
    f.changed();
    const file = "v3-gives-with-approvals.test.ts";
    const steps = new Steps(
      `GIVES=1,${start},${map} in ${file}, combined approvals ${several ? "on" : "off"}`,
    );
    const changes: string[] = [];
    for (let i = 0; i < CHANGES; i++) {
      const by = rng.pick(["bot", "bot", "kim", "jo"]);
      const name = rng.pick(rng.chance(0.7) ? GIVING : OTHERS);
      const input = inputOf(name, { rng, sql, changes });
      const caller = logins(sql, by);
      if (!input || !caller) continue;
      const before = read(sql);
      const givers = [{ login: `${caller.verifier}:${caller.externalId}`, proved: false }];
      let answer = await f.op(by, name, input);
      const { askId } = answer;
      if (askId !== undefined) {
        for (const who of PEOPLE) {
          if (!logins(sql, who)) continue;
          const said = await f
            .op(who, "ask.answer", {
              askId,
              answer: "approve",
              duration: "once",
              targetScope: "card",
              opScope: "op",
            })
            .catch(() => null);
          if (!said?.ok) continue;
          steps.add(who, "approve", { askId }, "ok");
          givers.push({ login: `person:${who}@example.com`, proved: true });
        }
        if (givers.length > 1) answer = await f.op(by, name, input);
        // Whoever said yes was enough: nobody is asked a second time for the same.
        if (givers.length > 1 && answer.askId !== undefined && answer.askId !== askId)
          return steps.finding(`${name} by ${by} asks again after ${givers.length - 1} said yes`, sql);
      }
      steps.add(by, name, input, answer.ok ? "ok" : (answer.error?.message ?? "asks"));
      if (answer.error?.code === "internal") return steps.finding(`${name} broke`, sql);
      if (!answer.ok) continue;
      const { changeId } = answer.data as { changeId?: string };
      if (changeId !== undefined && changeId !== "0") changes.push(changeId);
      const way = givers.length === 1 ? "alone" : givers.length === 2 ? "one yes" : "several";
      ran.set(way, (ran.get(way) ?? 0) + 1);
      const [gift] = given(before, read(sql), givers, name === "change.undo");
      if (gift !== undefined) return steps.finding(`${name} by ${by} gives ${gift}`, sql);
    }
    return null;
  });
}

describe("whoever changes the map and has to ask", () => {
  for (const several of [false, true])
    it(
      `gives nobody more than they and their approvers hold, with combined approvals ${several ? "on" : "off"}`,
      { timeout: 60_000 + maps * 2_000 },
      async () => {
        const ran = new Map<string, number>();
        const findings: string[] = [];
        for (let map = first; map < first + maps; map++) {
          const finding = await tried(map, several, ran);
          if (finding !== null) findings.push(finding);
        }
        console.warn(JSON.stringify([...ran]), findings.length);
        expect(findings.length, findings.slice(0, 3).join("\n\n")).toBe(0);
        if (maps >= 24)
          expect([...ran.keys()].sort()).toEqual(
            several ? ["alone", "one yes", "several"] : ["alone", "one yes"],
          );
      },
    );
});
