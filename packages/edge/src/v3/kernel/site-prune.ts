// Every release of a Site stores all of its files. R2 keeps the live version and the one before it, for each Site.
// The alarm removes the rest: files first, then the row, so a failure leaves too much and the next pass goes on.
import type { AskId, SiteReleaseState } from "@kitshn/core";
import * as store from "../db/store.ts";
import { decodeSpec } from "./asks.ts";
import { PRUNE_KIND, activeSiteRevision, revisionPrefix } from "./release-store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A release without files keeps its row this long, as GitHub can rerun a workflow for 30 days. The row refuses the
 * request of an older run, which would otherwise put its old build live again.
 */
const ROW_MS = 31 * DAY_MS;
/** When a pass that failed, or that met a running upload, runs again. */
const RETRY_MS = 60 * 1000;
/** Later than any alarm can run, so whatever asks for a pass during one names an earlier time. */
const CLAIM_MS = 20 * 60 * 1000;
/** The R2 calls of one alarm. A free plan gives one invocation 1,000 calls for all of its work. */
export const PRUNE_CALLS = 100;

type PruneBucket = Pick<R2Bucket, "list" | "delete">;
type Uploads = ReadonlyMap<string, number>;
type Draft = {
  readonly request_id: string;
  readonly approval: AskId | null;
  readonly consent: AskId | null;
};
type Row = Draft & {
  readonly revision: string;
  readonly current: number;
  readonly state: SiteReleaseState;
  readonly cancelled: number | string | null;
  readonly live_at: number | null;
};

/** A plan that no code can read says nothing about its release, and must not stop the others. */
const PLAN = "CASE WHEN json_valid(plan) THEN plan ELSE '{}' END";
const DUE = "CAST(CAST(blob AS TEXT) AS INTEGER)";

export const nextPrune = (sql: SqlStorage) =>
  sql
    .exec<{ due: number | null }>(`SELECT min(${DUE}) AS due FROM plugin_kv WHERE plugin_kind=?`, PRUNE_KIND)
    .one().due;

/** When the approval of a draft ends, or null for a draft that needs none. The draft cannot go live after it. */
export function approvalEnds(sql: SqlStorage, { request_id, approval, consent }: Draft): number | null {
  const id = approval ?? consent;
  if (!id) return null;
  const ask = store.getAsk(sql, id);
  if (ask?.state !== "approved") return 0;
  const spec = decodeSpec(ask.spec);
  if (spec.revoked || spec.superseded) return 0;
  if (approval) return spec.usedAt === null ? ask.expiresAt : 0;
  const first = spec.op === "card.create" && spec.publish?.requestId === request_id;
  return Math.max(spec.answer?.until ?? 0, first ? ask.expiresAt : 0);
}

/** The time in a revision. NaN for a revision that names none. */
const stagedAt = (revision: string) =>
  Date.parse(revision.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d{3})-.*$/, "$1-$2-$3T$4:$5:$6.$7Z"));

