// Values from before the limit of 100 levels, in a Site that opens again.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { MAX_VALUE_BYTES, type RowListQuery, type RowWrite } from "@kitshn/core/active-site";
import { STORED_DEPTH, SiteData } from "../src/v3/shared/site-data.ts";

const caller = { level: "control", principalId: "owner" } as const;
const lists = (levels: number, inside = "") => "[".repeat(levels) + inside + "]".repeat(levels);

function open(storage: DurableObjectStorage) {
  let reads = 0;
  let writes = 0;
  const data = new SiteData(
    {
      all: (text, ...params) => {
        const cursor = storage.sql.exec(text, ...params);
        const rows = cursor.toArray();
        reads += cursor.rowsRead;
        writes += cursor.rowsWritten;
        return rows as never;
      },
      iterate: (text, ...params) => storage.sql.exec(text, ...params),
      transaction: (body) => storage.transactionSync(body),
    },
    () => [],
  );
  return { data, cost: () => ({ reads, writes }) };
}
const row = (id: string, change: Partial<RowWrite> = {}): RowWrite => ({
  collection: "notes",
  change: { kind: "create", id, data: { m: id, n: 1 } },
  guard: { caller, allow: "use", read: "view" },
  indexes: [],
  ifMatch: null,
  ...change,
});
const list = (more: Partial<RowListQuery> = {}): RowListQuery => ({
  collection: "notes",
  scope: "all",
  principalId: null,
  where: [],
  sort: { by: "createdAt", dir: "asc" },
  indexes: [],
  limit: 50,
  cursor: null,
  ...more,
});
const ids = (data: SiteData, query: RowListQuery) => {
  const page = data.listRows(query);
  if ("problem" in page) throw new Error(page.problem);
  return page.rows.map(({ id }) => id);
};
/** As a version from before the limit stored it. */
const before = (sql: SqlStorage, id: string, json: string) =>
  sql.exec("INSERT INTO rows VALUES('notes',?,?,1,NULL,?,1,'r0')", id, json, 5);

it("reads, sorts, finds, indexes and deletes as before, and shows the deep part as text", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth"), (_, { storage }) => {
    const { sql } = storage;
    // The object made its tables already. This version adds the two indexes at its first start.
    for (const table of ["rows", "kv"]) sql.exec(`DROP INDEX IF EXISTS site_deep_${table}`);
    const first = open(storage).data;
    expect(first.writeRow(row("plain")).ok).toBe(true);
    for (const table of ["rows", "kv"]) sql.exec(`DROP INDEX site_deep_${table}`);
    const deep = lists(1500);
    before(sql, "deep", `{"m":${deep},"n":2}`);
    before(sql, "kept", `{"m":${lists(400)},"n":3}`);
    sql.exec("INSERT INTO kv VALUES('shared','state',?,4,1,NULL,'r0')", `{"a":${deep},"b":1}`);
    sql.exec("INSERT INTO kv VALUES('shared','list',?,1,1,NULL,'r0')", deep);

    const { data } = open(storage);
    expect(data.getRow("notes", "deep")).toMatchObject({ data: { m: deep, n: 2 }, version: 2, createdAt: 5 });
    expect(data.getRow("notes", "deep")!.revision).not.toBe("r0");
    expect(data.getRow("notes", "kept")).toMatchObject({ data: { m: JSON.parse(lists(400)) }, version: 1 });
    expect(data.read("shared", "state")).toMatchObject({ value: { a: deep, b: 1 }, version: 5 });
    expect(data.read("shared", "list")).toMatchObject({ value: deep, version: 2 });

    expect(ids(data, list({ where: [{ field: "n", value: 2 }] }))).toEqual(["deep"]);
    expect(ids(data, list({ sort: { by: { field: "n" }, dir: "desc" } }))).toEqual(["kept", "deep", "plain"]);
    expect(ids(data, list({ where: [{ field: "m", value: "plain" }], indexes: ["m"] }))).toEqual(["plain"]);
    expect(data.syncIndexes([{ collection: "notes", where: ["m"], sort: "createdAt" }])).toBe(true);
    expect(data.runQuery("SELECT id FROM rows WHERE json_extract(data_json,'$.n')=2", {})).toMatchObject({
      rows: [{ id: "deep" }],
    });
    expect(
      data.runQuery("SELECT json_extract(value_json,'$.b') AS b FROM kv WHERE key='state'", {}),
    ).toMatchObject({
      rows: [{ b: 1 }],
    });
    // A policy of the collection, a write beside it, a patch of it and the end of it.
    expect(data.checkShapes({ notes: { fields: { n: { type: "number" } }, allowExtra: true } })).toBeNull();
    expect(data.writeRow(row("next", { indexes: ["m"] })).ok).toBe(true);
    const patch = { kind: "patch", id: "deep", patch: { m: "short" } } as const;
    expect(data.writeRow(row("", { change: patch, indexes: ["m"] }))).toMatchObject({ ok: true });
    for (const id of ["deep", "kept"])
      expect(data.writeRow(row("", { change: { kind: "delete", id }, indexes: ["m"] })).ok).toBe(true);
    expect(ids(data, list())).toEqual(["plain", "next"]);
  }));

