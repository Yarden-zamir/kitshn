import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";
import { changeReference, operationReference, readOnce } from "./operation-references.ts";

function requests() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE request_operation_refs(parent TEXT PRIMARY KEY, projection TEXT NOT NULL)");
  db.exec(`INSERT INTO request_operation_refs VALUES('a','{"intent":"first"}'),('b','{"intent":"other"}')`);
  const read: unknown[] = [];
  const sql = {
    exec(text: string, ...values: SQLInputValue[]) {
      if (text.startsWith("SELECT")) read.push(values[0]);
      const rows = db.prepare(text).all(...values);
      return { toArray: () => rows };
    },
  } as unknown as SqlStorage;
  return { sql, read, intent: (id: string) => operationReference(sql, id)?.intent };
}

it("reads each request once for a loop, also one that is not there", () => {
  const { sql, read, intent } = requests();
  const all = readOnce(sql, () => ["a", "b", "a", "c", "c", "a"].map(intent));
  expect(all).toEqual(["first", "other", "first", undefined, undefined, "first"]);
  expect(read).toEqual(["a", "b", "c"]);
});

it("sees a change in the middle of the loop", () => {
  const { sql, intent } = requests();
  const seen = readOnce(sql, () => {
    const before = intent("a");
    // A loop inside the loop keeps the same requests.
    readOnce(sql, () => changeReference(sql, "a", "json_set(projection,'$.intent',?)", "second"));
    return [before, intent("a"), intent("b")];
  });
  expect(seen).toEqual(["first", "second", "other"]);
});

it("keeps nothing after the loop, also when it fails", () => {
  const { sql, read, intent } = requests();
  readOnce(sql, () => intent("a"));
  expect(() =>
    readOnce(sql, () => {
      intent("a");
      throw new Error("stop");
    }),
  ).toThrow("stop");
  sql.exec(`UPDATE request_operation_refs SET projection='{"intent":"later"}' WHERE parent='a'`);
  expect([intent("a"), intent("a")]).toEqual(["later", "later"]);
  expect(read).toEqual(["a", "a", "a", "a"]);
});
