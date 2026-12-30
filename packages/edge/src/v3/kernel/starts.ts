// A deploy that goes live some time after its approval: first its files have to arrive. The approval is used up when the
// deploy starts, and from then on this record carries it. One card has one record, so a newer deploy ends the older one.
// The Job of a Worker is the record's own. A machine reports the Job of a Compose app, and each new try has another one.
import { refusalSentence, type CardId, type MemberId } from "@kitshn/core";
import * as store from "../db/store.ts";
import type { Start } from "../plugins/contract.ts";
import { OpFailure } from "./op.ts";
import type { BroughtEvent } from "./brought-events.ts";
import type { Actions } from "./schedules.ts";
import type { Says } from "./version-lines.ts";
import { SERVICE_PUBLISH_OP } from "./workload-placement.ts";

/** The op of the machine that deploys a Compose app, which names its Job. */
export const COMPOSE_BUNDLE_OP = "compose.deploy_bundle";
/** A Pass that nobody used keeps its row until its Job ends, so a queued Job without one has its Session. */
const OPENED = `summary=? AND (state='running' OR (state='queued' AND NOT EXISTS
  (SELECT 1 FROM passes WHERE job_id=jobs.id AND used_nonce IS NULL)))`;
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
  /** As JSON. A Worker: `Uploading`. A Compose app: `Landing`. */
  upload: string | null;
  uploaded: number;
  upload_ends: number;
  at: number;
};
/** A Worker that waits for its files: their token, and the subscriptions that its people approved with it. */
interface Uploading {
  readonly token?: string;
  readonly events?: readonly BroughtEvent[];
}
/** An older kitshn wrote the bare token, which is no JSON object. */
const uploadingOf = (upload: string | null): Uploading =>
  upload === null ? {} : upload.startsWith("{") ? (JSON.parse(upload) as Uploading) : { token: upload };
/** What the start of a Worker brings (`Start.bring`). */
export const workerBrings = ({ upload }: StartRow) => uploadingOf(upload).events ?? [];
/** What a card gets once its Compose app runs: its Actions, and what the page said (`version-lines.ts`). */
export interface Landing {
  readonly actions: string | null;
  /** The Actions of the card when it started. */
  readonly before?: Actions;
  /** Those of them that somebody had ended by then. */
  readonly ended?: readonly string[];
  readonly says?: Says;
  /** The buttons of this service rest on its own right (`ofService`), which can go before it is live. */
  readonly ofApp?: true;
  /** The subscriptions that its people approved with it. */
  readonly events?: readonly BroughtEvent[];
}
/**
 * People approved what the first try would change. The next one goes by that too, and brings nothing that their page did
 * not name.
 */
const seenBefore = (older: StartRow | undefined, approval: string | null): Partial<Landing> => {
  // A start without one had no try yet.
  if (!older?.upload || approval === null || older.approval !== approval) return {};
  const { before, ended, events = [] } = landingOf(older);
  return { ...(before === undefined ? {} : { before }), ...(ended === undefined ? {} : { ended }), events };
};
export const SERVICE_WORKS =
  "Another deploy of this service works right now, so this one did not start. Start it again when that one is over.";
export const landingOf = (start: StartRow | undefined) =>
  JSON.parse(start?.upload ?? '{"actions":null}') as Landing;
type Same = Pick<StartRow, "card_id" | "op" | "caller"> & Partial<Pick<StartRow, "plan" | "live">>;

/** Whether nothing else happened to the app since the deploy started, or wrote its own settings (`Start.attempt`). */
export const stillOpen = (start: StartRow, live: string | null | undefined, now: number) =>
  start.at > now - DAY && (start.state === "activating" || start.live === live);

/** The deploy that this call goes on with. Another live version ends it, unless it was going live itself. */
export function findStart(sql: SqlStorage, same: Same, now: number): StartRow | null {
  const row = sql
    .exec<StartRow>(
      "SELECT * FROM deploy_starts WHERE card_id=? AND op=? AND caller=?",
      same.card_id,
      same.op,
      same.caller,
    )
    .toArray()[0];
  if (!row || !stillOpen(row, same.plan === undefined ? row.live : same.live, now)) return null;
  return same.plan === undefined || row.plan === same.plan ? row : null;
}

