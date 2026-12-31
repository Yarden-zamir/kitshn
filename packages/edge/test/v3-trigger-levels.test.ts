// SQLite counts each trigger that a statement could fire, whatever its WHEN says, and allows ten levels in a Durable Object.
// It counts in the order in which the triggers were made, so the same schema can work in a new kitshn and fail in an older
// one. On 30 December 2026 an update failed like that where combined approvals were on.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity } from "./change-identity.ts";
import { ADDITIONS, migrateV3 } from "../src/v3/db/schema.ts";
import {
  addMemberEdge,
  deleteMember,
  getMeta,
  putCard,
  putMember,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { V3Db } from "./v3-db-worker.ts";

const LEVELS = 10;
/** How many levels stay free for the next trigger. The deepest chain is the one of a Member that goes. */
const SPARE = 2;
const namespace = (env as unknown as { V3_DB: DurableObjectNamespace<V3Db> }).V3_DB;
const names = (sql: SqlStorage, where: string) =>
  sql
    .exec<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type='trigger' AND ${where} ORDER BY rowid`,
    )
    .toArray();

/** The triggers of `meta` until 30 December 2026. Each write in one of them could start all others. */
const POLICY =
  "row.key IN ('identity-projection-drain','v3_schema_version','identity-switch','pause_mode','signed_out_at','machine-path-audiences','publishing_zones') OR row.key GLOB 'site-hook-client:*'";
const PAGES =
  "NOT EXISTS(SELECT 1 FROM meta WHERE key='pages_dirty') BEGIN INSERT INTO meta(key,value) VALUES('pages_dirty','1'); END";
const ACTIONS = ["INSERT", "UPDATE", "DELETE"] as const;
const OLD_META = [
  ...ACTIONS.map((action) => {
    const row = action === "DELETE" ? "OLD" : "NEW";
    const lockdown =
      action === "UPDATE" ? "OLD.value='lockdown' OR NEW.value='lockdown'" : `${row}.value='lockdown'`;
    return `CREATE TRIGGER IF NOT EXISTS public_pages_meta_${action} AFTER ${action} ON meta
      WHEN (${row}.key='graph_revision' OR (${row}.key='pause_mode' AND (${lockdown}))) AND ${PAGES}`;
  }),
  ...["INSERT", "UPDATE"].map(
    (action) => `CREATE TRIGGER IF NOT EXISTS public_signout_${action} AFTER ${action} ON meta
      WHEN NEW.key='signed_out_at' AND CAST(NEW.value AS INTEGER)>0 AND ${PAGES}`,
  ),
  ...ACTIONS.flatMap((action) => {
    const sides = action === "UPDATE" ? ["OLD", "NEW"] : [action === "INSERT" ? "NEW" : "OLD"];
    const when = sides.map((side) => `(${POLICY.replaceAll("row.", side + ".")})`).join(" OR ");
    return [
      `DROP TRIGGER IF EXISTS policy_meta_${action}`,
      `CREATE TRIGGER policy_meta_${action} AFTER ${action} ON meta WHEN ${when}
        BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='policy_epoch'; END`,
    ];
  }),
  ...ACTIONS.map(
    (action) => `CREATE TRIGGER IF NOT EXISTS graph_schema_${action} AFTER ${action} ON meta
      WHEN ${action === "DELETE" ? "OLD" : "NEW"}.key IN ('v3_schema_version','v3_additions')
      BEGIN UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'; END`,
  ),
];
const oldMeta = (sql: SqlStorage, reversed = false) => {
  for (const { name } of names(sql, "tbl_name='meta'")) sql.exec(`DROP TRIGGER ${name}`);
  const made = OLD_META.filter((each) => each.startsWith("CREATE"));
  for (const each of reversed ? made.toReversed() : made) sql.exec(each);
};

