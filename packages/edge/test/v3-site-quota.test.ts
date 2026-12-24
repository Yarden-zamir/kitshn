import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { drainSubmissions } from "../src/v3/site/submissions.ts";
import { MAX_ROWS_PER_COLLECTION, type RowWrite, type SiteUpload } from "@kitshn/core/active-site";
import { SiteData } from "../src/v3/shared/site-data.ts";
import { removeUsageSchema, removeRevisions, checkCompoundIndexes } from "./site-conformance.ts";

const caller = { level: "use", principalId: "writer" } as const;
const create = (id: string, collection = "tasks"): RowWrite => ({
  collection,
  change: { kind: "create", id, data: {} },
  guard: { caller, allow: "use", read: "view" },
  indexes: [],
  ifMatch: null,
});
const upload = (id: string, sizeBytes = 1): SiteUpload => ({
  id,
  r2Key: id,
  filename: "file",
  contentType: "text/plain",
  sizeBytes,
  createdAt: 1,
  createdBy: caller.principalId,
});

// Use workerd's completed cursors to measure every statement, including the trigger work.
function measured(storage: DurableObjectStorage) {
  let reads = 0,
    writes = 0;
  const data = new SiteData(
    {
      all: (text, ...params) => {
        const cursor = storage.sql.exec(text, ...params);
        const rows = cursor.toArray();
        reads += cursor.rowsRead;
        writes += cursor.rowsWritten;
        return rows as never;
      },
      *iterate(text, ...params) {
        const cursor = storage.sql.exec(text, ...params);
        try {
          yield* cursor;
        } finally {
          reads += cursor.rowsRead;
          writes += cursor.rowsWritten;
        }
      },
      transaction: (body) => storage.transactionSync(body),
    },
    () => [],
  );
  return {
    data,
    cost: () => ({ reads, writes }),
    clear: () => {
      reads = writes = 0;
    },
  };
}

it("fills a collection with linear total work and recovers one slot on deletion", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("row-cost"), (_, { storage }) => {
    const { data, cost, clear } = measured(storage);
    clear();
    for (let i = 0; i < MAX_ROWS_PER_COLLECTION; i++) {
      if (!data.writeRow(create(String(i))).ok) throw new Error("early row refusal");
    }
    expect(cost().reads).toBeLessThanOrEqual(4 * MAX_ROWS_PER_COLLECTION);
    expect(cost().writes).toBeLessThanOrEqual(4 * MAX_ROWS_PER_COLLECTION + 1);
    expect(data.writeRow(create("last"))).toMatchObject({ reason: "full" });
    expect(data.writeRow(create("0"))).toMatchObject({ reason: "exists" });
    expect(data.writeRow(create("0", "other")).ok).toBe(true);
    expect(data.writeRow({ ...create("0"), change: { kind: "delete", id: "0" } }).ok).toBe(true);
    expect(data.writeRow(create("last")).ok).toBe(true);
    expect(data.writeRow(create("extra"))).toMatchObject({ reason: "full" });
  });
}, 30000);

it("bounds the byte check for many uploads", async () => {
  const FILES = 10_000;
  await runInDurableObject(env.SITE_DO!.getByName("file-cost"), (_, { storage }) => {
    const { data, cost, clear } = measured(storage);
    clear();
    for (let i = 0; i < FILES; i++) {
      if (data.recordUpload(upload(String(i))) !== "ok") throw new Error("early upload refusal");
    }
    expect(cost().reads).toBeLessThanOrEqual(4 * FILES);
    expect(cost().writes).toBeLessThanOrEqual(3 * FILES + 1);
    expect(data.deleteUpload("0", "author", caller).ok).toBe(true);
    expect(data.recordUpload(upload("extra", 2), FILES)).toBe("quota");
    expect(data.recordUpload(upload("extra", 2), FILES + 1)).toBe("quota");
    data.retireUploads(["0"]);
    expect(data.recordUpload(upload("extra", 2), FILES + 1)).toBe("ok");
    const reopened = measured(storage);
    reopened.clear();
    expect(reopened.data.uploadStats()).toEqual({ count: FILES, totalBytes: FILES + 1 });
    expect(reopened.cost().reads).toBeLessThan(5);
    expect(reopened.cost().writes).toBe(0);
  });
}, 30000);

