// `access/view`: the Screen and the views that kitshn makes itself, on a new database and on one from before them.
// What a map with more of them does: `v3-views.test.ts`.
import {
  callerLeaves,
  cardTarget,
  FIRST_TILES,
  grantsOn,
  effectiveAudience,
  HIDDEN_VIEW,
  KITSHN_ROOM_ID,
  MADE_VIEWS,
  type MemberId,
  PRIVATE_ROOM_ID,
  roomTarget,
  screenTiles,
  startScreenId,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { turnOn } from "./turned-on.ts";
import {
  getCard,
  getLayout,
  pruneHistory,
  putCard,
  putLayout,
  putMember,
  putMeta,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { PLACES_KEPT, Writer } from "../src/v3/kernel/changes.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { commit } from "../src/v3/kernel/op.ts";
import { arranges } from "../src/v3/kernel/screens.ts";
import { readState } from "../src/v3/kernel/state.ts";
import { policyMap } from "../src/v3/sharing/map.ts";
import { DAY, type Fixture, scenario, settings, TWO } from "./two-approvals.ts";

const withEmpty = <R>(body: (sql: SqlStorage, storage: DurableObjectStorage) => R) =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), (_, { storage }) =>
    body(storage.sql, storage),
  );
const [older] = Object.values(
  import.meta.glob<string>("./databases/*.sql", { query: "?raw", import: "default", eager: true }),
);
const top = { targetKind: "room", targetId: KITSHN_ROOM_ID, needsPasskey: false, asks: null, endsAt: null };
const wiresOfViews = (sql: SqlStorage) =>
  sql
    .exec("SELECT id, who, level, ops FROM wires WHERE who IN (SELECT id FROM members WHERE verifier='view')")
    .toArray();
const screens = (sql: SqlStorage) =>
  [...loadGraph(sql).cards.values()].filter((each) => screenTiles(each) !== null);
const first = (f: Fixture) => screens(f.sql)[0]!.id;
/** The next start with other code: every addition runs again. */
const nextVersion = (sql: SqlStorage, storage: DurableObjectStorage) => {
  sql.exec("DELETE FROM meta WHERE key='v3_additions'");
  migrateV3(storage);
};
const FIRST_WIRES = MADE_VIEWS.map(({ id }) => ({ id, who: id, level: "control", ops: null })).toSorted(
  (a, b) => (a.id < b.id ? -1 : 1),
);
const byId = (rows: Record<string, unknown>[]) => rows.toSorted((a, b) => (a["id"]! < b["id"]! ? -1 : 1));

describe("the first start", () => {
  it.each(["new", "from before"])("makes one Screen and the views on a kitshn that is %s", (kind) =>
    withEmpty((sql, storage) => {
      const tiles = { version: 1, rooms: { team: { x: 40, y: 80, cols: 4 } }, slots: {}, windows: {} };
      if (kind === "from before") {
        // Off, so that the tables go in any order.
        sql.exec("PRAGMA foreign_keys = OFF");
        for (const { name } of sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_*' AND name NOT GLOB 'sqlite_*'",
          )
          .toArray())
          sql.exec(`DROP TABLE "${name}"`);
        sql.exec(older!);
        // The Rooms that every kitshn has since its first start.
        sql.exec(
          "INSERT INTO rooms (id, name) VALUES (?, 'Private'), (?, 'kitshn')",
          PRIVATE_ROOM_ID,
          KITSHN_ROOM_ID,
        );
        putMeta(sql, "v3_schema_version", "19");
        sql.exec("INSERT INTO ui_layout (scope, body) VALUES ('map', ?)", JSON.stringify(tiles));
        turnOn(storage);
      }
      migrateV3(storage);
      const [screen, ...others] = screens(sql);
      expect(others).toEqual([]);
      expect(screen).toMatchObject({ name: "Screen", roomId: PRIVATE_ROOM_ID });
      // Its tiles are the ones from before, which nobody moves and an older kitshn still reads.
      expect(screenTiles(screen!)).toBe(FIRST_TILES);
      if (kind === "from before")
        expect(JSON.parse(sql.exec<{ body: string }>("SELECT body FROM ui_layout").one().body)).toEqual(
          tiles,
        );
      expect(byId(wiresOfViews(sql))).toEqual(FIRST_WIRES);
      const views = [...loadGraph(sql).members.values()].filter(
        (each) => "verifier" in each && each.verifier === "view",
      );
      expect(views.map(({ name }) => name).toSorted()).toEqual(["View: List", "View: Map"]);

      const all = () => [byId(wiresOfViews(sql)), screens(sql), views.length];
      const before = all();
      nextVersion(sql, storage);
      migrateV3(storage);
      expect(all()).toEqual(before);
    }),
  );

  it("gives each kitshn another ID for its Screen", async () => {
    const id = () =>
      withEmpty((sql, storage) => {
        migrateV3(storage);
        return screens(sql)[0]!.id;
      });
    expect(await id()).not.toBe(await id());
  });

  it("does not bring a Wire back that somebody took away or changed", () =>
    withEmpty((sql, storage) => {
      migrateV3(storage);
      sql.exec("DELETE FROM wires WHERE who='view:map'");
      sql.exec("UPDATE wires SET level='view' WHERE who='view:list'");
      nextVersion(sql, storage);
      expect(wiresOfViews(sql)).toEqual([{ id: "view:list", who: "view:list", level: "view", ops: null }]);
    }));

  it("starts where another Member stands for one of its views", () =>
    withEmpty((sql, storage) => {
      migrateV3(storage);
      sql.exec("DELETE FROM wires WHERE who='view:map'");
      sql.exec("DELETE FROM members WHERE id='view:map'");
      const other = { id: "other", kind: "leaf", verifier: "view", externalId: "kitshn:map" } as const;
      putMember(sql, { ...other, body: { name: "Mine" } });
      nextVersion(sql, storage);
      const views = sql.exec("SELECT id FROM members WHERE verifier='view' ORDER BY id").toArray();
      expect(views).toEqual([{ id: "other" }, { id: "view:list" }]);
    }));

  it("makes again what an older kitshn deleted", () =>
    withEmpty((sql, storage) => {
      migrateV3(storage);
      sql.exec("DELETE FROM wires WHERE who='view:map'");
      sql.exec("DELETE FROM members WHERE id='view:map'");
      sql.exec("DELETE FROM cards WHERE id=?", screens(sql)[0]!.id);
      nextVersion(sql, storage);
      expect(byId(wiresOfViews(sql))).toEqual(FIRST_WIRES);
      expect(screens(sql)).toHaveLength(1);
    }));

  it("leaves a kitshn with another Screen as it is", () =>
    withEmpty((sql, storage) => {
      migrateV3(storage);
      sql.exec("UPDATE card_capabilities SET config=? WHERE capability='screen'", '{"tiles":"hall"}');
      const before = screens(sql);
      nextVersion(sql, storage);
      expect(screens(sql)).toEqual(before);
    }));
});

