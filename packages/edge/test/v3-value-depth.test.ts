// Values from before the limit of 100 levels, in a Site that opens again.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import {
  MAX_VALUE_BYTES,
  type Json,
  type KvChange,
  type RowListQuery,
  type RowWrite,
  type SiteRow,
} from "@kitshn/core/active-site";
import { SiteData, snapshotDigest } from "../src/v3/shared/site-data.ts";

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
  // As the object of a Site at its start.
  data.flatten();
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

const left = (sql: SqlStorage) =>
  sql.exec<{ n: number }>("SELECT count(*) AS n FROM rows WHERE NOT json_valid(data_json)").one().n;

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
    const cut = (levels: number) =>
      JSON.parse(lists(levels, JSON.stringify(lists(1500 - levels)))) as unknown;
    expect(data.getRow("notes", "deep")).toMatchObject({
      data: { m: cut(99), n: 2 },
      version: 2,
      createdAt: 5,
    });
    expect(data.getRow("notes", "deep")!.revision).not.toBe("r0");
    expect(data.getRow("notes", "kept")).toMatchObject({ data: { m: JSON.parse(lists(400)) }, version: 1 });
    expect(data.read("shared", "state")).toMatchObject({ value: { a: cut(99), b: 1 }, version: 5 });
    expect(data.read("shared", "list")).toMatchObject({ value: cut(100), version: 2 });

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

/** What of a value may change: each place below level 100, with the text that stands there afterwards. */
function changes(
  was: unknown,
  is: unknown,
  level = 0,
  path = "$",
): { path: string; was: unknown; is: unknown }[] {
  if (typeof was !== "object" || was === null) return Object.is(was, is) ? [] : [{ path, was, is }];
  if (level === 100) return [{ path, was, is }];
  if (typeof is !== "object" || is === null || Array.isArray(was) !== Array.isArray(is))
    return [{ path, was, is }];
  const [before, after] = [was as Record<string, unknown>, is as Record<string, unknown>];
  if (Object.keys(before).join("\n") !== Object.keys(after).join("\n")) return [{ path, was, is }];
  return Object.keys(before).flatMap((key) => changes(before[key], after[key], level + 1, `${path}.${key}`));
}

it("changes nothing of a value but the parts below level 100", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-rest"), (_, { storage }) => {
    const { sql } = storage;
    open(storage);
    const entries = (count: number, bad: string) => {
      const good = (n: number) => `{"title":"Entry ${n} \\"quoted\\" é","n":${n},"tags":["a",null,true,1.5]}`;
      return [...Array.from({ length: count }, (_, n) => good(n)), bad, good(-1)].join();
    };
    const deep = lists(1500);
    const values = {
      // Good fields before, beside and inside of the list with the deep part.
      around: `{"first":"yes","list":[${entries(20, `{"note":"kept","m":${deep}}`)}],"last":{"x":[1,2]},"__proto__":{"y":1}}`,
      two: `{"a":${deep},"b":"between","c":{"d":[${deep},"after"]}}`,
      // The deep part stands in level 100 itself, beside values that count.
      edge: `{"m":${lists(98, `"at the edge",[],{"k":[${deep}]},7`)}}`,
      large: `{"entries":[${entries(2550, `{"note":"kept","m":${lists(1500, Array(20_000).fill('""').join())}}`)}]}`,
    };
    for (const [id, json] of Object.entries(values)) {
      before(sql, id, json);
      sql.exec("INSERT INTO kv VALUES('shared',?,?,1,1,NULL,'r0')", id, json);
    }
    expect(values.large.length).toBeGreaterThan(MAX_VALUE_BYTES * 0.9);
    expect(values.large.length).toBeLessThan(MAX_VALUE_BYTES);
    const { data } = open(storage);
    for (const [id, json] of Object.entries(values)) {
      const was = JSON.parse(json) as unknown;
      for (const is of [data.getRow("notes", id)!.data, data.read("shared", id)!.value]) {
        const changed = changes(was, is);
        expect(changed.length, id).toBe(id === "two" ? 2 : 1);
        for (const { was: part, is: text } of changed) {
          expect(typeof text, id).toBe("string");
          if (id === "large") expect(JSON.stringify(part).startsWith(text as string)).toBe(true);
          else expect(text, id).toBe(JSON.stringify(part));
        }
      }
    }
    expect(JSON.stringify(data.getRow("notes", "large")!.data).length).toBeLessThan(MAX_VALUE_BYTES);
    expect(data.importSite(data.exportSite()!)).toBeNull();
  }));