/** A kitshn with 170 Members, eight machines and a group inside of a group. `on`: with a share that two people approve. */
const kitshn = (on: boolean, body: (sql: SqlStorage, storage: DurableObjectStorage) => void) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, state) => {
    const { storage } = state;
    const { sql } = storage;
    migrateV3(storage);
    for (const id of ["team", "empty"]) putRoom(sql, { id, name: id, parentRoomId: null });
    const verifiers = ["person", "token", "repo"] as const;
    for (let i = 0; i < 170; i++)
      putMember(sql, {
        id: `m${i}`,
        kind: "leaf",
        verifier: verifiers[i % 3]!,
        externalId: `x${i}`,
        body: { name: `m${i}` },
      });
    for (let i = 0; i < 8; i++) {
      putCard(sql, card(`box${i}`, { roomId: "team", capabilities: { place: { kind: "server" } } }));
      putMember(sql, {
        id: `p${i}`,
        kind: "leaf",
        verifier: "place",
        externalId: `box${i}`,
        body: { name: `p${i}` },
      });
    }
    for (const id of ["outer", "inner"]) putMember(sql, { id, kind: "set", body: { name: id } });
    addMemberEdge(sql, "outer", "inner");
    addMemberEdge(sql, "inner", "m0");
    const full = { targetKind: "room", targetId: "team", level: "control", ops: null, endsAt: null } as const;
    putWire(sql, { ...full, id: "plain", who: "m3", needsPasskey: false, asks: "m0" });
    if (on) {
      migrateV3(storage, "activate-identity");
      const requirements = ["m0", "m6"].map((memberId) => ({ kind: "approval", memberId, self: true }));
      changeIdentity(
        storage,
        {
          revision: identitySnapshot(sql).revision,
          wires: [{ ...full, id: "both", who: "m3", requirements }] as never,
        },
        { extendedWrites: true, supported: () => true, authorize: () => true },
      );
    }
    body(sql, storage);
  });
const update = (sql: SqlStorage, storage: DurableObjectStorage) => {
  sql.exec("DELETE FROM meta WHERE key='v3_additions'");
  return migrateV3(storage);
};
/** The levels of triggers that this statement needs. SQLite says it while it compiles, so nothing runs. */
function levels(sql: SqlStorage, statement: string): number {
  for (let before = 0; before <= LEVELS + 1; before++) {
    for (let at = 0; at <= before; at++) sql.exec(`CREATE TABLE IF NOT EXISTS probe${at}(x)`);
    for (let at = 0; at < before; at++) {
      const next = at + 1 < before ? `INSERT INTO probe${at + 1} VALUES(1)` : statement;
      sql.exec(`CREATE TRIGGER probe_at${at} AFTER INSERT ON probe${at} BEGIN ${next}; END`);
    }
    let fits = true;
    try {
      sql.exec("EXPLAIN " + (before === 0 ? statement : "INSERT INTO probe0 VALUES(1)")).toArray();
    } catch (error) {
      if (!String(error).includes("triggers nested too deep")) throw error;
      fits = false;
    }
    for (let at = 0; at < before; at++) sql.exec(`DROP TRIGGER probe_at${at}`);
    if (!fits) return LEVELS + 1 - before;
  }
  return 0;
}
const tables = (sql: SqlStorage) =>
  sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'probe*'",
    )
    .toArray()
    .map(({ name }) => name);
/** Each kind of write to each table, as SQLite compiles it with all that it could fire. */
function* writes(sql: SqlStorage) {
  for (const table of tables(sql)) {
    const columns = sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray();
    const all = columns.map(({ name }) => `"${name}"`);
    yield `DELETE FROM "${table}" WHERE 0`;
    yield `UPDATE "${table}" SET ${all.map((each) => `${each}=${each}`).join(",")} WHERE 0`;
    for (const how of ["INSERT", "INSERT OR IGNORE", "INSERT OR REPLACE"])
      yield `${how} INTO "${table}"(${all.join(",")}) SELECT ${all.join(",")} FROM "${table}" WHERE 0`;
  }
}
const inOrder = (sql: SqlStorage, order: "as made" | "reversed") => {
  if (order === "as made") return;
  const all = names(sql, "1");
  for (const { name } of all) sql.exec(`DROP TRIGGER "${name}"`);
  for (const each of all.toReversed()) sql.exec(each.sql);
};

