// Undo-safe deletion of Active Site data. Deleting a `site` card keeps its `SiteDO` and its R2 uploads for
// `SITE_RETENTION_MS`, so `change.undo` brings the card back with all its rows, keys and files. A marker in
// `plugin_kv` (kind `deleted-sites`, one row per card) holds when the card went and its live release, whose row SQLite
// deletes with the card. The kernel alarm purges after that.
import { activeConfigOf, hasSiteSockets } from "@kitshn/core/active-site";
import { machinePlace, workloadDriver, type CardId } from "@kitshn/core/client";
import { DELETED_SITES, DELETED_SITES_KIND, SITE_GOES_AT, SITE_RETENTION_MS } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { loadGraph } from "./graph.ts";
import { VIEW_MS, activeSiteRevision, pruneAt, routeEvidence, type ReleaseRow } from "./release-store.ts";

export { DELETED_SITES_KIND, SITE_RETENTION_MS };
// The edge purge cannot erase site.db or the release directory on a machine.
const MACHINE_SITE_IDS = "machine-site-ids";

const MOVED_SITES = "moved-sites";
/** What Cloudflare keeps of a Site that moved to a machine. Nothing writes there any more. */
interface MovedCopy {
  readonly until: number;
  /** The version whose files belong to it. null: a Site from before releases. */
  readonly shows: string | null;
}
export const keepMovedCopy = (sql: SqlStorage, cardId: string, copy: MovedCopy) =>
  store.putPluginKv(
    sql,
    MOVED_SITES,
    cardId,
    new TextEncoder().encode(JSON.stringify(copy)).buffer as ArrayBuffer,
  );
export const forgetMovedCopy = (sql: SqlStorage, cardId: string) =>
  store.deletePluginKv(sql, MOVED_SITES, cardId);
/** null: nobody can read this note, so it gives no copy to readers and no time to the clean-up, and deletes nothing. */
function decodeMoved(cardId: string, blob: ArrayBuffer): MovedCopy | null {
  try {
    const { until, shows } = JSON.parse(new TextDecoder().decode(blob)) as MovedCopy;
    if (Number.isFinite(until) && (shows === null || typeof shows === "string")) return { until, shows };
  } catch {
    // Below, as for a note with other content.
  }
  console.error("Invalid note of a moved site. Its copy at Cloudflare stays", cardId);
  return null;
}
/** The copy that reads may use. Its end time counts for them, also while the clean-up waits or stopped half way. */
export function movedCopy(sql: SqlStorage, cardId: string, now = Date.now()): MovedCopy | null {
  const blob = store.getPluginKv(sql, MOVED_SITES, cardId);
  const copy = blob && decodeMoved(cardId, blob);
  return copy && copy.until > now ? copy : null;
}
/** A safety copy of kitshn can still need the data, as for a deleted Site (`purgeAt`). */
const movedCopies = (sql: SqlStorage) =>
  sql
    .exec<{ id: CardId; blob: ArrayBuffer }>(
      `SELECT scope_key AS id, blob FROM plugin_kv WHERE plugin_kind = ?
         AND scope_key NOT IN (SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?)`,
      MOVED_SITES,
      KEPT_KIND,
    )
    .toArray()
    .flatMap(({ id, blob }) => {
      const copy = decodeMoved(id, blob);
      return copy ? [{ id, until: copy.until }] : [];
    });
export const dueMovedCopies = (sql: SqlStorage, now: number) =>
  movedCopies(sql).flatMap(({ id, until }) => (until <= now ? [id] : []));

/** Whether a deleted Site ran on a machine, so its data is there. */
export const wasOnMachine = (sql: SqlStorage, id: string) =>
  store.getPluginKv(sql, MACHINE_SITE_IDS, id) !== null;