describe("whoever placed the tiles before", () => {
  const people = ["whole", "named", "group", "card", "none", "low", "elsewhere"];
  /** A kitshn from before the Screen, in which these Wires were made. */
  const before = (sql: SqlStorage, storage: DurableObjectStorage) => {
    migrateV3(storage);
    sql.exec("DELETE FROM cards WHERE id=?", screens(sql)[0]!.id);
    for (const id of people)
      putMember(sql, {
        kind: "leaf",
        id,
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      });
    const share = (who: string, more: object) =>
      putWire(sql, { ...top, id: who, who, level: "control", ops: null, ...more } as never);
    share("whole", {});
    share("named", { ops: ["layout.set", "card.move"] });
    share("group", { ops: ["layout.*"] });
    share("card", { ops: ["card.*"] });
    share("low", { level: "use", ops: ["layout.set"] });
    sql.exec("INSERT INTO rooms (id, name) VALUES ('team', 'Team')");
    share("elsewhere", { targetId: "team", ops: ["layout.set"] });
  };
  const placing = (sql: SqlStorage) => {
    const [screen] = screens(sql);
    return people.filter((id) => arranges(sql, id as MemberId, screen!.id, Date.now()));
  };

  it("still places them, and nobody else does", () =>
    withEmpty((sql, storage) => {
      before(sql, storage);
      nextVersion(sql, storage);
      expect(placing(sql)).toEqual(["whole", "named", "group"]);
      const ops = (id: string) =>
        JSON.parse(sql.exec<{ ops: string }>("SELECT ops FROM wires WHERE id=?", id).one().ops) as string[];
      // The old name stays, for a kitshn that goes back.
      expect(ops("named")).toEqual(["layout.set", "card.move", "screen.arrange"]);
      expect(ops("group")).toEqual(["layout.*", "screen.arrange"]);
      expect(ops("card")).toEqual(["card.*"]);
      expect(ops("elsewhere")).toEqual(["layout.set"]);
      // An owner who takes the new name away means it.
      sql.exec("UPDATE wires SET ops=? WHERE id='named'", '["layout.set"]');
      nextVersion(sql, storage);
      expect(ops("named")).toEqual(["layout.set"]);
    }));

  scenario("still places them with combined approvals, whose rules stay as they are otherwise", async (f) => {
    f.shareAll([
      { id: "k", targetId: KITSHN_ROOM_ID, who: "kim", ops: ["layout.set"], requirements: [] },
      { id: "b", targetId: KITSHN_ROOM_ID, who: "bot", ops: ["layout.set"], requirements: TWO },
      { id: "j", targetId: "garden", who: "jo", ops: ["layout.set"], requirements: TWO },
    ]);
    f.sql.exec("DELETE FROM cards WHERE id=?", first(f));
    const rules = () =>
      f.sql
        .exec<{ id: string; ops: string; conditions: string }>(
          "SELECT w.id, r.scoped_ops AS ops, r.conditions FROM wires w JOIN wire_requirements r ON r.wire_id=w.requirements_id ORDER BY w.id",
        )
        .toArray();
    const old = rules();
    expect(old.map(({ id }) => id)).toEqual(["b", "j", "share"]);
    nextVersion(f.sql, f.storage);
    expect(rules()).toEqual(
      old.map((rule) => (rule.id === "b" ? { ...rule, ops: '["layout.set","screen.arrange"]' } : rule)),
    );
    const screen = first(f);
    const can = (who: string) => arranges(f.sql, who as MemberId, screen, Date.now());
    // Whoever needs a yes for it could not place them before either.
    expect(["owner", "kim", "jo", "bot"].filter(can)).toEqual(["owner", "kim"]);
    // An owner still edits a share that holds the old name.
    const wire = {
      ...top,
      wireId: "k",
      who: "kim",
      level: "control",
      ops: ["layout.set", "screen.arrange", "card.move"],
    };
    expect(await f.op("owner", "wire.set", wire)).toMatchObject({ ok: true });
    // A rule still changes only with a new row.
    expect(() => f.sql.exec("UPDATE wire_requirements SET scoped_ops='[]'")).toThrow();
  });
});

