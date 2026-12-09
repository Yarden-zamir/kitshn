// Undo-safe deletion of Active Site data. Deleting a `site` card keeps its `SiteDO` and its R2 uploads for
// `SITE_RETENTION_MS`, so `change.undo` brings the card back with all its rows, keys and files. A marker in
// `plugin_kv` (kind `deleted-sites`, one row per card) holds when the card went; the kernel alarm purges after that.
import { activeConfigOf } from "@kitshn/core/active-site";
import { workloadDriver } from "@kitshn/core/client";
import * as store from "../db/store.ts";

export const DELETED_SITES_KIND = "deleted-sites";
export const SITE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface DeletedSite {
  readonly cardId: string;
  readonly deletedAt: number;
  readonly hadLive: boolean;
}

/**
 * Every card write calls this (`Writer.card`, and the preview teardown that deletes without a Writer): any deleted
 * site card gets a marker (even if its `active` config was removed before delete so old DO/R2 data is never orphaned),
 * and a site card that comes back (Undo) loses the marker so its data is never purged.
 */
export function trackSiteCard(
  sql: SqlStorage,
  cardId: string,
  before: store.Card | null,
  next: store.Card | null,
  now: number,
): void {
  if (before !== null && next === null && workloadDriver(before) === "site")
    store.putPluginKv(
      sql,
      DELETED_SITES_KIND,
      cardId,
      new TextEncoder().encode(
        JSON.stringify({ deletedAt: now, hadLive: activeConfigOf(before)?.live === true }),
      ).buffer as ArrayBuffer,
    );
  else if (before === null && next !== null && workloadDriver(next) === "site")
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
      let hadLive = false;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(row.blob)) as {
          deletedAt?: unknown;
          hadLive?: unknown;
        };
        if (typeof parsed.deletedAt === "number" && Number.isFinite(parsed.deletedAt))
          deletedAt = parsed.deletedAt;
        if (parsed.hadLive === true) hadLive = true;
      } catch {
        // Purged at the next alarm.
      }
      return { cardId: row.scope_key, deletedAt, hadLive };
    });
}

/** When the next purge is due, or null with no deleted site. */
export function nextSitePurge(sql: SqlStorage): number | null {
  const times = deletedSites(sql).map((site) => site.deletedAt + SITE_RETENTION_MS);
  return times.length === 0 ? null : Math.min(...times);
}

export const forgetDeletedSite = (sql: SqlStorage, cardId: string) =>
  store.deletePluginKv(sql, DELETED_SITES_KIND, cardId);
