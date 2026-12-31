// Every release of a Site stores all of its files. R2 keeps the live version and the one before it, for each Site.
// The alarm removes the rest: files first, then the row, so a failure leaves too much and the next pass goes on.
// It also deletes the Card of a page that never went live, once nothing can fill it any more.
import {
  PLACE_EDGE_ID,
  canonicalJson,
  capabilityKeys,
  type AskId,
  type SiteReleaseState,
} from "@kitshn/core";
import { FILES_WAIT_MS } from "./site-drop.ts";
import * as store from "../db/store.ts";
import { pagesPending } from "./public-pages.ts";
import { keptVersions } from "./site-retention.ts";
import { approvalEnds, decodeSpec } from "./asks.ts";
import {
  PRUNE_KIND,
  VIEW_MS,
  activeSiteRevision,
  isEmptySite,
  revisionPrefix,
  stagedAt,
  startEnds,
} from "./release-store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A release without files keeps its row this long, as GitHub can rerun a workflow for 30 days. The row refuses the
 * request of an older run, which would otherwise put its old build live again.
 */
const ROW_MS = 31 * DAY_MS;
/** When a Site that is not done gets its next pass. */
const RETRY_MS = 60 * 1000;
/** Later than any alarm can run, so whatever asks for a pass during one names an earlier time. */
const CLAIM_MS = 20 * 60 * 1000;
/** The R2 calls of one alarm. A free plan gives one invocation 1,000 calls for all of its work. */
export const PRUNE_CALLS = 100;

type PruneBucket = Pick<R2Bucket, "list" | "delete">;
type Uploads = ReadonlyMap<string, number>;
type Row = {
  readonly request_id: string;
  readonly approval: string | null;
  readonly consent: AskId | null;
  readonly revision: string;
  readonly caller: string;
  readonly current: number;
  readonly state: SiteReleaseState;
  readonly moved: number | null;
  readonly leaves: number | null;
  readonly plan_type: string | null;
  readonly cancelled: number | string | null;
  readonly live_at: number | null;
  /** The version that was live before. Its type is null for a release from before kitshn stored it. */
  readonly previous: string | null;
  readonly previous_type: string | null;
};

const DUE = "CAST(CAST(blob AS TEXT) AS INTEGER)";

export const nextPrune = (sql: SqlStorage) =>
  sql
    .exec<{ due: number | null }>(`SELECT min(${DUE}) AS due FROM plugin_kv WHERE plugin_kind=?`, PRUNE_KIND)
    .one().due;

/** A state that the clean-up does not know. It removes nothing there. */
class Unexpected extends Error {}

