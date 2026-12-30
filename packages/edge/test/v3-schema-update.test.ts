import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { KITSHN_ROOM_ID, PRIVATE_ROOM_ID } from "@kitshn/core";
import { trackSql } from "../src/v3/db/cost.ts";
import {
  ADDITIONS,
  type Addition,
  migrateV3,
  runAdditions,
  V3_BASE_SCHEMA_VERSION,
} from "../src/v3/db/schema.ts";
import { getMeta, putMeta } from "../src/v3/db/store.ts";
import { fillInstallation, tablesOf } from "./installation.ts";
import type { V3Db } from "./v3-db-worker.ts";

/**
 * A new version runs its list of additions again (`budget/schema-update`). It leaves out what would only make the same
 * trigger again. Here the same list also runs statement by statement, and both databases must end the same.
 */

const namespace = (env as unknown as { V3_DB: DurableObjectNamespace<V3Db> }).V3_DB;
const olderDatabases = import.meta.glob<string>("./databases/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

type Storage = DurableObjectStorage;
/** Every table, index and trigger with its exact text. */
const schemaOf = ({ sql }: Storage) =>
  sql
    .exec<{ type: string; name: string; tbl_name: string; sql: string | null }>(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT GLOB '_cf_*' ORDER BY type, name",
    )
    .toArray();
/** The list as it stands, with nothing left out. */
function each(sql: SqlStorage, additions: readonly Addition[]) {
  for (const addition of additions)
    if (typeof addition === "string") sql.exec(addition);
    else if ("sql" in addition) sql.exec(addition.sql, String(Date.now() + addition.inMs));
    else if (sql.exec(addition.when).toArray().length > 0)
      for (const statement of addition.run) sql.exec(statement);
}
class TakenBack extends Error {}
/** Every row, because a trigger runs only where rows are. What is random or the time of now reads the same. */
function rowsOf({ sql }: Storage) {
  const now = Date.now();
  const plain = (value: SqlStorageValue) =>
    value instanceof ArrayBuffer
      ? [...new Uint8Array(value)].join()
      : typeof value === "number" && Math.abs(value - now) < 60_000
        ? "now"
        : value;
  return Object.fromEntries(
    tablesOf(sql).map((table) => [
      table,
      sql
        .exec(`SELECT * FROM "${table}"`)
        .toArray()
        .filter(
          ({ key }) =>
            table !== "meta" ||
            !["graph_revision", "policy_epoch", "history_retention_due"].some((each) => each === key),
        )
        .map((row) =>
          JSON.stringify(Object.entries(row).map(([column, value]) => [column, plain(value)])).replace(
            /screen-[0-9a-f]{12}/g,
            "the first Screen",
          ),
        )
        .toSorted(),
    ]),
  );
}
/** What `run` makes of the database, which then is as before. */
function made(storage: Storage, run: () => void) {
  let schema: ReturnType<typeof schemaOf> = [];
  let rows: ReturnType<typeof rowsOf> = {};
  try {
    storage.transactionSync(() => {
      run();
      schema = schemaOf(storage);
      rows = rowsOf(storage);
      throw new TakenBack();
    });
  } catch (error) {
    if (!(error instanceof TakenBack)) throw error;
  }
  return { schema, rows };
}
const outcome = (storage: Storage, run: () => void) => made(storage, run).schema;
function sameAsEach(storage: Storage, additions: readonly Addition[] = ADDITIONS) {
  const wanted = made(storage, () => each(storage.sql, additions));
  expect(made(storage, () => runAdditions(storage.sql, additions))).toEqual(wanted);
  return wanted.schema;
}
const databases: Record<string, (storage: Storage) => void | Promise<void>> = {
  "a new kitshn": (storage) => void migrateV3(storage),
  "one with combined approvals": (storage) => void migrateV3(storage, "activate-identity"),
  // These two hold a row in every table.
  "a kitshn in use": (storage) => fillInstallation(storage, false),
  "one in use with combined approvals": (storage) => fillInstallation(storage, true),
  ...Object.fromEntries(
    Object.entries(olderDatabases).map(([file, text]) => [
      file,
      ({ sql }: Storage) => {
        sql.exec(text);
        // Every kitshn has these since its first start, so a step of the list can count on them.
        sql.exec(
          "INSERT INTO rooms (id, name) VALUES (?, 'Private'), (?, 'kitshn')",
          PRIVATE_ROOM_ID,
          KITSHN_ROOM_ID,
        );
        putMeta(sql, "v3_schema_version", String(V3_BASE_SCHEMA_VERSION));
      },
    ]),
  ),
};
const on = <R>(make: (storage: Storage) => void | Promise<void>, work: (storage: Storage) => R) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), async (_, { storage }) => {
    await make(storage);
    return work(storage);
  });