const stateOf = ({ sql }: Fixture, who: string) =>
  readState(
    sql,
    loadGraph(sql),
    who as MemberId,
    Date.now(),
    undefined,
    policyMap(identitySnapshot(sql), who as MemberId, Date.now()),
  );

const ALONE = { tiles: FIRST_TILES, views: null, first: null, start: true };
describe("a Screen", () => {
  scenario("is in the map of everybody, who learn nothing but whether they place its tiles", async (f) => {
    const id = first(f);
    expect(stateOf(f, "owner").screens).toEqual([{ id, name: "Screen", ...ALONE, arranges: true }]);
    f.shareAll([{ id: "k", targetId: "garden", who: "kim", level: "view", requirements: [] }]);
    const kim = stateOf(f, "kim");
    expect(kim.screens).toEqual([{ id, name: null, ...ALONE, arranges: false }]);
    expect(kim.cards.map((each) => each.id)).not.toContain(id);
    // Whoever gets the right on the Screen places its tiles, without a right on anything else.
    f.shareAll([
      {
        id: "tiles",
        targetKind: "card",
        targetId: id,
        who: "kim",
        level: "control",
        ops: ["screen.arrange"],
        requirements: [],
      },
    ]);
    expect(stateOf(f, "kim").screens).toEqual([{ id, name: "Screen", ...ALONE, arranges: true }]);
    expect(await f.op("kim", "card.delete", { cardId: id })).toMatchObject({ ok: false });
  });

  scenario(
    "is a card that anybody makes who may make cards, with tiles and settings of its own",
    async (f) => {
      const id = first(f);
      const make = (who: string, screen: object) =>
        f.op(who, "card.create", {
          name: "Kitchen",
          roomId: "garden",
          placeId: null,
          capabilities: { screen },
        });
      f.shareAll([{ id: "jo", targetId: "garden", who: "jo", level: "control", requirements: [] }]);
      const settings = { views: ["list"], first: "list" };
      const made = await make("jo", settings);
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
      const kitchen = made.data.cardId as string;
      expect(stateOf(f, "jo").screens).toEqual([
        { id, name: null, tiles: FIRST_TILES, views: null, first: null, start: true, arranges: false },
        { id: kitchen, name: "Kitchen", tiles: kitchen, ...settings, start: false, arranges: true },
      ]);
      // Nobody hears of it who does not see its card, and nobody takes the tiles of another one.
      expect(stateOf(f, "kim").screens!.map((each) => each.id)).toEqual([id]);
      expect(await make("jo", { tiles: FIRST_TILES })).toMatchObject({
        error: { code: "invalid", message: expect.stringContaining("where a Screen keeps its tiles") },
      });
      expect(await make("jo", { views: ["map"], first: "list" })).toMatchObject({
        error: { code: "invalid" },
      });
      expect(await make("jo", { views: [] })).toMatchObject({ error: { code: "invalid" } });

      const rooms = (x: number) => ({ rooms: { garden: { x, y: 0, cols: 4 } } });
      const place = (screen: string, x: number) =>
        f.onPage("owner", null, "/api/layout", { screen, tiles: rooms(x) }, { method: "PUT" });
      await place(id, 1);
      await place(kitchen, 2);
      const { uiLayout } = stateOf(f, "owner");
      expect([uiLayout[FIRST_TILES], uiLayout[kitchen]]).toMatchObject([rooms(1), rooms(2)]);

      // Another one becomes the start, and its settings never lose where its tiles are.
      const set = (cardId: string, config: object) =>
        f.op("owner", "card.set_capability", { cardId, capability: "screen", config });
      const refused = {
        error: { code: "invalid", message: expect.stringContaining("Let them show another one first") },
      };
      expect(await set(id, { views: ["map"] })).toMatchObject(refused);
      expect(await f.op("owner", "card.delete", { cardId: id })).toMatchObject(refused);
      expect(await set(kitchen, { ...settings, start: true })).toMatchObject({ ok: true });
      expect(await set(id, { views: ["map"] })).toMatchObject({ ok: true });
      expect(stateOf(f, "owner").screens).toMatchObject([
        { id: kitchen, start: true },
        { id, tiles: FIRST_TILES, views: ["map"], start: false },
      ]);
      expect(stateOf(f, "kim").screens).toMatchObject([{ id: kitchen, name: null }]);
    },
  );

  scenario("names no view of a card to somebody who does not see that card", async (f) => {
    const screen = { tiles: "hall", views: ["map", "box"], first: "box" };
    putCard(f.sql, card("hall", { roomId: "garden", capabilities: { screen } } as never));
    f.changed();
    const hall = (who: string) => stateOf(f, who).screens!.find(({ id }) => id === "hall");
    expect(hall("owner")).toMatchObject({ views: ["map", "box"], first: "box" });
    expect(hall("jo")).toMatchObject({ views: ["map"], first: null });
  });

  scenario("a deleted one comes back with its places, until History forgets it", async (f) => {
    const make = async () => {
      const made = await f.op("owner", "card.create", {
        name: "S",
        roomId: "garden",
        placeId: null,
        capabilities: { screen: {} },
      });
      return made.data.cardId as string;
    };
    const save = (screen: string, x: number) =>
      f.onPage(
        "owner",
        null,
        "/api/layout",
        { screen, tiles: { rooms: { garden: { x, y: 0, cols: 4 } } } },
        { method: "PUT" },
      );
    const home = first(f);
    const [one, two] = [await make(), await make()];
    expect(await save(home, 5)).toMatchObject({ ok: true });
    await save(one, 17);
    const before = getLayout(f.sql, one);
    expect(before).toMatchObject({ rooms: { garden: { x: 17 } } });
    const gone = await f.op("owner", "card.delete", { cardId: one });
    // The first save of another Screen takes nothing away.
    await save(two, 32);
    expect(await f.op("owner", "change.undo", { changeId: gone.data.changeId })).toMatchObject({ ok: true });
    expect(getLayout(f.sql, one)).toEqual(before);
    await f.op("owner", "card.delete", { cardId: one });
    const clean = (at: number) => {
      f.sql.exec("DELETE FROM meta WHERE key='history_retention_due'");
      pruneHistory(f.sql, at);
    };
    clean(Date.now() + DAY);
    expect(getLayout(f.sql, one)).toEqual(before);
    clean(Date.now() + 91 * DAY);
    expect(getLayout(f.sql, one)).toBeNull();
    for (const kept of [FIRST_TILES, two]) expect(getLayout(f.sql, kept), kept).not.toBeNull();
  });

  scenario("stays while it is the only one, and another one goes and comes back", async (f) => {
    const id = first(f);
    expect(await f.op("owner", "card.delete", { cardId: id })).toMatchObject({
      error: { message: expect.stringContaining("This is the only Screen") },
    });
    // Nor does it stop being one, and nobody writes where its tiles are.
    for (const [op, input] of [
      ["card.remove_capability", {}],
      ["card.set_capability", { config: { tiles: "other" } }],
    ] as const)
      expect(await f.op("owner", op, { cardId: id, capability: "screen", ...input }), op).toMatchObject({
        ok: false,
      });
    expect(screenTiles(screens(f.sql)[0]!)).toBe(FIRST_TILES);
    putCard(
      f.sql,
      card("display", {
        roomId: "garden",
        placeId: null,
        capabilities: { screen: { tiles: "display" } },
      } as never),
    );
    const start = { cardId: "display", capability: "screen", config: { start: true } };
    expect(await f.op("owner", "card.set_capability", start)).toMatchObject({ ok: true });
    const gone = await f.op("owner", "card.delete", { cardId: id });
    expect(gone).toMatchObject({ ok: true });
    expect(screens(f.sql).map((each) => each.id)).toEqual(["display"]);
    expect(await f.op("owner", "change.undo", { changeId: gone.data.changeId })).toMatchObject({ ok: true });
    expect(screens(f.sql)).toHaveLength(2);
  });

  scenario("a new one comes when an Undo takes the last one away", async (f) => {
    const old = first(f);
    // An older kitshn made the other one the start without a word in that change about this one.
    f.sql.exec("UPDATE card_capabilities SET config=? WHERE card_id=?", '{"tiles":"map"}', old);
    f.changed();
    const fresh = await f.op("owner", "card.create", {
      name: "Kitchen",
      roomId: "garden",
      placeId: null,
      capabilities: { screen: { start: true } },
    });
    expect(await f.op("owner", "card.delete", { cardId: old })).toMatchObject({ ok: true });
    const undo = await f.op("owner", "change.undo", { changeId: fresh.data.changeId });
    expect(undo).toMatchObject({ ok: true });
    const [made, ...more] = screens(f.sql);
    expect(more).toEqual([]);
    expect(made).toMatchObject({ name: "Screen", capabilities: { screen: { config: { start: true } } } });
    // Everybody can place tiles on it, and it holds the places from the first start.
    expect(screenTiles(made!)).toBe(FIRST_TILES);
    const tiles = { rooms: { garden: { x: 3, y: 0, cols: 4 } } };
    const put = { screen: made!.id, tiles };
    expect(await f.onPage("owner", null, "/api/layout", put, { method: "PUT" })).toMatchObject({ ok: true });
    // History names it, and an Undo of the Undo brings the other one back.
    const change = await f.onPage("owner", null, `/api/changes/${undo.data.changeId}`, undefined, {
      method: "GET",
    });
    expect(JSON.stringify(change)).toContain(made!.id);
  });
});

