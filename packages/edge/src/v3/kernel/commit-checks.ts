// What a commit shows on GitHub for a run of a GitHub event, and the run on GitHub Actions that takes its place
// (docs/internals/events.md `events/commit-check`, `events/fallback`). A row of `commit_checks` belongs to one delivery
// and outlives it, so the check of a run whose card went still ends. Its `due` is set by a trigger in the transaction that
// changes the delivery. One call at a time tells GitHub the state of that moment, so an older state never follows a newer
// one. The note of a check comes before its call, so an object that stops in between looks at GitHub first.
import { type EventEnvelope, type EventPayload, type Printed, type RunEnd, utcTime } from "@kitshn/core";
import type { CheckRunRequest, StartedRun, WorkflowJob, WorkflowRun } from "../plugins/github-app.ts";
import { APPROVALS_ENDED, EDITED, EDIT_ENDS, saysNobody, SUBSCRIPTION_GONE } from "./pubsub.ts";
import { NEWEST_FIRST } from "../db/schema.ts";
import type { RunWait } from "./run-waits.ts";
import { GitHubError, NotInstalled } from "../plugins/github-app.ts";

/** The run of a workflow in place of a machine. */
interface Workflow {
  readonly file: string;
  /** The branch whose version of the workflow runs. null: the default branch. */
  readonly ref: string | null;
  readonly inputs: Readonly<Record<string, string>>;
  readonly since: number;
  /** The run that GitHub named in the answer to the start. kitshn believes no other one. */
  readonly id?: number;
  readonly url?: string;
  /** Since when kitshn wants it to stop. */
  readonly stop?: number;
  /** How it ended, in the words of GitHub, `refused`, `unnamed`, `no-machine` or `no-branch`. */
  readonly conclusion?: string;
  /** With `no-machine`: some of its jobs got one and passed. */
  readonly partly?: true;
  /** Why GitHub refused to start it. */
  readonly why?: string;
}
interface Kept {
  readonly repoId: string;
  readonly sha: string;
  readonly name: string;
  /** The subscriber may not write a check on this card, so nothing shows on the commit. */
  readonly silent?: true;
  /** The earlier run whose check this one goes on with, after an edit of the build. GitHub knows the check by that id. */
  readonly check?: string;
  /** An edit started it again. */
  readonly edited?: true;
  /** How often an edit started it again after a run of it had started. */
  readonly edits?: number;
  /** How many of `rounds` were before the last edit. */
  readonly before?: number;
  /** The id of the check on GitHub. */
  readonly id?: number;
  /** A call went out, and its answer did not come yet. */
  readonly sent?: true;
  /** The state that GitHub took last. */
  readonly said?: string;
  readonly tries?: number;
  readonly workflow?: Workflow;
  /** The workflows of the earlier rounds, which got no machine of GitHub, each with the attempt of the run that it was. */
  readonly rounds?: readonly { readonly attempt: number; readonly url?: string }[];
}
/** Which round it is in, since the last edit. */
const roundOf = ({ rounds = [], before = 0 }: Kept) => rounds.length - before + 1;
type Row = { run: string; record: string; due: number | null };
type Delivery = {
  state: string;
  target: string;
  attempt: number;
  attempt_base: number;
  receipt: string | null;
  attempts: string;
  error: string | null;
  start_by: number | null;
};

/** The longest time between two looks at a workflow run, and at a GitHub that does not answer. */
const LONGEST_WAIT_MS = 60 * 60_000;
const FIRST_WAIT_MS = 30_000;
/** While a call runs, the row is not due. An object that stops tries again after this. */
const TURN_MS = 5 * 60_000;
/** About three days, as long as `WORKFLOW_LEASE_MS`. */
const MAX_TRIES = 80;
/** The free plan allows 50 calls for each wake. One row makes at most ten, with two new tokens. */
const MAX_ROWS = 4;
/** A run goes to the machines and then to GitHub Actions this often, while GitHub has no machine free for it. */
const ROUNDS = 3;

type Exec = (query: string, ...bindings: (string | number | null)[]) => unknown;

/** The commit of a GitHub event, the branch whose workflow builds it, and what the event was about. */
export function commitOf(event: EventEnvelope) {
  if (event.type === "github.pr_synced") {
    const { headSha: sha, headRef: ref, pr } = event.data as EventPayload<"github.pr_synced">;
    return { sha, ref, about: { pr } };
  }
  if (event.type === "github.tagged") {
    const { sha, tag } = event.data as EventPayload<"github.tagged">;
    return { sha, ref: null, about: { tag } };
  }
  const { sha, branch } = event.data as EventPayload<"github.pushed">;
  return { sha, ref: branch, about: { branch } };
}