it("ten levels are the limit here", () =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, { storage: { sql } }) => {
    sql.exec("CREATE TABLE last(x)");
    expect(levels(sql, "INSERT INTO last VALUES(1)")).toBe(0);
    sql.exec("CREATE TABLE more(x)");
    sql.exec("CREATE TRIGGER one AFTER INSERT ON last BEGIN INSERT INTO more VALUES(1); END");
    expect(levels(sql, "INSERT INTO last VALUES(1)")).toBe(1);
  }));

describe.each([
  ["with combined approvals", true],
  ["without combined approvals", false],
])("%s", (_name, on) => {
  it.each(["as made", "reversed"] as const)(
    "every write to every table leaves room for two more triggers, made in the order: %s",
    (order) =>
      kitshn(on, (sql) => {
        inOrder(sql, order);
        const deep = [...writes(sql)]
          .map((statement) => ({ levels: levels(sql, statement), statement: statement.slice(0, 60) }))
          .filter((each) => each.levels > LEVELS - SPARE);
        expect(deep).toEqual([]);
      }),
    60_000,
  );

  it.each([
    ["the order of a new kitshn", false],
    ["the bad order", true],
  ])("updates a kitshn whose old triggers of meta have %s, and takes nothing twice", (_order, reversed) =>
    kitshn(on, (sql, storage) => {
      oldMeta(sql, reversed);
      const version = getMeta(sql, "v3_schema_version");
      const rows = () =>
        ["members", "member_edges", "wires"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray());
      const before = rows();
      // A start that fails at its end leaves nothing, and the next one does all of it.
      sql.exec(
        "CREATE TRIGGER stops BEFORE INSERT ON meta WHEN NEW.key='v3_additions' BEGIN SELECT RAISE(ABORT,'stop'); END",
      );
      expect(() => update(sql, storage)).toThrow("stop");
      expect(names(sql, "tbl_name='meta' AND name GLOB 'graph_schema_*'")).toHaveLength(3);
      sql.exec("DROP TRIGGER stops");
      update(sql, storage);
      expect(getMeta(sql, "v3_schema_version")).toBe(version);
      expect(rows()).toEqual(before);
      expect(names(sql, "tbl_name='meta'").map(({ name }) => name)).toEqual(
        ACTIONS.map((action) => `policy_meta_${action}`),
      );
    }),
  );

  it("removes a Member who approves, also after an update from the bad order", () =>
    kitshn(on, (sql, storage) => {
      oldMeta(sql, true);
      if (on) expect(() => deleteMember(sql, "m0")).toThrow("triggers nested too deep");
      update(sql, storage);
      const was = [getMeta(sql, "graph_revision"), getMeta(sql, "policy_epoch")];
      deleteMember(sql, "m0");
      // The views of kitshn keep their Wires.
      expect(sql.exec("SELECT id FROM wires WHERE who NOT GLOB 'view:*'").toArray()).toEqual([]);
      expect(sql.exec("SELECT 1 FROM member_edges WHERE member_id='m0'").toArray()).toEqual([]);
      if (on) expect(sql.exec("SELECT 1 FROM wire_requirements").toArray()).toEqual([]);
      expect(getMeta(sql, "graph_revision")).not.toBe(was[0]);
      expect(was[1]).toEqual(expect.any(String));
    }));

  /** What a write renews. The old triggers and the ones of today must say the same. */
  const renews = (sql: SqlStorage, write: string) => {
    sql.exec("DELETE FROM meta WHERE key='pages_dirty'");
    const marks = () => ["graph_revision", "policy_epoch"].map((key) => getMeta(sql, key));
    const was = marks();
    sql.exec(write);
    const is = marks();
    return { graph: is[0] !== was[0], policy: is[1] !== was[1], pages: getMeta(sql, "pages_dirty") !== null };
  };
  const KEYS = [
    "pause_mode",
    "signed_out_at",
    "machine-path-audiences",
    "publishing_zones",
    "identity-projection-drain",
    "identity-switch",
    "v3_additions",
    "site-hook-client:a",
    "something_else",
  ];
  const META = KEYS.flatMap((key) => [
    `DELETE FROM meta WHERE key='${key}'`,
    `INSERT INTO meta VALUES('${key}','0')`,
    `UPDATE meta SET value='lockdown' WHERE key='${key}'`,
    `UPDATE meta SET value='7' WHERE key='${key}'`,
    `INSERT OR REPLACE INTO meta VALUES('${key}','8')`,
    `INSERT INTO meta VALUES('${key}','9') ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    `UPDATE meta SET value='lockdown' WHERE key='${key}'`,
    `DELETE FROM meta WHERE key='${key}'`,
  ]);
  const MAP = [
    "UPDATE rooms SET name='Other' WHERE id='team'",
    "UPDATE cards SET name='Other' WHERE id='box1'",
    "UPDATE card_capabilities SET config=config WHERE card_id='box1'",
    "UPDATE members SET body=body WHERE id='m5'",
    "DELETE FROM member_edges WHERE member_id='m5'",
    "UPDATE wires SET ends_at=99 WHERE id='plain'",
    "INSERT INTO card_tags(card_id,tag) VALUES('box1','archived')",
    "DELETE FROM cards WHERE id='box2'",
    "DELETE FROM members WHERE id='m9'",
    ...(on
      ? ["UPDATE trust_settings SET default_age_ms=default_age_ms+1", "DELETE FROM wires WHERE id='both'"]
      : []),
    "DELETE FROM wires WHERE id='plain'",
    "DELETE FROM members WHERE id='m0'",
    "DELETE FROM rooms WHERE id='empty'",
  ];
  const PROJECTED = [
    "INSERT INTO plugin_kv(plugin_kind,scope_key,blob) VALUES('daemon-exposures','a',x'00')",
    "DELETE FROM plugin_kv WHERE plugin_kind='daemon-exposures'",
    "INSERT INTO cf_objects(kind,key) VALUES('dns','a')",
    "DELETE FROM cf_objects WHERE key='a'",
  ];
  it("each write renews what it renewed before: the revision of the map, the rules of the machines and the public pages", async () => {
    const all = [...META, ...MAP, ...PROJECTED];
    const say = async (old: boolean) => {
      const said: string[] = [];
      await kitshn(on, (sql) => {
        if (old) oldMeta(sql);
        for (const write of all) said.push(write + " → " + JSON.stringify(renews(sql, write)));
      });
      return said;
    };
    const today = await say(false);
    expect(today).toEqual(await say(true));
    // And the comparison compares something.
    for (const write of MAP) expect(today).toContain(`${write} → {"graph":true,"policy":false,"pages":true}`);
    for (const key of KEYS.slice(0, 5))
      expect(today.find((each) => each.startsWith(`UPDATE meta SET value='7' WHERE key='${key}'`))).toContain(
        '"policy":true',
      );
    for (const write of PROJECTED)
      expect(today).toContain(`${write} → {"graph":false,"policy":true,"pages":false}`);
  });
});

it("the first steps of an update make the triggers of meta, before any step that is compiled with them", () => {
  const first = ADDITIONS.findIndex(
    (each) => typeof each !== "string" || !/^(DROP|CREATE) TRIGGER/.test(each),
  );
  const steps = JSON.stringify(ADDITIONS.slice(0, first));
  for (const action of ACTIONS) expect(steps).toContain(`CREATE TRIGGER policy_meta_${action}`);
});