it("changes much deeper values alone, and keeps odd text and names", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-limits"), (_, { storage }) => {
    const { sql } = storage;
    open(storage);
    // Text that looks like lists, names in an odd order and characters that are broken stay as they are.
    const odd = JSON.stringify({ "2": "b", a: lists(5000), odd: "\ud800\u0000\u2028é", n: 1 });
    const values = {
      hundred: `{"m":${lists(99)}}`,
      at: `{"m":${lists(999)}}`,
      past: `{"m":${lists(1000)}}`,
      odd,
      mixed: odd.replace('"n":1', `"n":1,"__proto__":{"x":1},"m":${lists(1500)}`),
      deepest: `{"m":${lists(131_000)}}`,
    };
    for (const [id, json] of Object.entries(values)) before(sql, id, json);
    open(storage);
    const stored = sql
      .exec<{ id: string; version: number; json: string }>(
        "SELECT id, version, data_json AS json FROM rows ORDER BY rowid",
      )
      .toArray();
    expect(stored.map(({ id, version }) => [id, version])).toEqual([
      ["hundred", 1],
      ["at", 1],
      ["past", 2],
      ["odd", 1],
      ["mixed", 2],
      ["deepest", 2],
    ]);
    for (const { id, version, json } of stored)
      if (version === 1) expect(json, id).toBe(values[id as keyof typeof values]);
    // With the text put back in its place, each value is the one from before.
    const whole = (json: string) => json.replace(/"(\[+\]+)"/, "$1");
    for (const id of ["past", "deepest"] as const)
      expect(whole(stored.find((each) => each.id === id)!.json)).toBe(values[id]);
    expect(left(sql)).toBe(0);
  }));

it("goes on after a step back to the version before, which writes such a value again", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-back"), (_, { storage }) => {
    const { sql } = storage;
    open(storage);
    before(sql, "one", `{"n":1,"m":${lists(1500)}}`);
    open(storage);
    sql.exec("UPDATE rows SET data_json=?, version=version+1 WHERE id='one'", `{"n":1,"m":${lists(1500)}}`);
    before(sql, "two", `{"n":2,"m":${lists(1500)}}`);
    const { data } = open(storage);
    expect(ids(data, list({ sort: { by: { field: "n" }, dir: "asc" } }))).toEqual(["one", "two"]);
    expect(data.getRow("notes", "one")!.version).toBe(4);
  }));

it("keeps all of a value that has no room for more", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-full"), (_, { storage }) => {
    open(storage);
    // So many short parts below level 100 that no cut makes it small enough.
    const json = `{"m":${lists(99, Array(80_000).fill("{}").join())},"deep":${lists(1500)}}`;
    before(storage.sql, "full", json);
    const { data } = open(storage);
    const is = data.getRow("notes", "full")!.data;
    expect(JSON.stringify(is).length).toBeGreaterThan(MAX_VALUE_BYTES);
    expect(changes(JSON.parse(json), is).every(({ was, is }) => is === JSON.stringify(was))).toBe(true);
    expect(ids(data, list({ where: [{ field: "deep", value: 1 }] }))).toEqual([]);
    expect(data.writeRow(row("", { change: { kind: "delete", id: "full" } })).ok).toBe(true);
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
    expect(data.importSite(copy, Infinity)).toBeNull();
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
    // An index that does not let the value go is made again.
    for (const name of names()) sql.exec("DROP INDEX " + name);
    before(sql, "more", `{"m":${lists(1500)},"n":3}`);
    const refuses = (text: string) => {
      if (text.startsWith("UPDATE rows SET data_json") && names().length > 0) throw new Error("held");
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
    // It knows the index before the step, and still makes it again.
    const byField = list({ where: [{ field: "n", value: 3 }], indexes: ["n"] });
    expect(() => again.listRows(byField)).toThrow();
    again.flatten();
    expect(names()).toEqual([]);
    expect(ids(again, list({ where: [{ field: "n", value: 3 }], indexes: ["n"] }))).toEqual(["more"]);
    expect(names()).toEqual(["idx_rows_6e"]);
  }));

it("takes a patch beside a part from before the limit, and nothing new that is as deep", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-patch"), (_, { storage }) => {
    const { sql } = storage;
    const { data } = open(storage);
    const old = JSON.parse(lists(400)) as Json;
    const json = JSON.stringify({ old, n: 1, list: [1] });
    before(sql, "row", json);
    for (const key of ["state", "key"])
      sql.exec("INSERT INTO kv VALUES('shared',?,?,1,1,NULL,'r0')", key, json);
    const kv = (key: string) => (change: KvChange) =>
      data.write({ scope: "shared", key, change, ifMatch: null, by: null });
    const inRow = (change: KvChange) =>
      data.writeRow(
        row("", {
          change:
            change.kind === "patch"
              ? { ...change, id: "row" }
              : { kind: "create", id: "new", data: (change as { value: SiteRow["data"] }).value },
        }),
      );
    const value = {
      row: () => data.getRow("notes", "row")!.data,
      state: () => data.read("shared", "state")!.value,
      key: () => data.read("shared", "key")!.value,
    };
    const problem = { ok: false, reason: "invalid", message: "A value nests at most 100 levels." };
    for (const [name, write] of Object.entries({ row: inRow, state: kv("state"), key: kv("key") })) {
      const now = value[name as keyof typeof value];
      expect(write({ kind: "patch", patch: { n: 2 } }), name).toMatchObject({ ok: true });
      expect(now(), name).toEqual({ old, n: 2, list: [1] });
      // Up to the limit, and not past it: at the top, inside of the older part's place and beside it.
      const at = JSON.parse(lists(99)) as Json;
      expect(write({ kind: "patch", patch: { list: at } }), name).toMatchObject({ ok: true });
      for (const patch of [{ list: [at] }, { old: old }, { deeper: { still: at } }])
        expect(write({ kind: "patch", patch }), name).toEqual(problem);
      expect(now(), name).toEqual({ old, n: 2, list: at });
      // A full write obeys the limit, also with the older part in it.
      expect(write({ kind: "put", value: { old, n: 3 } }), name).toEqual(problem);
      expect(write({ kind: "patch", patch: { old: null } }), name).toMatchObject({ ok: true });
      expect(now(), name).toEqual({ n: 2, list: at });
    }
  }));

