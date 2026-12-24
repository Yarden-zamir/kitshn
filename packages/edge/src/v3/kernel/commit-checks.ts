// What a commit shows on GitHub for a run of a GitHub event, and the run on GitHub Actions that takes its place
// (docs/internals/events.md `events/commit-check`, `events/fallback`). A row of `commit_checks` belongs to one delivery
// and outlives it, so the check of a run whose card went still ends. Its `due` is set by a trigger in the transaction that
// changes the delivery. One call at a time tells GitHub the state of that moment, so an older state never follows a newer
// one. Each note of a call comes before the call, so an object that stops in between looks at GitHub first.
import type { EventEnvelope, EventPayload, Printed, RunEnd } from "@kitshn/core";
import type { CheckRunRequest, StartedRun, WorkflowRun } from "../plugins/github-app.ts";
import { GitHubError, NotInstalled } from "../plugins/github-app.ts";

/** The run of a workflow in place of a machine. */
interface Workflow {
  readonly file: string;
  /** The branch whose version of the workflow runs. null: the default branch. */
  readonly ref: string | null;
  readonly inputs: Readonly<Record<string, string>>;
  readonly since: number;
  /** kitshn asked GitHub to start it then. Without `id`, the answer did not come. */
  readonly asked?: number;
  readonly id?: number;
  readonly url?: string;
  /** Since when kitshn wants it to stop. */
  readonly stop?: number;
  /** How it ended, in the words of GitHub, or `refused`. */
  readonly conclusion?: string;
  /** Why GitHub refused to start it. */
  readonly why?: string;
}
interface Kept {
  readonly repoId: string;
  readonly sha: string;
  readonly name: string;
  /** The subscriber may not write a check on this card, so nothing shows on the commit. */
  readonly silent?: true;
  /** The `attempt_base` of the delivery: each "run again" is a check of its own. */
  readonly round: number;
  /** The id of the check on GitHub. */
  readonly id?: number;
  /** A call went out, and its answer did not come yet. */
  readonly sent?: true;
  /** The state that GitHub took last. */
  readonly said?: string;
  readonly tries?: number;
  readonly workflow?: Workflow;
}
type Row = { run: string; record: string; due: number | null };
type Delivery = {
  state: string;
  target: string;
  attempt: number;
  attempt_base: number;
  receipt: string | null;
  attempts: string;
};

/** The longest time between two looks at a workflow run, and at a GitHub that does not answer. */
const LONGEST_WAIT_MS = 60 * 60_000;
const FIRST_WAIT_MS = 30_000;
/** A dispatch whose answer got lost shows up as a run within this time, or it never started one. */
const FIND_FOR_MS = 60_000;
/** The clocks of kitshn and GitHub differ by less than this. */
const CLOCK_MS = 10_000;
/** While a call runs, the row is not due. An object that stops tries again after this. */
const TURN_MS = 5 * 60_000;
/** About three days, as long as `WORKFLOW_LEASE_MS`. */
const MAX_TRIES = 80;
/** The free plan allows 50 calls for each wake. One row makes at most six with a new token. */
const MAX_ROWS = 6;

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
    round: 0,
    ...(silent && { silent }),
  };
  exec("INSERT INTO commit_checks (run, record, due) VALUES (?, ?, ?)", run, JSON.stringify(kept), now);
}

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

/** Runs in the transaction that ends a Pause: the workflows that waited for that start now. */
export const afterPause = (sql: SqlStorage) =>
  void sql.exec(
    `UPDATE commit_checks SET due = 0 WHERE json_type(record, '$.workflow') = 'object'
       AND json_type(record, '$.workflow.id') IS NULL AND json_type(record, '$.workflow.conclusion') IS NULL`,
  );

/** Runs in the transaction that starts the delivery again. A check that ended stays as it is, and a new one follows. */
export function checkAgain(sql: SqlStorage, exec: Exec, run: string, round: number, now: number) {
  const row = rowOf(sql, run);
  if (row === null) return;
  const { repoId, sha, name, silent, round: before, id, sent, said } = JSON.parse(row.record) as Kept;
  const kept = {
    repoId,
    sha,
    name,
    silent,
    // One that still goes on for GitHub takes the new start over.
    ...(toldEnd(said) ? { round } : { round: before, id, sent, said }),
  };
  exec("UPDATE commit_checks SET record = ?, due = ? WHERE run = ?", JSON.stringify(kept), now, run);
}

