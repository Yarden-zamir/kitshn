// An approval starts the workflow run again that asked for it (docs/internals/deploys.md `deploys/run-restart`). GitHub refuses
// that while the run still goes on, so the restart stays in `run_restarts` until GitHub takes it, until the approval is
// used, or until its time is over. A row belongs to an Ask or to a request through combined approvals, and has a `due`
// only while kitshn has something left to do.
import * as store from "../db/store.ts";
import { GitHubError, NotInstalled, type WorkflowRun } from "../plugins/github-app.ts";
import type { Identity } from "../requests/planning.ts";
import type { AskSpec } from "./asks.ts";

/** How long kitshn goes on after the approval. */
export const RESTART_FOR_MS = 60 * 60_000;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 5 * 60_000;

/** GitHub starts a run again for 30 days. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

export type Run = NonNullable<AskSpec["repoRun"]>;
/** A command that nobody waits for: the last approval sends it again, as its caller. */
export interface CommandCall {
  readonly op: string;
  readonly input: unknown;
  /** As the request knows them, such as the workflow run of a repository. */
  readonly caller: Identity;
  /** What proved the caller when they asked (`provenBy`). */
  readonly provenBy: string;
}
/**
 * A press of a prepared button of a Site (site-actions.ts), kept with the request that it made. The last approval presses
 * it again, as its person. Unlike the others it is stored before anybody approves, and has no `due` until then.
 */
export interface PressCall {
  readonly press: {
    readonly site: string;
    readonly button: string;
    /** The ID that the page prepared, so the same press never runs twice. */
    readonly id: string;
    /** The button as it was at the press. */
    readonly config: string;
    readonly input: unknown;
  };
  readonly leaf: string;
  readonly provenBy: string;
  /** Whoever was deleted and comes back is somebody else (`memberGeneration`). */
  readonly generation: string | null;
  /** When the person pressed it, with a login from before. */
  readonly at: number;
}
type Owed = Run | CommandCall | PressCall;
const ofGitHub = (run: Owed): run is Run => !("op" in run) && !("press" in run);
/** kitshn sent the call, and it did not run. `final`: another try could not start it either. */
export class NotStarted extends Error {
  constructor(
    message: string,
    readonly final = false,
  ) {
    super(message);
  }
}
export interface Restart {
  /** When kitshn gives up. */
  readonly until: number;
  /** The next try. Missing: kitshn is done with it. */
  readonly due?: number;
  /** The attempt that kitshn started or tries to start, so it is no start by hand (first-deploy.ts). */
  readonly attempt?: number;
  readonly started?: boolean;
  /** The Job that a press started, or that it ran and failed. */
  readonly job?: string;
  readonly failed?: boolean;
  /** Its answer got lost, so nobody knows whether it ran. */
  readonly unsure?: boolean;
  /** The run still went on at the last try. */
  readonly runs?: boolean;
  /** The run ended well on the access that this approval gives, so nothing waits for a new attempt. */
  readonly succeeded?: boolean;
  /** Why the last try failed. */
  readonly why?: string;
}

/** Runs in the transaction of the approval, so no approval commits without its restart. */
export function oweRestart(sql: SqlStorage, request: string, run: Run | CommandCall, now: number): void {
  const restart: Restart = { until: now + RESTART_FOR_MS, due: now };
  sql.exec("DELETE FROM run_restarts WHERE json_extract(restart,'$.until')<?", now - KEEP_MS);
  sql.exec(
    // A command can get ready twice: a verification ran out while its machine was offline, and somebody verified again.
    `INSERT INTO run_restarts(request,run,restart) VALUES(?,?,?) ON CONFLICT DO ${
      "op" in run ? "UPDATE SET restart=excluded.restart" : "NOTHING"
    }`,
    request,
    JSON.stringify(run),
    JSON.stringify(restart),
  );
}

const PRESS = "json_type(run,'$.press')='object'";
/** Nobody can approve a request for longer. */
const PRESS_WAITS_MS = 24 * 60 * 60_000;
/** Another press for the same request only shows that the login of its person still stands: approvals start only one. */
export function keepPress(sql: SqlStorage, request: string, press: PressCall, now: number): void {
  const restart: Restart = { until: now + PRESS_WAITS_MS };
  sql.exec(
    `INSERT INTO run_restarts(request,run,restart) VALUES(?,?,?)
      ON CONFLICT DO UPDATE SET run=json_set(run,'$.at',json_extract(excluded.run,'$.at'),
        '$.generation',json_extract(excluded.run,'$.generation')) WHERE ${PRESS}`,
    request,
    JSON.stringify(press),
    JSON.stringify(restart),
  );
}
/** Runs in the transaction of the last approval. false: no prepared press waits for it. */
export const owePress = (sql: SqlStorage, request: string, now: number): boolean =>
  sql.exec(
    `UPDATE run_restarts SET restart=? WHERE request=? AND ${PRESS} AND json_extract(restart,'$.started') IS NULL`,
    JSON.stringify({ until: now + RESTART_FOR_MS, due: now } satisfies Restart),
    request,
  ).rowsWritten > 0;