describe("the Screen that devices start with", () => {
  const starting = ({ sql }: Fixture) =>
    screens(sql).flatMap(({ id, capabilities }) =>
      capabilities.screen!.config["start"] === true ? [id] : [],
    );
  const make = async (f: Fixture, name: string, screen: object = {}, who = "owner") => {
    const made = await f.op(who, "card.create", {
      name,
      roomId: "garden",
      placeId: null,
      capabilities: { screen },
    });
    return { ...made, id: made.data?.cardId as string, changeId: made.data?.changeId as string };
  };
  const set = (f: Fixture, cardId: string, config: object, more: object = {}, who = "owner") =>
    f.op(who, "card.set_capability", { cardId, capability: "screen", config, ...more });

  scenario("is exactly one, whoever names it, and the other one keeps its settings", async (f) => {
    const old = first(f);
    const [wall, hall] = [await make(f, "Wall"), await make(f, "Hall", { views: ["map", "list"] })];
    expect(starting(f)).toEqual([old]);
    // Somebody chose a view on the old one since the page of the other person read it.
    expect(await set(f, old, { views: ["list"], first: "list", start: true })).toMatchObject({ ok: true });
    const chosen = await set(f, wall.id, { start: true });
    expect(starting(f)).toEqual([wall.id]);
    expect(stateOf(f, "owner").screens).toContainEqual(
      expect.objectContaining({ id: old, tiles: FIRST_TILES, views: ["list"], first: "list", start: false }),
    );
    // Undo gives it back, and so does an Undo of the Undo.
    const undo = await f.op("owner", "change.undo", { changeId: chosen.data.changeId });
    expect(undo).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([old]);
    expect(await f.op("owner", "change.undo", { changeId: undo.data.changeId })).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([wall.id]);
    // Also a new one can be it at once.
    const fresh = await make(f, "Kitchen", { start: true });
    expect(starting(f)).toEqual([fresh.id]);
    expect(await f.op("owner", "change.undo", { changeId: fresh.changeId })).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([wall.id]);
    expect(screens(f.sql).map(({ id }) => id)).toContain(hall.id);
  });

  scenario("becomes one again with the next change where two or none say so", async (f) => {
    const old = first(f);
    const [wall, hall] = [await make(f, "Wall"), await make(f, "Hall")];
    const say = (...ids: string[]) => {
      for (const { id } of screens(f.sql))
        f.sql.exec(
          "UPDATE card_capabilities SET config=json_patch(config, ?) WHERE card_id=? AND capability='screen'",
          JSON.stringify({ start: ids.includes(id) ? true : null }),
          id,
        );
      f.changed();
    };
    // What a device shows before that change, it shows after it.
    for (const ids of [[old, wall.id], []]) {
      say(...ids);
      const shown = startScreenId(screens(f.sql));
      expect(await set(f, hall.id, { views: ids.length > 0 ? ["map"] : ["list"] })).toMatchObject({
        ok: true,
      });
      expect(starting(f)).toEqual([shown]);
    }
    say(old, wall.id);
    expect(await set(f, hall.id, { start: true })).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([hall.id]);
  });

  scenario("goes with the change that names another one, so nothing is left without", async (f) => {
    const old = first(f);
    const wall = await make(f, "Wall", { start: true });
    expect(await f.op("owner", "card.delete", { cardId: old })).toMatchObject({ ok: true });
    // The one from before is gone, so there is nobody to give it back to.
    expect(await f.op("owner", "change.undo", { changeId: wall.changeId })).toMatchObject({ ok: false });
    expect(starting(f)).toEqual([wall.id]);
    // One change that takes the start away and names another one, as an Undo or a clean-up can write it.
    const hall = await make(f, "Hall");
    f.storage.transactionSync(() => {
      const writer = new Writer(f.sql);
      writer.card(wall.id, null);
      const { config } = getCard(f.sql, hall.id)!.capabilities.screen!;
      writer.capability(hall.id, "screen", { config: { ...config, start: true }, grantedBy: null });
      commit(f.sql, writer, "owner" as MemberId, `card.delete Wall ${wall.id}`, Date.now(), null);
    });
    expect(starting(f)).toEqual([hall.id]);
  });

  scenario("needs control of the one from before, and names it to nobody who does not see it", async (f) => {
    const old = first(f);
    f.shareAll([{ id: "jo", targetId: "garden", who: "jo", level: "control", requirements: [] }]);
    const wall = await make(f, "Wall", {}, "jo");
    expect(wall).toMatchObject({ ok: true });
    for (const no of [
      await set(f, wall.id, { start: true }, {}, "jo"),
      await make(f, "Other", { start: true }, "jo"),
    ]) {
      expect(no.ok).toBe(false);
      const says = JSON.stringify(no);
      expect(says).toContain("control on a Screen that you do not see");
      for (const hidden of [old, '"Screen"', PRIVATE_ROOM_ID, "Private"]) expect(says).not.toContain(hidden);
    }
    expect(starting(f)).toEqual([old]);
    // Whoever types an ID hears that one back, as for every card.
    expect(await set(f, old, { start: true }, {}, "jo")).toMatchObject({
      error: { message: `Refused: needs control on card:${old}.` },
    });
    f.shareAll([
      { id: "jo", targetId: "garden", who: "jo", level: "control", requirements: [] },
      { id: "o", targetKind: "card", targetId: old, who: "jo", level: "control", requirements: [] },
    ]);
    expect(await set(f, wall.id, { start: true }, {}, "jo")).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([wall.id]);
  });

  scenario("stays where it is when an Undo brings back another one that said so too", async (f) => {
    const old = first(f);
    const wall = await make(f, "Wall");
    f.sql.exec(
      "UPDATE card_capabilities SET config=json_set(config, '$.start', json('true')) WHERE card_id=?",
      wall.id,
    );
    f.changed();
    f.shareAll([{ id: "jo", targetId: "garden", who: "jo", level: "control", requirements: [] }]);
    const gone = await f.op("jo", "card.delete", { cardId: wall.id });
    expect(starting(f)).toEqual([old]);
    const undo = { changeId: gone.data.changeId };
    expect(await f.op("jo", "change.undo", undo)).toMatchObject({
      error: { message: expect.stringContaining("control on a Screen that you do not see") },
    });
    expect(starting(f)).toEqual([old]);
    expect(await f.op("owner", "change.undo", undo)).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([wall.id]);
  });

  scenario("says to whoever approves the change which one loses it", async (f) => {
    const old = first(f);
    const wall = await make(f, "Wall");
    const requirements = [{ kind: "approval", memberId: "owner", self: true }];
    f.shareAll([
      { id: "share", targetId: "garden", level: "control", requirements },
      { id: "o", targetKind: "card", targetId: old, level: "control", requirements },
    ]);
    const { askId } = await set(f, wall.id, { start: true }, {}, "bot");
    expect((await f.view("owner", askId!))!.effects).toContain(
      "Needs the right to change the settings of Screen. Devices that chose no Screen show it no longer.",
    );
    await f.approve("owner", askId);
    expect(await set(f, wall.id, { start: true }, {}, "bot")).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([wall.id]);
  });

  scenario("is chosen by an owner whose share needs a passkey, who proves it once", async (f) => {
    const old = first(f);
    const wall = await make(f, "Wall");
    const passkey = [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: null }];
    f.shareAll([
      { id: "admin", targetId: KITSHN_ROOM_ID, who: "owner", level: "control", requirements: passkey },
    ]);
    const input = { cardId: wall.id, capability: "screen", config: { start: true } };
    expect(await set(f, wall.id, { start: true })).toMatchObject({ error: { code: "passkey" } });
    expect(starting(f)).toEqual([old]);
    const chosen = await f.onPage("owner", null, "/op/card.set_capability", input, { passkey: true });
    expect(chosen).toMatchObject({ ok: true });
    expect(starting(f)).toEqual([wall.id]);
    const undo = { changeId: chosen.data.changeId };
    expect(await f.onPage("owner", null, "/op/change.undo", undo, { passkey: true })).toMatchObject({
      ok: true,
    });
    expect(starting(f)).toEqual([old]);
  });

  scenario("refuses an old page that would write over what somebody set since", async (f) => {
    const old = first(f);
    const version = getCard(f.sql, old)!.capabilities.screen!.version;
    expect(await set(f, old, { views: ["list"], start: true }, { version })).toMatchObject({ ok: true });
    expect(await set(f, old, { views: ["map"], start: true }, { version })).toMatchObject({
      error: { message: expect.stringContaining("changed these settings in the meantime") },
    });
    expect(stateOf(f, "owner").screens).toMatchObject([{ views: ["list"] }]);
  });
});

