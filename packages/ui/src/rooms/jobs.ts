// The Jobs of a card (docs/v3/architecture.md section 4): `jobs.list` for the rows, and for one Job its output. A
// running Job streams over a Session of `jobs.attach`; an ended one reads its spool on the machine (`jobs.output`), and
// so does the run of an event, which many people may read at once, from its first line.
// The caller of a Job may attach and stop it with no Wire; anyone else needs `control` on the card.
import {
  ACTIVE_JOB_STATES,
  PLACE_EDGE_ID,
  type Card,
  type CardId,
  type Graph,
  type JobId,
  type JobKind,
  type JobState,
  type JobView,
  type MemberId,
} from "@kitshn/core/client";
import type { CallOpOptions } from "../lib/op.ts";
import { getJson } from "../lib/kernel.ts";
import { BACKGROUND, callExecOp, type ExecOpResult, type ReadCall } from "../lib/plugin-op.ts";
import {
  httpSessions,
  lineSplitter,
  message,
  refusalEnd,
  sessionStream,
  type SessionTransport,
  type StreamSource,
} from "../lib/stream.ts";
import { ALLOW, cardOpGate, type Gate, type GateOptions } from "./impact.ts";

type Options = Pick<CallOpOptions, "passkey" | "intent" | "interactive">;

export interface JobsSource {
  readonly list: (cardId: CardId, call?: ReadCall) => Promise<ExecOpResult<"jobs.list">>;
  readonly get: (cardId: CardId, jobId: JobId, call?: ReadCall) => Promise<ExecOpResult<"jobs.get">>;
  /** The card of the run that the check of a commit links to, and its Job once it started. Throws when there is none. */
  readonly ofRun: (run: string) => Promise<{ readonly cardId: CardId; readonly jobId: JobId | null }>;
  readonly output: (
    cardId: CardId,
    jobId: JobId,
    from: { readonly out: number; readonly err: number },
    opts?: Options,
  ) => Promise<ExecOpResult<"jobs.output">>;
  readonly attach: (
    cardId: CardId,
    jobId: JobId,
    key: string,
    opts?: Options,
  ) => Promise<ExecOpResult<"jobs.attach">>;
  readonly stop: (cardId: CardId, jobId: JobId, opts?: Options) => Promise<ExecOpResult<"jobs.stop">>;
  /** "Update now": closes these Jobs, so that the update of the machine starts. */
  readonly update: (
    placeId: CardId,
    jobIds: readonly string[],
    opts?: Options,
  ) => Promise<ExecOpResult<"place.update">>;
  readonly sessions: SessionTransport;
}

export const httpJobs: JobsSource = {
  list: (cardId, call = BACKGROUND) => callExecOp("jobs.list", { cardId }, call),
  get: (cardId, jobId, call = BACKGROUND) => callExecOp("jobs.get", { cardId, jobId }, call),
  async ofRun(run) {
    const { cardId, jobId } = (await getJson(`/api/jobs/run/${encodeURIComponent(run)}`)) as {
      readonly cardId: CardId;
      readonly jobId: JobId | null;
    };
    return { cardId, jobId };
  },
  output: (cardId, jobId, from, opts) => callExecOp("jobs.output", { cardId, jobId, from }, opts),
  attach: (cardId, jobId, key, opts) => callExecOp("jobs.attach", { cardId, jobId, key }, opts),
  stop: (cardId, jobId, opts) => callExecOp("jobs.stop", { cardId, jobId }, opts),
  update: (cardId, jobIds, opts) => callExecOp("place.update", { cardId, jobIds }, opts),
  sessions: httpSessions,
};

/**
 * The kinds whose Job is a process with a spool on its machine: attach streams its output, `jobs.output` reads it
 * later. The other kinds carry TCP streams (`exec.ssh`, `exec.forward`, `ports.connect`), a plugin Session, or run in
 * the kernel (deploys, backups).
 */
const OUTPUT_KINDS: ReadonlySet<JobKind> = new Set(["exec.run", "action"]);
/** The kinds that `jobs.stop` ends. Deploys, backups, restores and teardowns end on their own. */
const STOP_KINDS: ReadonlySet<JobKind> = new Set([
  "exec.run",
  "exec.ssh",
  "exec.forward",
  "action",
  "ports.connect",
  "session",
]);

const ACTIVE: ReadonlySet<JobState> = new Set(ACTIVE_JOB_STATES);
export const isActiveJob = (job: Pick<JobView, "state">) => ACTIVE.has(job.state);
/** GitHub Actions has the run of an event (events/fallback). Its log stays there, and a stop cancels it there. */
const onGitHub = (job: Pick<JobView, "kind" | "placeId">) =>
  job.placeId === PLACE_EDGE_ID && job.kind === "exec.run";
/** A Job of an `http` Action ran in kitshn itself, on `place-edge`: its summary is all of its output, and no process stops. */
const inKitshn = (job: Pick<JobView, "placeId">) => job.placeId === PLACE_EDGE_ID;
/** The machine that ran a Job: null for a Job of no place, and for one that ran in kitshn itself (`place-edge`). */
export const jobMachine = (job: Pick<JobView, "placeId">): CardId | null =>
  job.placeId === null || inKitshn(job) ? null : job.placeId;
export const hasOutput = (job: Pick<JobView, "kind" | "placeId">) =>
  OUTPUT_KINDS.has(job.kind) && (!inKitshn(job) || onGitHub(job));