/** Whether somebody pressed a prepared button for this request. */
export const isPress = (sql: SqlStorage, request: string): boolean =>
  sql.exec(`SELECT 1 FROM run_restarts WHERE request=? AND ${PRESS}`, request).toArray().length > 0;
/** The press is over. The use of its approvals ended the restart, so it says itself what became of it. Its input goes. */
export const settlePress = (sql: SqlStorage, request: string, end: Omit<Restart, "until" | "due">) =>
  sql.exec(
    `UPDATE run_restarts SET restart=json_patch(json_remove(restart,'$.due'),?),
      run=json_remove(run,'$.press.input') WHERE request=? AND ${PRESS}`,
    JSON.stringify(end),
    request,
  );
/** Once a day: what a page sent goes when nobody approved it in time, and later the word of what became of a press. */
export const prunePresses = (sql: SqlStorage, now: number) =>
  sql.exec(
    `DELETE FROM run_restarts WHERE ${PRESS} AND due IS NULL AND json_extract(restart,'$.until')<
      iif(json_type(run,'$.press.input') IS NULL, ?, ?)`,
    now - KEEP_MS,
    now,
  );
/** What became of the press that made this request, once its approvals were there. */
export const pressOf = (sql: SqlStorage, request: string): Restart | undefined => {
  const row = sql
    .exec<RestartRow>(`SELECT * FROM run_restarts WHERE request=? AND ${PRESS}`, request)
    .toArray()[0];
  const restart = row && (JSON.parse(row.restart) as Restart);
  return restart && (restart.due !== undefined || restart.started || restart.why) ? restart : undefined;
};

/** The call came, or another approval took the place of this one: kitshn has nothing left to do. */
export const endRestart = (sql: SqlStorage, request: string) =>
  sql.exec(
    "UPDATE run_restarts SET restart=json_remove(restart,'$.due') WHERE request=? AND due IS NOT NULL",
    request,
  );

type RestartRow = { request: string; run: string; restart: string; due: number };
const next = (sql: SqlStorage) =>
  sql
    .exec<RestartRow>("SELECT * FROM run_restarts WHERE due IS NOT NULL ORDER BY due LIMIT 1")
    .toArray()[0] ?? null;
export const restartOf = (sql: SqlStorage, request: string): Restart | undefined => {
  const row = sql.exec<RestartRow>("SELECT * FROM run_restarts WHERE request=?", request).toArray()[0];
  return row && (JSON.parse(row.restart) as Restart);
};

export const nextRestart = (sql: SqlStorage): number | null => next(sql)?.due ?? null;

/** A machine is back, so commands that wait for one start now. false: none waits. */
export const hastenCommands = (sql: SqlStorage, now: number): boolean =>
  sql.exec(
    `UPDATE run_restarts SET restart=json_set(restart,'$.due',?)
      WHERE due>? AND (json_extract(run,'$.op') IS NOT NULL OR ${PRESS}) AND json_extract(restart,'$.until')>?`,
    now,
    now,
    now,
  ).rowsWritten > 0;

/** The call may still come: nobody used, replaced or withdrew the approval. */
export const awaitsCall = (ask: store.Ask, spec: AskSpec, now: number) =>
  ask.state === "approved" &&
  ask.expiresAt > now &&
  spec.usedAt === null &&
  spec.superseded !== true &&
  spec.endedByPause !== true &&
  spec.revoked !== true;

/** A refusal is certain. After any other fault GitHub may have started the run all the same. */
const isRefusal = (error: unknown) => error instanceof GitHubError && error.status < 500;

function reasonOf(error: unknown): string {
  if (error instanceof NotInstalled || error instanceof NotStarted) return error.message;
  if (!(error instanceof GitHubError)) return "GitHub did not answer.";
  const said = error.said?.trim().slice(0, 200);
  return `GitHub answered ${error.status}${said ? `: ${said}` : ""}`.replace(/\.?$/, ".");
}

/** Waits grow with the time since the approval: about 20 tries in the hour. */
const waitAfter = (restart: Restart, now: number) =>
  Math.min(
    Math.max(Math.round((now - (restart.until - RESTART_FOR_MS)) / 4), FIRST_WAIT_MS),
    LONGEST_WAIT_MS,
    // The last try is at the end of the time.
    Math.max(restart.until - now, FIRST_WAIT_MS),
  );

/**
 * Serves each restart that is due, one after the other. The next due time is written before each try, so an object that
 * stops in the middle tries again, and two callers never take the same try. false: none was due.
 */