/** The releases of a Site, newest first, and when each draft ends. */
function releasesOf(sql: SqlStorage, cardId: string) {
  // A version can only follow the one that was live when it was staged, so this is also the order of going live. The
  // rest of a revision is random, and the row id orders two of the same millisecond.
  const rows = sql
    .exec<Row>(
      `SELECT revision, current, state, request_id, json_extract(p,'$.cancelled') AS cancelled,
         json_extract(p,'$.approvalId') AS approval, json_extract(p,'$.consentId') AS consent,
         json_extract(p,'$.liveAt') AS live_at
       FROM (SELECT *, rowid AS staged, ${PLAN} AS p FROM site_releases WHERE card_id=?)
       ORDER BY substr(revision,1,17) DESC, staged DESC`,
      cardId,
    )
    .toArray();
  const at = rows.findIndex((row) => row.current === 1);
  const live = rows[at];
  const wentLive = live ? (live.live_at ?? stagedAt(live.revision)) : NaN;
  const versions: Row[] = [];
  const drafts: { readonly row: Row; readonly ends: number }[] = [];
  for (const [index, row] of rows.entries()) {
    if (row === live) continue;
    if (row.state !== "staging" && row.state !== "activating") {
      versions.push(row);
      continue;
    }
    const replaced = live && (index > at || stagedAt(row.revision) < wentLive);
    drafts.push({
      row,
      ends: Math.min(
        row.cancelled ? 0 : Infinity,
        // A machine can hold an activated release whose reply got lost, so only a newer one ends that.
        (row.state === "staging" ? approvalEnds(sql, row) : null) ?? Infinity,
        replaced && !Number.isNaN(wentLive) ? wentLive + DAY_MS : Infinity,
      ),
    });
  }
  return { live, versions, drafts };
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
): { readonly files: readonly string[]; readonly rows: readonly string[] } {
  // Undo can bring a deleted Card back. Its own clean-up removes everything after that.
  if (store.getCard(sql, cardId) === null) return { files: [], rows: [] };
  const { live, versions, drafts } = releasesOf(sql, cardId);
  const gone: string[] = [];
  if (live?.state === "confirmed" && activeSiteRevision(sql, cardId) === live.revision) {
    gone.push(...versions.slice(1).map((row) => row.revision));
    // Files without a row: a crash left them, or Undo restored the Card without its releases. Then the newest is the
    // version before.
    const known = new Set([live, ...versions, ...drafts.map(({ row }) => row)].map((row) => row.revision));
    const loose = [...stored].filter((revision) => !known.has(revision)).sort();
    gone.push(...(versions.length ? loose : loose.slice(0, -1)));
  }
  for (const { row, ends } of drafts) {
    if (ends > now || uploads.has(row.revision)) continue;
    if (!row.cancelled)
      sql.exec(
        `UPDATE site_releases SET plan=json_set(${PLAN},'$.cancelled','ended'), files=NULL WHERE revision=? AND current=0`,
        row.revision,
      );
    gone.push(row.revision);
  }
  return {
    files: gone.filter((revision) => stored.has(revision)),
    rows: gone.filter((revision) => stagedAt(revision) + ROW_MS <= now),
  };
}

/** When the next draft of a Site ends, also of one that was staged while the pass ran. */
function nextEnd(sql: SqlStorage, cardId: string, uploads: Uploads, now: number): number | null {
  if (store.getCard(sql, cardId) === null) return null;
  const times = releasesOf(sql, cardId)
    .drafts.filter(({ row }) => !row.cancelled || uploads.has(row.revision))
    .map(({ ends }) => (ends > now ? ends : now + RETRY_MS));
  const next = Math.min(...times);
  return next === Infinity ? null : next;
}

/**
 * Removes what the due Sites no longer need, within `calls` calls of R2. A Site that is not done stays due. `uploads`
 * counts the files that arrive now for each revision.
 */
export async function pruneSites(
  sql: SqlStorage,
  bucket: PruneBucket,
  uploads: Uploads,
  now: number,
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
  /** Whether this Site is done for now. */
  const prune = async (cardId: string): Promise<boolean> => {
    // List before the rows are read: each file comes after its row, so a new draft is never taken for a leftover.
    const stored = await versionsIn(revisionPrefix(cardId, "").slice(0, -1));
    const { files, rows } = choose(sql, cardId, stored, uploads, now);
    for (const revision of files)
      // Without a cursor: each round deletes what it listed.
      for (let more = true; more;) {
        if (calls < 2) return false;
        calls -= 2;
        const page = await bucket.list({ prefix: revisionPrefix(cardId, revision) });
        const keys = page.objects.map((object) => object.key);
        if (keys.length) await bucket.delete(keys);
        more = page.truncated;
      }
    for (const revision of rows)
      sql.exec("DELETE FROM site_releases WHERE revision=? AND card_id=? AND current=0", revision, cardId);
    return true;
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
      settle((await prune(id)) ? nextEnd(sql, id, uploads, now) : now);
    } catch (error) {
      console.error(`v3 older versions of ${id} not removed; they go with the next pass`, error);
      settle(now + RETRY_MS);
    }
  }
}