it("keeps such a row small enough for an import", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-size"), (_, { storage }) => {
    open(storage);
    before(storage.sql, "large", `{"m":${lists(1500, Array(50_000).fill('""').join())}}`);
    const { data } = open(storage);
    const json = JSON.stringify(data.getRow("notes", "large")!.data);
    expect(json.length).toBeLessThan(MAX_VALUE_BYTES);
    expect(json).toContain('{"m":"[[[[');
    expect(data.importSite(data.exportSite()!)).toBeNull();
  }));

it("costs a start and a write nothing more", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-cost"), (_, { storage }) => {
    const { data, cost } = open(storage);
    for (let n = 0; n < 200; n++) data.writeRow(row("r" + n));
    const start = cost();
    data.writeRow(row("last"));
    const one = cost().writes - start.writes;
    for (const table of ["rows", "kv"]) storage.sql.exec(`DROP INDEX site_deep_${table}`);
    const plain = cost().writes;
    data.writeRow(row("without"));
    expect(cost().writes - plain).toBe(one);
    // The first start of this version goes through the rows once.
    const update = open(storage).cost();
    const again = open(storage).cost();
    console.log("DEPTH write", one, "first start", JSON.stringify(update), "later", JSON.stringify(again));
    expect(update.writes).toBeLessThan(5);
    expect(again.reads).toBeLessThan(80);
    expect(again.writes).toBe(0);
  }));

it("moves a value from before the limit, and an import from outside does not take it", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-move"), (_, { storage }) => {
    const { data } = open(storage);
    before(storage.sql, "kept", `{"m":${lists(400)}}`);
    const { uploads: _uploads, ...copy } = data.exportSite()!;
    expect(data.importSite(copy)).toEqual({ problem: "row notes/kept: A value nests at most 100 levels." });
    expect(data.importSite(copy, STORED_DEPTH)).toBeNull();
  }));

it("works with the indexes that are there already, and with those that come later", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-indexes"), (_, { storage }) => {
    const { sql } = storage;
    const names = () =>
      sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='rows' ORDER BY name",
        )
        .toArray()
        .map(({ name }) => name)
        .filter((name) => /^(idx_rows_(?!col_)|site_compound_)/.test(name));
    const first = open(storage).data;
    // A compound index of another collection stays, whatever this one holds.
    expect(first.syncIndexes([{ collection: "other", where: ["m"], sort: "createdAt" }])).toBe(true);
    const compound = names();
    expect(compound).toHaveLength(1);
    before(sql, "deep", `{"m":${lists(1500)},"n":2}`);
    const second = open(storage).data;
    expect(names()).toEqual(compound);
    expect(ids(second, list({ where: [{ field: "n", value: 2 }], indexes: ["n"] }))).toEqual(["deep"]);
    expect(names()).toHaveLength(2);
    // With an index of a field, no table takes such a value at all.
    expect(() => before(sql, "never", `{"m":${lists(1500)}}`)).toThrow("malformed JSON");

    // Another version of SQLite made the index and took the value. Here the wrapper stands for what it refuses then.
    for (const name of names()) sql.exec("DROP INDEX " + name);
    before(sql, "more", `{"m":${lists(1500)},"n":3}`);
    const refuses = (text: string) => {
      if (text.startsWith("UPDATE rows SET data_json") && names().length > 0)
        throw new Error("malformed JSON");
    };
    sql.exec("CREATE INDEX idx_rows_6e ON rows (collection, version, id)");
    const again = new SiteData(
      {
        all: (text, ...params) => {
          refuses(text);
          return sql.exec(text, ...params).toArray() as never;
        },
        iterate: (text, ...params) => sql.exec(text, ...params),
        transaction: (body) => storage.transactionSync(body),
      },
      () => [],
    );
    expect(names()).toEqual([]);
    expect(ids(again, list({ where: [{ field: "n", value: 3 }], indexes: ["n"] }))).toEqual(["more"]);
    expect(names()).toEqual(["idx_rows_6e"]);
  }));
