import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { JsonObject, RowListQuery, SiteRow } from "@kitshn/core/active-site";
import { DATA_SCHEMAS } from "./site-data.ts";
import { rowPagination } from "./site-pagination.ts";

const source = { epoch: () => "fixture", lookup: () => null };
const query: RowListQuery = {
  collection: "tasks",
  scope: "all",
  principalId: "reader",
  indexes: [],
  where: [],
  limit: 3,
  cursor: null,
  sort: { by: "createdAt", dir: "asc" },
};

function page(q: RowListQuery, lookup: (id: string) => SiteRow | null = source.lookup) {
  const result = rowPagination(q, { ...source, lookup });
  if ("problem" in result) throw new Error(result.problem);
  return result;
}

function fixture() {
  const db = new DatabaseSync(":memory:");
  for (const schema of DATA_SCHEMAS) db.exec(schema);
  const insert = db.prepare(
    "INSERT INTO rows(collection,id,data_json,created_at,updated_at) VALUES ('tasks',?,?,?,?)",
  );
  function add(id: string, data: JsonObject, created: number) {
    insert.run(id, JSON.stringify(data), created, 10 - created);
  }
  const values = [null, 1, true, "1", -2.5, "", "é", "🙂", false, 0, 1, [2], { a: 3 }, "a\0b", 2.01, null];
  values.forEach((rank, i) => add(String(i), { rank }, Math.floor(i / 3)));
  add("missing", {}, 2);
  function read(q: RowListQuery, cap = q.limit) {
    const toRow = (r: Record<string, unknown>): SiteRow => ({
      id: String(r.id),
      collection: q.collection,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      version: 1,
      createdBy: null,
      data: JSON.parse(String(r.data_json)),
    });
    const p = page(q, (id) => {
      const row = db.prepare("SELECT * FROM rows WHERE id = ?").get(id);
      return row ? toRow(row) : null;
    });
    const records = p.ranges.flatMap(({ after, bindings, orderBy }) => {
      const sql = `SELECT * FROM rows WHERE collection = ? ${after ? "AND " + after : ""} ORDER BY ${orderBy} LIMIT ?`;
      return db.prepare(sql).all(q.collection, ...bindings, q.limit + 1);
    });
    const rows = records.slice(0, cap).map(toRow);
    return {
      ids: rows.map((r) => r.id),
      cursor: records.length > rows.length ? p.cursorFor(rows.at(-1)!) : null,
    };
  }
  return { db, add, read };
}

for (const [by, column] of [
  ["createdAt", "created_at"],
  ["updatedAt", "updated_at"],
  [{ field: "rank" }, "json_extract(data_json, '$.rank')"],
  [{ field: "constructor" }, "json_extract(data_json, '$.constructor')"],
] as const) {
  for (const dir of ["asc", "desc"] as const) {
    it(`matches unpaged SQLite for ${column} ${dir} after insertions and deletions`, () => {
      const { db, add, read } = fixture();
      const q = { ...query, indexes: ["rank", "constructor"], sort: { by, dir } };
      const oracle = () =>
        db
          .prepare(`SELECT id FROM rows ORDER BY ${column} ${dir}, id ${dir}`)
          .all()
          .map((r) => r.id);
      // The byte budget cuts the first page short, before its lookahead row.
      const first = read(q, 2);
      expect(first.ids).toEqual(oracle().slice(0, 2));
      add("new", { rank: 0.5 }, 3);
      add("before", { rank: dir === "asc" ? null : "🫐" }, dir === "asc" ? -1 : 99);
      const ordered = oracle();
      const remaining = ordered.slice(ordered.indexOf(first.ids.at(-1)!) + 1);
      db.prepare("DELETE FROM rows WHERE id = ?").run(first.ids[0]!);
      if (by === "createdAt") db.prepare("DELETE FROM rows WHERE id = ?").run(first.ids[1]!);
      const ids: string[] = [];
      let cursor = first.cursor;
      while (cursor && ids.length <= remaining.length) {
        const next = read({ ...q, cursor, limit: 1 });
        ids.push(...next.ids);
        cursor = next.cursor;
      }
      expect(cursor).toBeNull();
      expect(ids).toEqual(remaining);
      db.close();
    });
  }
}

for (const dir of ["asc", "desc"] as const) {
  it(`seeks into timestamp and JSON indexes in ${dir} order`, () => {
    const { db, read } = fixture();
    db.exec("CREATE INDEX rank_idx ON rows(collection,json_extract(data_json, '$.rank'),id)");
    for (const by of ["createdAt", { field: "rank" }] as const) {
      const q = { ...query, indexes: ["rank"], sort: { by, dir } };
      const cursor = read({ ...q, limit: 6 }).cursor;
      const p = page({ ...q, cursor }, (id) => {
        const row = db.prepare("SELECT data_json FROM rows WHERE id=?").get(id)!;
        return {
          id,
          collection: q.collection,
          createdAt: 0,
          updatedAt: 0,
          version: 1,
          createdBy: null,
          data: JSON.parse(String(row.data_json)),
        };
      });
      for (const { after, orderBy, bindings } of p.ranges) {
        const plan = db
          .prepare(
            `EXPLAIN QUERY PLAN SELECT * FROM rows WHERE collection = ? AND ${after} ORDER BY ${orderBy} LIMIT 2`,
          )
          .all(query.collection, ...bindings);
        expect(plan[0]?.detail).toMatch(/SEARCH rows .*collection=\? AND (\(created_at,id\)|<expr>)[<>=]/);
        expect(plan).toHaveLength(1);
      }
    }
    db.close();
  });
}

it("binds cursor to the view, omits reader and filter data, and accepts reordered filters and new limits", () => {
  const where = [
    { field: "secret", value: "private" },
    { field: "done", value: true },
  ] as const;
  const q = { ...query, where };
  const cursor = page(q).cursorFor({
    id: "r",
    collection: "tasks",
    createdAt: 42,
    updatedAt: 43,
    data: {},
    createdBy: null,
    version: 1,
  });
  expect(Buffer.from(cursor, "base64url").toString()).not.toMatch(/private|reader|secret/);
  expect(
    page({ ...q, cursor, where: [{ field: "done", value: 1 }, where[0]], limit: 50 }).ranges[0]!.bindings,
  ).toEqual([42, "r"]);
  for (const change of [
    { collection: "other" },
    { scope: "own" },
    { principalId: "other" },
    { where: [] },
    { sort: { by: "updatedAt", dir: "asc" } },
    { sort: { by: "createdAt", dir: "desc" } },
    { cursor: btoa("o:2") },
    { cursor: "" },
    { cursor: "nope" },
    { cursor: cursor + "!" },
  ] as const) {
    expect(rowPagination({ ...q, cursor, ...change }, source)).toEqual({
      problem: expect.stringMatching(/restart/i),
    });
  }
  expect(() => rowPagination({ ...q, sort: { by: { field: "a-b" }, dir: "asc" } }, source)).toThrow(
    /field name/,
  );
});
