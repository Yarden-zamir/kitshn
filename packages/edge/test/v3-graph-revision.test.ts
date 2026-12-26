import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { storageKey } from "../src/v3/db/cost.ts";
import { GRAPH_TABLES, type GraphTable, sameRows } from "../src/v3/db/graph-revision.ts";
import { ADDITIONS, migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { forgetGraph } from "../src/v3/kernel/closed.ts";
import type { V3Env } from "../src/v3/worker.ts";

/** A change brings a new revision of exactly the tables that it changed, and only those are read again. */

const names = (env as unknown as V3Env).KITSHN;
type Body = (sql: SqlStorage, storage: DurableObjectStorage) => void | Promise<void>;
const within = (body: (storage: DurableObjectStorage) => void | Promise<void>) =>
  runInDurableObject(names.getByName(crypto.randomUUID()), async (object, { storage }) => {
    Object.assign(object, { alarm: async () => {} });
    await body(storage);
  });
const withDb = (body: Body) =>
  within(async (storage) => {
    migrateV3(storage, "activate-identity");
    seed(storage.sql);
    await body(storage.sql, storage);
  });

const wire = { targetKind: "room", targetId: "r", level: "use", ops: null, endsAt: null } as const;
const approval = (memberId: string) => ({
  kind: "approval" as const,
  memberId: memberId as never,
  self: true,
});
function seed(sql: SqlStorage) {
  for (const id of ["a", "b", "c"])
    store.putMember(sql, { kind: "leaf", id, verifier: "person", externalId: `${id}@example.com`, body: {} });
  store.putMember(sql, { kind: "set", id: "team", body: { name: "Team" } });
  store.addMemberEdge(sql, "team", "a");
  for (const id of ["r", "empty"]) store.putRoom(sql, { id, name: id, parentRoomId: null });
  store.putCard(sql, card("m", { roomId: "r", capabilities: { place: {} } }));
  store.putCard(
    sql,
    card("x", {
      roomId: "r",
      placeId: "m",
      links: [{ relation: "uses", toCardId: "m", config: {} }],
      capabilities: { workload: { driver: "compose" } },
    } as never),
  );
  sql.exec("INSERT INTO card_tags(card_id,tag) VALUES('x','disabled')");
  store.putWire(sql, { ...wire, id: "plain", who: "a", asks: null, needsPasskey: false });
  store.putWire(sql, {
    ...wire,
    id: "on-x",
    targetKind: "card",
    targetId: "x",
    who: "a",
    asks: null,
    needsPasskey: false,
  });
  store.insertExtendedWire(sql, { ...wire, id: "several", who: "a" }, [approval("b"), approval("c")]);
}

const revisionOf = (sql: SqlStorage) => store.getMeta(sql, "graph_revision")!;
const changedParts = (before: string, after: string) =>
  GRAPH_TABLES.filter((table) => !sameRows(table, before, after)).toSorted();
const tablesOf = (sql: SqlStorage) =>
  sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*'")
    .toArray()
    .map(({ name }) => name);
const rowsOf = (sql: SqlStorage) =>
  new Map(
    tablesOf(sql).map((table) => [table, JSON.stringify(sql.exec(`SELECT * FROM "${table}"`).toArray())]),
  );

/** A handle that starts with an empty memory, as after a sleep, and tells each table that a statement names. */
function reader(sql: SqlStorage) {
  const tables = tablesOf(sql).filter((name) => name !== "meta");
  const read: string[] = [];
  const handle = new Proxy(sql, {
    get: (target, key) =>
      key !== "exec"
        ? Reflect.get(target, key, target)
        : (statement: string, ...args: SqlStorageValue[]) => {
            const words = new Set(statement.split(/\W+/));
            read.push(...tables.filter((name) => words.has(name)));
            return target.exec(statement, ...args);
          },
  });
  expect(storageKey(handle)).toBe(handle);
  return {
    rows: () => store.graphRowsAt(handle, revisionOf(sql)),
    read: () => [...new Set(read.splice(0))].toSorted(),
  };
}
/** Everything from the tables, whatever anybody kept. */
const fresh = (sql: SqlStorage) => store.graphRowsAt(sql, null);

/** The tables of the map, as the reader really reads them. */
function readTables(sql: SqlStorage) {
  store.deleteMeta(sql, "graph_snapshot");
  const all = reader(sql);
  all.rows();
  return all.read();
}

it("each table that a rule reads tells the revision of every write", () =>
  withDb((sql) => {
    const read = readTables(sql);
    expect(read).toEqual([...GRAPH_TABLES].toSorted());
    const triggers = sql
      .exec<{ tbl_name: string; sql: string }>("SELECT tbl_name, sql FROM sqlite_master WHERE type='trigger'")
      .toArray()
      .filter((each) => each.sql.includes("key='graph_revision'"));
    for (const table of read)
      for (const action of ["INSERT", "UPDATE", "DELETE"])
        expect(
          triggers.filter((each) => each.tbl_name === table && each.sql.includes(` AFTER ${action} ON `)),
          `${action} ${table}`,
        ).toHaveLength(1);
  }));

const WRITES: Record<string, readonly [string, ...GraphTable[]]> = {
  "a new Room": ["INSERT INTO rooms(id,name) VALUES('n','N')", "rooms"],
  "a Room with another name": ["UPDATE rooms SET name='Z' WHERE id='r'", "rooms"],
  "an empty Room goes": ["DELETE FROM rooms WHERE id='empty'", "rooms"],
  "a new card": ["INSERT INTO cards(id,name) VALUES('n','N')", "cards"],
  "a card moves": ["UPDATE cards SET room_id='empty' WHERE id='x'", "cards"],
  "a card goes, with everything on it": [
    "DELETE FROM cards WHERE id='x'",
    "cards",
    "card_capabilities",
    "card_links",
    "card_tags",
    "wires",
  ],
  "a new capability": [
    "INSERT INTO card_capabilities(card_id,capability,config) VALUES('x','actions','{}')",
    "card_capabilities",
  ],
  "a capability with other settings": [
    `UPDATE card_capabilities SET config='{"driver":"site"}' WHERE card_id='x'`,
    "card_capabilities",
  ],
  "a capability goes": ["DELETE FROM card_capabilities WHERE card_id='x'", "card_capabilities"],
  "a new link": [
    "INSERT INTO card_links(from_card_id,relation,to_card_id) VALUES('m','uses','x')",
    "card_links",
  ],
  "a link with other settings": [`UPDATE card_links SET config='{"a":1}'`, "card_links"],
  "all links go": ["DELETE FROM card_links", "card_links"],
  "a new tag": ["INSERT INTO card_tags(card_id,tag) VALUES('m','archived')", "card_tags"],
  "another tag": ["UPDATE card_tags SET tag='archived' WHERE card_id='x'", "card_tags"],
  "all tags go": ["DELETE FROM card_tags", "card_tags"],
  "a new person": [
    "INSERT INTO members(id,kind,verifier,external_id,body) VALUES('n','leaf','person','n@example.com','{}')",
    "members",
    // kitshn puts each person into a group of its own.
    "member_edges",
  ],
  "a person with another name": [`UPDATE members SET body='{"name":"A"}' WHERE id='a'`, "members"],
  "a person goes, with their shares and groups": [
    "DELETE FROM members WHERE id='a'",
    "members",
    "member_edges",
    "wires",
    "wire_requirements",
  ],
  "one of several approvers goes, and the share with them": [
    "DELETE FROM members WHERE id='c'",
    "members",
    "wires",
    "wire_requirements",
    "member_edges",
  ],
  "somebody joins a group": ["INSERT INTO member_edges VALUES('team','b')", "member_edges"],
  "somebody leaves a group": ["DELETE FROM member_edges WHERE member_id='a'", "member_edges"],
  "a share for somebody else": ["UPDATE wires SET who='b' WHERE id='plain'", "wires"],
  "a share goes": ["DELETE FROM wires WHERE id='plain'", "wires"],
  "a share takes the place of another": [
    `INSERT OR REPLACE INTO wires SELECT id,target_kind,target_id,'b',level,ops,needs_passkey,asks,ends_at,requirements_id
     FROM wires WHERE id='plain'`,
    "wires",
  ],
  "a share with several approvers goes": [
    "DELETE FROM wires WHERE id='several'",
    "wires",
    "wire_requirements",
  ],
  "only what a share needs": ["INSERT INTO wire_requirements VALUES('later',NULL,'[]')", "wire_requirements"],
  "how long a passkey counts": ["UPDATE trust_settings SET default_age_ms=1000", "trust_settings"],
  "the trust settings go": ["DELETE FROM trust_settings", "trust_settings"],
  "the trust settings come back": [
    "INSERT OR REPLACE INTO trust_settings VALUES(1,'n',1000,'[]')",
    "trust_settings",
  ],
};
for (const [what, [statement, ...tables]] of Object.entries(WRITES))
  it(what, () =>
    withDb((sql, storage) => {
      const map = reader(sql);
      const before = map.rows();
      const [revision, had] = [revisionOf(sql), rowsOf(sql)];
      map.read();
      const change = () => {
        sql.exec(statement);
        const now = rowsOf(sql);
        // What really changed in the database says which parts must be new.
        expect(GRAPH_TABLES.filter((table) => now.get(table) !== had.get(table)).toSorted()).toEqual(
          tables.toSorted(),
        );
        expect(changedParts(revision, revisionOf(sql))).toEqual(tables.toSorted());
        if (tables.includes("trust_settings") && now.get("trust_settings") === "[]") return;
        expect(map.rows()).toEqual(fresh(sql));
        // Each table is read with the ones that its statement joins.
        const joined = tables.some((table) => table === "wires" || table === "wire_requirements");
        expect(map.read()).toEqual(
          [...new Set([...tables, ...(joined ? (["wires", "wire_requirements"] as const) : [])])].toSorted(),
        );
      };
      expect(() =>
        storage.transactionSync(() => {
          change();
          throw new Error("back");
        }),
      ).toThrow("back");
      expect(revisionOf(sql)).toBe(revision);
      expect(map.rows()).toEqual(before);
      map.read();
      change();
    }),
  );

it("the changes above write each table in each way that the database lets anybody", () =>
  withDb((sql) => {
    const seen = new Set(
      Object.values(WRITES).map(([statement]) =>
        /^(INSERT|UPDATE|DELETE)(?: OR REPLACE)?(?: INTO| FROM)? (\w+)/.exec(statement)!.slice(1).join(" "),
      ),
    );
    const refused = {
      "UPDATE member_edges": "UPDATE member_edges SET member_id='b' WHERE set_id='team'",
      "UPDATE wire_requirements": "UPDATE wire_requirements SET conditions='[]'",
      "DELETE wire_requirements": "DELETE FROM wire_requirements",
    };
    for (const statement of Object.values(refused)) expect(() => sql.exec(statement)).toThrow();
    const ways = GRAPH_TABLES.flatMap((table) =>
      ["INSERT", "UPDATE", "DELETE"].map((way) => `${way} ${table}`),
    );
    expect([...seen, ...Object.keys(refused)].toSorted()).toEqual(ways.toSorted());
  }));

it("many changes, some taken back and some during a sleep, never leave an old row", () =>
  withDb((sql, storage) => {
    let state = 7;
    const pick = <T>(from: readonly T[]) => from[(state = (state * 48271) % 2147483647) % from.length]!;
    let map = reader(sql);
    // Without the trust settings nobody can read a combined share.
    const statements = Object.values(WRITES)
      .map(([s]) => s)
      .filter((s) => s !== "DELETE FROM trust_settings");
    let partly = 0;
    for (let i = 0; i < 400; i++) {
      const steps = [pick(statements), pick(statements)];
      const run = () => {
        for (const step of steps) {
          try {
            sql.exec(step);
          } catch {
            /* The row is there already or gone. */
          }
          if (pick([true, false])) expect(map.rows()).toEqual(fresh(sql));
        }
      };
      if (pick([true, false, false])) {
        const back = () =>
          storage.transactionSync(() => {
            run();
            throw new Error("back");
          });
        expect(back).toThrow("back");
      } else run();
      if (pick([true, false, false, false])) map = reader(sql);
      map.read();
      expect(map.rows()).toEqual(fresh(sql));
      const read = map.read().length;
      if (read > 0 && read < GRAPH_TABLES.length) partly++;
      if (tablesEmpty(sql)) {
        sql.exec("DELETE FROM wires");
        sql.exec("DELETE FROM cards WHERE id!='place-edge'");
        sql.exec("DELETE FROM members WHERE id IN ('a','b','c','n','team')");
        sql.exec("DELETE FROM rooms WHERE id IN ('r','empty','n')");
        sql.exec("DELETE FROM wire_requirements");
        seed(sql);
      }
    }
    expect(partly).toBeGreaterThan(50);
  }));
const tablesEmpty = (sql: SqlStorage) => sql.exec("SELECT 1 FROM cards WHERE id='x'").toArray().length === 0;

const all = [...GRAPH_TABLES].toSorted();
it("everything is read again after an update, a Resume and a revision from before", () =>
  withDb(async (sql, storage) => {
    const map = reader(sql);
    const again = (change: () => void) => {
      sql.exec("UPDATE rooms SET name=name||'.' WHERE id='r'");
      map.rows();
      const before = revisionOf(sql);
      map.read();
      change();
      expect(changedParts(before, revisionOf(sql))).toEqual(all);
      expect(map.rows()).toEqual(fresh(sql));
      expect(map.read()).toEqual(all);
    };
    again(() => {
      store.putMeta(sql, "v3_additions", "additions-before");
      migrateV3(storage);
    });
    again(() => {
      forgetGraph(sql);
    });
    again(() => store.putMeta(sql, "graph_revision", "0123456789ABCDEF0123456789ABCDEF"));
    // Two of them in a row have no part to compare, so they never count as the same rows.
    forgetGraph(sql);
    const short = revisionOf(sql);
    map.rows();
    map.read();
    forgetGraph(sql);
    expect(changedParts(short, revisionOf(sql))).toEqual(all);
    map.rows();
    expect(map.read()).toEqual(all);
    // The change after it knows no single table either.
    const old = revisionOf(sql);
    sql.exec("UPDATE rooms SET name='Q' WHERE id='r'");
    expect(changedParts(old, revisionOf(sql))).toEqual(all);
    expect(map.rows()).toEqual(fresh(sql));
  }));