describe("the views that kitshn brings", () => {
  scenario("stay, and their Wires change and go like any other", async (f) => {
    expect(await f.op("owner", "member.delete", { memberId: "view:map" })).toMatchObject({
      error: { message: expect.stringContaining("is a view that kitshn brings, so it stays") },
    });
    const wire = { ...top, wireId: "view:map", who: "view:map", level: "view", ops: null };
    expect(await f.op("owner", "wire.set", wire)).toMatchObject({ ok: true });
    expect(stateOf(f, "owner").wires.find(({ id }) => id === "view:map")).toMatchObject({ level: "view" });
    expect(await f.op("owner", "wire.delete", { wireId: "view:map" })).toMatchObject({ ok: true });
    expect(stateOf(f, "owner").views).toMatchObject({
      "view:map": { reads: { rooms: [], cards: [] }, may: [] },
      "view:list": { reads: "all" },
    });
  });

  scenario("are nobody whom a page or a request names, and they reach nothing by themselves", async (f) => {
    const graph = loadGraph(f.sql);
    const at = [graph, roomTarget("garden" as never), Date.now()] as const;
    const named = (grants: readonly { leafId: MemberId }[]) => grants.map(({ leafId }) => leafId as string);
    expect(named(grantsOn(...at))).toEqual(expect.arrayContaining(["owner", "view:map", "view:list"]));
    expect(named(effectiveAudience(...at).grants).filter((id) => id.startsWith("view:"))).toEqual([]);
    // The person's own rule finds no grant of a view.
    const own = callerLeaves(graph, "kim" as MemberId);
    expect(grantsOn(graph, cardTarget("site" as never), Date.now()).filter((g) => own.has(g.leafId))).toEqual(
      [],
    );
    expect(await f.op("kim", "card.move", { cardId: "site", toRoomId: "shed" })).toMatchObject({ ok: false });
    const { askId } = await f.op("bot", "card.set_data", { cardId: "site", name: "New" });
    expect(JSON.stringify(await f.view("jo", askId!))).not.toContain("View: ");
  });

  scenario("name no card to somebody who sees their Wire and not that card", async (f) => {
    const name = "View: Accounts";
    putMember(f.sql, { kind: "leaf", id: "v1", verifier: "view", externalId: "card:secret", body: { name } });
    putCard(f.sql, card("secret", { roomId: "shed" }));
    f.shareAll([
      { id: "v", targetId: "garden", level: "view", who: "v1", requirements: [] },
      { id: "k", targetId: "garden", level: "control", who: "kim", requirements: [] },
    ]);
    const read = async (who: string) =>
      JSON.stringify([stateOf(f, who), (await f.own(who, "state.read", { _passive: true })).data]);
    expect(await read("kim")).toContain(HIDDEN_VIEW);
    expect(await read("kim")).not.toMatch(/card:secret|View: Accounts/);
    expect(await read("owner")).toContain("card:secret");
    // Once they see the card, they read its view too.
    f.shareAll([
      { id: "s", targetKind: "card", targetId: "secret", level: "view", who: "kim", requirements: [] },
    ]);
    expect(await read("kim")).toContain(name);
  });
});

