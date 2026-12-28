// A Pause ends each open request and each approval that nobody used yet, of one person or of several. While kitshn is
// paused, its mode says so and nothing of it counts (`endOf` in ask-state.ts, `operation` in operation-requests.ts).
// Nobody can ask or approve then, so Resume, the only way out, writes it down for good. The Pause itself writes none of
// it, because it has to work at the daily limit too.
import { LOOK_MS } from "@kitshn/core";
import { STANDING } from "../db/identity-migration.ts";
import { getAsk, identityEnabled } from "../db/store.ts";
import { endCodes } from "./join.ts";
import { endPreviews } from "./preview-access.ts";
import { COPY_OP } from "./operation-references.ts";
import type { StandingEnd } from "./standing.ts";

export const TURNED_OFF = "Somebody turned combined approvals off.";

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
  // The Pause itself ends the rest, but it goes on when that fails, as at the daily limit. So Resume ends it too.
  // A code that needed no approval waited, and works again.
  endCodes(sql, now, ({ request }) => request !== undefined);
  // Also while combined approvals are off, or their requests would come back with them.
  if (identityEnabled(sql)) endRequests(sql, now, "pause");
}

/** Ends what one person approved or several, for good: requests, looks, terminals, codes and what runs by itself. */
export function endRequests(sql: SqlStorage, now: number, why: "pause" | "off"): void {
  // An ordinary request keeps its code.
  if (why === "off") endCodes(sql, now, ({ request }) => request !== undefined && !getAsk(sql, request));
  // What runs by itself on approvals.
  sql.exec(
    `UPDATE request_operation_refs SET projection=json_set(projection,'$.standsUntil',json(?))
      WHERE ${STANDING} AND json_type(projection,'$.standsUntil') IS NULL`,
    JSON.stringify({ at: now, why } satisfies StandingEnd),
  );
  endPreviews(sql, true);
  // The time of each look is over. `endLooks` closes what it opened, right after this.
  sql.exec(
    `UPDATE request_operation_refs SET projection=json_set(projection,'$.until',?)
      WHERE json_extract(projection,'$.until')>? AND parent IN
        (SELECT id FROM request_parents WHERE closed='consumed' AND closed_at>?)`,
    now,
    now,
    now - 2 * LOOK_MS,
  );
  sql.exec(
    "DELETE FROM request_prompts WHERE parent IN (SELECT id FROM request_parents WHERE closed IS NULL)",
  );
  // Whoever read a stored value or a copy of a Site on approvals asks again before they read more.
  sql.exec(
    "UPDATE request_operation_refs SET projection=json_remove(projection,'$.values') WHERE json_type(projection,'$.values') IS NOT NULL",
  );
  sql.exec(
    "UPDATE request_operation_refs SET projection=json_set(projection,'$.ended',json('true')) WHERE json_extract(projection,'$.review.op')=?",
    COPY_OP,
  );
  if (why === "off")
    sql.exec(
      `UPDATE request_operation_refs SET projection=json_set(projection,'$.why',?)
        WHERE parent IN (SELECT id FROM request_parents WHERE closed IS NULL)`,
      TURNED_OFF,
    );
  sql.exec(
    `UPDATE request_parents SET closed='stale', closed_at=?, attempt=NULL,
      frozen=iif(?, json_set(frozen,'$.endedByPause',json('true')), frozen) WHERE closed IS NULL`,
    now,
    why === "pause" ? 1 : 0,
  );
}
