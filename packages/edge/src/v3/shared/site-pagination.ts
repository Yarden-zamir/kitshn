import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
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

interface RowPagination {
  /** Append to the authorized WHERE clause for the page only, excluding any total. */
  readonly after: string;
  readonly bindings: (number | string)[];
  readonly orderBy: string;
  /** Pass the last row actually returned, including when the byte limit shortened the page. */
  cursorFor(row: SiteRow): string;
}

export function rowPagination(
  query: RowListQuery,
  source: { epoch(): string; lookup(id: string): SiteRow | null },
): RowPagination | { readonly problem: string } {
  const { by, dir } = query.sort;
  const field = typeof by === "object";
  const column = field ? fieldSql(by.field) : by === "createdAt" ? "created_at" : "updated_at";
  const asc = dir === "asc";
  const order = asc ? "ASC" : "DESC";
  const orderBy = `${column} ${order}, id ${order}`;

  // A checksum binds the boundary to the view. Authorization still runs on every request.
  function encode(id: string, key: Json): string {
    const filters = query.where
      .map(({ field, value }) => JSON.stringify([field, typeof value === "boolean" ? Number(value) : value]))
      .sort();
    const view = [source.epoch(), query.collection, filters, query.scope, query.principalId, column, dir];
    const hash = createHash("sha256")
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

  const page = { orderBy, cursorFor };
  if (query.cursor === null) return { ...page, after: "", bindings: [] };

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

  // SQLite sorts NULL first in ascending order, but tuple comparisons with NULL yield NULL.
  if (key === null) {
    const tied = `(${column} IS NULL AND id ${asc ? ">" : "<"} ?)`;
    const after = asc ? `(${tied} OR ${column} IS NOT NULL)` : tied;
    return { ...page, after, bindings: [id] };
  }
  // Decode JSON in SQLite exactly as for data_json (including booleans and numeric affinity).
  const bound = field ? "json_extract(?, '$')" : "?";
  const tuple = `(${column}, id) ${asc ? ">" : "<"} (${bound}, ?)`;
  const after = field && !asc ? `(${tuple} OR ${column} IS NULL)` : tuple;
  return { ...page, after, bindings: [typeof key === "number" && !field ? key : JSON.stringify(key), id] };
}