/** What the Job of a run keeps of its commit (`Builds`), with the repository that decides who may read it. */
export function builtBy(event: EventEnvelope) {
  const { sha, about } = commitOf(event);
  return { sha, ...about, repoId: (event.data as { readonly repoId: string }).repoId };
}

/** Runs in the transaction that makes the delivery `run`. */
export function oweCheck(
  exec: Exec,
  run: string,
  event: EventEnvelope,
  name: string,
  silent: boolean,
  now: number,
) {
  const { repoId } = event.data as { readonly repoId: string };
  const kept: Kept = {
    repoId,
    sha: commitOf(event).sha,
    name: `kitshn / ${name}`,
    ...(silent && { silent }),
  };
  exec("INSERT INTO commit_checks (run, record, due) VALUES (?, ?, ?)", run, JSON.stringify(kept), now);
}

/**
 * Runs in the transaction that starts a build again after an edit stopped its run: `to` goes on with the check of `from`.
 * The record of `from` stays, because its workflow can still need a stop. It tells GitHub nothing more.
 */
export function takeCheck(sql: SqlStorage, exec: Exec, from: string, to: string) {
  const [old, fresh] = [from, to].map((run) => {
    const row = rowOf(sql, run);
    return row === null ? null : (JSON.parse(row.record) as Kept);
  });
  if (!old || !fresh) return;
  const keep = (run: string, kept: Kept) =>
    exec("UPDATE commit_checks SET record = ? WHERE run = ?", JSON.stringify(kept), run);
  const next: Kept = { ...fresh, edited: true, edits: (old.edits ?? 0) + 1 };
  // A check that this run may not write, or one of another name, ends with the old run.
  if (old.silent || fresh.silent || old.name !== fresh.name) return keep(to, next);
  const { id, sent, said, check = from, ...rest } = old;
  const told = {
    ...(id !== undefined && { id }),
    ...(sent && { sent }),
    ...(said !== undefined && { said }),
  };
  keep(to, { ...next, ...told, check });
  keep(from, { ...rest, silent: true });
}
export const editsOf = (sql: SqlStorage, run: string): number => {
  const row = rowOf(sql, run);
  return row === null ? 0 : ((JSON.parse(row.record) as Kept).edits ?? 0);
};
/** Runs in the transaction that moves a build that waits to new settings. Its rounds start anew. */
export const oweEdit = (exec: Exec, run: string, now: number) =>
  exec(
    `UPDATE commit_checks SET due = ?, record = json_set(record, '$.edited', json('true'),
       '$.before', COALESCE(json_array_length(record, '$.rounds'), 0)) WHERE run = ?`,
    now,
    run,
  );

/** Runs in the transaction that gives the delivery to GitHub Actions. */
export function oweWorkflow(exec: Exec, run: string, event: EventEnvelope, file: string, now: number) {
  const { sha, ref, about } = commitOf(event);
  const inputs = Object.fromEntries(
    Object.entries({ sha, ...about }).map(([key, value]) => [key, String(value)]),
  );
  const workflow: Workflow = { file, ref, inputs, since: now };
  exec(
    "UPDATE commit_checks SET record = json_set(record, '$.workflow', json(?)), due = ? WHERE run = ?",
    JSON.stringify(workflow),
    now,
    run,
  );
}

/** Runs in the transaction that gives the delivery back to the machines, after `attempt` got no machine of GitHub. */
export function nextRound(sql: SqlStorage, exec: Exec, run: string, attempt: number) {
  const row = rowOf(sql, run);
  if (row === null) return;
  const { workflow, rounds = [], ...kept } = JSON.parse(row.record) as Kept;
  const ended = { attempt, ...(workflow?.url !== undefined && { url: workflow.url }) };
  exec(
    "UPDATE commit_checks SET record = ? WHERE run = ?",
    JSON.stringify({ ...kept, rounds: [...rounds, ended] }),
    run,
  );
}

/**
 * Why a workflow run failed. `no-machine`: at least one job got no machine of GitHub, and every other one passed or was
 * skipped. GitHub cancels such a job after 15 to 20 minutes. A job that failed without a machine is another thing: a
 * person rejected its environment, for example, and nobody may ask them again. `goes-on`: somebody started the workflow
 * again since. Whatever kitshn does not know is a failure.
 */
export function whyFailed(
  jobs: readonly WorkflowJob[] | null,
  attempt: number,
): "failure" | "no-machine" | "goes-on" {
  if (jobs === null) return "failure";
  if (jobs.some((job) => job.attempt > attempt)) return "goes-on";
  const others = jobs.filter(({ conclusion }) => conclusion !== "success" && conclusion !== "skipped");
  // A real failure stands, whatever becomes of the other jobs.
  if (others.some(({ ended, taken, conclusion }) => ended && (taken || conclusion !== "cancelled")))
    return "failure";
  if (others.some(({ ended }) => !ended)) return "goes-on";
  return others.length > 0 ? "no-machine" : "failure";
}

