// Rows that named a card or a call that is gone. Nobody reads them any more, so the daily retention removes them.
import { CHANGES_KEPT_DAYS } from "../db/store.ts";

const DAY = 86_400_000;
/** So many rows of each table for a day, as `pruneHistory`. */
const BATCH = 250;
const HOOK_TOKEN = "site-hook-token:";
const HOOK_CLIENT = "site-hook-client:";

/**
 * K-414: the name of the sealed hook token of one card in the `secrets` table. Sealed like the relay token, never in
 * `plugin_kv` or a copy of kitshn.
 */
export const hookTokenSecret = (cardId: string) => HOOK_TOKEN + cardId;
/** The `meta` key of the client id of `hookTokenSecret`. */
export const hookClientKey = (cardId: string) => `${HOOK_CLIENT}${cardId}` as const;

/**
 * A page that came through the map (`site_drops`) as long after its start as History keeps a change, when it has no card
 * and no version that Undo could bring back. The hook token of a card that is gone: if the card comes back, its next run
 * of the reconciler takes the same token of Cloudflare again.
 */
export function pruneForgotten(sql: SqlStorage, now: number): void {
  sql.exec(
    `DELETE FROM site_drops WHERE (caller, request_id) IN (SELECT caller, request_id FROM site_drops
      WHERE created<? AND (card_id IS NULL OR (card_id NOT IN (SELECT id FROM cards)
        AND card_id NOT IN (SELECT card_id FROM site_heads))) LIMIT ?)`,
    now - CHANGES_KEPT_DAYS * DAY,
    BATCH,
  );
  for (const [table, column, prefix] of [
    ["secrets", "name", HOOK_TOKEN],
    ["meta", "key", HOOK_CLIENT],
  ] as const)
    sql.exec(
      `DELETE FROM ${table} WHERE ${column} IN (SELECT ${column} FROM ${table}
        WHERE ${column} GLOB ? AND substr(${column},?) NOT IN (SELECT id FROM cards) LIMIT ?)`,
      prefix + "*",
      prefix.length + 1,
      BATCH,
    );
}
