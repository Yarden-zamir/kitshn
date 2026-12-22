import { storageKey } from "../db/cost.ts";
import { hasTable, putMeta } from "../db/store.ts";
import { publishedKey } from "./site-file.ts";
/** A page or a file in R2 (sections 10 and 11). The card on the map is the resource with the same id. */
export interface LibraryItem {
  readonly id: string;
  readonly kind: "page" | "file";
  readonly title: string;
  /** The file name in the address of a file; null for a page. */
  readonly fileName: string | null;
  readonly thread: string | null;
  readonly machine: string | null;
  readonly size: number;
  readonly contentType: string;
  readonly createdAt: number;
  /** K-1117: the slot in R2 whose bytes serve now. */
  readonly slot: 0 | 1;
}

const libraries = new WeakMap<SqlStorage, boolean>();
export function hasLibrary(sql: SqlStorage) {
  const key = storageKey(sql);
  const known = libraries.get(key);
  if (known !== undefined) return known;
  const present = hasTable(sql, "library") && hasTable(sql, "library_addresses");
  libraries.set(key, present);
  return present;
}

/** Only imported files have a library row. A new installation has no library tables. */
function libraryFile(sql: SqlStorage, id: string) {
  if (!hasLibrary(sql)) return null;
  const row = sql
    .exec<{ file_name: string | null; current_slot: number }>(
      "SELECT file_name,current_slot FROM library WHERE id=? AND kind='file'",
      id,
    )
    .toArray()[0];
  if (!row) return null;
  if (!row.file_name) throw new Error("Missing library file name.");
  if (row.current_slot !== 0 && row.current_slot !== 1) throw new Error("Invalid file slot.");
  return { id, kind: "file" as const, fileName: row.file_name, slot: row.current_slot as 0 | 1 };
}

export function singleFileKey(sql: SqlStorage, id: string, fileName: string) {
  const item = libraryFile(sql, id);
  const key = slotKey({ id, kind: "file", fileName }, item?.fileName === fileName ? item.slot : 0);
  return item ? key : publishedKey(sql, id, key);
}

export const isLibraryCard = (sql: SqlStorage, id: string) =>
  hasLibrary(sql) && sql.exec("SELECT 1 FROM library WHERE id=?", id).toArray().length > 0;

export function libraryAliases(sql: SqlStorage, id: string) {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM library_addresses WHERE kind='file' AND item_id=? ORDER BY rowid",
      id,
    )
    .toArray()
    .map((row) => row.name);
}

/** K-1117. Reserve the inactive slot in the caller until the stream finishes, then switch in one write. */
export function libraryUpload(sql: SqlStorage, id: string, host: string | null) {
  // An import can add the optional tables after a preview. Revalidate absence on a
  // write path without repeating the catalog scan for every content request.
  const key = storageKey(sql);
  if (libraries.get(key) === false && sql.exec("PRAGMA table_info(library)").toArray().length)
    libraries.delete(key);
  const item = libraryFile(sql, id);
  if (!item) return null;
  // Legacy files start at revision zero. A preview must not change the optional imported schema.
  const hasRevision = () =>
    sql
      .exec("PRAGMA table_info(library)")
      .toArray()
      .some((column) => column["name"] === "file_revision");
  const predecessor = () =>
    sql
      .exec<{ revision: number }>(
        `SELECT ${hasRevision() ? "file_revision" : "0"} AS revision FROM library
         WHERE id=? AND kind='file' AND file_name=? AND current_slot=?`,
        id,
        item.fileName,
        item.slot,
      )
      .toArray()[0]?.revision;
  const revision = predecessor();
  if (
    revision === undefined ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision >= Number.MAX_SAFE_INTEGER
  )
    throw new Error("Invalid library file revision.");
  const next = item.slot === 0 ? 1 : 0;
  // K-1120. A rename reinserted even a reclaimed alias with the newest rowid.
  const alias =
    sql
      .exec<{ name: string }>(
        "SELECT name FROM library_addresses WHERE kind='file' AND item_id=? ORDER BY rowid DESC LIMIT 1",
        id,
      )
      .toArray()[0]?.name ?? id;
  return {
    revision,
    isCurrent: () => predecessor() === revision,
    fileName: item.fileName,
    key: slotKey(item, next),
    ...(host
      ? { address: `https://${host}/${encodeURIComponent(alias)}/${encodeURIComponent(item.fileName)}` }
      : {}),
    activate(size: number, contentType: string) {
      if (!hasRevision())
        sql.exec(
          "ALTER TABLE library ADD COLUMN file_revision INTEGER NOT NULL DEFAULT 0 CHECK (file_revision >= 0)",
        );
      // The optional library predates the page triggers. A custom hostname must
      // follow its active slot in the same commit, also after a lost reply.
      putMeta(sql, "pages_dirty", "1");
      // rowsWritten includes the library_previous index as well as the matching primary key.
      return (
        sql.exec(
          `UPDATE library SET file_revision=file_revision+1, previous_size=size, previous_type=content_type, current_slot=?, content_type=?, size=?
           WHERE id=? AND kind='file' AND file_name=? AND current_slot=? AND file_revision=?`,
          next,
          contentType,
          size,
          id,
          item.fileName,
          item.slot,
          revision,
        ).rowsWritten > 0
      );
    },
  };
}

/** The address that an imported page or file keeps on the library host of its kind. */
export function libraryAddress(sql: SqlStorage, id: string, zone: string | null) {
  if (!zone || !hasLibrary(sql)) return null;
  const item = sql
    .exec<{ kind: string; name: string; file_name: string | null }>(
      `SELECT l.kind, l.file_name, coalesce((SELECT name FROM library_addresses a
         WHERE a.kind=l.kind AND a.item_id=l.id ORDER BY a.rowid DESC LIMIT 1), l.id) AS name FROM library l WHERE l.id=?`,
      id,
    )
    .toArray()[0];
  if (!item) return null;
  const file = item.kind === "file" ? "/" + encodeURIComponent(item.file_name ?? "") : "";
  return `https://${item.kind}s.${zone}/${encodeURIComponent(item.name)}${file}`;
}

export const isLibraryId = (id: string) => /^[23456789abcdefghjkmnpqrstuvwxyz]{20}$/.test(id);

/**
 * The R2 key of the current bytes of an item. K-1117: an item has two slots; an update writes the slot that is not
 * current, and a restore only switches `slot`, so a failed upload never touches the bytes that serve.
 */
export const objectKey = (item: Pick<LibraryItem, "id" | "kind" | "fileName" | "slot">) =>
  slotKey(item, item.slot);

export const slotKey = (item: Pick<LibraryItem, "id" | "kind" | "fileName">, slot: 0 | 1) => {
  const base = item.kind === "page" ? `pages/${item.id}.html` : `files/${item.id}/${item.fileName ?? ""}`;
  return slot === 0 ? base : `${base}.1`;
};
/** The HTML page header of the T3 render route: an opaque origin with scripts, so a page reads no cookie. */
export const contentSecurityPolicy = (adminHosts: ReadonlyArray<string>) =>
  // Only the map may frame a page or a file (its live previews), so no other site can overlay one.
  `sandbox allow-scripts allow-forms allow-popups allow-downloads; frame-ancestors 'self' ${adminHosts.map((host) => `https://${host}`).join(" ")}`;