const endJobs = (sql: SqlStorage, jobs: readonly { job: string }[], summary: string, now: number) => {
  for (const { job: id } of jobs) {
    const job = store.getJob(sql, id);
    // A deploy that runs on a machine ends there. Nobody can use the Pass of one that waits any more.
    if (job?.state === "queued" || (job?.state === "running" && job.summary !== COMPOSE_BUNDLE_OP))
      store.putJob(sql, { ...job, state: "failed", summary, endedAt: now });
  }
};

/** Runs in the transaction that uses the approval up. */
export function beginStart(
  sql: SqlStorage,
  start: Pick<StartRow, "card_id" | "op" | "caller" | "plan" | "live" | "approval"> & {
    readonly job?: string | undefined;
  },
  now: number,
): StartRow {
  requireNoneOpened(sql, start.card_id);
  const older = sql
    .exec<{ job: string }>("DELETE FROM deploy_starts WHERE card_id=? RETURNING job", start.card_id)
    .toArray();
  endJobs(sql, older, "A newer deploy of this app took its place.", now);
  return sql
    .exec<StartRow>(
      `INSERT INTO deploy_starts(card_id,job,op,caller,plan,live,approval,state,at)
       VALUES (?,?,?,?,?,?,?,'staging',?) RETURNING *`,
      start.card_id,
      start.job ?? crypto.randomUUID(),
      start.op,
      start.caller,
      start.plan,
      start.live,
      start.approval,
      now,
    )
    .one();
}

function requireNoneWorks(sql: SqlStorage, cardId: CardId): void {
  // It ends when the machine says so, starts again or is another computer. A Job whose end nobody heard needs a stop.
  const works = openedDeploy(sql, cardId, SERVICE_PUBLISH_OP);
  if (works)
    throw new OpFailure(
      "refused",
      `${SERVICE_WORKS} If it hangs, stop it first: kitshn jobs stop ${cardId} ${works.job}`,
    );
}

/**
 * A service starts on a yes for one deploy. As for a Compose app, it waits for the one that works, and takes the place of
 * one of the same caller that did not open its Session yet, so only one of them goes live.
 */
export function startOnce(sql: SqlStorage, cardId: CardId, caller: MemberId, now: number): void {
  requireNoneWorks(sql, cardId);
  const older = sql
    .exec<{ job: string }>(
      "SELECT id AS job FROM jobs WHERE card_id=? AND caller=? AND summary=? AND state='queued'",
      cardId,
      caller,
      SERVICE_PUBLISH_OP,
    )
    .toArray();
  endJobs(sql, older, "A newer deploy of this app took its place.", now);
}

/**
 * The start of a service that brings Actions. The next start of the same app takes its place, but not while this one
 * works: the machine refuses a second one then, and the first would go live without its Actions.
 */
export function beginBringing(
  sql: SqlStorage,
  start: Pick<StartRow, "card_id" | "job" | "op" | "caller" | "approval">,
  landing: Landing,
  now: number,
): void {
  requireNoneWorks(sql, start.card_id);
  const [older] = sql
    .exec<StartRow>("DELETE FROM deploy_starts WHERE card_id=? RETURNING *", start.card_id)
    .toArray();
  sql.exec(
    `INSERT INTO deploy_starts(card_id,job,op,caller,plan,live,approval,state,upload,at)
     VALUES (?,?,?,?,'',NULL,?,'activating',?,?)`,
    start.card_id,
    start.job,
    start.op,
    start.caller,
    start.approval,
    JSON.stringify({ ...landing, ...seenBefore(older, start.approval) }),
    now,
  );
}
/** The requests of the deploys that did not end yet. */
export const startedOn = (sql: SqlStorage): string[] =>
  sql
    .exec<{ id: string }>("SELECT approval AS id FROM deploy_starts WHERE approval IS NOT NULL")
    .toArray()
    .map(({ id }) => id);