export async function runRestarts(
  sql: SqlStorage,
  {
    clock,
    paused,
    waiting,
    workflowRun,
    changed,
  }: {
    readonly clock: () => number;
    readonly paused: () => boolean;
    /** The approval that waits for its call, or null. `lasting`: it gave Wires, so no use of it ends the restart. */
    readonly waiting: (request: string) => { readonly lasting: boolean } | null;
    readonly workflowRun: (run: Owed, request: string) => WorkflowRun | null;
    /** What the page of the request says is no longer the same. */
    readonly changed: (request: string) => void;
  },
): Promise<boolean> {
  let served = false;
  for (let row = next(sql); row !== null && row.due <= clock(); row = next(sql)) {
    served = true;
    const { request } = row;
    const before = JSON.parse(row.restart) as Restart;
    let current = before;
    /** Only while this try still holds the restart: a use of the approval or a later try ends that. */
    const put = (value: Restart) => {
      const held = sql.exec(
        "UPDATE run_restarts SET restart=? WHERE request=? AND due=?",
        JSON.stringify(value),
        request,
        current.due!,
      ).rowsWritten;
      if (held > 0) current = value;
      return held > 0;
    };
    const { due: _due, ...settled } = current;
    const now = clock();
    const approval = waiting(request);
    if (!approval) {
      // The last reason of a command, such as an offline machine, is not why its request ended.
      const { why: _why, ...rest } = settled;
      put(ofGitHub(JSON.parse(row.run) as Owed) ? settled : rest);
      continue;
    }
    const over = now >= current.until;
    const isPausedNow = paused();
    const call = JSON.parse(row.run) as Owed;
    const run = isPausedNow ? null : workflowRun(call, request);
    let after: Restart;
    // Nobody expects the command any more. Its approvals still hold for its caller.
    if (over && !ofGitHub(call))
      after = {
        ...settled,
        why: `kitshn tried for an hour. ${"press" in call ? "Press the button" : "Send it"} again to start it.`,
      };
    else if (isPausedNow) after = { ...withoutRuns(current), why: "kitshn is paused." };
    else if (run === null) after = { ...settled, why: "This kitshn has no GitHub App." };
    else {
      if (!put({ ...current, due: now + waitAfter(current, now) })) continue;
      after = await tryRestart(run, current, put, approval.lasting);
    }
    if (after.due !== undefined) {
      const ended = clock();
      after = over ? withoutDue(after) : { ...after, due: ended + waitAfter(current, ended) };
    }
    if (put(after) && said(after) !== said(before)) changed(request);
  }
  return served;
}

const withoutDue = ({ due: _due, ...rest }: Restart): Restart => rest;
const said = ({ due, started, runs, why }: Restart) =>
  JSON.stringify([due === undefined, started, runs, why]);

async function tryRestart(
  run: WorkflowRun,
  lease: Restart,
  put: (value: Restart) => boolean,
  lasting: boolean,
): Promise<Restart> {
  const { why: _why, ...clean } = withoutRuns(lease);
  let current: Restart = clean;
  let starting = false;
  try {
    const { attempt, ended, succeeded } = await run.read();
    // The answer to an earlier try was lost, and GitHub had started the run.
    if (current.attempt !== undefined && attempt >= current.attempt)
      return { ...withoutDue(current), started: true };
    if (!ended) return { ...withoutAttempt(current), runs: true };
    if (lasting && succeeded) return { ...withoutDue(current), succeeded: true };
    current = { ...current, attempt: attempt + 1 };
    // Before GitHub starts it: the new attempt may call first, and it is no start by hand (`askRefusal`).
    if (!put(current)) return current;
    starting = true;
    if (await run.start()) return { ...withoutDue(current), started: true };
    return { ...withoutAttempt(current), runs: true };
  } catch (error) {
    console.error("v3 workflow run not started again", reasonOf(error));
    if (error instanceof NotStarted && error.final) return { ...withoutDue(current), why: error.message };
    // A refused read says nothing about an earlier start whose answer was lost.
    return { ...(starting && isRefusal(error) ? withoutAttempt(current) : current), why: reasonOf(error) };
  }
}

const withoutRuns = ({ runs: _runs, ...rest }: Restart): Restart => rest;
const withoutAttempt = ({ attempt: _attempt, ...rest }: Restart): Restart => rest;

/**
 * What the page of a request says about the run that waits for it. null: nothing waits. `changed`: the request ended, and
 * only the run can make a new one.
 */
export function runView(
  ask: store.Ask,
  spec: AskSpec,
  restart: Restart | undefined,
  now: number,
  changed: boolean,
) {
  const waits = changed || awaitsCall(ask, spec, now);
  if (!spec.repoRun || spec.repoRun.done || (!spec.exists && (restart?.succeeded || !waits))) return null;
  return runState(spec.repoRun, restart);
}
/** What kitshn does with the run now. */
export function runState(repoRun: Run, restart: Restart | undefined) {
  const url = `https://github.com/${repoRun.repo}/actions/runs/${encodeURIComponent(repoRun.runId)}`;
  // Without an approval of its own nothing starts the run.
  const state = !restart
    ? "byHand"
    : restart.started
      ? "started"
      : restart.due === undefined
        ? "failed"
        : restart.runs
          ? "waits"
          : restart.why
            ? "retries"
            : "starts";
  return {
    state,
    why: restart?.why ?? (state === "failed" ? "The run went on for more than an hour." : null),
    url,
  } as const;
}
