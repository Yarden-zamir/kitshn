// The review of a share runs its call as far as the decision whom to ask (`whomAsked`). Nothing of that stays, and nobody
// but a signed-in person can send it.
import { KITSHN_ROOM_ID, parseWireRequirements, type WireRequirement } from "@kitshn/core";
import { describe, expect, vi } from "vitest";
import { onceSql, readsOnly } from "../src/v3/db/cost.ts";
import { verification } from "./identity-login.ts";
import { approval, type Fixture, scenario, TWO as BOTH } from "./two-approvals.ts";

const HOUR = 3_600_000;
const TWO = parseWireRequirements(BOTH);
const share = { who: "shop", targetKind: "card", targetId: "app", level: "use", ops: null, endsAt: null };
const later = { defaultAgeMs: 48 * HOUR };
/** Every row of every table, and what else a call can leave behind. */
async function traces(f: Fixture) {
  const tables = f.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
    )
    .toArray();
  const rows = tables.map(({ name }) => [name, f.sql.exec(`SELECT * FROM "${name}"`).toArray()]);
  return { rows: Object.fromEntries(rows) as Record<string, unknown[]>, alarm: await f.storage.getAlarm() };
}
async function reads(f: Fixture, edit: object) {
  const { viewer, revision } = await f.identity<Record<string, string>>("kim", "sharing/snapshot", {});
  const proposal = { viewer, revision, requestId: crypto.randomUUID(), ...edit };
  // The login and the settings of Cloudflare are read by now, so only the review itself is left.
  await f.identity("kim", "sharing/snapshot", {});
  await f.done();
  return () => f.identity<{ effects?: string[]; error?: object }>("kim", "sharing/review", proposal);
}
const wires = (more: object = {}) => ({
  wires: [{ id: crypto.randomUUID(), ...share, requirements: [], ...more }],
});
const holds = (requirements: readonly WireRequirement[], more: object = {}) => [
  { id: "kims", targetId: KITSHN_ROOM_ID, who: "kim", requirements, ...more },
];

