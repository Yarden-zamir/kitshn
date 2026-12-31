// Requests go as old changes do, after the days that an owner set (`HistoryKept`).
import { NEWEST_FIRST } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { keptRequests } from "./standing.ts";

/**
 * SQLite counts one written row for each delete. A request has up to eight index entries too, so even if Cloudflare counts
 * each of them, the four runs of a day stay below 4,000.
 */
export const ASKS_PER_RUN = 100;

/** Runs in the daily clean-up of History, oldest first. true: there is more to look at. */
export function pruneAsks(sql: SqlStorage, now: number): boolean {
  const cutoff = now - store.historyKept(sql).days * 24 * 60 * 60_000;
  const several = sql
    .exec(
      `DELETE FROM request_parents WHERE id IN (SELECT id FROM request_parents WHERE closed_at < ?
         AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY closed_at LIMIT ?) RETURNING 1`,
      cutoff,
      JSON.stringify(keptRequests(sql)),
      ASKS_PER_RUN,
    )
    .toArray().length;
  if (several > 0) store.forgetAudiences(sql);
  // From before 3.0. Nothing makes one any more.
  const older = sql
    .exec(
      `DELETE FROM asks WHERE id IN (SELECT id FROM asks WHERE ${NEWEST_FIRST} AND created_at < ? ORDER BY created_at LIMIT ?) RETURNING 1`,
      cutoff,
      ASKS_PER_RUN,
    )
    .toArray().length;
  return several === ASKS_PER_RUN || older === ASKS_PER_RUN;
}
