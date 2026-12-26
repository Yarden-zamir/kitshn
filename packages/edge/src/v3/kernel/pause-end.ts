// A Pause ends each open request and each approval that nobody used yet, of one person or of several. While kitshn is
// paused, its mode says so and nothing of it counts (`endOf` in ask-state.ts, `operation` in operation-requests.ts).
// Nobody can ask or approve then, so Resume, the only way out, writes it down for good. The Pause itself writes none of
// it, because it has to work at the daily limit too.
import { identityEnabled } from "../db/store.ts";

/**
 * Runs in the transaction of Resume, while the mode still says that kitshn is paused. Whole tables at once, because a
 * request that kitshn cannot read must not keep it paused.
 */
export function endOpen(sql: SqlStorage, now: number): void {
  // A longer approval gave a share, and that goes on, but not what else its first call could still do with it. A call
  // that started goes on.
  sql.exec(
    `UPDATE asks SET spec=json_set(spec,'$.endedByPause',json('true')),
        state=iif(state='approved' AND json_extract(spec,'$.answer.duration')<>'once', state, 'expired')
      WHERE expires_at>? AND (state='pending' OR (state='approved' AND json_extract(spec,'$.usedAt') IS NULL
        AND json_type(spec,'$.answer.until') IS NULL
        AND json_type(spec,'$.run') IS NULL AND json_type(spec,'$.client') IS NULL))`,
    now,
  );
  // An approval of new versions for a day outlives its request and gave no share. It is never marked as used, but each
  // version names the one that it runs on (`Plan.consentId`), for longer than that day.
  sql.exec(
    `UPDATE asks SET spec=json_set(spec,'$.endedByPause',json('true')), state='expired'
      WHERE state='approved' AND json_extract(spec,'$.answer.until')>? AND json_extract(spec,'$.usedAt') IS NULL
        AND NOT EXISTS (SELECT 1 FROM site_releases r WHERE r.caller=asks.caller
          AND r.card_id=json_extract(asks.spec,'$.publish.cardId') AND json_extract(r.plan,'$.consentId')=asks.id)`,
    now,
  );
  // Also while combined approvals are off, or their requests would come back with them.
  if (!identityEnabled(sql)) return;
  sql.exec(
    "DELETE FROM request_prompts WHERE parent IN (SELECT id FROM request_parents WHERE closed IS NULL)",
  );
  sql.exec(
    `UPDATE request_parents SET closed='stale', closed_at=?, attempt=NULL,
      frozen=json_set(frozen,'$.endedByPause',json('true')) WHERE closed IS NULL`,
    now,
  );
}
