// The site database owns pending submissions. The kernel owns subscription matching and delivery.
import type { ActiveSiteBackend, RowWrite, RowWriteResult, SiteRow } from "@kitshn/core/active-site";
import type { JobCause } from "../db/store.ts";
import type { WaitingWork } from "./go-back.ts";

export interface EdgeSiteBackend extends ActiveSiteBackend {
  writeRow(write: RowWrite, cause?: JobCause | null): Promise<RowWriteResult>;
  /** The work that came back when the app went back in time. */
  waitingWork(): Promise<readonly WaitingWork[]>;
  decideWaiting(id: string, action: "run" | "drop"): Promise<"done" | "gone" | "full">;
}

export interface SiteSubmission {
  readonly id: string;
  readonly time: number;
  readonly siteId: string;
  readonly collection: string;
  readonly rowId: string;
  readonly cause: JobCause | null;
}

export type SubmissionReply = "ack" | "budget";

// SQLite supplies the queue order without a secondary index. A normal submission costs one insert and one delete.
// A hold updates only the head. New entries wait behind it, even after a restart.
export const OUTBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS site_outbox (
  position INTEGER PRIMARY KEY,
  event TEXT NOT NULL,
  due INTEGER NOT NULL
)`;

type Pending = { position: number; event: string; due: number };

export function recordSubmission(
  sql: SqlStorage,
  siteId: string,
  row: SiteRow,
  cause: JobCause | null,
): void {
  const event: SiteSubmission = {
    id: crypto.randomUUID(),
    time: row.createdAt,
    siteId,
    collection: row.collection,
    rowId: row.id,
    cause,
  };
  // The row of a burst can be dated slightly ahead of the clock. Its event is still due now.
  sql.exec("INSERT INTO site_outbox (event, due) VALUES (?, ?)", JSON.stringify(event), Date.now());
}

function first(sql: SqlStorage): Pending | undefined {
  return sql.exec<Pending>("SELECT * FROM site_outbox ORDER BY position LIMIT 1").toArray()[0];
}

export const nextSubmission = (sql: SqlStorage): number | null => first(sql)?.due ?? null;

const DAY = 86_400_000;
const RETRY = 60_000;

/** Keep the entry through a lost response. Fence stale replies after purge, which can reuse a position. */
export async function drainSubmissions(
  sql: SqlStorage,
  publish: (event: SiteSubmission) => Promise<SubmissionReply>,
  limit: number,
): Promise<void> {
  for (let i = 0; i < limit; i++) {
    const head = first(sql);
    const start = Date.now();
    if (!head || head.due > start) return;
    let reply: SubmissionReply | undefined;
    try {
      reply = await publish(JSON.parse(head.event) as SiteSubmission);
      if (reply !== "ack" && reply !== "budget") throw new Error("Unexpected site submission reply.");
    } catch {
      console.error("Site submission lacks an acknowledgement. The site will retry.");
    }
    if (reply === "ack") {
      sql.exec("DELETE FROM site_outbox WHERE position = ? AND event = ?", head.position, head.event);
      continue;
    }
    const due = reply === "budget" ? (Math.floor(start / DAY) + 1) * DAY : Date.now() + RETRY;
    sql.exec(
      "UPDATE site_outbox SET due = ? WHERE position = ? AND event = ?",
      due,
      head.position,
      head.event,
    );
    return;
  }
}