/** The releases of a Site and what its clean-up may touch, or null for a Card that is gone. */
function releasesOf(sql: SqlStorage, cardId: string, stored: ReadonlySet<string> = new Set()) {
  // Undo can bring a deleted Card back. Its own clean-up removes everything after that.
  const card = store.getCard(sql, cardId);
  if (card === null) return null;
  // Newest first. The rest of a revision is random, and the row id orders two of the same millisecond.
  const rows = sql
    .exec<Row>(
      `SELECT revision, caller, current, state, request_id, plan_type, json_extract(p,'$.cancelled') AS cancelled,
         coalesce(json_extract(p,'$.approvalId'),json_extract(p,'$.combinedId')) AS approval, json_extract(p,'$.consentId') AS consent,
         json_extract(p,'$.liveAt') AS live_at, json_extract(p,'$.previous') AS previous,
         json_type(p,'$.previous') AS previous_type, json_type(p,'$.retire')='object' AS moved,
         json_extract(p,'$.retire.kind')='site' AS leaves
       FROM (SELECT *, rowid AS staged, CASE WHEN json_valid(plan) THEN plan ELSE 'null' END AS p,
         CASE WHEN json_valid(plan) THEN json_type(plan) END AS plan_type FROM site_releases WHERE card_id=?)
       ORDER BY substr(revision,1,17) DESC, staged DESC`,
      cardId,
    )
    .toArray();
  const at = rows.findIndex((row) => row.current === 1);
  const live = rows[at];
  if (card.capabilities["workload"]?.config["driver"] !== "site")
    throw new Unexpected("its workload is no Site");
  if ((activeSiteRevision(sql, cardId) || undefined) !== live?.revision)
    throw new Unexpected("its head is not its current release");
  if (rows.some((row) => row.plan_type !== "object")) throw new Unexpected("a plan is not readable");
  if ([...rows.map((row) => row.revision), ...stored].some((revision) => Number.isNaN(stagedAt(revision))))
    throw new Unexpected("a release has another kind of name");

  const wentLive = live ? (live.live_at ?? stagedAt(live.revision)) : Infinity;
  const versions = rows.filter(
    (row) => row !== live && row.state !== "staging" && row.state !== "activating",
  );
  /** The clean-up and `verify` of release.ts share this end, so no caller can use a draft whose files may be gone. */
  const approved = ({ revision, approval, leaves, consent, request_id }: Row) =>
    approval || leaves
      ? startEnds(revision)
      : consent
        ? approvalEnds(store.getAsk(sql, consent), request_id)
        : Infinity;
  const drafts = rows.flatMap((row, index) => {
    if (row === live || versions.includes(row)) return [];
    const replaced = live && (index > at || stagedAt(row.revision) < wentLive);
    const ends = Math.min(
      row.cancelled ? 0 : Infinity,
      // A machine can hold an activated release whose reply got lost, so only a newer one ends that. A move that did not
      // switch its place left nothing there that serves.
      row.state === "staging" || row.leaves ? approved(row) : Infinity,
      replaced ? wentLive + DAY_MS : Infinity,
    );
    return [{ row, ends }];
  });
  return { card, live, wentLive, versions, drafts };
}

/** A page Card as its publish made it: nobody gave it anything that a delete would lose. */
function untouched(sql: SqlStorage, card: store.Card): boolean {
  const drop = sql
    .exec<{ room: string }>("SELECT room FROM site_drops WHERE card_id=? LIMIT 1", card.id)
    .toArray()[0];
  const { config, version } = card.capabilities.workload!;
  return (
    drop?.room === card.roomId &&
    card.placeId === PLACE_EDGE_ID &&
    version === 1 &&
    canonicalJson(config) === canonicalJson({ driver: "site", hostname: null, name: card.name }) &&
    capabilityKeys(card).length === 1 &&
    !card.notes &&
    card.icon === null &&
    card.tags.length === 0 &&
    card.links.length === 0 &&
    store.linksTo(sql, card.id).length === 0 &&
    store.wireCount(sql, "card", card.id) === 0 &&
    store.valueKeys(sql, card.id).length === 0
  );
}

/**
 * When nothing can bring the first file of a page any more, or null for a Card that stays. Every request that needs the
 * Card and every approval counts, whoever asked. The approval of the page itself counts to its end, also after its
 * publisher dropped the files of that request, because the next ones follow.
 */
function pageEnds(sql: SqlStorage, { card, drafts }: Site, now: number): number | null {
  if (!isEmptySite(sql, card.id) || !untouched(sql, card)) return null;
  // A publisher that needs no approval can go on at any time.
  if (drafts.some(({ row, ends }) => !row.cancelled && ends === Infinity)) return null;
  const asks = sql
    .exec<{ id: AskId }>(
      `SELECT id FROM asks WHERE json_extract(spec,'$.publish.cardId')=?1
       UNION SELECT id FROM asks WHERE state IN ('pending','approved') AND expires_at>?2 AND instr(spec,?1)>0`,
      card.id,
      now,
    )
    .toArray()
    .map(({ id }) => store.getAsk(sql, id)!);
  const requests = store.identityEnabled(sql) ? pageRequests(sql, card.id) : [];
  if (!asks.some((ask) => ask.shape === "card.create") && !requests.some(({ made }) => made)) return null;
  return Math.max(
    ...requests.map(({ ends }) => ends),
    // A deploy that started can go on for a day, also after its request ended.
    ...drafts.map(({ ends }) => ends),
    ...asks.map((ask) => {
      const { revoked, superseded, answer } = decodeSpec(ask.spec);
      return ask.state === "denied" || revoked || superseded
        ? 0
        : Math.max(ask.expiresAt, answer?.until ?? 0);
    }),
  );
}