/** The triggers that the list drops and makes again right after. */
const madeAgain = ADDITIONS.flatMap((addition) =>
  typeof addition === "string" ? [addition] : "run" in addition ? addition.run : [],
).flatMap((statement, at, all) => {
  const name = /^\s*DROP TRIGGER (?:IF EXISTS )?(\w+)$/.exec(statement)?.[1];
  return name !== undefined && all[at + 1]?.includes(` ${name} `) ? [name] : [];
});

describe.each(Object.entries(databases))("an update of %s", (_, make) => {
  it("ends with the same schema as the whole list, also the second time", () =>
    on(make, (storage) => {
      sameAsEach(storage);
      runAdditions(storage.sql, ADDITIONS);
      const schema = schemaOf(storage);
      expect(sameAsEach(storage)).toEqual(schema);
    }));

  it("makes each trigger again that is gone, or has another text under its name", () =>
    on(make, (storage) => {
      const { sql } = storage;
      runAdditions(sql, ADDITIONS);
      const schema = schemaOf(storage);
      const there = madeAgain.filter((name) => schema.some((entry) => entry.name === name));
      let whole = 0;
      for (const name of there) {
        const { sql: text } = schema.find((entry) => entry.name === name)!;
        const others = {
          gone: null,
          "does nothing": text!.replace(/\bBEGIN\b[\s\S]*$/, "BEGIN SELECT 1; END"),
          "one more space": text!.replace(/\bEND$/, " END"),
        };
        for (const [what, other] of Object.entries(others)) {
          const after = (run: typeof each) =>
            outcome(storage, () => {
              sql.exec(`DROP TRIGGER ${name}`);
              if (other !== null) sql.exec(other);
              run(sql, ADDITIONS);
            });
          const wanted = after(each);
          expect(after(runAdditions), `${name}, ${what}`).toEqual(wanted);
          if (JSON.stringify(wanted) === JSON.stringify(schema)) whole += 1;
        }
      }
      // Only a trigger of a step that runs once stays away, as before.
      expect(whole).toBeGreaterThanOrEqual(3 * 30);
    }));

  it("ends right when another version ran its list in between, however often they take turns", () =>
    on(make, (storage) => {
      const { sql } = storage;
      // The other version has another text for two triggers, an index of its own, and drops one that this one has.
      const other: Addition[] = [
        ...ADDITIONS.map((addition) =>
          typeof addition === "string" &&
          /CREATE TRIGGER (graph_cards_UPDATE|policy_meta_DELETE) /.test(addition)
            ? addition.replace("BEGIN", "BEGIN SELECT 2;")
            : addition,
        ),
        "CREATE INDEX IF NOT EXISTS of_the_other ON cards(name)",
        "DROP TRIGGER IF EXISTS graph_rooms_INSERT",
      ];
      for (const additions of [ADDITIONS, other, ADDITIONS, other, other, ADDITIONS]) {
        const wanted = sameAsEach(storage, additions);
        runAdditions(sql, additions);
        expect(schemaOf(storage)).toEqual(wanted);
      }
    }));

  it("leaves nothing of an update that stops in the middle, and the next one is whole", () =>
    on(make, (storage) => {
      const { sql } = storage;
      const before = schemaOf(storage);
      for (const at of [10, 60, 120, ADDITIONS.length]) {
        const stops = [...ADDITIONS.slice(0, at), "SELECT * FROM no_such_table"];
        expect(() => storage.transactionSync(() => runAdditions(sql, stops))).toThrow("no_such_table");
        expect(schemaOf(storage)).toEqual(before);
      }
      sameAsEach(storage);
    }));
});

