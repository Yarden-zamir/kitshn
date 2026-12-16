import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import {
  FIELD_PATTERN,
  MAX_ROW_CURSOR_LENGTH,
  ROW_ID_PATTERN,
  type Json,
  type RowListQuery,
  type SiteRow,
} from "@kitshn/core/active-site";

export function fieldSql(field: string): string {
  if (!FIELD_PATTERN.test(field)) throw new Error(`${JSON.stringify(field)} is not a field name.`);
  return `json_extract(data_json, '$.${field}')`;
}

interface PageRange {
  readonly orderBy: string;
  /** Append to the authorized WHERE clause for the page only, excluding any total. */
  readonly after: string;
  readonly bindings: (number | string)[];
}

interface RowPagination {
  readonly ranges: readonly PageRange[];
  /** Pass the last row actually returned, including when the byte limit shortened the page. */
  cursorFor(row: SiteRow): string;
}

export function rowPagination(
  query: RowListQuery,
  source: { epoch(issue: boolean): string | undefined; lookup(id: string): SiteRow | null },
): RowPagination | { readonly problem: string } {
  const { by, dir } = query.sort;
  const field = typeof by === "object";
  const column = field ? fieldSql(by.field) : by === "createdAt" ? "created_at" : "updated_at";
  const asc = dir === "asc";
  const order = asc ? "ASC" : "DESC";
  const orderBy = `${column} ${order}, id ${order}`;

  // Sign with a private per-site key. Authorize reads independently on every request.
  let secret: string | undefined;
  function encode(id: string, key: Json): string {
    const filters = query.where
      .map(({ field, value }) => JSON.stringify([field, typeof value === "boolean" ? Number(value) : value]))
      .sort();
    const view = [query.collection, filters, query.scope, query.principalId, column, dir];
    const hash = createHmac("sha256", (secret ??= source.epoch(true)!))
      .update(JSON.stringify([view, id, key]))
      .digest("base64url");
    // Re-read mutable keys so a move requires a restart. Keep JSON values out of URLs.
    return Buffer.from(JSON.stringify(by === "createdAt" ? [id, key, hash] : [id, hash])).toString(
      "base64url",
    );
  }
  function sortKey(row: SiteRow): Json {
    if (!field) return row[by];
    return Object.hasOwn(row.data, by.field) ? (row.data[by.field] ?? null) : null;
  }
  function cursorFor(row: SiteRow): string {
    return encode(row.id, sortKey(row));
  }

  const page = { cursorFor };
  if (query.cursor === null) return { ...page, ranges: [{ orderBy, after: "", bindings: [] }] };

  const invalid = { problem: "Invalid cursor for this list. Restart from the first page without a cursor." };
  if (query.cursor.length > MAX_ROW_CURSOR_LENGTH) return invalid;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
  } catch {
    return invalid;
  }
  if (!Array.isArray(decoded) || (decoded.length !== 3 && decoded.length !== 2)) return invalid;
  const id: unknown = decoded[0];
  let key = decoded[1] as Json;
  if (typeof id !== "string" || !ROW_ID_PATTERN.test(id) || key === undefined) return invalid;
  secret = source.epoch(false);
  if (!secret) return invalid;
  if (decoded.length === 2) {
    if (by === "createdAt") return invalid;
    const row = source.lookup(id);
    if (
      !row ||
      (query.scope === "own" && (query.principalId === null || row.createdBy !== query.principalId))
    )
      return invalid;
    key = sortKey(row);
  }
  if (!field && typeof key !== "number") return invalid;
  if (encode(id, key) !== query.cursor) return invalid;

  const cmp = asc ? ">" : "<";
  if (!field && typeof key === "number")
    return { ...page, ranges: [{ orderBy, after: `(${column}, id) ${cmp} (?, ?)`, bindings: [key, id] }] };

  // Without an expression index a single scan is cheaper than separate ranges.
  if (field && !query.indexes.includes(by.field)) {
    if (key === null) {
      const tie = `(${column} IS NULL AND id ${cmp} ?)`;
      const after = asc ? `(${tie} OR ${column} IS NOT NULL)` : tie;
      return { ...page, ranges: [{ orderBy, after, bindings: [id] }] };
    }
    const tuple = `(${column}, id) ${cmp} (json_extract(?, '$'), ?)`;
    const after = asc ? tuple : `(${tuple} OR ${column} IS NULL)`;
    return { ...page, ranges: [{ orderBy, after, bindings: [JSON.stringify(key), id] }] };
  }

  // Separate equal keys, the strict range and trailing NULLs. SQLite cannot seek a
  // tuple comparison on a JSON expression index. Visit later ranges only if needed.
  const ranges: PageRange[] = [];
  // Ordering by a constant JSON expression still makes SQLite sort all remaining ties.
  const tied = `id ${order}`;
  if (key === null) {
    ranges.push({ orderBy: tied, after: `${column} IS NULL AND id ${cmp} ?`, bindings: [id] });
    if (asc) ranges.push({ orderBy, after: `${column} IS NOT NULL`, bindings: [] });
  } else {
    const value = JSON.stringify(key);
    const bound = "json_extract(?, '$')";
    ranges.push({ orderBy: tied, after: `${column} = ${bound} AND id ${cmp} ?`, bindings: [value, id] });
    ranges.push({ orderBy, after: `${column} ${cmp} ${bound}`, bindings: [value] });
    if (!asc) ranges.push({ orderBy: tied, after: `${column} IS NULL`, bindings: [] });
  }
  return { ...page, ranges };
}
