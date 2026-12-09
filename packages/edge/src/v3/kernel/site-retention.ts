// Undo-safe deletion of Active Site data. Deleting a `site` card keeps its `SiteDO` and its R2 uploads for
// `SITE_RETENTION_MS`, so `change.undo` brings the card back with all its rows, keys and files. A marker in
// `plugin_kv` (kind `deleted-sites`, one row per card) holds when the card went; the kernel alarm purges after that.
import { SITE_KIND } from "../shared/kinds.ts";
import * as store from "../db/store.ts";

export const DELETED_SITES_KIND = "deleted-sites";
export const SITE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface DeletedSite {
  readonly cardId: string;
  readonly deletedAt: number;
}

/** A site card that holds an `active` key may have data in a `SiteDO`; a plain static site never made one. */
const mayHoldData = (card: store.Card) =>
  card.kind === SITE_KIND && typeof card.body === "object" && card.body !== null && "active" in card.body;

/**
 * Every card write calls this (`Writer.card`, and the preview teardown that deletes without a Writer): a site card
 * that goes gets a marker, and a site card that comes back (Undo) loses it, so its data is never purged.
 */
export function trackSiteCard(
  sql: SqlStorage,
  cardId: string,
  before: store.Card | null,
  next: store.Card | null,
  now: number,
): void {
  if (before !== null && next === null && mayHoldData(before))
    store.putPluginKv(
      sql,
      DELETED_SITES_KIND,
      cardId,
      new TextEncoder().encode(JSON.stringify({ deletedAt: now })).buffer as ArrayBuffer,
    );
  else if (before === null && next !== null && next.kind === SITE_KIND)
    store.deletePluginKv(sql, DELETED_SITES_KIND, cardId);
}

/** The deleted sites that wait for their purge. A marker that does not decode counts as deleted long ago. */
export function deletedSites(sql: SqlStorage): DeletedSite[] {
  return sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      DELETED_SITES_KIND,
    )
    .toArray()
    .map((row) => {
      let deletedAt = 0;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(row.blob)) as { deletedAt?: unknown };
        if (typeof parsed.deletedAt === "number" && Number.isFinite(parsed.deletedAt))
          deletedAt = parsed.deletedAt;
      } catch {
        // Purged at the next alarm.
      }
      return { cardId: row.scope_key, deletedAt };
    });
}

/** When the next purge is due, or null with no deleted site. */
export function nextSitePurge(sql: SqlStorage): number | null {
  const times = deletedSites(sql).map((site) => site.deletedAt + SITE_RETENTION_MS);
  return times.length === 0 ? null : Math.min(...times);
}

export const forgetDeletedSite = (sql: SqlStorage, cardId: string) =>
  store.deletePluginKv(sql, DELETED_SITES_KIND, cardId);