/** Whether GitHub knows how it ended. */
const toldEnd = (said: string | undefined) =>
  said !== undefined && (JSON.parse(said) as unknown[])[0] === "completed";

/** The id that GitHub keeps for kitshn (`external_id`), and the delivery that it names. */
const externalId = (run: string, round: number) => `${run}_${round}`;
export const runOfExternalId = (id: string): string | null => /^([0-9a-f-]{36})_\d+$/.exec(id)?.[1] ?? null;

/** The newest run of each check of this commit, for "Re-run all" on GitHub. */
export const runsOfCommit = (sql: SqlStorage, repoId: string, sha: string): string[] =>
  sql
    .exec<{ run: string }>(
      `SELECT c.run, max(d.created_at) FROM commit_checks c JOIN deliveries d ON d.id = c.run
       WHERE json_extract(c.record, '$.sha') = ? AND json_extract(c.record, '$.repoId') = ?
       GROUP BY json_extract(c.record, '$.name'), d.subscription_id`,
      sha,
      repoId,
    )
    .toArray()
    .map(({ run }) => run);
export const isRunOf = (sql: SqlStorage, run: string, repoId: string) => {
  const row = rowOf(sql, run);
  return row !== null && (JSON.parse(row.record) as Kept).repoId === repoId;
};

const rowOf = (sql: SqlStorage, run: string): Row | null =>
  sql.exec<Row>("SELECT * FROM commit_checks WHERE run = ?", run).toArray()[0] ?? null;
