// Cutover: the R2 objects that answer a request on a host that is not the admin host. A `file` or `site` card owns its
// own hostname. The v2 pages and files of `pages.<zone>` and `files.<zone>` keep their addresses (K-1003), so no
// published link breaks at the cutover.
import { cardTarget, effectiveAudience, everyoneViews, type CardId } from "@kitshn/core";
import { Option, Schema } from "effect";
import { isLibraryId, objectKey } from "./library.ts";
import * as store from "../db/store.ts";
import type { ContentLogin } from "../plugins/cf-access.ts";
import { FILE_KIND, SITE_KIND } from "../shared/kinds.ts";
import { FilesData, cardPrefix } from "../plugins/files.ts";
import { isRelativePath } from "../shared/paths.ts";
import { loadGraph } from "./graph.ts";
import { pauseModeOf } from "./op.ts";

export type ContentRequest =
  /** A hostname that a card can own, with the raw URL path. */
  | { readonly kind: "host"; readonly hostname: string; readonly pathname: string }
  /** A v2 page or file: the first path segment of `pages.<zone>` or `files.<zone>`, an address name or an item id. */
  | { readonly kind: "page" | "file"; readonly segment: string };

export type ContentAnswer =
  /**
   * The first key that R2 has answers. `contentType` null: use the type that the upload stored. `public`: anyone may
   * read it, so a shared cache may keep it; a private answer must stay out of every shared cache.
   */
  | {
      readonly kind: "objects";
      readonly keys: readonly string[];
      readonly contentType: string | null;
      readonly fileName: string | null;
      readonly public: boolean;
    }
  /** A card owns the address, but nobody may read it without a login. */
  | { readonly kind: "private" }
  /** No card owns the address. */
  | { readonly kind: "none" }
  /** The cards of the address are broken (two claim it, or a body does not decode); the reason goes to the log. */
  | { readonly kind: "broken"; readonly reason: string };

const NONE: ContentAnswer = { kind: "none" };

/**
 * K-110: the `meta` key of the last "Sign out everywhere", in milliseconds. The v2 Worker wrote the same key, so a v2
 * sign-out still holds after the import. A content login from before it counts as anonymous (K-1004).
 */
export const SIGNED_OUT_KEY = "signed_out_at";

/** K-110: the last "Sign out everywhere", in ms; 0 when there was none. */
export const signedOutAt = (sql: SqlStorage) => Number(store.getMeta(sql, SIGNED_OUT_KEY) ?? 0);

/** Who asks for content: the person that the Worker verified from an Access token, or null for an anonymous visitor. */
export interface ContentViewer {
  readonly login: ContentLogin | null;
  readonly now: number;
}

/**
 * A card that everyone views answers anyone, except in `lockdown`. A private card answers a person who holds it in full (no op list,
 * no Ask) while the Pause mode is off. A Wire that needs a passkey opens only to a login of the passkey app.
 */
function readable(sql: SqlStorage, cardId: string, viewer: ContentViewer): "public" | "private" | false {
  const graph = loadGraph(sql);
  const id = cardId as CardId;
  if (!graph.cards.has(id)) return false;
  const pauseMode = pauseModeOf(sql);
  const audience = effectiveAudience(graph, cardTarget(id), viewer.now);
  if (everyoneViews(audience) && pauseMode !== "lockdown") return "public";
  const { login } = viewer;
  if (login === null || pauseMode !== "off") return false;
  if (login.issuedAt * 1000 < signedOutAt(sql)) return false;
  const email = login.email.toLowerCase();
  const holds = audience.grants.some(
    (grant) =>
      grant.verifier === "person" &&
      grant.externalId === email &&
      grant.ops === null &&
      grant.asks === null &&
      (!grant.needsPasskey || login.passkey),
  );
  return holds ? "private" : false;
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

function hostContent(
  sql: SqlStorage,
  hostname: string,
  pathname: string,
  viewer: ContentViewer,
): ContentAnswer {
  const rows = sql
    .exec<{ id: string }>(
      "SELECT id FROM cards WHERE kind IN (?, ?) AND lower(json_extract(body, '$.hostname')) = ?",
      FILE_KIND,
      SITE_KIND,
      hostname.toLowerCase(),
    )
    .toArray();
  if (rows.length > 1) return { kind: "broken", reason: `several cards claim ${hostname}` };
  const [row] = rows;
  if (row === undefined) return NONE;
  const card = store.getCard(sql, row.id);
  if (card === null) return NONE;
  const access = readable(sql, card.id, viewer);
  if (access === false) return { kind: "private" };
  const data = Option.getOrNull(Schema.decodeUnknownOption(FilesData)(card.body));
  if (data === null) return { kind: "broken", reason: `the card ${card.id} has a body that is no file data` };
  const prefix = cardPrefix(card.id as CardId);
  const objects = { contentType: null, public: access === "public" } as const;
  if (card.kind === SITE_KIND)
    return { kind: "objects", keys: siteKeys(prefix, pathname), fileName: null, ...objects };
  // A file card with no upload yet has nothing to serve.
  if (data.name === undefined) return { kind: "objects", keys: [], fileName: null, ...objects };
  return { kind: "objects", keys: [`${prefix}${data.name}`], fileName: data.name, ...objects };
}

type LibraryRow = {
  id: string;
  kind: string;
  file_name: string | null;
  content_type: string;
  current_slot: number;
};

/** A v2 page or file, read from the v2 tables that the importer keeps. A store without them never had one. */
function libraryContent(
  sql: SqlStorage,
  kind: "page" | "file",
  segment: string,
  viewer: ContentViewer,
): ContentAnswer {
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
  const access = readable(sql, row.id, viewer);
  if (access === false) return { kind: "private" };
  const key = objectKey({ id: row.id, kind, fileName: row.file_name, slot: row.current_slot === 1 ? 1 : 0 });
  return {
    kind: "objects",
    keys: [key],
    contentType: kind === "page" ? "text/html; charset=utf-8" : row.content_type,
    fileName: kind === "file" ? row.file_name : null,
    public: access === "public",
  };
}

export function resolveContent(
  sql: SqlStorage,
  request: ContentRequest,
  viewer: ContentViewer,
): ContentAnswer {
  return request.kind === "host"
    ? hostContent(sql, request.hostname, request.pathname, viewer)
    : libraryContent(sql, request.kind, request.segment, viewer);
}

/**
 * The AUD tags of every Access app that the reconciler applied or the importer adopted (pages, files and card apps).
 * The Worker accepts a content JWT of any of them; `readable` then decides by the proven email alone.
 */
export function accessAudiences(sql: SqlStorage): string[] {
  return sql
    .exec<{ aud: string }>(
      `SELECT DISTINCT json_extract(applied, '$.aud') AS aud FROM cf_objects
       WHERE json_type(applied, '$.aud') = 'text' AND json_extract(applied, '$.aud') != '' ORDER BY aud`,
    )
    .toArray()
    .map((row) => row.aud);
}