it("refuses an export whose list of uploads alone is too large for one answer", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("long-list"), (_, { storage }) => {
    const { data } = measured(storage);
    const add = (from: number, to: number) =>
      storage.sql.exec(
        `WITH RECURSIVE ids(i) AS (SELECT ?1 UNION ALL SELECT i+1 FROM ids WHERE i < ?2)
        INSERT INTO uploads SELECT 'f'||i, 'k'||i, printf('%0200d', i), 'text/plain', 1, NULL, 1 FROM ids`,
        from,
        to,
      );
    add(1, 100);
    expect(data.exportSite()?.uploads).toHaveLength(100);
    add(101, 50_000);
    expect(data.exportSite()).toBeNull();
  });
}, 30000);

it("bounds deferred cleanup when the bucket cannot delete files", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("blocked-cleanup"), (_, { storage }) => {
    const { data } = measured(storage);
    for (let i = 0; i < 33; i++) expect(data.recordUpload(upload(String(i)), 33)).toBe("ok");
    for (let i = 0; i < 32; i++) expect(data.deleteUpload(String(i), "author", caller).ok).toBe(true);
    expect(data.deleteUpload("32", "author", caller)).toEqual({ ok: false, reason: "full" });
    expect(data.getUpload("32")).toBeTruthy();
    expect(data.recordUpload(upload("next"), 33)).toBe("quota");
    const due = data.retireUploads([]);
    expect(due).toHaveLength(4);
    data.retireUploads(due);
    expect(data.deleteUpload("32", "author", caller).ok).toBe(true);
    expect(data.recordUpload(upload("next"), 33)).toBe("ok");
  });
});

it("seeds old data once, tracks prior writers, and rolls back a failed write", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("upgrade"), (_, { storage }) => {
    const { sql } = storage;
    removeUsageSchema(sql.exec.bind(sql));
    removeRevisions(sql.exec.bind(sql));
    sql.exec(
      `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < ?)
      INSERT INTO rows (collection,id,data_json,version,created_by,created_at,updated_at) SELECT 'tasks', 'old'||i, '{}', 1, 'writer', 1, 1 FROM ids`,
      MAX_ROWS_PER_COLLECTION,
    );
    sql.exec("INSERT INTO uploads VALUES ('old','file','file','text/plain',5,'writer',1)");
    const { data, cost, clear } = measured(storage);
    expect(cost().writes).toBeLessThan(100);
    const prior = data.getRow("tasks", "old1")!;
    expect(prior.revision).toMatch(/^r[0-9a-f]{32}$/);
    expect(measured(storage).data.getRow("tasks", "old1")?.revision).toBe(prior.revision);
    expect(data.recordUpload(upload("too-big", 2), 6)).toBe("quota");
    expect(data.uploadStats()).toEqual({ count: 1, totalBytes: 5 });
    expect(data.writeRow(create("new"))).toMatchObject({ reason: "full" });
    clear();
    expect(data.writeRow(create("new"))).toMatchObject({ reason: "full" });
    expect(cost().reads).toBeLessThan(5);
    expect(cost().writes).toBe(0);
    sql.exec("DELETE FROM rows WHERE collection='tasks' AND id='old1'");
    expect(() =>
      storage.transactionSync(() => {
        data.writeRow(create("new"));
        data.deleteUpload("old", "author", caller);
        throw new Error("interrupted");
      }),
    ).toThrow("interrupted");
    const reopened = measured(storage);
    reopened.clear();
    expect(reopened.data.uploadStats()).toEqual({ count: 1, totalBytes: 5 });
    expect(reopened.data.writeRow(create("new")).ok).toBe(true);
    expect(reopened.data.writeRow(create("extra"))).toMatchObject({ reason: "full" });
    expect(reopened.cost().reads).toBeLessThan(12);
    expect(reopened.data.runQuery("SELECT * FROM site_usage", {})).toHaveProperty("problem");
  });
});