it("reads the triggers again after a table is made again, which takes its triggers along", () =>
  on(databases["a new kitshn"]!, (storage) => {
    const trigger = (table: string) =>
      `CREATE TRIGGER of_a_table AFTER INSERT ON ${table} BEGIN DELETE FROM meta WHERE key='none'; END`;
    const again = (table: string) => ["DROP TRIGGER IF EXISTS of_a_table", trigger(table)];
    storage.sql.exec("CREATE TABLE one (a)");
    storage.sql.exec(trigger("one"));
    for (const between of [
      ["DROP TABLE one", "CREATE TABLE one (a, b)"],
      ["CREATE TABLE two (a, b)", "DROP TABLE one", "ALTER TABLE two RENAME TO one"],
      ["ALTER TABLE one RENAME TO two", "CREATE TABLE one (a, b)"],
    ])
      // The first pair makes the list of the triggers known.
      expect(
        sameAsEach(storage, [...again("one"), ...between, ...again("one")]).filter(
          ({ name }) => name === "of_a_table",
        ),
      ).toEqual([expect.objectContaining({ tbl_name: "one", sql: trigger("one") })]);
  }));

it("runs a drop without the same trigger right after it, and a pair of two names", () =>
  on(databases["a new kitshn"]!, (storage) => {
    const make = (name: string) => `CREATE TRIGGER ${name} AFTER INSERT ON cards BEGIN SELECT 1; END`;
    storage.sql.exec(make("a"));
    storage.sql.exec(make("ab"));
    const names = (additions: readonly Addition[]) =>
      sameAsEach(storage, additions)
        .map(({ name }) => name)
        .filter((name) => /^ab?c?$/.test(name));
    expect(names(["DROP TRIGGER a"])).toEqual(["ab"]);
    expect(names(["DROP TRIGGER a", make("ac")])).toEqual(["ab", "ac"]);
    expect(names(["DROP TRIGGER a", "UPDATE cards SET name=name", make("a")])).toEqual(["a", "ab"]);
    expect(names(["DROP TRIGGER a", make("a"), "DROP TRIGGER a"])).toEqual(["ab"]);
    // The first pair gives it another text, so the second one has work to do, although the text was right at the start.
    const other = make("a").replace("SELECT 1", "SELECT 2");
    const twice = sameAsEach(storage, ["DROP TRIGGER a", other, "DROP TRIGGER a", make("a")]);
    expect(twice).toEqual(schemaOf(storage));
  }));

it("forgets the triggers after a statement that hides another one behind it", () =>
  on(databases["a new kitshn"]!, (storage) => {
    const make = "CREATE TRIGGER a AFTER INSERT ON cards BEGIN SELECT 1; END";
    storage.sql.exec(make);
    for (const two of [
      "CREATE TABLE IF NOT EXISTS other (a); DROP TRIGGER a",
      "UPDATE cards SET name=name; DROP TRIGGER a",
      "CREATE TRIGGER b AFTER INSERT ON cards BEGIN SELECT 1; END; DROP TRIGGER a",
      "CREATE TRIGGER b AFTER INSERT ON cards BEGIN SELECT 1; END; -- not needed\nDROP TRIGGER a",
      "-- not needed\nDROP TRIGGER a",
      'DROP TRIGGER "a"',
    ])
      // The first pair makes the list of the triggers known.
      expect(
        sameAsEach(storage, ["DROP TRIGGER IF EXISTS a", make, two, "DROP TRIGGER IF EXISTS a", make]).filter(
          ({ name }) => name === "a",
        ),
        two,
      ).toHaveLength(1);
  }));

