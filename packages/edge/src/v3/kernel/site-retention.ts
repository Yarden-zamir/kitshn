// Undo-safe deletion of Active Site data. Deleting a `site` card keeps its `SiteDO` and its R2 uploads for
// `SITE_RETENTION_MS`, so `change.undo` brings the card back with all its rows, keys and files. A marker in
// `plugin_kv` (kind `deleted-sites`, one row per card) holds when the card went and its live release, whose row SQLite
// deletes with the card. The kernel alarm purges after that.
import { activeConfigOf, hasSiteSockets } from "@kitshn/core/active-site";
import { machinePlace, workloadDriver, type CardId } from "@kitshn/core/client";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { VIEW_MS, activeSiteRevision, pruneAt, routeEvidence, type ReleaseRow } from "./release-store.ts";

export const DELETED_SITES_KIND = "deleted-sites";
// The edge purge cannot erase site.db or the release directory on a machine.
const MACHINE_SITE_IDS = "machine-site-ids";
export const SITE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** All drivers share the card id. Only Undo can reclaim one that still owns Site data. */
export function reservedSiteId(sql: SqlStorage, id: string) {
  return (
    activeSiteRevision(sql, id) !== null ||
    store.getPluginKv(sql, DELETED_SITES_KIND, id) !== null ||
    store.getPluginKv(sql, MACHINE_SITE_IDS, id) !== null
  );
}

/** The live release without its list of files. That list is long, and only the page of the next release compares it. */
const KEPT = [
  "revision",
  "card_id",
  "caller",
  "request_id",
  "manifest",
  "state",
  "current",
  "plan",
  "activated",
  "socket",
  "routed_at",
  "data_ready",
] as const satisfies readonly Exclude<keyof ReleaseRow, "files">[];
type KeptRelease = Pick<ReleaseRow, (typeof KEPT)[number]>;

export interface DeletedSite {
  readonly cardId: string;
  readonly deletedAt: number;
  readonly hadLive: boolean;
  readonly retryAt: number | null;
}

/**
 * Every card write calls this (`Writer.card`, and the preview teardown that deletes without a Writer): any deleted
 * site card gets a marker (even if its `active` config was removed before delete so old DO/R2 data is never orphaned),
 * and a site card that comes back (Undo) loses the marker so its data is never purged. A delete calls it before the row
 * of the card goes, and Undo after that row is back, because the release row belongs to it.
 */
export function trackSiteCard(
  sql: SqlStorage,
  cardId: string,
  before: store.Card | null,
  next: store.Card | null,
  now: number,
): void {
  if (before !== null && next === null && workloadDriver(before) === "site") {
    if (machinePlace(before)) store.putPluginKv(sql, MACHINE_SITE_IDS, cardId, new ArrayBuffer(0));
    const release = sql
      .exec<KeptRelease>(`SELECT ${KEPT.join()} FROM site_releases WHERE card_id=? AND current=1`, cardId)
      .toArray()[0];
    const hadLive = hasSiteSockets(activeConfigOf(before));
    store.putPluginKv(
      sql,
      DELETED_SITES_KIND,
      cardId,
      new TextEncoder().encode(JSON.stringify({ deletedAt: now, hadLive, release })).buffer as ArrayBuffer,
    );
  } else if (before === null && next !== null) {
    const blob = store.getPluginKv(sql, DELETED_SITES_KIND, cardId);
    if (blob === null) return;
    store.deletePluginKv(sql, DELETED_SITES_KIND, cardId);
    // A marker from an older kitshn has no release.
    const { release } = JSON.parse(new TextDecoder().decode(blob)) as { release?: KeptRelease };
    if (!release) return;
    sql.exec(
      `INSERT INTO site_releases(${KEPT.join()}) VALUES (${KEPT.map(() => "?").join()})`,
      ...KEPT.map((column) => release[column]),
    );
    // The files of the other versions have no row any more.
    pruneAt(sql, cardId, now + VIEW_MS);
  }
}

/**
 * A release whose address nobody saw yet waits for the card as it was at the activation. Undo gives the card new
 * versions of its settings, so the release would wait for good.
 */
export function awaitRoutesAgain(sql: SqlStorage, cardIds: readonly string[], now: number): void {
  const waiting = cardIds.filter(
    (id) =>
      sql.exec("SELECT 1 FROM site_releases WHERE card_id=? AND current=1 AND state='routing'", id).toArray()
        .length,
  );
  if (waiting.length === 0) return;
  const graph = loadGraph(sql);
  for (const id of waiting)
    sql.exec(
      "UPDATE site_releases SET activated=?, routed_at=NULL WHERE card_id=? AND current=1",
      routeEvidence(graph, id as CardId, now),
      id,
    );
}

function decode(cardId: string, blob: ArrayBuffer): DeletedSite {
  const { deletedAt, hadLive, retryAt } = JSON.parse(new TextDecoder().decode(blob));
  if (!Number.isFinite(deletedAt) || (retryAt != null && !Number.isFinite(retryAt)))
    throw new Error("Invalid site deletion marker");
  return { cardId, deletedAt, hadLive: hadLive === true, retryAt: retryAt ?? null };
}

export function deletedSites(sql: SqlStorage): DeletedSite[] {
  return sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      DELETED_SITES_KIND,
    )
    .toArray()
    .flatMap((row) => {
      try {
        return [decode(row.scope_key, row.blob)];
      } catch {
        // Quarantine this marker. Neither a purge nor Undo can assume that deletion has not started.
        console.error("Invalid site deletion marker", row.scope_key);
        return [];
      }
    });
}

function marker(sql: SqlStorage, cardId: string) {
  const blob = store.getPluginKv(sql, DELETED_SITES_KIND, cardId);
  return blob === null ? null : decode(cardId, blob);
}

export function canRestoreSite(sql: SqlStorage, cardId: string): boolean {
  try {
    return marker(sql, cardId)?.retryAt === null;
  } catch {
    return false;
  }
}

export function nextSitePurge(sql: SqlStorage): number | null {
  const times = deletedSites(sql).map((site) => site.retryAt ?? site.deletedAt + SITE_RETENTION_MS);
  return times.length ? Math.min(...times) : null;
}

/** Claim before the first external delete. Partial deletion or a lost response can never reopen Undo. */
export function claimSitePurge(sql: SqlStorage, cardId: string, now: number): boolean {
  const site = marker(sql, cardId);
  if (site === null || (site.retryAt ?? site.deletedAt + SITE_RETENTION_MS) > now) return false;
  if (store.getCard(sql, cardId) !== null) {
    forgetDeletedSite(sql, cardId);
    return false;
  }
  store.putPluginKv(
    sql,
    DELETED_SITES_KIND,
    cardId,
    new TextEncoder().encode(JSON.stringify({ ...site, retryAt: now + 60_000 })).buffer as ArrayBuffer,
  );
  return true;
}

export const forgetDeletedSite = (sql: SqlStorage, cardId: string) =>
  store.deletePluginKv(sql, DELETED_SITES_KIND, cardId);