export function endOldStarts(sql: SqlStorage, now: number) {
  const old = sql
    .exec<{ job: string }>(
      // The end of a deploy that still runs needs its record.
      `DELETE FROM deploy_starts WHERE at<=? AND NOT EXISTS
        (SELECT 1 FROM jobs WHERE jobs.id=deploy_starts.job AND ${OPENED}) RETURNING job`,
      now - DAY,
      COMPOSE_BUNDLE_OP,
    )
    .toArray();
  endJobs(sql, old, "This deploy did not finish within 24 hours. Deploy again.", now);
}

/** The Job of a deploy whose Session opened on this machine and that did not end, as far as kitshn knows. */
export const openedDeploy = (sql: SqlStorage, cardId: CardId, op = COMPOSE_BUNDLE_OP) =>
  sql
    .exec<{ job: string; since: number }>(
      `SELECT id AS job, created_at AS since FROM jobs
        WHERE card_id=?1 AND place_id=(SELECT place_id FROM cards WHERE id=?1) AND ${OPENED.replace("?", "?2")}`,
      cardId,
      op,
    )
    .toArray()[0];
/** A Session can open while a call waits for something else. */
const requireNoneOpened = (sql: SqlStorage, cardId: CardId) => {
  if (openedDeploy(sql, cardId)) throw new OpFailure("refused", refusalSentence({ reason: "interrupted" }));
};

/** Whether a deploy goes on with this approval. */
export const hasStart = (sql: SqlStorage, approval: string) =>
  sql.exec("SELECT 1 FROM deploy_starts WHERE approval=?", approval).toArray().length > 0;

/** The deploy that this Job belongs to. */
export const startOf = (sql: SqlStorage, job: string) =>
  sql.exec<StartRow>("SELECT * FROM deploy_starts WHERE job=?", job).toArray()[0];

export const endStart = (sql: SqlStorage, job: string) =>
  sql.exec<StartRow>("DELETE FROM deploy_starts WHERE job=? RETURNING *", job).toArray()[0];

/** What the handler of the deploy sees. Each write names the Job, so a call that a newer deploy replaced changes nothing. */
export function startHandle(
  sql: SqlStorage,
  { card_id, job, live, state, approval }: StartRow,
  seen: string | null,
  says: Says | undefined,
): Start {
  const write = (set: string, ...values: (string | number | null)[]) =>
    sql.exec(`UPDATE deploy_starts SET ${set} WHERE job=?`, ...values, job).rowsWritten > 0;
  const uploading = () => uploadingOf(startOf(sql, job)?.upload ?? null);
  return {
    job,
    approved: approval !== null,
    live,
    seen,
    stopped: state === "activating",
    open: () => sql.exec("SELECT 1 FROM deploy_starts WHERE job=?", job).toArray().length > 0,
    upload() {
      const [row] = sql
        .exec<{ upload: string; done: number }>(
          "SELECT upload, uploaded AS done FROM deploy_starts WHERE job=? AND upload IS NOT NULL AND upload_ends>?",
          job,
          Date.now(),
        )
        .toArray();
      const { token } = uploadingOf(row?.upload ?? null);
      return row && token !== undefined ? { token, done: row.done === 1 } : null;
    },
    keepUpload: (token, done) =>
      void write(
        "upload=?, uploaded=?, upload_ends=?",
        JSON.stringify({ ...uploading(), token } satisfies Uploading),
        Number(done),
        Date.now() + UPLOAD_MS,
      ),
    bring(events) {
      if (approval === null || uploading().events) return;
      write("upload=?", JSON.stringify({ ...uploading(), events: events(approval) } satisfies Uploading));
    },
    activate: () => write("state='activating'"),
    back() {
      const { events } = uploading();
      write("state='staging', upload=?", events ? JSON.stringify({ events } satisfies Uploading) : null);
    },
    attempt(next, now) {
      requireNoneOpened(sql, card_id);
      endJobs(sql, [{ job }], "The same deploy started again.", now);
      return write(
        "job=?, live=?, upload=?",
        next.job,
        next.live,
        says
          ? JSON.stringify({
              actions: next.actions,
              before: next.before,
              ended: next.ended,
              ...(next.events ? { events: next.events } : {}),
              ...seenBefore(startOf(sql, job), approval),
              says,
            } satisfies Landing)
          : null,
      );
    },
    end: () => void endStart(sql, job),
  };
}