describe("Undo of a move", () => {
  const tile = (col: number, row: number) => ({ col, row, w: 1, h: 1 });
  const placer = (f: Fixture, screen: string) => (slots: object) =>
    f.onPage("owner", null, "/api/layout", { screen, tiles: { slots } }, { method: "PUT" });
  const slotsOf = (f: Fixture, scope = FIRST_TILES as string) =>
    (getLayout(f.sql, scope) as { slots: Record<string, object> }).slots;
  const done = async (answer: ReturnType<Fixture["op"]>) => {
    const { ok, data, error } = await answer;
    expect(error).toBeUndefined();
    expect(ok).toBe(true);
    return data.changeId as string;
  };

  scenario("brings a card back to its place on every Screen, and Undo of that again", async (f) => {
    const place = placer(f, first(f));
    const made = await f.op("owner", "card.create", {
      name: "Wall",
      roomId: "garden",
      placeId: null,
      capabilities: { screen: {} },
    });
    const wall = made.data.cardId as string;
    await place({ "card:api": tile(3, 2), "card:site": tile(0, 0) });
    await placer(f, wall)({ "card:api": tile(1, 5) });
    const move = await done(f.op("owner", "card.move", { cardId: "api", toRoomId: "shed" }));
    await place({ "card:api": tile(0, 1) });
    const undo = await done(f.op("owner", "change.undo", { changeId: move }));
    expect(slotsOf(f)).toEqual({ "card:api": tile(3, 2), "card:site": tile(0, 0) });
    expect(slotsOf(f, wall)).toEqual({ "card:api": tile(1, 5) });
    await done(f.op("owner", "change.undo", { changeId: undo }));
    expect(slotsOf(f)["card:api"]).toEqual(tile(0, 1));
  });

  scenario("leaves a card where it is that somebody put there meanwhile", async (f) => {
    const place = placer(f, first(f));
    await place({ "card:api": tile(3, 2) });
    const move = await done(f.op("owner", "card.move", { cardId: "api", toRoomId: "shed" }));
    await place({ "card:api": tile(0, 0), "card:site": tile(3, 2) });
    await done(f.op("owner", "change.undo", { changeId: move }));
    expect(slotsOf(f)).toEqual({ "card:site": tile(3, 2), "card:api": tile(3, 3) });
  });

  scenario("takes a place away from a card that had none", async (f) => {
    const place = placer(f, first(f));
    await place({ "card:site": tile(0, 0) });
    const move = await done(f.op("owner", "card.move", { cardId: "api", toRoomId: "shed" }));
    await place({ "card:api": tile(2, 2) });
    await done(f.op("owner", "change.undo", { changeId: move }));
    expect(slotsOf(f)).toEqual({ "card:site": tile(0, 0) });
  });

  scenario("takes it away also on a Screen that had no places yet", async (f) => {
    const move = await done(f.op("owner", "card.move", { cardId: "api", toRoomId: "shed" }));
    await placer(f, first(f))({ "card:api": tile(2, 2) });
    await done(f.op("owner", "change.undo", { changeId: move }));
    expect(slotsOf(f)).toEqual({});
  });

  scenario("keeps the tiles of a deleted Screen no longer because something moved since", async (f) => {
    putLayout(f.sql, "wall-gone", { version: 1 });
    await done(f.op("owner", "card.move", { cardId: "api", toRoomId: "shed" }));
    expect(f.sql.exec("SELECT 1 FROM changes WHERE instr(patch, 'wall-gone') > 0").toArray()).toHaveLength(1);
    f.sql.exec(
      "INSERT INTO changes (at, member, summary, patch) VALUES (1, 'owner', 'card.move x to y', '[]')",
    );
    putMeta(f.sql, "history_retention_due", "0");
    pruneHistory(f.sql, Date.now());
    expect(getLayout(f.sql, "wall-gone")).toBeNull();
  });

  scenario("needs no right on the Screen, and still gives none", async (f) => {
    const place = placer(f, first(f));
    f.shareAll([{ id: "jo-shed", targetId: "shed", who: "jo", level: "control", requirements: [] }]);
    await place({ "card:site": tile(3, 2) });
    const move = await done(f.op("jo", "card.move", { cardId: "site", toRoomId: "shed" }));
    await place({ "card:site": tile(0, 0) });
    await done(f.op("jo", "change.undo", { changeId: move }));
    expect(slotsOf(f)["card:site"]).toEqual(tile(3, 2));
    expect(arranges(f.sql, "jo" as MemberId, first(f), Date.now())).toBe(false);
  });

  scenario("brings several cards of one change back together, also into a Folder", async (f) => {
    const place = placer(f, first(f));
    const before = { "card:api": tile(3, 2), "card:site": tile(4, 2), "card:app": tile(0, 0) };
    await place(before);
    const cards = ["api", "site"].map((cardId) => ({ cardId, fromRoomId: "garden" }));
    const made = await f.op("owner", "organize.createRoomAndMove", {
      name: "Both",
      parentRoomId: "garden",
      cards,
      wires: [],
      promoteWireIds: [],
      requestId: crypto.randomUUID(),
    });
    expect(made.error).toBeUndefined();
    await place({ "card:api": tile(0, 0), "card:site": tile(0, 1) });
    await done(f.op("owner", "change.undo", { changeId: made.data.changeId }));
    expect(slotsOf(f)).toEqual(before);
  });

  scenario("brings a Folder back to its place", async (f) => {
    const place = placer(f, first(f));
    putRoom(f.sql, { id: "box-room", name: "Tools", parentRoomId: "garden" });
    await place({ "room:box-room": tile(2, 1), "card:api": tile(0, 0) });
    const move = await done(f.op("owner", "room.move", { roomId: "box-room", toParentRoomId: "shed" }));
    await place({ "room:box-room": tile(0, 0) });
    await done(f.op("owner", "change.undo", { changeId: move }));
    expect(slotsOf(f)).toEqual({ "room:box-room": tile(2, 1), "card:api": tile(0, 0) });
  });

  scenario("leaves a Room as it was where two cards had one place before the move", async (f) => {
    const place = placer(f, first(f));
    const before = { "card:api": tile(1, 1), "card:site": tile(1, 1) };
    await place(before);
    const move = await done(f.op("owner", "card.move", { cardId: "site", toRoomId: "shed" }));
    await place({ "card:site": tile(0, 0) });
    await done(f.op("owner", "change.undo", { changeId: move }));
    expect(slotsOf(f)).toEqual(before);
  });

  scenario(
    "keeps the names of Screens and the places on them out of every answer about the change",
    async (f) => {
      const place = placer(f, first(f));
      await place({ "card:api": tile(3, 2) });
      const wall = await f.op("owner", "card.create", {
        name: "Wall",
        roomId: "shed",
        placeId: null,
        capabilities: { screen: {} },
      });
      const id = wall.data.cardId as string;
      await placer(f, id)({ "card:api": tile(1, 5) });
      const move = await f.op("jo", "card.move", { cardId: "api", toRoomId: "garden" });
      expect(move.ok).toBe(true);
      const sent = await f.op("owner", "card.move", { cardId: "api", toRoomId: "shed" });
      const undo = await f.op("owner", "change.undo", { changeId: sent.data.changeId });
      const told = [sent, undo];
      for (const who of ["owner", "jo"])
        for (const path of ["/api/history", ...told.map(({ data }) => `/api/changes/${data.changeId}`)]) {
          const answer = await f.onPage(who, null, path, undefined, { method: "GET" });
          const text = JSON.stringify(answer);
          expect(text, path).not.toContain("places");
          if (who === "jo") expect(text, path).not.toContain(id);
        }
      for (const answer of told) expect(JSON.stringify(answer)).not.toContain(id);
    },
  );

  scenario("moves more than it can keep places for, and brings all of it back to the Room", async (f) => {
    const place = placer(f, first(f));
    await place({ "card:api": tile(3, 2), "card:site": tile(4, 2) });
    // So many Screens that only one card fits.
    for (let i = 1; i < PLACES_KEPT / 2 + 1; i++) putLayout(f.sql, `wall-${i}`, { version: 1 });
    const cards = ["api", "site"].map((cardId) => ({ cardId, fromRoomId: "garden" }));
    const made = await f.op("owner", "organize.createRoomAndMove", {
      name: "Both",
      parentRoomId: "garden",
      cards,
      wires: [],
      promoteWireIds: [],
      requestId: crypto.randomUUID(),
    });
    expect(made.error).toBeUndefined();
    await place({ "card:api": tile(0, 0), "card:site": tile(0, 1) });
    await done(f.op("owner", "change.undo", { changeId: made.data.changeId }));
    expect(slotsOf(f)).toEqual({ "card:api": tile(3, 2), "card:site": tile(0, 1) });
    for (const id of ["api", "site"]) expect(getCard(f.sql, id)!.roomId).toBe("garden");
  });
});