it("replaces only imported collections' accounting in the same transaction and resets it on purge", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("restore"), async (instance, { storage }) => {
    const { data, cost, clear } = measured(storage);
    expect(data.recordUpload(upload("saved", 5))).toBe("ok");
    expect(data.writeRow(create("old")).ok).toBe(true);
    expect(data.writeRow(create("removed", "retired")).ok).toBe(true);
    const rows = Array.from({ length: 100 }, (_, i) => ({
      collection: "tasks",
      id: String(i),
      data: {},
      version: 1,
      createdBy: "writer",
      createdAt: 1,
      updatedAt: 1,
    }));
    clear();
    expect(data.importSite({ version: 1, rows })).toBeNull();
    // Three writes per row (table + two indexes). Only a constant number of tally writes.
    expect(cost().writes).toBeLessThanOrEqual(3 * rows.length + 9);
    expect(storage.sql.exec("SELECT items FROM site_usage WHERE scope='retired'").toArray()).toEqual([]);
    expect(data.importSite({ version: 1, kv: [] })).toBeNull();
    expect(data.uploadStats()).toEqual({ count: 1, totalBytes: 5 });
    const tally = () =>
      storage.sql.exec("SELECT items FROM site_usage WHERE scope='tasks'").toArray()[0]?.["items"];
    expect(tally()).toBe(rows.length);
    storage.sql.exec(`CREATE TRIGGER fail_import BEFORE INSERT ON rows WHEN NEW.id='broken'
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    expect(() => data.importSite({ version: 1, rows: [rows[0]!, { ...rows[1]!, id: "broken" }] })).toThrow();
    expect(tally()).toBe(rows.length);
    expect(data.getRow("tasks", "99")).not.toBeNull();
    await instance.purgeAll();
    expect(data.uploadStats()).toEqual({ count: 0, totalBytes: 0 });
    expect(data.writeRow(create("new")).ok).toBe(true);
    expect(tally()).toBe(1);
  });
});

it("commits one create, receipt and submission together even if the first reply is lost", async () => {
  const site = "recover-cost";
  await runInDurableObject(env.SITE_DO!.getByName(site), async (instance, { storage }) => {
    const scope = { site, origin: "https://test.invalid", actor: "writer", collection: "tasks" };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
    const sql = storage.sql;
    try {
      const { id } = await instance.issueRequest(scope);
      const write = { ...create("single"), request: { scope, id } };
      sql.exec(
        "CREATE TRIGGER stop_outbox BEFORE INSERT ON site_outbox BEGIN SELECT RAISE(ABORT,'interrupted'); END",
      );
      await expect(instance.writeRow(write, site, null)).rejects.toThrow();
      expect(await instance.createdRow(scope, id, "tasks")).toBeNull();
      expect(await instance.getRow("tasks", "single")).toBeNull();
      sql.exec("DROP TRIGGER stop_outbox");
      const cursors: { rowsWritten: number }[] = [];
      const exec = sql.exec.bind(sql);
      const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...params) => {
        const cursor = exec(statement, ...params);
        cursors.push(cursor);
        return cursor;
      });
      try {
        expect(await instance.writeRow(write, site, null)).toMatchObject({ ok: true, row: { id: "single" } });
        // Four row and index writes, one quota seed, three receipt writes and one outbox entry.
        expect(cursors.reduce((n, c) => n + c.rowsWritten, 0)).toBe(9);
        cursors.length = 0;
        expect(await instance.writeRow(write, site, null)).toEqual({
          ok: true,
          row: null,
          replayId: "single",
        });
        expect(await instance.createdRow(scope, id, "tasks")).toBe("single");
        expect(cursors.reduce((n, c) => n + c.rowsWritten, 0)).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(sql.exec("SELECT event FROM site_outbox").toArray()).toHaveLength(1);
      await drainSubmissions(sql, async () => "ack", 2);
    } finally {
      clock.mockRestore();
    }
  });
});

it("accounts for the edge outbox and alarm separately from the collection", async () => {
  const sites = 10,
    perSite = 32;
  const total = { writes: 0, outbox: 0, alarms: 0 };
  for (let i = 0; i < sites; i++) {
    const id = "small-" + i;
    const sample = await runInDurableObject(env.SITE_DO!.getByName(id), async (instance, { storage }) => {
      const sql = storage.sql,
        exec = sql.exec.bind(sql);
      const cursors: { outbox: boolean; cursor: { readonly rowsWritten: number } }[] = [];
      const trace = vi.spyOn(sql, "exec").mockImplementation((statement, ...args) => {
        const c = exec(statement, ...args);
        cursors.push({ outbox: statement.includes("site_outbox"), cursor: c });
        return c;
      });
      // Simulate one burst before the first wake. Keep the event timestamp and its alarm identical.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      const alarm = vi.spyOn(storage, "setAlarm");
      try {
        for (let j = 0; j < perSite; j++) {
          const r = await instance.writeRow(create(String(j)), id, null);
          if (!r.ok) throw new Error("early refusal");
        }
        await drainSubmissions(sql, async () => "ack", perSite);
        const measured = { writes: 0, outbox: 0, alarms: alarm.mock.calls.length };
        for (const { outbox, cursor } of cursors) {
          measured.writes += cursor.rowsWritten;
          if (outbox) measured.outbox += cursor.rowsWritten;
        }
        return measured;
      } finally {
        alarm.mockRestore();
        clock.mockRestore();
        trace.mockRestore();
      }
    });
    total.writes += sample.writes;
    total.outbox += sample.outbox;
    total.alarms += sample.alarms;
  }
  expect(total.outbox).toBe(2 * sites * perSite);
  expect(total.alarms).toBe(sites);
  expect(total.writes).toBe(sites * (6 * perSite + 1));
});

it.each(["legacy", "fresh", "filtered"])(
  "seeks through %s indexed ranks in both directions",
  async (variant) => {
    await runInDurableObject(env.SITE_DO!.getByName("page-cost-" + variant), (_, { storage }) => {
      const { data, cost, clear } = measured(storage);
      const n = 10000;
      storage.sql.exec(
        `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<?)
      INSERT INTO rows (collection,id,data_json,version,created_by,created_at,updated_at) SELECT 'tasks',printf('%05d',i),json_object('rank',CASE WHEN ? THEN i WHEN i>2000 THEN i/100 END, 'open',1),1,'writer',1,1 FROM c`,
        n,
        variant === "legacy" ? 1 : 0,
      );
      if (variant === "legacy")
        storage.sql.exec(
          "CREATE INDEX idx_rows_72616e6b ON rows(collection, json_extract(data_json, '$.rank'))",
        );
      if (variant === "filtered")
        data.listRows({
          collection: "tasks",
          scope: "all",
          principalId: null,
          where: [],
          indexes: ["rank", "open"],
          sort: { by: "createdAt", dir: "asc" },
          limit: 1,
          cursor: null,
        });
      for (const dir of ["asc", "desc"] as const) {
        clear();
        let cursor: string | null = null;
        let seen = 0;
        do {
          const result = data.listRows({
            collection: "tasks",
            scope: "all",
            principalId: null,
            where: variant === "filtered" ? [{ field: "open", value: true }] : [],
            indexes: variant === "filtered" ? ["rank", "open"] : ["rank"],
            sort: { by: { field: "rank" }, dir },
            limit: 50,
            cursor,
          });
          if ("problem" in result) throw Error(result.problem);
          seen += result.rows.length;
          cursor = result.cursor;
        } while (cursor && seen <= n);
        expect(seen).toBe(n);
        const reads = cost().reads;
        if (variant === "legacy") expect(cost().writes).toBe(dir === "asc" ? 1 : 0);
        expect(reads).toBeGreaterThanOrEqual(n);
        expect(reads).toBeLessThan(5 * n);
      }
    });
  },
);

it("bounds compound index maintenance and uses the installed plan without changing results", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("compound-cost"), (_, { storage }) => {
    const { data, cost, clear } = measured(storage);
    const sql = storage.sql;
    sql.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<1000)
      INSERT INTO rows(collection,id,data_json,version,created_by,created_at,updated_at)
      SELECT 'tasks',printf('%05d',i),json_object('status','open','priority',i%10),1,'writer',i,i FROM c`);
    const index = { collection: "tasks", where: ["status", "priority"], sort: "createdAt" } as const;
    const query = {
      collection: "tasks",
      where: [
        { field: "priority", value: 3 },
        { field: "status", value: "open" },
      ],
      sort: { by: "createdAt", dir: "desc" },
      limit: 10,
      cursor: null,
      scope: "all",
      principalId: "writer",
      indexes: [],
      compoundIndexes: [index],
    } as const;
    const plans: string[] = [];
    const iterate = data.sql.iterate.bind(data.sql);
    data.sql.iterate = (text, ...params) => {
      plans.push(
        sql
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + text, ...params)
          .toArray()
          .map((row) => row.detail)
          .join(" "),
      );
      return iterate(text, ...params);
    };
    const before = data.listRows(query);
    clear();
    expect(data.syncIndexes([index])).toBe(true);
    const build = cost();
    clear();
    expect(data.listRows(query)).toEqual(before);
    const page = cost();
    clear();
    expect(data.syncIndexes([index])).toBe(true);
    expect(cost().writes).toBe(0);
    data.uploadStats();
    data.listRows({ ...query, where: [], includeTotal: true });
    clear();
    expect(data.writeRow(create("new")).ok).toBe(true);
    const insert = cost();
    expect(build.reads).toBeLessThan(2200);
    expect(plans[0]).not.toContain("site_compound_");
    expect(plans[1]).toContain("site_compound_");
    expect(plans[1]).not.toContain("TEMP B-TREE");
    expect(build.writes).toBeLessThanOrEqual(1002);
    expect(page.reads).toBeLessThan(100);
    expect(insert.writes).toBe(5);
    expect(data.syncIndexes([])).toBe(true);
    expect(data.listRows(query)).toEqual(before);
    expect(plans.at(-1)).not.toContain("site_compound_");
  });
});

