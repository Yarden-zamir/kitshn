import { createHash } from "node:crypto";
import { SLUG_PATTERN, type SiteIndex, type RowListQuery } from "@kitshn/core/active-site";
import type { SiteSql } from "./site-data.ts";
import { fieldSql } from "./site-pagination.ts";

// Keep at most 64 bytes of each text key, including JSON arrays and objects. Numbers stay
// numeric so SQLite's integer/real equality still holds. The original predicates break ties.
const prefix = (value: string) => `substr(CAST(${value} AS BLOB),1,64)`;
function key(field: string) {
  const value = fieldSql(field);
  return `CASE WHEN typeof(${value})='text' THEN ${prefix(value)} ELSE ${value} END`;
}
function nameOf({ collection, where, sort }: SiteIndex) {
  return (
    "site_compound_" +
    createHash("sha256")
      .update(JSON.stringify([collection, where, sort]))
      .digest("hex")
  );
}
function collectionSql(collection: string) {
  if (!SLUG_PATTERN.test(collection)) throw new Error("Invalid collection");
  return `collection = '${collection}'`;
}

export function syncIndexes(sql: SiteSql, indexes: readonly SiteIndex[]) {
  const desired = new Map(indexes.map((index) => [nameOf(index), index]));
  const current = sql.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='rows' AND name GLOB 'site_compound_*'",
  );
  for (const { name } of current) {
    if (!desired.delete(name) && /^site_compound_[a-f0-9]{64}$/.test(name)) sql.all("DROP INDEX " + name);
  }
  for (const [name, { collection, where, sort }] of desired) {
    const order = sort === "createdAt" ? "created_at" : "updated_at";
    sql.all(
      `CREATE INDEX ${name} ON rows (${where.map(key).join(", ")}, ${order} DESC, id DESC) WHERE ${collectionSql(collection)}`,
    );
  }
}

export function compoundFilter(sql: SiteSql, query: RowListQuery) {
  const match = query.compoundIndexes?.find(
    (index) =>
      index.sort === query.sort.by &&
      index.where.every((field) => query.where.some((condition) => field === condition.field)),
  );
  if (!match) return null;
  const name = nameOf({ ...match, collection: query.collection });
  // Never issue INDEXED BY against an absent index. A failed install or a late configuration
  // notification must affect cost alone. No await separates this check from the page read.
  if (!sql.all("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", name).length) return null;
  const conditions = [collectionSql(query.collection)];
  const bindings: (string | number)[] = [];
  for (const field of match.where) {
    const { value } = query.where.find((condition) => field === condition.field)!;
    if (value === null) conditions.push(key(field) + " IS NULL");
    else {
      conditions.push(key(field) + " = " + (typeof value === "string" ? prefix("?") : "?"));
      bindings.push(typeof value === "boolean" ? Number(value) : value);
    }
  }
  return { name, conditions, bindings };
}
