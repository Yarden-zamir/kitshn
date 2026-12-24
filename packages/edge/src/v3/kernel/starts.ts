// A deploy that goes live some time after its approval: first its files have to arrive. The approval is used up when the
// deploy starts, and from then on this record carries it. One card has one record, so a newer deploy ends the older one.
import type { CardId, MemberId } from "@kitshn/core";
import * as store from "../db/store.ts";
import type { Start } from "../plugins/contract.ts";

const DAY = 24 * 60 * 60 * 1000;
/** Cloudflare takes the token of an upload for an hour. */
const UPLOAD_MS = 55 * 60 * 1000;
export type StartRow = {
  card_id: CardId;
  job: string;
  op: string;
  caller: MemberId;
  /** The digest of what the approval covers, and the version that was live then. */
  plan: string;
  live: string | null;
  approval: string | null;
  state: "staging" | "activating";
  upload: string | null;
  uploaded: number;
  upload_ends: number;
  at: number;
};
type Same = Pick<StartRow, "card_id" | "op" | "caller"> & Partial<Pick<StartRow, "plan" | "live">>;

/** The deploy that this call goes on with. Another live version ends it, unless it was going live itself. */
export function findStart(sql: SqlStorage, same: Same, now: number): StartRow | null {
  const row = sql
    .exec<StartRow>(
      "SELECT * FROM deploy_starts WHERE card_id=? AND op=? AND caller=? AND at>?",
      same.card_id,
      same.op,
      same.caller,
      now - DAY,
    )
    .toArray()[0];
  if (!row || same.plan === undefined) return row ?? null;
  return row.plan === same.plan && (row.state === "activating" || row.live === same.live) ? row : null;
}

const endJobs = (sql: SqlStorage, jobs: readonly { job: string }[], summary: string, now: number) => {
  for (const { job: id } of jobs) {
    const job = store.getJob(sql, id);
    if (job?.state === "running") store.putJob(sql, { ...job, state: "failed", summary, endedAt: now });
  }
};

/** Runs in the transaction that uses the approval up. */
export function beginStart(
  sql: SqlStorage,
  start: Pick<StartRow, "card_id" | "op" | "caller" | "plan" | "live" | "approval">,
  now: number,
): StartRow {
  const older = sql
    .exec<{ job: string }>("DELETE FROM deploy_starts WHERE card_id=? RETURNING job", start.card_id)
    .toArray();
  endJobs(sql, older, "A newer deploy of this app took its place.", now);
  return sql
    .exec<StartRow>(
      `INSERT INTO deploy_starts(card_id,job,op,caller,plan,live,approval,state,at)
       VALUES (?,?,?,?,?,?,?,'staging',?) RETURNING *`,
      start.card_id,
      crypto.randomUUID(),
      start.op,
      start.caller,
      start.plan,
      start.live,
      start.approval,
      now,
    )
    .one();
}

export function endOldStarts(sql: SqlStorage, now: number) {
  const old = sql
    .exec<{ job: string }>("DELETE FROM deploy_starts WHERE at<=? RETURNING job", now - DAY)
    .toArray();
  endJobs(sql, old, "This deploy did not finish within 24 hours. Deploy again.", now);
}

/** What the handler of the deploy sees. Each write names the Job, so a call that a newer deploy replaced changes nothing. */
export function startHandle(sql: SqlStorage, { job, live, state }: StartRow, seen: string | null): Start {
  const write = (set: string, ...values: (string | number | null)[]) =>
    sql.exec(`UPDATE deploy_starts SET ${set} WHERE job=?`, ...values, job).rowsWritten > 0;
  return {
    job,
    live,
    seen,
    stopped: state === "activating",
    open: () => sql.exec("SELECT 1 FROM deploy_starts WHERE job=?", job).toArray().length > 0,
    upload() {
      const [row] = sql
        .exec<{ token: string; done: number }>(
          "SELECT upload AS token, uploaded AS done FROM deploy_starts WHERE job=? AND upload IS NOT NULL AND upload_ends>?",
          job,
          Date.now(),
        )
        .toArray();
      return row ? { token: row.token, done: row.done === 1 } : null;
    },
    keepUpload: (token, done) =>
      void write("upload=?, uploaded=?, upload_ends=?", token, Number(done), Date.now() + UPLOAD_MS),
    activate: () => write("state='activating'"),
    back: () => void write("state='staging', upload=NULL"),
    end: () => void sql.exec("DELETE FROM deploy_starts WHERE job=?", job),
  };
}