const deliveryOf = (sql: SqlStorage, run: string): Delivery | null =>
  sql
    .exec<Delivery>(
      "SELECT state, target, attempt, attempt_base, receipt, attempts FROM deliveries WHERE id = ?",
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
const NOBODY = ended(
  "failure",
  "No machine could run it",
  "No machine was there for it, and it has no fallback.",
);

function workflowWords({ conclusion, why }: Workflow): Words {
  switch (conclusion) {
    case "success":
      return ended("success", "Passed on GitHub Actions");
    case "cancelled":
      return ended("cancelled", "Cancelled on GitHub Actions");
    case "timed_out":
      return ended("timed_out", "Took too long on GitHub Actions");
    case "refused":
      return ended("failure", "GitHub Actions could not start it", why);
    case "skipped":
      return ended("failure", "GitHub Actions skipped it", "The workflow ran none of its jobs.");
    default:
      return ended("failure", "Failed on GitHub Actions");
  }
}

/** The state of a run, for everybody who sees the commit. It names no machine, vault, card or Member. */
function wordsOf(delivery: Delivery | null, workflow: Workflow | undefined): Words {
  if (delivery === null) return ended("cancelled", "Cancelled");
  const { state, target, attempt, attempt_base: base } = delivery;
  const onGitHub = target === "edge-fallback";
  const end = delivery.receipt === null ? null : (JSON.parse(delivery.receipt) as RunEnd);
  const release = end?._tag === "exited" ? end.release : undefined;
  switch (state) {
    case "pending":
      return onGitHub
        ? goesOn("GitHub Actions takes over", "No machine could run it.")
        : attempt === base
          ? waits("Waits for a machine")
          : goesOn("Waits for the next machine");
    case "leased":
      return !onGitHub
        ? goesOn("Runs on our own machine")
        : workflow?.id === undefined
          ? goesOn("GitHub Actions takes over", "No machine could run it.")
          : goesOn("Runs on GitHub Actions", "No machine could run it.");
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
      return ended("cancelled", "Cancelled", "Somebody stopped it, or a newer commit took its place.");
  }
  if (onGitHub)
    return workflow?.conclusion === undefined ? ended("cancelled", "Cancelled") : workflowWords(workflow);
  if (state === "dead") {
    const [last] = (JSON.parse(delivery.attempts) as { log?: string }[]).slice(-1);
    return end?._tag === "term" && last?.log === undefined
      ? ended("failure", "Failed")
      : ended("failure", "It did not start", "Whoever controls the app on kitshn reads the reason there.");
  }
  if (end?._tag === "retry") return ended("failure", "Failed");
  if (end?._tag !== "exited" || end.code === 75) return NOBODY;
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
    : ended("failure", `Failed with exit code ${end.code}`);
}

/** The same words for the Events of a card. null: the run builds no commit. */
export function checkView(sql: SqlStorage, run: string): { title: string; url?: string } | null {
  const row = rowOf(sql, run);
  if (row === null) return null;
  const { workflow } = JSON.parse(row.record) as Kept;
  const { title } = wordsOf(deliveryOf(sql, run), workflow);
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
  start(repoId: string, workflow: Pick<Workflow, "file" | "ref" | "inputs">): Promise<StartedRun | null>;
  /** The runs of a workflow that somebody started by hand or by a call since then, oldest first. */
  started(repoId: string, file: string, ref: string | null, since: number): Promise<readonly StartedRun[]>;
  run(repoId: string, id: number): Pick<WorkflowRun, "read" | "cancel">;
}

export interface CheckPorts {
  readonly sql: SqlStorage;
  readonly clock: () => number;
  readonly calls: CheckCalls;
  /** A Pause starts no workflow (`afterPause`). What ended is still told. */
  readonly paused: () => boolean;
  /** The address of one run on the map. */
  readonly page: (run: string) => string | null;
  /** What a run printed. Only memory holds it. */
  readonly printed: Map<string, Printed>;
  /** Counts the rows that a turn wrote. */
  readonly wrote: (rows: number) => void;
  /** The delivery that GitHub Actions has. */
  readonly deliveries: {
    /** Also ends it when its subscriber may not run it any more. */
    keep(run: string): void;
    end(run: string, state: "succeeded" | "failed" | "canceled", error: string | null): void;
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

/** Somebody changed the row during a call: the trigger or a "run again" made it due again. */
class Overtaken extends Error {}

class Turn {
  constructor(
    private readonly ports: CheckPorts,
    private readonly write: (query: string, ...bindings: (string | number | null)[]) => number,
    readonly run: string,
    private kept: Kept,
  ) {}

  get tries() {
    return this.kept.tries ?? 0;
  }

  /** Keeps a note, and only on the record that this turn read. */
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

  #note(change: Partial<Workflow>) {
    this.put({ workflow: { ...this.kept.workflow, ...change } });
  }

  /** Does what is due. Answers how long to wait for the next look, or null when only a change can bring news. */
  async take(): Promise<number | null> {
    const { workflow } = this.kept;
    let wait: number | null = null;
    if (workflow !== undefined) {
      const delivery = deliveryOf(this.ports.sql, this.run);
      if (delivery?.state === "leased" && delivery.target === "edge-fallback")
        wait = await this.#follow(workflow);
      else wait = await this.#stop(workflow, delivery !== null);
    }
    await this.#tell();
    if (this.kept.tries !== undefined) this.put({ tries: undefined });
    return wait;
  }

  /** One step of the run on GitHub Actions: start it, find it after a lost answer, or look how it goes. */
  async #follow(workflow: Workflow): Promise<number | null> {
    const { repoId } = this.kept;
    const { clock, deliveries } = this.ports;
    if (workflow.conclusion !== undefined) return this.#ended();
    if (workflow.id === undefined) {
      if (
        workflow.asked !== undefined &&
        !(await this.#find(workflow)) &&
        clock() - workflow.asked < FIND_FOR_MS
      )
        return FIRST_WAIT_MS;
      if (this.kept.workflow?.id === undefined) {
        if (this.ports.paused()) return null;
        this.#note({ asked: clock() });
        let started: StartedRun | null;
        try {
          started = await this.ports.calls.start(repoId, workflow);
        } catch (error) {
          if (!refuses(error)) throw error;
          const gone = error instanceof GitHubError && error.status === 404;
          this.#note({
            conclusion: "refused",
            why: gone ? `GitHub found no workflow ${workflow.file} there.` : reasonOf(error),
          });
          return this.#ended();
        }
        // An older GitHub names no run. The next look finds it.
        if (started !== null) this.#note({ id: started.id, url: started.url });
      }
      return FIRST_WAIT_MS;
    }
    const state = await this.#read(workflow.id);
    if (state.ended) {
      this.#note({ conclusion: state.conclusion ?? "failure" });
      return this.#ended();
    }
    deliveries.keep(this.run);
    return waitAfter(clock() - workflow.since);
  }

  #ended(): null {
    const workflow = this.kept.workflow!;
    const { conclusion, title, summary } = workflowWords(workflow);
    const state = conclusion === "success" ? "succeeded" : conclusion === "cancelled" ? "canceled" : "failed";
    this.ports.deliveries.end(this.run, state, state === "succeeded" ? null : `${title}. ${summary}`.trim());
    return null;
  }

  /** Finds the run of a start whose answer got lost. Another commit may have started the same workflow. */
  async #find({ file, ref, asked }: Workflow): Promise<boolean> {
    const found = await this.ports.calls.started(this.kept.repoId, file, ref, asked! - CLOCK_MS);
    const own = found.find(
      ({ id }) =>
        this.ports.sql
          .exec("SELECT 1 FROM commit_checks WHERE json_extract(record, '$.workflow.id') = ? LIMIT 1", id)
          .toArray().length === 0,
    );
    if (own !== undefined) this.#note({ id: own.id, url: own.url });
    return own !== undefined;
  }

  /**
   * The delivery ended before the workflow: somebody stopped it, or a newer commit took its place. GitHub needs a while
   * for that, and the run can hold the release of its tag until then, so it counts as stopped when GitHub says so.
   */
  async #stop(workflow: Workflow, known: boolean): Promise<number | null> {
    if (workflow.conclusion !== undefined) return null;
    const { clock, calls, deliveries } = this.ports;
    const lost = workflow.asked !== undefined && workflow.id === undefined;
    if (lost && !(await this.#find(workflow)) && clock() - workflow.asked! < FIND_FOR_MS)
      return FIRST_WAIT_MS;
    const id = this.kept.workflow?.id;
    let conclusion = "cancelled";
    if (id !== undefined) {
      const run = calls.run(this.kept.repoId, id);
      const state = await this.#read(id);
      if (!state.ended) {
        const { stop = clock() } = workflow;
        this.#note({ stop });
        await run.cancel().catch((error: unknown) => {
          // It ends already.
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

  /** Tells GitHub the state of now, unless GitHub has it. */
  async #tell(): Promise<void> {
    const { repoId, sha, name, silent, round, workflow } = this.kept;
    const { calls, page, printed: logs, sql } = this.ports;
    const delivery = deliveryOf(sql, this.run);
    // A run goes a week after its end, and its commit keeps that end.
    if (silent || (delivery === null && toldEnd(this.kept.said))) return void logs.delete(this.run);
    const words = wordsOf(delivery, workflow);
    const url = workflow?.url ?? page(this.run);
    const { status, conclusion, title } = words;
    const said = JSON.stringify([status, conclusion ?? null, title, url]);
    if (said === this.kept.said) return;
    if (this.kept.sent) {
      const there = await calls.findCheck(repoId, sha, name, externalId(this.run, round));
      if (there !== null) {
        this.put({ id: there.id, sent: undefined });
        // A second end would repeat its notes on the lines.
        if (there.status === "completed" && there.title === title) return this.put({ said });
      }
    }
    const printed = status === "completed" && workflow === undefined ? logs.get(this.run) : undefined;
    this.put({ sent: true });
    try {
      const { checkRunId } = await calls.writeCheck(repoId, {
        checkRunId: this.kept.id ?? null,
        name,
        headSha: sha,
        externalId: externalId(this.run, round),
        status,
        ...(conclusion === undefined ? {} : { conclusion }),
        detailsUrl: url,
        output: {
          title,
          summary: [
            words.summary,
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
      if (printed !== undefined) {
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
    const current = new Turn(ports, write, row.run, JSON.parse(row.record) as Kept);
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