it("answers repeated attachment polls without rescanning unchanged rows", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("attachment-polls"), (_, { storage }) => {
    const { data, cost, clear } = measured(storage);
    storage.sql.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<1000)
      INSERT INTO rows(collection,id,data_json,version,created_by,created_at,updated_at)
      SELECT 'tasks',printf('%05d',i),json_object('n',i),1,'writer',i,i FROM c`);
    expect(data.recordUpload(upload("file"))).toBe("ok");
    clear();
    expect(data.attachment("file")).toBe("unattached");
    expect(cost().reads).toBeGreaterThan(1000);
    clear();
    for (let n = 0; n < 10; n++) expect(data.attachment("file")).toBe("unattached");
    expect(cost().reads).toBeLessThan(20);
    // Any write starts a new scan, so a new reference is never missed.
    expect(
      data.writeRow({ ...create("ref"), change: { kind: "create", id: "ref", data: { f: "/x/file" } } }).ok,
    ).toBe(true);
    expect(data.attachment("file")).toBe("attached");
    expect(data.deleteUpload("file", "author", caller)).toEqual({ ok: false, reason: "attached" });
    storage.sql.exec("DELETE FROM rows WHERE id='ref'");
    expect(data.attachment("file")).toBe("unattached");
  });
});

it("returns the same pages with and without a compound index across value types", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("index-properties"), (_, { storage }) => {
    checkCompoundIndexes(measured(storage).data);
  });
});

it("keeps exact authorized pages and totals when index installation fails or text prefixes collide", async () => {
  await runInDurableObject(env.SITE_DO!.getByName("index-fallback"), (_, { storage }) => {
    const { data } = measured(storage);
    const prefix = "🍎".repeat(64);
    for (const [i, priority] of [1, true, 1, "1", null, 1, 1].entries()) {
      storage.sql.exec(
        "INSERT INTO rows(collection,id,data_json,version,created_by,created_at,updated_at) VALUES ('tasks',?,?,1,?,?,?)",
        String(i),
        JSON.stringify({ status: prefix + (i === 5 ? "b" : "a"), priority }),
        i === 6 ? "other" : "writer",
        i,
        i,
      );
    }
    const index = { collection: "tasks", where: ["status", "priority"], sort: "updatedAt" } as const;
    const pages = (priority: string | boolean | number | null) => {
      const query = {
        collection: "tasks",
        where: [
          { field: "status", value: prefix + "a" },
          { field: "priority", value: priority },
        ],
        scope: "own",
        principalId: "writer",
        sort: { by: "updatedAt", dir: "desc" },
        limit: 2,
        includeTotal: true,
        indexes: [],
        compoundIndexes: [index],
      } as const;
      const first = data.listRows({ ...query, cursor: null });
      if ("problem" in first) throw Error(first.problem);
      return [first, first.cursor ? data.listRows({ ...query, cursor: first.cursor }) : null];
    };
    const read = () => [1, true, "1", null].map(pages);
    const expected = read();
    expect(expected[0]).toMatchObject([
      { rows: [{ id: "2" }, { id: "1" }], total: 3 },
      { rows: [{ id: "0" }], total: 3, cursor: null },
    ]);
    const all = data.sql.all.bind(data.sql);
    data.sql.all = (text, ...params) => {
      if (text.startsWith("CREATE INDEX")) throw Error("disk full");
      return all(text, ...params) as never;
    };
    expect(data.syncIndexes([index])).toBe(false);
    expect(read()).toEqual(expected);
    data.sql.all = all;
    expect(data.syncIndexes([index])).toBe(true);
    expect(read()).toEqual(expected);
  });
});