/** The request that made this page, whose files have a day to come, and each open one for other files. */
const pageRequests = (sql: SqlStorage, cardId: string): { readonly made: number; readonly ends: number }[] =>
  sql
    .exec<{ made: number; ends: number }>(
      // A week after its end the request is gone, and its page still came from one.
      `SELECT 1 AS made, coalesce(closed_at,0)+${FILES_WAIT_MS} AS ends FROM site_drops LEFT JOIN request_parents ON id=ask_id
        WHERE card_id=?1 AND ask_id IS NOT NULL
          AND (closed_at IS NOT NULL OR (id IS NULL AND ask_id NOT IN (SELECT id FROM asks)))
       UNION ALL SELECT 0, expires_at FROM request_parents JOIN request_operation_refs ON parent=id
        WHERE closed IS NULL AND json_extract(projection,'$.review.app.cardId')=?1`,
      cardId,
    )
    .toArray();

type Site = NonNullable<ReturnType<typeof releasesOf>>;

interface Choice {
  /** null: its Card is gone. */
  readonly site: Site | null;
  readonly files: readonly string[];
  readonly rows: readonly string[];
  /** Whether a draft ended just now, or waits for its upload. A file of it can still arrive, or be missing in `stored`. */
  readonly open: boolean;
}

/**
 * Whose files and whose rows go now. No await runs in here, and a draft that goes is ended at once, so no upload or
 * activation can start on it.
 */
function choose(
  sql: SqlStorage,
  cardId: string,
  stored: ReadonlySet<string>,
  uploads: Uploads,
  now: number,
): Choice {
  const site = releasesOf(sql, cardId, stored);
  if (site === null) return { site, files: [], rows: [], open: false };
  const { live, wentLive, versions, drafts } = site;
  const gone: string[] = [];
  if (live && live.state !== "routing" && wentLive + VIEW_MS <= now) {
    // A release from before kitshn stored the version before it: that is the newest one that was live.
    const before = live.previous_type === null ? versions[0]?.revision : live.previous;
    gone.push(...versions.map((row) => row.revision).filter((revision) => revision !== before));
    // Files without a row: a crash left them, or Undo restored the Card with its live release only. They can be the
    // version before as long as that one is not known.
    const known = new Set([live, ...versions, ...drafts.map(({ row }) => row)].map((row) => row.revision));
    if (before !== undefined)
      gone.push(...[...stored].filter((revision) => !known.has(revision) && revision !== before));
  }
  // A Site that came back without its files needs none that no release names. Only a copy of kitshn kept them.
  if (live === undefined) {
    const known = new Set([...versions, ...drafts.map(({ row }) => row)].map((row) => row.revision));
    gone.push(...[...stored].filter((revision) => !known.has(revision)));
  }
  let open = false;
  for (const { row, ends } of drafts) {
    if (ends > now) continue;
    if (uploads.has(row.revision)) {
      open = true;
      continue;
    }
    if (!row.cancelled) {
      open = true;
      sql.exec(
        "UPDATE site_releases SET plan=json_set(plan,'$.cancelled','ended'), files=NULL WHERE revision=? AND current=0",
        row.revision,
      );
      // A map drop ends with its release, or it would come back once the row is gone.
      sql.exec(
        "UPDATE site_drops SET draft=NULL WHERE caller=? AND request_id=? AND card_id=?",
        row.caller,
        row.request_id,
        cardId,
      );
    }
    gone.push(row.revision);
  }
  // An open move keeps its row, because only that says what is left to remove (`openMoves`).
  const moves = versions.filter(({ moved, state }) => moved && state !== "confirmed");
  const kept = new Set([...keptVersions(sql, cardId), ...moves.map(({ revision }) => revision)]);
  return {
    site,
    files: gone.filter((revision) => stored.has(revision) && !kept.has(revision)),
    rows: gone.filter((revision) => stagedAt(revision) + ROW_MS <= now && !kept.has(revision)),
    open,
  };
}