/** So many rows from before the limit. */
const many = (sql: SqlStorage, count: number) =>
  sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?1)
      INSERT INTO rows SELECT 'notes','deep'||i,?2,1,NULL,i,i,'r0' FROM n`,
    count,
    `{"m":${lists(1500)},"n":1}`,
  );

it("reads in line with how many there are, in parts of 250", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-many"), (_, { storage }) => {
    const { sql } = storage;
    const costs: number[] = [];
    for (const count of [100, 1000]) {
      open(storage);
      many(sql, count);
      const { data, cost } = open(storage);
      expect(left(sql)).toBe(Math.max(0, count - 250));
      let parts = 1;
      while (data.flatten()) parts++;
      expect([left(sql), data.deep]).toEqual([0, false]);
      expect(parts).toBeLessThanOrEqual(count / 250 + 1);
      costs.push(cost().reads);
      sql.exec("DELETE FROM rows");
    }
    console.log("DEPTH 100 and 1,000 older rows, rows read:", costs.join());
    expect(costs[1]).toBeLessThan(10 * costs[0]!);
    expect(costs[1]).toBeLessThan(10_000);
  }));

it("opens with more of them than one start takes, and its alarm does the others", async () => {
  const site = env.SITE_DO!.getByName("value-depth-alarm");
  await runInDurableObject(site, (_, { storage }) => void many(storage.sql, 600));
  await runInDurableObject(site, async (first, state) => {
    const planned = vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
    const again = new (first.constructor as new (state: DurableObjectState, env: unknown) => typeof first)(
      state,
      env,
    );
    // This start is done, and each part of the others is a run of its own.
    const counts = [left(state.storage.sql)];
    await expect.poll(() => planned.mock.calls.length).toBe(1);
    for (let runs = 0; left(state.storage.sql) > 0 && runs < 5; runs++) {
      await (again as unknown as { alarm(): Promise<void> }).alarm();
      counts.push(left(state.storage.sql));
    }
    expect(counts).toEqual([350, 100, 0]);
    // The last part plans nothing more.
    expect(planned).toHaveBeenCalledTimes(2);
    expect(Number(planned.mock.calls[1]![0])).toBeLessThanOrEqual(Date.now());
    planned.mockRestore();
  });
});

it("keeps what is done when a later one fails, and does not try that one for ever", () =>
  runInDurableObject(env.SITE_DO!.getByName("value-depth-fails"), (_, { storage }) => {
    const { sql } = storage;
    open(storage);
    many(sql, 400);
    sql.exec(
      "CREATE TRIGGER stop BEFORE UPDATE OF data_json ON rows WHEN OLD.id IN ('deep2','deep3') BEGIN SELECT RAISE(ABORT,'not now'); END",
    );
    const { data } = open(storage);
    while (data.flatten());
    expect(left(sql)).toBe(2);
    sql.exec("DROP TRIGGER stop");
    open(storage);
    expect(left(sql)).toBe(0);
  }));

it("changes nothing while the Site moves, and does it when the move is over", async () => {
  const site = env.SITE_DO!.getByName("value-depth-moving");
  await runInDurableObject(site, async (first, state) => {
    const { sql } = state.storage;
    many(sql, 300);
    state.storage.kv.put("move", { siteId: "card", askAt: Date.now() + 60_000 });
    const planned = vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
    const start = () =>
      new (first.constructor as new (state: DurableObjectState, env: unknown) => typeof first)(state, env);
    const moving = start();
    const digest = snapshotDigest((await moving.exportMove())!);
    expect(left(sql)).toBe(300);
    expect(snapshotDigest((await start().exportMove())!)).toBe(digest);
    await (moving as unknown as { alarm(): Promise<void> }).alarm();
    expect(left(sql)).toBe(300);
    // The move failed, so the Site is open again here.
    await (moving as unknown as { setMove(move: null): Promise<void> }).setMove(null);
    expect(Number(planned.mock.calls.at(-1)![0])).toBeLessThanOrEqual(Date.now());
    for (let runs = 0; runs < 2; runs++) await (moving as unknown as { alarm(): Promise<void> }).alarm();
    expect(left(sql)).toBe(0);
    planned.mockRestore();
  });
});
