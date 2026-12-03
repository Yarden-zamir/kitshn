// Cutover: the R2 objects that answer a request on a host that is not the admin host. A `file` or `site` card owns its
// own hostname. The v2 pages and files of `pages.<zone>` and `files.<zone>` keep their addresses (K-1003), so no
// published link breaks at the cutover.
import { cardTarget, isPublic, type CardId } from "@kitshn/core";
import { Schema } from "effect";
import { isLibraryId, objectKey } from "../../core/library.ts";
import * as store from "../db/store.ts";
import { FILE_KIND, FilesData, SITE_KIND, cardPrefix, isRelativePath } from "../plugins/files.ts";
import { loadGraph } from "./graph.ts";
import { pauseModeOf } from "./op.ts";

export type ContentRequest =
  /** A hostname that a card can own, with the raw URL path. */
  | { readonly kind: "host"; readonly hostname: string; readonly pathname: string }
  /** A v2 page or file: the first path segment of `pages.<zone>` or `files.<zone>`, an address name or an item id. */
  | { readonly kind: "page" | "file"; readonly segment: string };

export type ContentAnswer =
  /** The first key that R2 has answers. `contentType` null: use the type that the upload stored. */
  | {
      readonly kind: "objects";
      readonly keys: readonly string[];
      readonly contentType: string | null;
      readonly fileName: string | null;
    }
  /** A card owns the address, but nobody may read it without a login. */
  | { readonly kind: "private" }
  /** No card owns the address. */
  | { readonly kind: "none" };

const NONE: ContentAnswer = { kind: "none" };

/**
 * Known limit: only a public card answers (and none in `lockdown`), because no visitor check runs here yet. Private v2
 * pages and files, and private cards behind their own Access app, answer `private`. Revisit when the reconciler is on
 * and the Worker can check the Access token of a card's own app.
 */
function readable(sql: SqlStorage, cardId: string): boolean {
  const graph = loadGraph(sql);
  const id = cardId as CardId;
  return graph.cards.has(id) && isPublic(graph, cardTarget(id)) && pauseModeOf(sql) !== "lockdown";
}

/** The keys of a site path: the object itself, and `index.html` for a folder or a path without an extension. */
function siteKeys(prefix: string, pathname: string): string[] {
  let path: string;
  try {
    path = decodeURIComponent(pathname.slice(1));
  } catch {
    return [];
  }
  if (path === "" || path.endsWith("/")) path += "index.html";
  if (!isRelativePath(path)) return [];
  const last = path.slice(path.lastIndexOf("/") + 1);
  return last.includes(".") ? [`${prefix}${path}`] : [`${prefix}${path}`, `${prefix}${path}/index.html`];
}

function hostContent(sql: SqlStorage, hostname: string, pathname: string): ContentAnswer {
  const rows = sql
    .exec<{ id: string }>(
      "SELECT id FROM cards WHERE kind IN (?, ?) AND lower(json_extract(body, '$.hostname')) = ?",
      FILE_KIND,
      SITE_KIND,
      hostname.toLowerCase(),
    )
    .toArray();
  if (rows.length > 1) throw new Error(`Several cards claim ${hostname}.`);
  const [row] = rows;
  if (row === undefined) return NONE;
  const card = store.getCard(sql, row.id);
  if (card === null) throw new Error(`The card ${row.id} went away during the read.`);
  if (!readable(sql, card.id)) return { kind: "private" };
  const data = Schema.decodeUnknownSync(FilesData)(card.body);
  const prefix = cardPrefix(card.id as CardId);
  if (card.kind === SITE_KIND)
    return { kind: "objects", keys: siteKeys(prefix, pathname), contentType: null, fileName: null };
  if (data.name === undefined) throw new Error(`The file card ${card.id} has no name.`);
  return { kind: "objects", keys: [`${prefix}${data.name}`], contentType: null, fileName: data.name };
}

type LibraryRow = {
  id: string;
  kind: string;
  file_name: string | null;
  content_type: string;
  current_slot: number;
};

/** A v2 page or file, read from the v2 tables that the importer keeps. A store without them never had one. */
function libraryContent(sql: SqlStorage, kind: "page" | "file", segment: string): ContentAnswer {
  const hasLibrary =
    sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('library', 'library_addresses')")
      .toArray().length === 2;
  if (!hasLibrary) return NONE;
  const id = isLibraryId(segment)
    ? segment
    : sql
        .exec<{ item_id: string }>(
          "SELECT item_id FROM library_addresses WHERE kind = ? AND name = ?",
          kind,
          segment,
        )
        .toArray()[0]?.item_id;
  if (id === undefined) return NONE;
  const [row] = sql
    .exec<LibraryRow>("SELECT id, kind, file_name, content_type, current_slot FROM library WHERE id = ?", id)
    .toArray();
  if (row === undefined || row.kind !== kind) return NONE;
  if (!readable(sql, row.id)) return { kind: "private" };
  const key = objectKey({ id: row.id, kind, fileName: row.file_name, slot: row.current_slot === 1 ? 1 : 0 });
  return {
    kind: "objects",
    keys: [key],
    contentType: kind === "page" ? "text/html; charset=utf-8" : row.content_type,
    fileName: kind === "file" ? row.file_name : null,
  };
}

export function resolveContent(sql: SqlStorage, request: ContentRequest): ContentAnswer {
  return request.kind === "host"
    ? hostContent(sql, request.hostname, request.pathname)
    : libraryContent(sql, request.kind, request.segment);
}
