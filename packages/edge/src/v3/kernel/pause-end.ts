// A Pause ends each open request and each approval that nobody used yet, While kitshn is paused, its
// mode says so and nothing of it counts (`operation` in operation-requests.ts).
// Nobody can ask or approve then, so Resume, the only way out, writes it down for good. The Pause itself writes none of
// it, because it has to work at the daily limit too.
import { LOOK_MS } from "@kitshn/core";
import { STANDING } from "../db/identity-migration.ts";
import { endCodes } from "./join.ts";
import { endPreviews } from "./preview-access.ts";
import { COPY_OP } from "./operation-references.ts";
import type { StandingEnd } from "./standing.ts";

/**
 * Runs in the transaction of Resume, while the mode still says that kitshn is paused. Whole tables at once, because a
 * request that kitshn cannot read must not keep it paused.
 */
export function endOpen(sql: SqlStorage, now: number): void {
  // The Pause itself ends the rest, but it goes on when that fails, as at the daily limit. So Resume ends it too.
  // A code that needed no approval waited, and works again.
  endCodes(sql, now, ({ request }) => request !== undefined);
  endRequests(sql, now);
}

/** Ends what people approved, for good: requests, looks, terminals, codes and what runs by itself. */
function endRequests(sql: SqlStorage, now: number): void {
  // What runs by itself on approvals.
  sql.exec(
    `UPDATE request_operation_refs SET projection=json_set(projection,'$.standsUntil',json(?))
      WHERE ${STANDING} AND json_type(projection,'$.standsUntil') IS NULL`,
    JSON.stringify({ at: now, why: "pause" } satisfies StandingEnd),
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
  sql.exec(
    `UPDATE request_parents SET closed='stale', closed_at=?, attempt=NULL,
      frozen=json_set(frozen,'$.endedByPause',json('true')) WHERE closed IS NULL`,
    now,
  );
}
