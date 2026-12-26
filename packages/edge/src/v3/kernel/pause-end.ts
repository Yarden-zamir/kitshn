// A Pause ends each open request and each approval that nobody used yet, of one person or of several. While kitshn is
// paused, its mode says so and nothing of it counts (`endOf` in ask-state.ts, `operation` in operation-requests.ts).
// Nobody can ask or approve then, so Resume, the only way out, writes it down for good. The Pause itself writes none of
// it, because it has to work at the daily limit too.
import { identityEnabled } from "../db/store.ts";
import { endUnread } from "../requests/lifecycle.ts";
import type { DeployRequests } from "./operation-requests.ts";

/** Runs in the transaction of Resume, while the mode still says that kitshn is paused. */
export function endOpen(sql: SqlStorage, several: Pick<DeployRequests, "endOpen"> | null, now: number): void {
  // A longer approval gave a share, and that goes on. So does a call that started.
  sql.exec(
    `UPDATE asks SET state='expired', spec=json_set(spec,'$.endedByPause',json('true'))
      WHERE expires_at>? AND (state='pending' OR (state='approved' AND json_extract(spec,'$.usedAt') IS NULL
        AND json_extract(spec,'$.answer.duration')='once' AND json_type(spec,'$.run') IS NULL
        AND json_type(spec,'$.client') IS NULL))`,
    now,
  );
  if (!identityEnabled(sql)) return;
  // Without combined approvals nobody can read these, but they must not come back with them.
  if (several) several.endOpen();
  else endUnread(sql, now);
}