/** When the next pass over a Site can find something by itself, also in a draft that was staged during the last one. */
function nextDue(sql: SqlStorage, site: Site, now: number): number | null {
  const times = site.drafts.filter(({ row }) => !row.cancelled).map(({ ends }) => ends);
  // A version that is not confirmed yet asks for its own pass.
  if (site.live && site.live.state !== "routing") times.push(site.wentLive + VIEW_MS);
  times.push(pageEnds(sql, site, now) ?? Infinity);
  const next = Math.min(Infinity, ...times.filter((time) => time > now));
  return next === Infinity ? null : next;
}

/**
 * Removes what the due Sites no longer need, within `calls` calls of R2. `uploads` counts the files that arrive now for
 * each revision. A Site is done only after a pass that found nothing to remove while no upload ran.
 */
export async function pruneSites(
  sql: SqlStorage,
  bucket: PruneBucket,
  uploads: Uploads,
  now: number,
  /** Deletes the Card of a page that can no longer get its first file. Undo brings it back. */
  remove: (card: store.Card) => void,
  calls = PRUNE_CALLS,
): Promise<void> {
  const due = sql
    .exec<{ id: string }>(
      `SELECT scope_key AS id FROM plugin_kv WHERE plugin_kind=? AND ${DUE}<=? ORDER BY ${DUE}, scope_key`,
      PRUNE_KIND,
      now,
    )
    .toArray();
  const set = (cardId: string, at: number) =>
    store.putPluginKv(sql, PRUNE_KIND, cardId, new TextEncoder().encode(String(at)).buffer as ArrayBuffer);
  const versionsIn = async (root: string) => {
    const found = new Set<string>();
    let cursor: string | undefined;
    do {
      calls -= 1;
      const page = await bucket.list({ prefix: root, delimiter: "/", ...(cursor ? { cursor } : {}) });
      for (const prefix of page.delimitedPrefixes) found.add(prefix.slice(root.length, -1));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return found;
  };
  const uploading = (cardId: string) =>
    [...uploads.keys()].some(
      (revision) =>
        sql.exec("SELECT 1 FROM site_releases WHERE revision=? AND card_id=?", revision, cardId).toArray()
          .length,
    );
  const prune = async (cardId: string, settle: (at: number | null) => void): Promise<void> => {
    const later = () => settle(now + RETRY_MS);
    const arriving = uploading(cardId);
    // List before the rows are read: each file comes after its row, so a new draft is never taken for a leftover.
    const stored = await versionsIn(revisionPrefix(cardId, "").slice(0, -1));
    if (pagesPending(sql, cardId, now)) return later();
    const { site, files, rows, open } = choose(sql, cardId, stored, uploads, now);
    for (const revision of files)
      // Without a cursor: each round deletes what it listed.
      for (let more = true; more;) {
        if (calls < 2) return later();
        calls -= 2;
        const page = await bucket.list({ prefix: revisionPrefix(cardId, revision) });
        const keys = page.objects.map((object) => object.key);
        if (keys.length) await bucket.delete(keys);
        more = page.truncated;
      }
    for (const revision of rows)
      sql.exec("DELETE FROM site_releases WHERE revision=? AND card_id=? AND current=0", revision, cardId);
    if (files.length || rows.length || open || arriving) return later();
    // This Site is done. Nothing waited since `choose` read its releases, so they are still true.
    if (site === null) return settle(null);
    if ((pageEnds(sql, site, now) ?? Infinity) > now) return settle(nextDue(sql, site, now));
    remove(site.card);
    settle(null);
  };
  for (const { id } of due) {
    if (calls < 1) return;
    const claim = now + CLAIM_MS;
    set(id, claim);
    /** The next pass, unless something asked for an earlier one while this one ran. */
    const settle = (at: number | null) => {
      const blob = store.getPluginKv(sql, PRUNE_KIND, id);
      if (blob === null || Number(new TextDecoder().decode(blob)) !== claim) return;
      if (at === null) store.deletePluginKv(sql, PRUNE_KIND, id);
      else set(id, at);
    };
    try {
      await prune(id, settle);
    } catch (error) {
      if (error instanceof Unexpected) {
        console.error(`v3 no versions of ${id} removed: ${error.message}`);
        settle(null);
        continue;
      }
      console.error(`v3 older versions of ${id} not removed; they go with the next pass`, error);
      settle(now + RETRY_MS);
    }
  }
}
