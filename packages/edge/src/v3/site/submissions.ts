// The site database owns pending submissions. The kernel owns subscription matching and delivery.
import type { EventPayload } from "@kitshn/core";
import {
  uploadCard,
  type ActiveSiteBackend,
  type JobCause,
  type RowWrite,
  type RowWriteResult,
  type SiteRow,
  type SiteUpload,
} from "@kitshn/core/active-site";
import type { MovingData, SiteData, SiteVisitors } from "../shared/site-data.ts";

export interface EdgeSiteBackend extends ActiveSiteBackend {
  writeRow(write: RowWrite, cause?: JobCause | null): Promise<RowWriteResult>;
  /** A file of `site.upload_add` (`SiteData`). Neither call records an event, so a file of an import starts no work. */
  stageFile(upload: SiteUpload, maxBytes: number): Promise<ReturnType<SiteData["stageFile"]>>;
  finishFile(upload: SiteUpload, maxBytes: number): Promise<ReturnType<SiteData["finishFile"]>>;
  /** What the visitors of a Site for anyone who signs in left here (`SiteData`). */
  visitors(blocked: readonly string[], limit: number): Promise<SiteVisitors>;
  /** `exportSite` with the key of each file, which names exactly one file for ever. */
  exportMove(): Promise<MovingData | null>;
}

interface Entry {
  readonly id: string;
  readonly time: number;
  readonly siteId: string;
  readonly cause: JobCause | null;
}

/** What a visitor sent: a new row or a finished upload. An entry of an older version has no `upload`, so it is a row. */
export type SiteSubmission = Entry &
  (
    | { readonly collection: string; readonly rowId: string; readonly upload?: undefined }
    | {
        readonly upload: EventPayload<"site.uploaded">;
        readonly collection?: undefined;
        readonly rowId?: undefined;
      }
  );

export type SubmissionReply = "ack" | "budget";

// SQLite supplies the queue order without a secondary index. A normal submission costs one insert and one delete.
// A hold updates only the head. New entries wait behind it, even after a restart.
export const OUTBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS site_outbox (
  position INTEGER PRIMARY KEY,
  event TEXT NOT NULL,
  due INTEGER NOT NULL
)`;

/** What the queue needs of a database: a Durable Object has it, and a machine wraps `bun:sqlite` in it. */
export interface OutboxSql {
  exec<T extends Record<string, string | number | null>>(
    text: string,
    ...params: (string | number)[]
  ): { toArray(): T[] };
}

type Pending = { position: number; event: string; due: number };

export function recordSubmission(sql: OutboxSql, siteId: string, row: SiteRow, cause: JobCause | null): void {
  const { createdAt: time, collection, id: rowId } = row;
  add(sql, { id: crypto.randomUUID(), time, siteId, collection, rowId, cause });
}

/** The key of the file names the site, so an older Worker that finishes an upload needs to send nothing new. */
export function recordUploadEvent(sql: OutboxSql, file: SiteUpload): void {
  const { id: uploadId, filename, contentType, sizeBytes } = file;
  add(sql, {
    id: crypto.randomUUID(),
    // `createdAt` is the start of the upload.
    time: Date.now(),
    siteId: uploadCard(file.r2Key),
    upload: { uploadId, filename, contentType, sizeBytes },
    cause: null,
  });
}

function add(sql: OutboxSql, event: SiteSubmission): void {
  // The row of a burst can be dated slightly ahead of the clock. Its event is still due now.
  sql.exec("INSERT INTO site_outbox (event, due) VALUES (?, ?)", JSON.stringify(event), Date.now());
}

function first(sql: OutboxSql): Pending | undefined {
  return sql.exec<Pending>("SELECT * FROM site_outbox ORDER BY position LIMIT 1").toArray()[0];
}

export const nextSubmission = (sql: OutboxSql): number | null => first(sql)?.due ?? null;

const DAY = 86_400_000;
const RETRY = 60_000;

/** Keep the entry through a lost response. Fence stale replies after purge, which can reuse a position. */
export async function drainSubmissions(
  sql: OutboxSql,
  publish: (event: SiteSubmission) => Promise<SubmissionReply>,
  limit: number,
  stopped = () => false,
): Promise<void> {
  for (let i = 0; i < limit && !stopped(); i++) {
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