/** Whether GitHub Actions has this run, and did not say yet that it started. */
export const workflowWaits = (sql: SqlStorage, run: string) =>
  sql
    .exec(
      `SELECT 1 FROM commit_checks WHERE run = ? AND json_type(record, '$.workflow') = 'object'
         AND json_type(record, '$.workflow.id') IS NULL AND json_type(record, '$.workflow.conclusion') IS NULL`,
      run,
    )
    .toArray().length > 0;

/** Runs in the transaction that ends a Pause: the workflows that waited for that start now. */
export const afterPause = (sql: SqlStorage) =>
  void sql.exec(
    `UPDATE commit_checks SET due = 0 WHERE json_type(record, '$.workflow') = 'object'
       AND json_type(record, '$.workflow.id') IS NULL AND json_type(record, '$.workflow.conclusion') IS NULL`,
  );

/** Whether GitHub knows how it ended. */
const toldEnd = (said: string | undefined) =>
  said !== undefined && (JSON.parse(said) as unknown[])[0] === "completed";

/**
 * The runs that "Re-run" on GitHub means: the one behind this check (its `external_id`, `Kept.check`), or without one the newest run of
 * each check of this commit. A run without a check there never counts.
 */
export const runsOfChecks = (sql: SqlStorage, repoId: string, sha: string, check: string | null): string[] =>
  sql
    .exec<{ run: string }>(
      `SELECT c.run, max(d.created_at) FROM commit_checks c JOIN deliveries d ON d.id = c.run
       WHERE json_extract(c.record, '$.sha') = ?1 AND json_extract(c.record, '$.repoId') = ?2
         AND json_type(c.record, '$.id') IS NOT NULL AND (?3 IS NULL OR COALESCE(json_extract(c.record, '$.check'), c.run) = ?3)
       GROUP BY json_extract(c.record, '$.name'), d.subscription_id`,
      sha,
      repoId,
      check,
    )
    .toArray()
    .map(({ run }) => run);

const rowOf = (sql: SqlStorage, run: string): Row | null =>
  sql.exec<Row>("SELECT * FROM commit_checks WHERE run = ?", run).toArray()[0] ?? null;
const deliveryOf = (sql: SqlStorage, run: string): Delivery | null =>
  sql
    .exec<Delivery>(
      "SELECT state, target, attempt, attempt_base, receipt, attempts, error, start_by FROM deliveries WHERE id = ?",
      run,
    )
    .toArray()[0] ?? null;

interface Words {
  readonly status: CheckRunRequest["status"];
  readonly conclusion?: string;
  readonly title: string;
  readonly summary: string;
}
const waits = (title: string, summary = ""): Words => ({ status: "queued", title, summary });
const goesOn = (title: string, summary = ""): Words => ({ status: "in_progress", title, summary });
/** Never `neutral` or `skipped`: GitHub counts both as passed, so a pull request could merge without its build. */
const ended = (
  conclusion: "success" | "failure" | "timed_out" | "cancelled",
  title: string,
  summary = "",
): Words => ({ status: "completed", conclusion, title, summary });

function workflowWords({ conclusion, why, partly }: Workflow, round: number): Words {
  switch (conclusion) {
    case "success":
      return ended("success", "Passed on GitHub Actions");
    case "cancelled":
      return ended("cancelled", "Cancelled on GitHub Actions");
    case "timed_out":
      return ended("timed_out", "Took too long on GitHub Actions");
    case "refused":
      return ended("failure", "GitHub Actions could not start it", why);
    case "unnamed":
      return ended("failure", "GitHub started it, but did not say which run it is");
    case "no-machine":
      return ended(
        "failure",
        "No machine was free",
        `GitHub had none for it${round > 1 ? `, ${round} times` : ""}, so ${partly ? "the build is not complete" : "nothing was built"}.`,
      );
    case "no-branch":
      return ended(
        "cancelled",
        "Cancelled",
        "GitHub had no machine free, and its branch was gone before the next try.",
      );
    case "skipped":
      return ended("failure", "GitHub Actions skipped it", "The workflow ran none of its jobs.");
    default:
      return ended("failure", "Failed on GitHub Actions");
  }
}