describe("a review leaves nothing behind", () => {
  for (const [name, kim, edit, says] of [
    ["that asks two people", holds(TWO), wires({ requirements: TWO }), /^Required approval · jo$/],
    ["of an easier share", holds([approval("jo")]), wires(), /^Required approval/],
    ["that asks nobody", holds([]), wires(), /shop/],
    [
      "where a passkey comes first",
      holds([verification as unknown as WireRequirement]),
      wires({ requirements: [] }),
      /^Required verification/,
    ],
    ["that is refused", holds([approval("jo")], { ops: ["state.read"] }), wires(), null],
    ["of the settings", holds(TWO), { trust: { ...later, providers: [] } }, /^Required approval/],
    [
      "of the settings, where an owner decides",
      holds([], { endsAt: Date.now() + 10 * HOUR }),
      { trust: { ...later, providers: [] } },
      /^Required approval · an owner$/,
    ],
  ] as const)
    scenario(name, async (f) => {
      f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
      f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
      f.shareAll(kim as never);
      f.changed();
      const read = await reads(f, edit);
      const before = await traces(f);
      const told = vi.spyOn(f.kernel(), "publish");
      const sent = vi.spyOn(globalThis, "fetch");
      try {
        const { effects, error } = await read();
        if (says === null) expect(error).toBeDefined();
        else expect(effects, JSON.stringify(error)).toContainEqual(expect.stringMatching(says));
        await f.done();
        expect(told.mock.calls.flatMap(([events]) => events)).toEqual([]);
        // The keys that prove a login are read for each request of a person.
        expect(
          sent.mock.calls.filter(
            ([url]) => !(url instanceof Request ? url.url : url.toString()).endsWith("/access/certs"),
          ),
        ).toEqual([]);
      } finally {
        told.mockRestore();
        sent.mockRestore();
      }
      const after = await traces(f);
      // Each row that is new, gone or another one.
      const other = Object.keys(before.rows).flatMap((name) => {
        const [was, is] = [before, after].map(
          ({ rows }) => new Set(rows[name]!.map((row) => JSON.stringify(row))),
        );
        const apart = [...was!]
          .filter((row) => !is!.has(row))
          .concat([...is!].filter((row) => !was!.has(row)));
        return apart.map((row) => `${name} ${row.slice(0, 200)}`);
      });
      expect(other, other.join("\n")).toEqual([]);
      expect(after.alarm).toBe(before.alarm);
    });
  scenario("and the comparison would see it: the call itself does", async (f) => {
    f.grant(KITSHN_ROOM_ID, "jo", { id: "jos" });
    f.grant(KITSHN_ROOM_ID, "kim", { id: "sees", ops: ["state.read"] });
    f.shareAll(holds(TWO) as never);
    f.changed();
    await reads(f, wires());
    const before = await traces(f);
    expect(await f.own("kim", "wire.set", { ...share, requirements: TWO, wireId: null })).toMatchObject({
      askId: expect.any(String),
    });
    expect((await traces(f)).rows).not.toEqual(before.rows);
  });
  scenario("because its database takes no write, however it is written", async (f) => {
    const looks = [readsOnly(f.storage).sql, onceSql(f.sql)];
    const rows = () => f.sql.exec("SELECT * FROM meta ORDER BY key").toArray();
    const before = rows();
    for (const write of [
      "DELETE FROM meta",
      " update meta SET value='x'",
      "WITH gone AS (SELECT key FROM meta) DELETE FROM meta WHERE key IN gone",
      "WITH one AS (SELECT 'a' AS key, 'b' AS value) INSERT INTO meta SELECT * FROM one",
      "WITH one AS (SELECT 'a' AS key, 'b' AS value) REPLACE INTO meta SELECT * FROM one",
      "WITH one AS (SELECT 1) UPDATE meta SET value='x' RETURNING key",
      "SELECT 1; DELETE FROM meta",
      "SELECT ';' ; /* it goes on */ DELETE FROM meta",
      "/* SELECT */ DELETE FROM meta",
      "WITH one AS (SELECT 'a' AS key, 'b' AS value) REPLACE/**/INTO meta SELECT * FROM one",
      "WITH one AS (SELECT 'a' AS key, 'b' AS value) REPLACE--\nINTO meta SELECT * FROM one",
      "WITH one AS (SELECT 'a' AS key, 'b' AS value) REPLACE /* a */ -- b\n INTO meta SELECT * FROM one",
      "PRAGMA user_version=5",
    ])
      for (const sql of looks) expect(() => sql.exec(write), write).toThrow("A look writes nothing");
    expect(rows()).toEqual(before);
    for (const question of [
      "SELECT replace('a delete', 'a', 'update; insert') AS said",
      "SELECT 'it''s; DELETE FROM meta' AS said",
      'SELECT 1 AS "delete"',
      "/* no update */ SELECT 1 AS said -- delete; insert",
      "WITH one AS (SELECT 1 AS said) SELECT said FROM one;",
    ])
      for (const sql of looks) expect(sql.exec(question).toArray(), question).toHaveLength(1);
  });
});
scenario("only a signed-in person reads whom a call would ask", async (f) => {
  const proposal = { viewer: "bot", revision: "1", requestId: crypto.randomUUID(), ...wires() };
  const body = JSON.stringify(proposal);
  // An agent has no login of kitshn, and the cookie or the handle of a person does not fit its token.
  expect((await f.post("bot", "/api/identity/sharing/review", body)).status).toBe(403);
  expect((await f.post("bot", "/api/identity/capabilities", JSON.stringify({ version: 1 }))).status).toBe(
    403,
  );
  // Nor is a look something that a call can say of itself.
  const input = { ...share, requirements: [], wireId: null };
  const plain = await f.op("bot", "wire.set", input);
  expect(plain.ok).toBe(false);
  expect(await f.op("bot", "wire.set", { ...input, looks: true })).toEqual(plain);
});