it.each(["ordinary", "combined"])("costs little to start a version with another list, %s approvals", (kind) =>
  on(databases[kind === "ordinary" ? "a new kitshn" : "one with combined approvals"]!, (storage) => {
    const start = () => {
      const { sql, cost } = trackSql(storage.sql);
      migrateV3({ sql, transactionSync: storage.transactionSync.bind(storage) });
      return cost().rowsRead;
    };
    const stamp = getMeta(storage.sql, "v3_additions")!;
    putMeta(storage.sql, "v3_additions", "additions-of-another-version");
    // It was 18,000: each trigger that is made again read the whole of `sqlite_master`.
    expect(start()).toBeLessThan(2_000);
    expect(getMeta(storage.sql, "v3_additions")).toBe(stamp);
    expect(start()).toBeLessThanOrEqual(3);
  }),
);

const olderVersions = import.meta.glob<string>("./databases/*.txt", {
  query: "?raw",
  import: "default",
  eager: true,
});
type Old = {
  readonly master: readonly number[];
  readonly rows: Readonly<Record<string, readonly number[]>>;
};
/**
 * Twelve versions of 26 to 30 December 2026, each with its own list. Each filled a database with a row in every table, with
 * its own code. `parts` holds each statement and row once. Take one out when kitshn no longer goes back to it.
 */
const { parts, versions } = JSON.parse(olderVersions["./databases/2026-12-26-to-30.txt"]!) as {
  readonly parts: readonly unknown[];
  readonly versions: Readonly<
    Record<string, { readonly additions: readonly number[]; readonly ordinary: Old; readonly combined: Old }>
  >;
};
function restore({ sql }: Storage, { master, rows }: Old) {
  const objects = master.map((at) => parts[at] as { type: string; name: string; sql: string | null });
  const make = (type: string) => {
    for (const each of objects)
      if (each.type === type && each.sql !== null && !each.name.startsWith("sqlite_")) sql.exec(each.sql);
  };
  make("table");
  sql.exec("PRAGMA defer_foreign_keys = ON");
  for (const [table, list] of Object.entries(rows)) {
    const computed = sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_xinfo('${table}') WHERE hidden != 0`)
      .toArray()
      .map(({ name }) => name);
    for (const at of list) {
      if (JSON.stringify(parts[at]).includes("kitshn:map"))
        (parts[at] as { external_id: string }).external_id = "card:shop";
      const row = Object.entries(
        parts[at] as Record<string, string | number | null | { hex: string }>,
      ).filter(([column]) => !computed.includes(column));
      sql.exec(
        `INSERT INTO "${table}"(${row.map(([column]) => `"${column}"`).join()}) VALUES(${row.map(() => "?").join()})`,
        ...row.map(([, value]) =>
          typeof value === "object" && value !== null
            ? new Uint8Array((value.hex.match(/../g) ?? []).map((byte) => parseInt(byte, 16))).buffer
            : value,
        ),
      );
    }
  }
  make("index");
  make("trigger");
}

describe.each(
  Object.entries(versions).flatMap(([version, old]) =>
    (["ordinary", "combined"] as const).map((kind) => [version, kind, old] as const),
  ),
)("an update of %s with %s approvals", (_version, kind, old) => {
  const back = old.additions.map((at) => parts[at] as Addition);
  it("ends the same as the whole list, also after a way back to it and forward again", () =>
    on(
      (storage) => storage.transactionSync(() => restore(storage, old[kind])),
      (storage) => {
        const { sql } = storage;
        sameAsEach(storage);
        const way =
          (update: () => void, ...then: (() => void)[]) =>
          () => {
            update();
            each(sql, back);
            for (const more of then) more();
          };
        const whole = () => each(sql, ADDITIONS);
        const short = () => runAdditions(sql, ADDITIONS);
        expect(made(storage, way(short))).toEqual(made(storage, way(whole)));
        expect(made(storage, way(short, short))).toEqual(made(storage, way(whole, whole)));
      },
    ));
});