export const canStop = (job: Pick<JobView, "kind" | "state" | "placeId">) =>
  isActiveJob(job) && STOP_KINDS.has(job.kind) && (!inKitshn(job) || onGitHub(job));

/** `exit 0`, `signal TERM`, or null while it runs or when nothing reported an end. */
export function exitText(job: Pick<JobView, "exitCode" | "signal">): string | null {
  if (job.exitCode !== null) return `exit ${job.exitCode}`;
  return job.signal === null ? null : `signal ${job.signal}`;
}

/**
 * A failed Job whose summary says why, because no process failed: it never started, or it passed and its files did not
 * get into their release.
 */
export const summarySaysWhy = (job: Pick<JobView, "state" | "exitCode" | "signal">) =>
  job.state === "failed" && !job.exitCode && job.signal === null;

/** What a `lost` Job means for people. */
export const LOST_TEXT = "Its machine restarted and found the process gone, so the exit code is unknown.";
/** Whether a view adds `LOST_TEXT`. The summary of a backup or a restore can say it already. */
export const saysLost = ({ state, kind, summary }: Pick<JobView, "state" | "kind" | "summary">) =>
  state === "lost" && (summary === null || (kind !== "backup" && kind !== "restore"));

/**
 * The op that shows the output of a Job: a Session of a running one, the spool of an ended one and of the run of an
 * event. A Session shows no earlier line, ends the one of the reader before, and needs a program that runs already.
 */
export const outputOp = (job: Pick<JobView, "state" | "kind" | "placeId" | "execution">) =>
  isActiveJob(job) && !onGitHub(job) && job.execution.origin !== "event" ? "jobs.attach" : "jobs.output";
/** The wait between two reads of a run that goes on. */
const FOLLOW_MS = 3000;

/**
 * The gate of an op on a Job: none for its caller (`jobCaller` of the core ops), else `control` on the card for that
 * op.
 */
export function jobGate(
  graph: Graph,
  viewer: MemberId,
  card: Card,
  job: Pick<JobView, "caller">,
  op: "jobs.attach" | "jobs.output" | "jobs.stop",
  now: number,
  options?: GateOptions,
): Gate {
  return job.caller === viewer ? ALLOW : cardOpGate(graph, viewer, card, "control", op, now, options);
}

/** The live output of a running Job: a Session of `jobs.attach`, which a dropped connection opens again. */
export const attachStream = (
  source: JobsSource,
  cardId: CardId,
  jobId: JobId,
  opts: Options = {},
): StreamSource =>
  sessionStream({
    what: "The output",
    start: (key, reconnect) =>
      source.attach(cardId, jobId, key, reconnect ? { ...opts, interactive: false } : opts),
    transport: source.sessions,
  });

/** The output of a Job from its spool, page by page, then how it ended. It follows a run that goes on. */
export function spoolStream(
  source: JobsSource,
  cardId: CardId,
  given: Pick<JobView, "jobId" | "state" | "exitCode" | "signal" | "summary" | "kind" | "placeId">,
  opts: Options = {},
  now: () => number = Date.now,
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, FOLLOW_MS)),
): StreamSource {
  return ({ onLive, onLine, onEnd }) => {
    let stopped = false;
    void (async () => {
      const out = lineSplitter((text) => onLine({ at: now(), channel: "stdout", text }));
      const err = lineSplitter((text) => onLine({ at: now(), channel: "stderr", text }));
      let job = given;
      let from = { out: 0, err: 0 };
      let call = opts;
      let quiet = 0;
      const follows = isActiveJob(job) && !onGitHub(job);
      try {
        for (;;) {
          const page = await source.output(cardId, job.jobId, from, call);
          if (stopped) return;
          if (!page.ok) return onEnd(refusalEnd(page, "The output"));
          if (from.out === 0 && from.err === 0) onLive();
          out.push(page.data.out);
          err.push(page.data.err);
          const moved = page.data.next.out !== from.out || page.data.next.err !== from.err;
          from = page.data.next;
          // The page reads on by itself.
          call = { ...opts, interactive: false };
          if (page.data.done) break;
          if (moved) continue;
          if (!follows || !isActiveJob(job)) break;
          await pause();
          if (stopped) return;
          // A machine that lost the run never says that the output is complete.
          if (++quiet % 5 !== 0) continue;
          const read = await source.get(cardId, job.jobId);
          if (stopped) return;
          if (read.ok) job = read.data;
        }
        while (follows && isActiveJob(job)) {
          const read = await source.get(cardId, job.jobId);
          if (stopped) return;
          if (!read.ok) return onEnd(refusalEnd(read, "The end of the Job"));
          job = read.data;
          if (isActiveJob(job)) await pause();
          if (stopped) return;
        }
        out.flush();
        err.flush();
        if (onGitHub(job))
          return onEnd({ kind: "done", text: "GitHub Actions keeps the log of this run, at this address." });
        if (job.state === "lost") return onEnd({ kind: "done", text: LOST_TEXT });
        if (summarySaysWhy(job) && job.summary !== null) return onEnd({ kind: "failed", text: job.summary });
        if (job.exitCode === null && job.signal === null)
          return onEnd({ kind: "done", text: "This is all the output that the machine kept." });
        onEnd({ kind: "exit", code: job.exitCode, signal: job.signal, error: null });
      } catch (error) {
        if (!stopped) onEnd({ kind: "failed", text: `The output broke: ${message(error)}` });
      }
    })();
    return () => {
      stopped = true;
    };
  };
}
