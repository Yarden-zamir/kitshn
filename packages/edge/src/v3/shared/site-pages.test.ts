import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_ROW_CURSOR_LENGTH, MAX_VALUE_BYTES, type RowListQuery } from "@kitshn/core/active-site";
import { MAX_PAGE_BYTES, SiteData } from "./site-data.ts";

const defaults: RowListQuery = {
  collection: "work",
  principalId: "a",
  scope: "all",
  where: [],
  sort: { by: { field: "rank" }, dir: "asc" },
  limit: 2,
  cursor: null,
  indexes: [],
};
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function board() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const data = new SiteData(
    {
      all: (sql, ...params) => db.prepare(sql).all(...params) as never,
      iterate: (sql, ...params) => db.prepare(sql).iterate(...params) as never,
      transaction: (body) => {
        db.exec("BEGIN");
        try {
          body();
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    () => [],
  );
  const list = (options: Partial<RowListQuery> = {}) => {
    const result = data.listRows({ ...defaults, ...options });
    if ("problem" in result) throw Error(result.problem);
    return result;
  };
  const add = (id: string, rank: string | number, author = "a", done = false) => {
    const result = data.writeRow({
      collection: "work",
      indexes: [],
      guard: { caller: { level: "use", principalId: author }, read: "view", allow: "use" },
      ifMatch: null,
      change: { kind: "create", id, data: { rank, done } },
    });
    if (!result.ok) throw Error(result.reason);
  };
  return {
    data,
    list,
    add,
    reopen: () => new SiteData(data.sql, () => []),
    remove: (id: string) => db.prepare("DELETE FROM rows WHERE id=?").run(id),
  };
}

it("holds both shapes across restart, rejects stale writers and ignores late confirmations", () => {
  const { data, add, reopen } = board();
  add("initial", 1);
  const deadline = 31000; // The storage host clock may already be past the kernel deadline.
  const after = { work: { fields: { rank: { type: "number" as const } }, allowExtra: true } };
  const first = { siteId: "board", startedAt: 1000, before: {}, after, deadline };
  expect(data.prepareShapes(first)).toBeNull();
  expect(() => add("bad", "string")).toThrow("invalid");
  expect(data.runQuery("SELECT * FROM site_shapes", {})).toHaveProperty("problem");
  const resumed = reopen();
  const original = resumed.getRow("work", "initial")!;
  const invalid = { version: 1 as const, rows: [{ ...original, data: { rank: false } }] };
  expect(resumed.importSite(invalid)).toHaveProperty("problem");
  expect(resumed.getRow("work", "initial")).toEqual(original);
  const pending = resumed.pendingShapes!;
  resumed.settleShapes(pending, {}, deadline - 1);
  expect(resumed.pendingShapes).toBe(pending);
  resumed.settleShapes(pending, after, deadline - 1);
  expect(resumed.pendingShapes).toBeNull();
  const stable = reopen();
  expect(stable.importSite(invalid)).toHaveProperty("problem");
  expect(stable.prepareShapes({ ...first, before: after, after: {} })).toBeNull();
  stable.settleShapes(pending, {}, deadline + 1);
  expect(stable.importSite(invalid)).toHaveProperty("problem");
  stable.settleShapes(stable.pendingShapes!, {}, first.startedAt);
  expect(stable.importSite(invalid)).toBeNull();
});

it("abandons an expired proposal only after observing the current policy", () => {
  const { data, add } = board();
  const after = { work: { fields: { rank: { type: "number" as const } }, allowExtra: true } };
  const change = { siteId: "board", startedAt: Date.now(), before: {}, after, deadline: Date.now() + 30000 };
  expect(data.prepareShapes(change)).toBeNull();
  expect(data.prepareShapes({ ...change, after: { work: { fields: {} } } })).toMatch(/in progress/);
  data.settleShapes(change, {}, change.deadline + 1);
  expect(data.pendingShapes).toBeNull();
  add("allowed", "no shape");
});

it("continues after the last returned value when earlier rows appear or disappear", () => {
  const { list, add, remove } = board();
  for (let i = 1; i <= 4; i++) add(String(i), i);
  const initial = list();
  expect(initial).not.toHaveProperty("total");
  add("new", 0);
  const remaining = () => list({ cursor: initial.cursor, includeTotal: true });
  expect(remaining()).toMatchObject({ rows: [{ id: "3" }, { id: "4" }], total: 5, cursor: null });
  remove("1");
  remove("new");
  expect(remaining()).toMatchObject({ rows: [{ id: "3" }, { id: "4" }], total: 3, cursor: null });
  remove("3");
  remove("4");
  expect(remaining()).toEqual({ rows: [], total: 1, cursor: null });
});

it("applies author and filter rules before counting, including an empty page", () => {
  const { list, add } = board();
  add("mine", 1);
  add("other", 2, "b");
  add("closed", 3, "a", true);
  const options = { includeTotal: true, where: [{ field: "done", value: false }], scope: "own" } as const;
  expect(list(options)).toMatchObject({ total: 1, rows: [{ id: "mine" }] });
  expect(list({ ...options, principalId: "b" })).toMatchObject({ total: 1, rows: [{ id: "other" }] });
  for (const principalId of [null, "c"])
    expect(list({ ...options, principalId })).toEqual({ total: 0, rows: [], cursor: null });
});

it("shortens a page at its byte budget with a bounded cursor, and rejects a changed oversized boundary", () => {
  const { add, list, remove } = board();
  const count = 1 + Math.ceil(MAX_PAGE_BYTES / MAX_VALUE_BYTES);
  for (let i = 0; i < count; i++) add(String(i).padStart(2, "0"), "x".repeat(MAX_VALUE_BYTES - 100));
  const first = list({ limit: count, includeTotal: true });
  expect(first.total).toBe(count);
  expect(first.rows.length).toBeLessThan(count);
  expect(first.cursor).not.toBeNull();
  expect(first.cursor!.length).toBeLessThanOrEqual(MAX_ROW_CURSOR_LENGTH);
  const second = list({ cursor: first.cursor, limit: count });
  expect([...first.rows, ...second.rows].map((r) => r.id)).toEqual(
    Array.from({ length: count }, (_, i) => String(i).padStart(2, "0")),
  );
  remove(first.rows.at(-1)!.id);
  expect(() => list({ cursor: first.cursor })).toThrow(/restart/i);
});

it("rejects cursors across a replacement of data and preserves them across a key-only import", () => {
  const { data, list, add } = board();
  for (let i = 0; i < 3; i++) add(String(i), i);
  const { cursor } = list();
  expect(data.importSite({ version: 1, kv: [] })).toBeNull();
  expect(list({ cursor }).rows).toHaveLength(1);
  const saved = data.exportSite()!;
  expect(data.importSite({ version: 1, rows: saved.rows })).toBeNull();
  expect(() => list({ cursor })).toThrow(/restart/i);
  expect(list({ cursor: list().cursor }).rows).toHaveLength(1);
});

it("keeps short JSON values out of URLs and requires restart when the boundary moves", () => {
  const { list, add, remove } = board();
  add("1", "private");
  add("2", "z");
  const { cursor } = list({ limit: 1 });
  expect(Buffer.from(cursor!, "base64url").toString()).not.toContain("private");
  remove("1");
  add("1", "zz");
  expect(() => list({ cursor })).toThrow(/restart/i);
});

it("issues site-specific cursors lazily and keeps the signing key private", () => {
  const a = board(),
    b = board();
  for (const site of [a, b]) for (const id of ["1", "2", "3"]) site.add(id, 1);
  const { cursor } = a.list();
  expect(() => b.list({ cursor })).toThrow(/restart/i);
  expect(b.data.sql.all("SELECT * FROM site_import_epoch")).toEqual([]);
  expect(b.list().cursor).not.toBe(cursor);
  expect(b.data.runQuery("SELECT * FROM site_import_epoch", {})).toHaveProperty("problem");
  expect(a.list().cursor).toBe(cursor);
});

it("resumes on an older field index, including after rolled-back index creation", () => {
  const { data, add, list } = board();
  for (const id of ["1", "2", "3", "4"]) add(id, Number(id));
  const indexes = ["rank"];
  const { cursor } = list({ indexes });
  const resume = () => list({ indexes, cursor }).rows.map((row) => row.id);
  data.sql.all("DROP INDEX idx_rows_72616e6b");
  expect(resume()).toEqual(["3", "4"]);
  data.sql.all("DROP INDEX idx_rows_72616e6b");
  data.sql.all("CREATE INDEX idx_rows_72616e6b ON rows(collection,json_extract(data_json, '$.rank'))");
  expect(resume()).toEqual(["3", "4"]);
  expect(data.sql.all("PRAGMA index_info(idx_rows_72616e6b)")).toHaveLength(2);
});

it("lists rows of one millisecond in the order they were created, and pages on to later ones", () => {
  const { data, list, add } = board();
  const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
  try {
    // A row from a fast clock does not pull the new ones along.
    add("future", 0);
    const future = { ...data.getRow("work", "future")!, createdAt: 9_000_000, updatedAt: 9_000_000 };
    expect(data.importSite({ version: 1, rows: [future] })).toBeNull();
    for (const id of ["c", "a", "d", "b"]) add(id, 0);
    const oldest = { sort: { by: "createdAt", dir: "asc" } } as const;
    const first = list({ ...oldest, limit: 4 });
    expect(first.rows.map((row) => row.id)).toEqual(["c", "a", "d", "b"]);
    expect(list({ sort: { by: "createdAt", dir: "desc" }, limit: 5 }).rows.map((row) => row.id)).toEqual([
      "future",
      "b",
      "d",
      "a",
      "c",
    ]);
    // Its id sorts before the boundary of the page, and still the next page holds it.
    add("0", 0);
    expect(list({ ...oldest, cursor: first.cursor }).rows.map((row) => row.id)).toEqual(["0", "future"]);
    expect(data.getRow("work", "b")).toMatchObject({ createdAt: 5003, updatedAt: 5003 });
    // A change right after the create is never older than the create.
    data.writeRow({
      collection: "work",
      indexes: [],
      guard: { caller: { level: "use", principalId: "a" }, read: "view", allow: "use" },
      ifMatch: null,
      change: { kind: "patch", id: "b", patch: { rank: 1 } },
    });
    expect(data.getRow("work", "b")).toMatchObject({ version: 2, createdAt: 5003, updatedAt: 5003 });
    // Without a burst, the time is that of the clock.
    clock.mockReturnValue(6000);
    add("later", 0);
    expect(data.getRow("work", "later")?.createdAt).toBe(6000);
  } finally {
    clock.mockRestore();
  }
});
