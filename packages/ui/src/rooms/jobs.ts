// The Jobs of a card (docs/v3/architecture.md section 4): `jobs.list` for the rows, and for one Job its output. A
// running Job streams over a Session of `jobs.attach`; an ended one reads its spool on the machine (`jobs.output`), and
// so does the run of an event, which many people may read at once, from its first line.
// The caller of a Job may attach and stop it with no Wire; anyone else needs `control` on the card.
import {
  ACTIVE_JOB_STATES,
  READ_AGAIN,
  PLACE_EDGE_ID,
  buildsText,
  type Card,
  type CardId,
  type Graph,
  type JobId,
  type JobKind,
  type JobState,
  type JobView,
  type MemberId,
} from "@kitshn/core/client";
import { machineBack } from "../lib/machine-back.ts";
import { OpTransportError, PlanLimitError, type CallOpOptions } from "../lib/op.ts";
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

const JOB_WORD: Readonly<Record<string, string>> = {
  "exec.run": "command",
  "exec.ssh": "ssh",
  "exec.forward": "port",
  "ports.connect": "port",
  teardown: "removal",
};
/** What a Job is for people, beside its state: `build`, `command`, `deploy`. */
export const jobWord = (
  job: Pick<JobView, "kind" | "builds"> & { readonly execution?: Pick<JobView["execution"], "origin"> },
) =>
  job.builds
    ? "build"
    : job.kind === "exec.run" && job.execution?.origin === "event"
      ? "run"
      : (JOB_WORD[job.kind] ?? job.kind);
/** `#1254 · 1ed3078 · checks`, or null for a Job that says nothing about itself. */
export const jobTitle = (job: Pick<JobView, "summary" | "builds">): string | null =>
  [job.builds && buildsText(job.builds), job.summary].filter(Boolean).join(" · ") || null;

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
/** While nothing new comes, it waits longer each time, up to a minute. The free plan has a limit of requests a day. */
const longer = (times: number) => Math.min(FOLLOW_MS * 2 ** (times - 1), 60_000);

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

/** The refusals that another read can get past, as for `kitshn jobs logs --follow`. */
const PASSING: ReadonlySet<string> = new Set(["internal", "offline", "paused"]);

/**
 * The output of a Job from its spool, page by page, then how it ended. It follows a run that goes on, also over a machine
 * or a connection that is away: it reads again from the same place, and says that once.
 */
export function spoolStream(
  source: JobsSource,
  cardId: CardId,
  given: Pick<JobView, "jobId" | "state" | "exitCode" | "signal" | "summary" | "kind" | "placeId">,
  opts: Options = {},
  now: () => number = Date.now,
  pause: (ms?: number) => Promise<void> = (ms = FOLLOW_MS) => machineBack(given.placeId, ms),
): StreamSource {
  return ({ onLive, onLine, onEnd }) => {
    let stopped = false;
    void (async () => {
      // The machine keeps no time for a line, and the time of this read would say nothing true.
      const out = lineSplitter((text) => onLine({ at: null, channel: "stdout", text }));
      const err = lineSplitter((text) => onLine({ at: null, channel: "stderr", text }));
      let job = given;
      let from = { out: 0, err: 0 };
      let call = opts;
      let quiet = 0;
      let failures = 0;
      const follows = isActiveJob(job) && !onGitHub(job);
      const note = (text: string) => onLine({ at: now(), channel: "note", text });
      /** A read, or why another one can get past what stopped it. Any other error ends the stream. */
      const attempt = async <T extends { readonly ok: boolean }>(read: () => Promise<T>) => {
        try {
          const result = await read();
          const error = "error" in result ? (result.error as { code: string; message: string }) : null;
          return follows && error !== null && PASSING.has(error.code) ? error.message : result;
        } catch (error) {
          const status = error instanceof OpTransportError ? error.status : 0;
          if (!follows || error instanceof PlanLimitError || status === 401 || status === 403) throw error;
          return message(error);
        }
      };
      const waits = async (why: string) => {
        const [silent, late] = why.split(` ${READ_AGAIN}`);
        failures += 1;
        if (failures === 1)
          note(
            late === undefined ? `${why.replace(/\.?$/, ".")} Trying again.` : `${silent} Waiting for it.`,
          );
        // The machine can be away for good, and only kitshn knows then how the Job ended.
        if (failures % 5 === 1) {
          const read = await attempt(() => source.get(cardId, job.jobId));
          if (stopped) return;
          if (typeof read !== "string") {
            if (!read.ok) {
              stopped = true;
              return onEnd(refusalEnd(read, "The output"));
            }
            job = read.data;
          }
          if (!isActiveJob(job)) return;
        }
        await pause(longer(failures));
      };
      try {
        for (;;) {
          const over = !isActiveJob(job);
          const page = await attempt(() => source.output(cardId, job.jobId, from, call));
          if (stopped) return;
          if (typeof page === "string") {
            if (over) {
              note(`The last output is missing. ${page}`);
              break;
            }
            await waits(page);
            if (stopped) return;
            call = { ...opts, interactive: false };
            continue;
          }
          if (!page.ok) return onEnd(refusalEnd(page, "The output"));
          failures = 0;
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
          const read = await attempt(() => source.get(cardId, job.jobId));
          if (stopped) return;
          if (typeof read !== "string" && read.ok) job = read.data;
        }
        for (let times = 1; follows && isActiveJob(job); times++) {
          const read = await attempt(() => source.get(cardId, job.jobId));
          if (stopped) return;
          if (typeof read === "string") {
            await waits(read);
            if (stopped) return;
            continue;
          }
          if (!read.ok) return onEnd(refusalEnd(read, "The end of the Job"));
          job = read.data;
          if (isActiveJob(job)) await pause(longer(times));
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
        if (stopped) return;
        const text = message(error);
        onEnd({ kind: "failed", text: error instanceof PlanLimitError ? text : `The output broke: ${text}` });
      }
    })();
    return () => {
      stopped = true;
    };
  };
}