/** All drivers share the card id. Only Undo can reclaim one that still owns Site data. */
export function reservedSiteId(sql: SqlStorage, id: string) {
  return (
    activeSiteRevision(sql, id) !== null ||
    store.getPluginKv(sql, DELETED_SITES_KIND, id) !== null ||
    wasOnMachine(sql, id)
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

const KEPT_KIND = "site-kept";
/** A version of a Site, or null for a Site without one, and the copy of kitshn that is worth little without it. */
interface KeptVersion {
  readonly revision: string | null;
  readonly copy: string;
}

function keptOf(sql: SqlStorage, cardId: string): readonly KeptVersion[] {
  const blob = store.getPluginKv(sql, KEPT_KIND, cardId);
  return blob === null ? [] : (JSON.parse(new TextDecoder().decode(blob)) as KeptVersion[]);
}

function putKept(sql: SqlStorage, cardId: string, kept: readonly KeptVersion[]): void {
  if (kept.length === 0) return store.deletePluginKv(sql, KEPT_KIND, cardId);
  const blob = new TextEncoder().encode(JSON.stringify(kept)).buffer as ArrayBuffer;
  store.putPluginKv(sql, KEPT_KIND, cardId, blob);
}

/**
 * An older copy of kitshn takes the place of a state that lives on only in the safety copy `copy` (return.ts). As long as
 * that one is in the bucket, the version of the Site that it needs stays, and no purge of a deleted Site starts.
 */
export const keepSite = (sql: SqlStorage, cardId: string, revision: string | null, copy: string): void =>
  putKept(sql, cardId, [...keptOf(sql, cardId), { revision, copy }]);

/** The versions that no clean-up of a Site may touch. */
export const keptVersions = (sql: SqlStorage, cardId: string): ReadonlySet<string | null> =>
  new Set(keptOf(sql, cardId).map(({ revision }) => revision));

/** Lets go of each version whose copy is not among `copies`, the ones that are left in the bucket. */
export function releaseSites(sql: SqlStorage, copies: ReadonlySet<string>, now: number): void {
  for (const { scope_key } of sql
    .exec<{ scope_key: string }>("SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?", KEPT_KIND)
    .toArray()) {
    const kept = keptOf(sql, scope_key);
    const left = kept.filter(({ copy }) => copies.has(copy));
    if (left.length === kept.length) continue;
    putKept(sql, scope_key, left);
    pruneAt(sql, scope_key, now);
  }
}

/** Every Site that has files or data here: on the map, deleted and not purged yet, or kept. */
export const siteIds = (sql: SqlStorage): readonly string[] =>
  sql
    .exec<{ id: string }>(
      `SELECT card_id AS id FROM card_capabilities WHERE capability = 'workload' AND json_extract(config, '$.driver') = 'site'
       UNION SELECT card_id FROM site_heads
       UNION SELECT scope_key FROM plugin_kv WHERE plugin_kind IN (?, ?)`,
      DELETED_SITES_KIND,
      KEPT_KIND,
    )
    .toArray()
    .map(({ id }) => id);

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
    if (movedCopy(sql, cardId, now)) keepMovedCopy(sql, cardId, { until: now, shows: null });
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

/**
 * In the order in which they go, a few at a time, because most callers need only the first ones. Each question is read
 * to its end: one that stops half way stays open, and then SQLite drops no table and its log only grows.
 */
function* markers(sql: SqlStorage) {
  for (let from = 0, many = 2; ; from += many, many *= 2) {
    const rows = sql
      .exec<{ scope_key: string; blob: ArrayBuffer }>(
        `SELECT scope_key, blob FROM plugin_kv INDEXED BY site_goes WHERE ${DELETED_SITES} ORDER BY ${SITE_GOES_AT} LIMIT ? OFFSET ?`,
        many,
        from,
      )
      .toArray();
    yield* rows;
    if (rows.length < many) return;
  }
}

export function* deletedSites(sql: SqlStorage): Generator<DeletedSite> {
  for (const row of markers(sql)) {
    let site: DeletedSite;
    try {
      site = decode(row.scope_key, row.blob);
    } catch {
      // Quarantine this marker. Neither a purge nor Undo can assume that deletion has not started.
      console.error("Invalid site deletion marker", row.scope_key);
      continue;
    }
    yield site;
  }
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

/** `SITE_GOES_AT` of a marker. */
const goesAt = ({ retryAt, deletedAt }: DeletedSite) => retryAt ?? deletedAt + SITE_RETENTION_MS;
/** A purge that began goes on, because its files are gone in part. */
const purgeAt = (sql: SqlStorage, site: DeletedSite) =>
  site.retryAt === null && keptOf(sql, site.cardId).length > 0 ? Infinity : goesAt(site);

export function nextSitePurge(sql: SqlStorage): number | null {
  const moved = movedCopies(sql).map(({ until }) => until);
  let next = Math.min(Infinity, ...moved);
  for (const site of deletedSites(sql)) {
    if (purgeAt(sql, site) === Infinity) continue;
    next = Math.min(next, goesAt(site));
    break;
  }
  return next === Infinity ? null : next;
}

/** The deleted Sites whose Undo window ended. */
export function sitesToPurge(sql: SqlStorage, now: number): DeletedSite[] {
  const due: DeletedSite[] = [];
  for (const site of deletedSites(sql)) {
    if (goesAt(site) > now) break;
    if (purgeAt(sql, site) <= now) due.push(site);
  }
  return due;
}

/** Claim before the first external delete. Partial deletion or a lost response can never reopen Undo. */
export function claimSitePurge(sql: SqlStorage, cardId: string, now: number): boolean {
  const site = marker(sql, cardId);
  if (site === null || purgeAt(sql, site) > now) return false;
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

/** Everything of a deleted Site is gone. */
export function forgetPurgedSite(sql: SqlStorage, cardId: string): void {
  forgetDeletedSite(sql, cardId);
  forgetMovedCopy(sql, cardId);
  store.deletePluginKv(sql, KEPT_KIND, cardId);
}
