// An update from the kitshn before the Screen, where combined approvals are on: `FIRST_SCREEN` writes Members, shares, a card
// and requirements, and each of them starts the triggers of the map. On 30 December 2026 a start failed like that, because
// SQLite counts the levels of triggers in the order in which an older kitshn made them (`v3-trigger-levels.test.ts`).
import { type CardId, KITSHN_ROOM_ID, MADE_VIEWS, screenOf } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deleteMember } from "../src/v3/db/store.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { KitshnV3 } from "../src/v3/kernel/do.ts";
import { scenarioOn, settings } from "./two-approvals.ts";

const [older] = Object.values(
  import.meta.glob<string>("./databases/combined/*.sql", { query: "?raw", import: "default", eager: true }),
);
/** The triggers of `meta` that the older kitshn makes at each start, so also when it comes back. */
const ofMeta = older!.match(/^CREATE TRIGGER \w+ AFTER \w+ ON meta\b[\s\S]*?END;$/gm)!;
const makeMeta = (sql: SqlStorage, order: string) => {
  for (const { name } of sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='meta'")
    .toArray())
    sql.exec(`DROP TRIGGER ${name}`);
  for (const each of order === "the bad order" ? ofMeta.toReversed() : ofMeta) sql.exec(each);
};
const olderKitshn = (order: string) => async (storage: DurableObjectStorage) => {
  const { sql } = storage;
  // Off, so that the tables go in any order.
  sql.exec("PRAGMA foreign_keys = OFF");
  for (const { name } of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_*' AND name NOT GLOB 'sqlite_*'",
    )
    .toArray())
    sql.exec(`DROP TABLE "${name}"`);
  sql.exec(older!);
  makeMeta(sql, order);
  // SQLite ignores it inside of a transaction, and the first write opened one.
  await storage.sync();
  sql.exec("PRAGMA foreign_keys = ON");
  expect(sql.exec("PRAGMA foreign_keys").one()).toEqual({ foreign_keys: 1 });
};
/** Without the shares that kitshn gives to all Members by itself (`default-shares.ts`), what a person would miss: the shares with what they ask, and the open request with its answer. */
const kept = (sql: SqlStorage) =>
  [
    "SELECT w.id, w.who, w.level, r.scoped_ops, r.conditions FROM wires w LEFT JOIN wire_requirements r ON r.wire_id=w.requirements_id WHERE w.who NOT GLOB 'view:*' AND w.who NOT GLOB 'all:*' ORDER BY w.id",
    "SELECT id, caller, frozen, closed FROM request_parents",
    "SELECT * FROM request_answers",
    "SELECT * FROM ui_layout",
  ].map((query) => sql.exec(query).toArray());
const made = (sql: SqlStorage) => {
  const { cards, wires } = loadGraph(sql);
  return {
    screens: [...cards.values()].filter((card) => screenOf(card) !== null).map(({ id }) => id),
    views: [...wires.values()].filter(({ who }) => MADE_VIEWS.some(({ id }) => id === who)).length,
  };
};

describe.each(["the order of a new kitshn", "the bad order"])("the triggers of meta have %s", (order) => {
  it("starts, starts again, goes back and comes forward", () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) => {
      const { sql } = state.storage;
      await olderKitshn(order)(state.storage);
      // The database reaches the cause.
      if (order === "the bad order")
        expect(() => deleteMember(sql, "jo")).toThrow("triggers nested too deep");
      const [shares, ...rest] = kept(sql);
      expect([shares!.length, ...rest.map(({ length }) => length)]).toEqual([7, 1, 1, 1]);
      new KitshnV3(state, settings);
      const first = made(sql);
      expect(first).toMatchObject({ screens: [expect.any(String)], views: 2 });
      const now = kept(sql);
      // Whoever placed the tiles still does, and nothing else is different.
      expect(now).toEqual([
        shares!.map((each) =>
          each["id"] === "tiles"
            ? { ...each, scoped_ops: '["layout.set","card.move","screen.arrange"]' }
            : each,
        ),
        ...rest,
      ]);
      new KitshnV3(state, settings);
      expect([made(sql), kept(sql)]).toEqual([first, now]);
      // The older kitshn makes its triggers again and writes its own stamp.
      makeMeta(sql, order);
      sql.exec("UPDATE meta SET value='older' WHERE key='v3_additions'");
      new KitshnV3(state, settings);
      expect([made(sql), kept(sql)]).toEqual([first, now]);
    }));

  scenarioOn(olderKitshn(order))(
    "deletes a card with a view, and the Members whose shares ask",
    async (f) => {
      const on = { targetKind: "room", targetId: KITSHN_ROOM_ID };
      const needs = [
        { on, level: "view", ops: null, asks: false },
        { on, level: "control", ops: ["card.move"], asks: true },
      ];
      const config = { name: "App", needs };
      const set = { cardId: "app", capability: "view", config };
      expect(await f.op("owner", "card.set_capability", set)).toMatchObject({ ok: true });
      const ofView = () =>
        [...loadGraph(f.sql).members.values()].filter(
          (member) => member.kind === "leaf" && member.externalId === "card:app",
        );
      expect(ofView()).toHaveLength(1);
      expect(await f.op("owner", "card.delete", { cardId: "app" })).toMatchObject({ ok: true });
      // The view goes with its card, and its shares with it.
      expect(ofView()).toEqual([]);
      // jo approves the shares of the others, so those go first.
      f.sql.exec("DELETE FROM wires WHERE who='bot'");
      const all = ["team", "jo"];
      for (const memberId of all) {
        const gone = await f.op("owner", "member.delete", { memberId });
        expect(
          gone,
          JSON.stringify([
            memberId,
            gone,
            f.sql
              .exec(
                "SELECT w.id, w.who, w.requirements_id, r.conditions FROM wires w LEFT JOIN wire_requirements r ON r.wire_id=w.requirements_id",
              )
              .toArray(),
            f.sql.exec("SELECT * FROM wire_requirements").toArray(),
          ]),
        ).toMatchObject({ ok: true });
      }
      const { cards, members, wires } = loadGraph(f.sql);
      expect(cards.has("app" as CardId)).toBe(false);
      expect(all.filter((id) => members.has(id as never))).toEqual([]);
      expect([...wires.values()].filter(({ who }) => !members.has(who))).toEqual([]);
      expect(f.sql.exec("SELECT wire_id FROM wire_requirements").toArray()).toEqual([]);
    },
  );
});
