// Requests go as old changes do, after the days that an owner set (`HistoryKept`). One that something still reads stays: `stillNeeded` names each such reader.
// A deleted request does not come back, so a new reader of an old request belongs in there first.
import { NEWEST_FIRST } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { answersThatCount } from "./first-deploy.ts";
import { safely } from "../plan-limit.ts";
import { answeredByChange } from "./history.ts";
import { isEmptySite } from "./release-store.ts";
import { keptRequests } from "./standing.ts";

/**
 * SQLite counts one written row for each delete. A request has up to eight index entries too, so even if Cloudflare counts
 * each of them, the four runs of a day stay below 4,000.
 */
export const ASKS_PER_RUN = 100;
/** The kept ones cost a look too, so a run ends here and the next one goes on. */
const LOOKS = 500;
/** Where a run ended early: the time and the ID of the last request that it looked at. */
const CURSOR = "asks_pruned_to";

type Old = {
  id: string;
  created_at: number;
  shape: string;
  ends: number;
  /** Somebody approved the first deploy of an app. */
  first: number;
  page: string | null;
  grants: string | null;
};

/** What the small tables name, read once for each run and only if a request needs it. */
function lazily<T>(read: () => T): () => T {
  let value: { readonly is: T } | undefined;
  return () => (value ??= { is: read() }).is;
}
const ids = (sql: SqlStorage, query: string): ReadonlySet<string> =>
  new Set(
    sql
      .exec<{ id: string }>(query)
      .toArray()
      .map(({ id }) => id),
  );

function stillNeeded(sql: SqlStorage, cutoff: number): (ask: Old) => boolean {
  // A release that is not done goes on with its approval, and a move needs it until the workload from before is gone
  // (release.ts). The page of a new version says who can open it since the live one was approved. A plan has only one of
  // the two IDs today, but both count here, whatever an older version wrote. The start of a deploy names its approval
  // too (starts.ts).
  const named = lazily(() =>
    ids(
      sql,
      `SELECT e.value AS id FROM site_releases r, json_each(r.plan) e
         WHERE (r.state<>'confirmed' OR r.current=1 OR json_extract(r.plan,'$.retire') IS NOT NULL)
           AND e.key IN ('approvalId','consentId') AND e.value IS NOT NULL
       UNION SELECT approval FROM deploy_starts WHERE approval IS NOT NULL`,
    ),
  );
  // Undo of a change can bring a share back.
  const undoable = lazily(() =>
    ids(
      sql,
      `SELECT DISTINCT json_extract(e.value,'$.id') AS id FROM changes c, json_each(c.patch) e
       WHERE json_extract(e.value,'$.table')='wires' AND json_type(e.value,'$.before')='object'`,
    ),
  );
  const counts = answersThatCount(sql);
  return (ask) => {
    // It ended after that, or its approval of new versions of a page did. One that nobody answered can still
    // say `pending`: only the next new request writes down that the time of the others is over (`createAsk`).
    if (ask.ends >= cutoff) return true;
    // The next first deploy of the app goes by what its approver changed. A no has a row of its own (noes.ts).
    if (ask.first === 1 && safely(() => counts(ask.id), true, `the request ${ask.id}`)) return true;
    // Whoever approved a share that still stands takes all of it back on the page of the request.
    const shares = ask.grants === null ? [] : (JSON.parse(ask.grants) as { readonly id: string }[]);
    if (shares.some(({ id }) => store.getWire(sql, id) !== null || undoable().has(id))) return true;
    if (named().has(ask.id)) return true;
    // A page that waits for its first files goes once all of its approvals ended (site-prune.ts).
    if (
      ask.shape === "card.create" &&
      ask.page !== null &&
      store.getCard(sql, ask.page) !== null &&
      isEmptySite(sql, ask.page)
    )
      return true;
    // The change of its answer can be younger, and shows it in History.
    return answeredByChange(sql, ask.id);
  };
}

/**
 * The requests of several people. While combined approvals are on, only the page of one is left a week after its end, and
 * that goes with the changes (`requests/past.ts`). After somebody turned them off nothing does that, so those go here.
 */
function pruneSeveral(sql: SqlStorage, cutoff: number): boolean {
  if (!store.identityEnabled(sql)) return false;
  const gone = sql
    .exec(
      `DELETE FROM request_parents WHERE id IN (SELECT id FROM request_parents WHERE closed_at < ?
         AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY closed_at LIMIT ?) RETURNING 1`,
      cutoff,
      JSON.stringify(keptRequests(sql)),
      ASKS_PER_RUN,
    )
    .toArray().length;
  if (gone > 0) store.forgetAudiences(sql);
  return gone === ASKS_PER_RUN;
}

/** Runs in the daily clean-up of History, oldest first. true: there is more to look at. */
export function pruneAsks(sql: SqlStorage, now: number): boolean {
  const cutoff = now - store.historyKept(sql).days * 24 * 60 * 60_000;
  const several = pruneSeveral(sql, cutoff);
  const [at, id] = JSON.parse(store.getMeta(sql, CURSOR) ?? '[0,""]') as [number, string];
  const old = sql
    .exec<Old>(
      `SELECT id, created_at, shape, max(expires_at, coalesce(json_extract(spec,'$.answer.until'), 0)) AS ends,
         coalesce(json_type(spec,'$.answer')='object', 0) AND json_type(spec,'$.deploy') IS NOT NULL AS first,
         json_extract(spec,'$.publish.cardId') AS page, json_extract(spec,'$.answer.grants') AS grants
       FROM asks WHERE ${NEWEST_FIRST} AND created_at < ? AND (created_at, id) > (?, ?)
       ORDER BY created_at, id LIMIT ?`,
      cutoff,
      at,
      id,
      LOOKS,
    )
    .toArray();
  const needed = stillNeeded(sql, cutoff);
  let gone = 0;
  let last: Old | undefined;
  for (const ask of old) {
    if (gone === ASKS_PER_RUN) break;
    last = ask;
    if (needed(ask)) continue;
    sql.exec("DELETE FROM asks WHERE id=?", ask.id);
    gone += 1;
  }
  const more = last !== undefined && (gone === ASKS_PER_RUN || old.length === LOOKS);
  if (more) store.putMeta(sql, CURSOR, JSON.stringify([last!.created_at, last!.id]));
  else if (id !== "") store.deleteMeta(sql, CURSOR);
  return more || several;
}