interface Tried {
  readonly attempt: number;
  readonly why?: string;
  readonly gettingCode?: true;
  readonly gaveBack?: true;
}
/** What the machines said that had it, or `none`. */
function gaveBack(attempts: readonly Tried[], none: string, more = ""): string {
  const said = new Set(attempts.flatMap(({ why }) => (why === undefined ? [] : [why.replace(/\.$/, "")])));
  return said.size === 0 ? none : `Our machines gave it back: ${[...said].join("; ")}.${more}`;
}

const WAIT_WORDS: Readonly<Record<RunWait, string>> = {
  nobody: ": none is there",
  silent: ": the first one does not answer",
  full: ": others of this check go first",
  busy: ": all of them build something else",
};

/** The state of a run, for everybody who sees the commit. It names no machine, vault, card or Member. */
function wordsOf(delivery: Delivery | null, kept: Kept, wait: RunWait | null = null): Words {
  if (delivery === null) return ended("cancelled", "Cancelled");
  const { workflow, edited } = kept;
  const { state, target, attempt, error } = delivery;
  const attempts = JSON.parse(delivery.attempts) as Tried[];
  const round = roundOf(kept);
  const which = round > 1 ? ` (${round} of ${ROUNDS})` : "";
  const before =
    round > 1
      ? "GitHub had no machine free, so kitshn tries again."
      : edited
        ? `${EDITED}, so it started again.`
        : "";
  const now = attempts.filter((each) => each.attempt > delivery.attempt_base);
  const nobody = [edited ? before : "", gaveBack(now, "No machine could run it.")].filter(Boolean).join(" ");
  const onGitHub = target === "edge-fallback";
  const why = wait === null ? "" : WAIT_WORDS[wait];
  const held =
    wait === "full"
      ? `Each machine already runs as many of these at once as it may (\`concurrency.perMachine\`).${
          delivery.start_by === null
            ? ""
            : ` It waits until ${utcTime(delivery.start_by)} at the latest (\`startTimeout\`).`
        }`
      : "";
  const end = delivery.receipt === null ? null : (JSON.parse(delivery.receipt) as RunEnd);
  const release = end?._tag === "exited" ? end.release : undefined;
  switch (state) {
    case "pending":
      return onGitHub
        ? goesOn(`GitHub Actions takes over${which}`, nobody)
        : edited && round === 1 && attempt === delivery.attempt_base
          ? goesOn(`${EDITED}, so it starts again`, `It waits for a machine${why}.`)
          : attempt === 0
            ? waits(`Waits for a machine${why}`, held)
            : round > 1 && attempt === delivery.attempt_base
              ? goesOn(`GitHub had no machine free. Trying again${which}`, "Our own machines come first.")
              : goesOn(`Waits for the next machine${which}${why}`, gaveBack(now, before));
    case "leased":
      if (onGitHub)
        return goesOn(
          `${workflow?.id === undefined ? "GitHub Actions takes over" : "Runs on GitHub Actions"}${which}`,
          nobody,
        );
      return attempts.at(-1)?.gettingCode === true
        ? goesOn(`Our own machine still gets the code${which}`, "The log says how far it is.")
        : goesOn(`Runs on our own machine${which}`, before);
    case "succeeded":
      return onGitHub
        ? ended("success", "Passed on GitHub Actions")
        : ended(
            "success",
            "Passed",
            release && "url" in release ? `[The release with its files](${release.url})` : "",
          );
    case "canceled":
    case "dropped":
      if (onGitHub && workflow?.conclusion === "no-branch") return workflowWords(workflow, round);
      if (delivery.error === APPROVALS_ENDED)
        return ended(
          "cancelled",
          "Its approvals ended",
          "Nothing builds this commit. Whoever set it up can ask again on kitshn.",
        );
      if (delivery.error?.startsWith(EDITED))
        return ended(
          "cancelled",
          EDITED,
          // Any other reason can name a machine or a Member.
          EDIT_ENDS.includes(delivery.error)
            ? delivery.error
            : "It did not start again. Whoever controls the app on kitshn reads the reason there.",
        );
      if (delivery.error === SUBSCRIPTION_GONE)
        return ended("cancelled", "Cancelled", "Somebody took this build off kitshn.");
      return ended("cancelled", "Cancelled", "Somebody stopped it, or a newer run took its place.");
  }
  // kitshn gave it up before the workflow ended, so a workflow that passed later is no success.
  if (onGitHub)
    return workflow?.conclusion === undefined || workflow.conclusion === "success"
      ? ended("cancelled", "Cancelled")
      : workflowWords(workflow, round);
  if (state === "dead")
    return ended("failure", "It did not start", "Whoever controls the app on kitshn reads the reason there.");
  // Nothing ran, so it says nothing about the commit. A machine that got lost or could not start it is a fault.
  if (now.every(({ gaveBack: back }) => back === true))
    return ended(
      "cancelled",
      NOT_CHECKED,
      `${now.length === 0 && error !== null && saysNobody(error) ? error : gaveBack(now, "No machine was there for it.")} It has no fallback. Nothing ran, so this says nothing about the commit.`,
    );
  if (end?._tag !== "exited" || end.code === 75)
    return ended(
      "failure",
      "No machine could run it",
      gaveBack(attempts, "No machine was there for it, and it has no fallback.", " It has no fallback."),
    );
  if (end.code === 0)
    return ended(
      "failure",
      "Passed, but its files are not in the release",
      // A fault of kitshn itself can name a card or a folder.
      release && "problem" in release && !release.problem.startsWith("The build passed, but kitshn ")
        ? release.problem
        : "Whoever controls the app on kitshn reads the reason there.",
    );
  if (end.timedOut === true) return ended("timed_out", "Took too long");
  return end.code === null
    ? ended("failure", end.signal === null ? "Failed" : `Stopped by the signal ${end.signal}`)
    : ended("failure", `Failed with exit code ${end.code}`, end.why);
}

const NOT_CHECKED = "Not checked";
/** Whether nothing ran for the commit, so the end of the run is no failure. */
export const notChecked = (sql: SqlStorage, run: string) => checkView(sql, run)?.title === NOT_CHECKED;

/** The same words for the Events of a card, or for the Job of one `attempt`. null: the run builds no commit. */
export function checkView(
  sql: SqlStorage,
  run: string,
  attempt?: number,
): { title: string; url?: string } | null {
  const row = rowOf(sql, run);
  if (row === null) return null;
  const kept = JSON.parse(row.record) as Kept;
  const { workflow, rounds = [] } = kept;
  const earlier = rounds.find((round) => round.attempt === attempt);
  if (earlier !== undefined)
    return { title: "GitHub had no machine free", ...(earlier.url !== undefined && { url: earlier.url }) };
  const { title } = wordsOf(deliveryOf(sql, run), kept);
  return { title, ...(workflow?.url === undefined ? {} : { url: workflow.url }) };
}

const next = (sql: SqlStorage): (Row & { due: number }) | null =>
  sql
    .exec<Row & { due: number }>("SELECT * FROM commit_checks WHERE due IS NOT NULL ORDER BY due LIMIT 1")
    .toArray()[0] ?? null;
export const nextCheck = (sql: SqlStorage): number | null => next(sql)?.due ?? null;

/** The calls of GitHub that a check needs, for the repo with this id. */
export interface CheckCalls {
  writeCheck(repoId: string, request: CheckRunRequest): Promise<{ readonly checkRunId: number }>;
  /** The check that kitshn wrote, by its own id. */
  findCheck(
    repoId: string,
    sha: string,
    name: string,
    externalId: string,
  ): Promise<{ readonly id: number; readonly status: string; readonly title: string | null } | null>;
  /** `before` runs directly before GitHub hears of it, and stops it with an error. */
  start(
    repoId: string,
    workflow: Pick<Workflow, "file" | "ref" | "inputs">,
    before: () => void,
  ): Promise<StartedRun | null>;
  run(
    repoId: string,
    id: number,
  ): Pick<WorkflowRun, "read" | "cancel"> & { jobs(): Promise<readonly WorkflowJob[] | null> };
}

export interface CheckPorts {
  readonly sql: SqlStorage;
  readonly clock: () => number;
  readonly calls: CheckCalls;
  /** A Pause starts no workflow (`afterPause`). What ended is still told. */
  readonly paused: () => boolean;
  /** Why no machine took this run yet. */
  readonly waitsFor: (run: string) => RunWait | null;
  /** The address of one run on the map. */
  readonly page: (run: string) => string | null;
  /** What a run printed. Only memory holds it. */
  readonly printed: Map<string, Printed>;
  /** Counts the rows that a turn wrote. */
  readonly wrote: (rows: number) => void;
  /** The delivery that GitHub Actions has. */
  readonly deliveries: {
    /** Whether its lease still stands. It also ends it when its subscriber may not run it any more. */
    keep(run: string): boolean;
    /** `built`: whether its workflow got a machine. */
    end(run: string, state: "succeeded" | "failed" | "canceled", error: string | null, built: boolean): void;
    /** Gives it back to the machines of `runOn`, for one more round. false: it ended, or it may not start any more. */
    nextRound(run: string): boolean;
    stopped(run: string): void;
  };
}

const waitAfter = (passed: number) =>
  Math.min(Math.max(Math.round(passed / 4), FIRST_WAIT_MS), LONGEST_WAIT_MS);
/** GitHub answered, and the same call gets the same answer. It says a rate limit with 403 too. */
const refuses = (error: unknown) =>
  error instanceof NotInstalled ||
  (error instanceof GitHubError &&
    error.status < 500 &&
    ![401, 408, 429].includes(error.status) &&
    !/rate limit/i.test(error.said ?? ""));
const reasonOf = (error: unknown) =>
  error instanceof NotInstalled
    ? "The GitHub App of kitshn may not start workflows here."
    : error instanceof GitHubError
      ? (error.said ?? error.message).slice(0, 300)
      : "GitHub did not answer.";

/** The run changed during a call. Each change makes its row due again, so another turn follows. */
class Overtaken extends Error {}

/**
 * Whether a newer run of the same subscription shows its check on the same commit. It reads only the newer runs. SQLite
 * looks up the first of the two bounds in the index, so the one of the older run stands before the words of the index.
 */
export const NEWER_CHECK = `SELECT 1 FROM deliveries o
  CROSS JOIN deliveries d INDEXED BY deliveries_newest CROSS JOIN commit_checks c ON c.run = d.id
  WHERE o.id = ? AND d.subscription_id = o.subscription_id AND d.created_at > o.created_at AND d.${NEWEST_FIRST}
    AND json_extract(c.record, '$.sha') = ? AND json_type(c.record, '$.silent') IS NULL LIMIT 1`;

class Turn {
  constructor(
    private readonly ports: CheckPorts,
    private readonly write: (query: string, ...bindings: (string | number | null)[]) => number,
    readonly run: string,
    private kept: Kept,
    /** The `due` of this turn. */
    private readonly due: number,
  ) {}

  get tries() {
    return this.kept.tries ?? 0;
  }

  /** Keeps a note, and only on the record that this turn read. A change of the run alone never costs an answer of GitHub. */
  put(change: Partial<Record<keyof Kept, unknown>>) {
    const record = JSON.stringify(this.kept);
    const after = JSON.parse(JSON.stringify({ ...this.kept, ...change })) as Kept;
    const written = this.write(
      "UPDATE commit_checks SET record = ? WHERE run = ? AND json(record) = json(?)",
      JSON.stringify(after),
      this.run,
      record,
    );
    if (written === 0) throw new Overtaken();
    this.kept = after;
  }

  #note(change: Partial<Record<keyof Workflow, unknown>>) {
    this.put({ workflow: { ...this.kept.workflow, ...change } });
  }

  /** Does what is due. Answers how long to wait for the next look, or null when only a change can bring news. */
  async take(): Promise<number | null> {
    const { workflow } = this.kept;
    let wait: number | null = null;
    if (workflow !== undefined) {
      const delivery = deliveryOf(this.ports.sql, this.run);
      try {
        if (delivery?.state === "leased" && delivery.target === "edge-fallback")
          wait = await this.#follow(workflow);
        else wait = await this.#stop(workflow, delivery !== null);
      } catch (error) {
        // The check does not wait for a workflow that kitshn cannot reach.
        if (!(error instanceof Overtaken)) await this.#tell();
        throw error;
      }
    }
    await this.#tell();
    if (this.kept.tries !== undefined) this.put({ tries: undefined });
    return wait ?? this.#nextLook();
  }

  /** The reason why a run waits can change with no change of the run itself. After 30 minutes it looks once an hour. */
  #nextLook(): number | null {
    const { sql, clock } = this.ports;
    const [row] = sql
      .exec<{ since: number }>(
        "SELECT updated_at AS since FROM deliveries WHERE id = ? AND state = 'pending' AND target = 'machine'",
        this.run,
      )
      .toArray();
    if (row === undefined || this.kept.silent) return null;
    return Math.min(Math.max(3 * (clock() - row.since), FIRST_WAIT_MS), LONGEST_WAIT_MS);
  }

  /** One step of the run on GitHub Actions: start it, or look how it goes. */
  async #follow(workflow: Workflow): Promise<number | null> {
    const { clock, deliveries } = this.ports;
    if (workflow.conclusion !== undefined) return this.#ended();
    if (workflow.id === undefined) {
      if (this.ports.paused()) return null;
      let started: StartedRun | null;
      try {
        started = await this.ports.calls.start(this.kept.repoId, workflow, () => {
          // Each change of a run makes it due.
          if (
            !deliveries.keep(this.run) ||
            this.ports.paused() ||
            rowOf(this.ports.sql, this.run)?.due !== this.due
          )
            throw new Overtaken();
        });
      } catch (error) {
        // After a lost answer kitshn starts it again. A search could find the run of another commit.
        if (!refuses(error)) throw error;
        // Somebody merged it, for example. In the first round it is as wrong as any other start.
        if (
          roundOf(this.kept) > 1 &&
          error instanceof GitHubError &&
          /no ref found/i.test(error.said ?? "")
        ) {
          this.#note({ conclusion: "no-branch" });
          return this.#ended();
        }
        const gone = error instanceof GitHubError && error.status === 404;
        this.#note({
          conclusion: "refused",
          why: gone ? `GitHub found no workflow ${workflow.file} there.` : reasonOf(error),
        });
        return this.#ended();
      }
      if (started === null) {
        this.#note({ conclusion: "unnamed" });
        return this.#ended();
      }
      // An edit can take the check over during the call (`takeCheck`), and somebody still has to stop this workflow.
      this.write(
        `UPDATE commit_checks SET record = json_set(record, '$.workflow.id', json(?), '$.workflow.url', ?)
         WHERE run = ? AND json_type(record, '$.workflow') = 'object' AND json_type(record, '$.workflow.id') IS NULL`,
        JSON.stringify(started.id),
        started.url,
        this.run,
      );
      const row = rowOf(this.ports.sql, this.run);
      if (row === null) throw new Overtaken();
      this.kept = JSON.parse(row.record) as Kept;
      return FIRST_WAIT_MS;
    }
    const state = await this.#read(workflow.id);
    if (state.ended) {
      let { conclusion } = state;
      let partly = false;
      // Only a run that failed costs one more call.
      if (conclusion === "failure") {
        const jobs = await this.ports.calls
          .run(this.kept.repoId, workflow.id)
          .jobs()
          .catch((error: unknown) => {
            if (!refuses(error)) throw error;
            return null;
          });
        const why = whyFailed(jobs, state.attempt);
        if (why === "goes-on") return waitAfter(clock() - workflow.since);
        conclusion = why;
        partly = why === "no-machine" && jobs!.some((job) => job.conclusion === "success");
      }
      this.#note({ conclusion: conclusion ?? "failure", ...(partly && { partly }) });
      return this.#ended();
    }
    deliveries.keep(this.run);
    return waitAfter(clock() - workflow.since);
  }

  #ended(): null {
    const workflow = this.kept.workflow!;
    const round = roundOf(this.kept);
    const nowhere = workflow.conclusion === "no-machine";
    // It changes the record together with the run, so another turn tells GitHub.
    if (nowhere && round < ROUNDS && this.ports.deliveries.nextRound(this.run)) throw new Overtaken();
    const { conclusion, title, summary } = workflowWords(workflow, round);
    const state = conclusion === "success" ? "succeeded" : conclusion === "cancelled" ? "canceled" : "failed";
    const error = state === "succeeded" ? null : `${title}. ${summary}`.trim();
    this.ports.deliveries.end(this.run, state, error, !nowhere);
    return null;
  }

  /**
   * The delivery ended before the workflow: somebody stopped it, or a newer commit took its place. GitHub needs a while
   * for that, and the run can hold the release of its tag until then, so it counts as stopped when GitHub says so.
   */
  async #stop(workflow: Workflow, known: boolean): Promise<number | null> {
    const { clock, calls, deliveries } = this.ports;
    const { id } = workflow;
    // It can have ended while somebody stopped it.
    let { conclusion = "cancelled" } = workflow;
    if (id !== undefined && workflow.conclusion === undefined) {
      const run = calls.run(this.kept.repoId, id);
      const state = await this.#read(id);
      if (!state.ended) {
        const { stop = clock() } = workflow;
        this.#note({ stop });
        await run.cancel().catch((error: unknown) => {
          // It ends already, or it goes on, and the check leads there.
          if (!refuses(error)) throw error;
        });
        return waitAfter(clock() - stop);
      }
      conclusion = state.conclusion ?? conclusion;
    }
    this.#note({ conclusion });
    if (known) deliveries.stopped(this.run);
    return null;
  }

  /** How the workflow goes. A run that somebody deleted has ended. */
  #read = (id: number) =>
    this.ports.calls
      .run(this.kept.repoId, id)
      .read()
      .catch((error: unknown) => {
        if (!(error instanceof GitHubError && error.status === 404)) throw error;
        return { attempt: 1, ended: true, succeeded: false, conclusion: "deleted" };
      });

  /** Whether a newer run of the same subscription shows its check on the same commit. */
  #hasNewer = () => this.ports.sql.exec(NEWER_CHECK, this.run, this.kept.sha).toArray().length > 0;

  /** Tells GitHub the state of now, unless GitHub has it. */
  async #tell(): Promise<void> {
    const { repoId, sha, name, silent, workflow } = this.kept;
    const { calls, page, printed: logs, sql } = this.ports;
    const delivery = deliveryOf(sql, this.run);
    // A run goes a week after its end, and its commit keeps that end.
    if (silent || (delivery === null && toldEnd(this.kept.said))) return void logs.delete(this.run);
    const words = wordsOf(delivery, this.kept, this.ports.waitsFor(this.run));
    const url = workflow?.url ?? page(this.run);
    const { status, conclusion, title, summary } = words;
    const said = JSON.stringify([status, conclusion ?? null, title, url]);
    if (said === this.kept.said) return;
    const printed = status === "completed" && workflow === undefined ? logs.get(this.run) : undefined;
    try {
      if (this.kept.sent) {
        const there = await calls.findCheck(repoId, sha, name, this.kept.check ?? this.run);
        if (there !== null) {
          this.put({ id: there.id, sent: undefined });
          // A second end would repeat its notes on the lines.
          if (there.status === "completed" && there.title === title) {
            logs.delete(this.run);
            return this.put({ said });
          }
        }
      }
      // Its first check would land above the one of the run that somebody started after it.
      if (this.kept.id === undefined && this.#hasNewer()) {
        logs.delete(this.run);
        return this.put({ sent: undefined, said });
      }
      this.put({ sent: true });
      const { checkRunId } = await calls.writeCheck(repoId, {
        checkRunId: this.kept.id ?? null,
        name,
        headSha: sha,
        externalId: this.kept.check ?? this.run,
        status,
        ...(conclusion === undefined ? {} : { conclusion }),
        detailsUrl: url,
        output: {
          title,
          summary: [
            summary,
            url === null ? "" : `[${workflow?.url ? "The run on GitHub Actions" : "The whole log"}](${url})`,
          ]
            .filter((part) => part !== "")
            .join("\n\n"),
          ...(printed === undefined || printed.log === "" ? {} : { text: fenced(printed.log) }),
          ...(printed === undefined || printed.notes.length === 0 ? {} : { annotations: printed.notes }),
        },
      });
      this.put({ id: checkRunId, sent: undefined, said });
    } catch (error) {
      if (!refuses(error)) throw error;
      // A note or a character that GitHub does not take must not cost the end of the check.
      if (printed !== undefined && error instanceof GitHubError && error.status === 422) {
        logs.delete(this.run);
        return this.#tell();
      }
      // The App may not write checks, or GitHub has no such commit. The run goes on, and Health says what is missing.
      console.error("v3 check of a commit not written", reasonOf(error));
      this.put({ sent: undefined, said });
    }
    if (status === "completed") logs.delete(this.run);
  }
}

/** A code block that no line of the log can end. */
function fenced(log: string) {
  const longest = Math.max(2, ...(log.match(/`{3,}/g) ?? []).map(({ length }) => length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${log}\n${fence}`;
}

/** Serves the rows that are due, one after the other. */
export async function tellGitHub(ports: CheckPorts): Promise<void> {
  let rows = 0;
  const write = (query: string, ...bindings: (string | number | null)[]) => {
    const { rowsWritten } = ports.sql.exec(query, ...bindings);
    rows += rowsWritten;
    return rowsWritten;
  };
  try {
    await turns(ports, write);
  } finally {
    ports.wrote(rows);
  }
}

async function turns(
  ports: CheckPorts,
  write: (query: string, ...bindings: (string | number | null)[]) => number,
) {
  const { sql, clock } = ports;
  for (let count = 0; count < MAX_ROWS; count++) {
    const row = next(sql);
    if (row === null || row.due > clock()) return;
    // A change during the turn sets another time, which stays.
    const turn = clock() + TURN_MS;
    const setDue = (due: number | null, before: number) =>
      write("UPDATE commit_checks SET due = ? WHERE run = ? AND due = ?", due, row.run, before);
    setDue(turn, row.due);
    const current = new Turn(ports, write, row.run, JSON.parse(row.record) as Kept, turn);
    try {
      const wait = await current.take();
      setDue(wait === null ? null : clock() + wait, turn);
    } catch (error) {
      if (error instanceof Overtaken) continue;
      console.error("v3 GitHub not told of a run", reasonOf(error));
      const tries = current.tries + 1;
      try {
        current.put({ tries });
      } catch {
        continue;
      }
      const wait = Math.min(FIRST_WAIT_MS * 2 ** (tries - 1), LONGEST_WAIT_MS);
      setDue(tries > MAX_TRIES ? null : clock() + wait, turn);
    }
    write(
      "DELETE FROM commit_checks WHERE run = ? AND due IS NULL AND NOT EXISTS (SELECT 1 FROM deliveries WHERE id = run)",
      row.run,
    );
  }
}
