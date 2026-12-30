// The kinds and states of a Job (docs/v3/architecture.md section 4). Free of `effect`, so the UI imports the lists and
// the edge `jobs` table checks them.

import { PLACE_EDGE_ID, type CardId } from "./model.ts";
import type { Execution } from "./event-ops.ts";

/**
 * What a `jobs` row records. A Session always has a Job, so its Pass names one: `exec.run` a command, `action` an
 * Action, `exec.ssh` an SSH shell, `exec.forward` a TCP forward, `ports.connect` a `kitshn connect` run, and `session`
 * a Session of a plugin op (such as the live logs of `compose.logs_live`). `rollback` starts a kept release of an app and
 * `restart` restarts its containers (#384).
 */
export const JOB_KINDS = [
  "deploy",
  "backup",
  "restore",
  "teardown",
  "exec.run",
  "exec.ssh",
  "exec.forward",
  "action",
  "ports.connect",
  "session",
  "rollback",
  "restart",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * `canceled`: a caller stopped the Job (`jobs.stop`) or closed its Session. `lost`: its daemon restarted and found
 * the Job's process gone, so its exit code is unknown.
 */
export const JOB_STATES = ["queued", "running", "succeeded", "failed", "canceled", "lost"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const ACTIVE_JOB_STATES = ["queued", "running"] as const satisfies readonly JobState[];

/** A Job has one owner for its lifetime. A delivery can change owner only on a new attempt. */
export const EXECUTION_STATES = [...JOB_STATES, "retry", "snooze", "stopping", "unconfirmed"] as const;
export const EXECUTION_TARGETS = ["machine", "edge-op", "edge-fallback"] as const;
export type ExecutionTarget = (typeof EXECUTION_TARGETS)[number];
export const EXECUTION_ORIGINS = [
  "request",
  "schedule",
  "wake",
  "login",
  "webhook",
  "retest",
  "event",
] as const;
export type ExecutionOrigin = (typeof EXECUTION_ORIGINS)[number];

/** The commit that a run builds, and what named it. */
export interface Builds {
  readonly sha: string;
  readonly branch?: string;
  readonly tag?: string;
  readonly pr?: number;
}
/** `#1254 · 1ed3078`: the pull request, the tag or the branch, and the short commit. */
export const buildsText = ({ sha, branch, tag, pr }: Builds): string =>
  [pr === undefined ? (tag ?? branch) : `#${pr}`, sha.slice(0, 7)].filter(Boolean).join(" · ");

/** Job ids are single-use. A new dispatch gets a new id, so a late report never owns a newer attempt. */
export function jobExecution(job: {
  readonly id: string;
  readonly placeId: string | null;
  readonly caller: string;
  readonly state: JobState;
  readonly progress?: unknown;
  readonly createdAt: number;
  readonly endedAt?: number | null;
}): Execution {
  const fields: Record<string, unknown> =
    job.progress !== null && typeof job.progress === "object" && !Array.isArray(job.progress)
      ? (job.progress as Record<string, unknown>)
      : {};
  const edge = job.placeId === PLACE_EDGE_ID || job.placeId === null;
  const origin = EXECUTION_ORIGINS.find((value) => value === fields["origin"]) ?? "request";
  return {
    id: job.id,
    attempt: 1,
    owner: job.placeId as CardId | null,
    authority: job.caller,
    revision: null,
    target: edge ? "edge-op" : "machine",
    commandId: typeof fields["commandId"] === "string" ? fields["commandId"] : null,
    parentExecutionId: typeof fields["parentExecutionId"] === "string" ? fields["parentExecutionId"] : null,
    origin,
    state:
      (job.state === "queued" || job.state === "running") && fields["stopped"] === true
        ? "stopping"
        : job.state === "queued" && fields["unconfirmed"] === true
          ? "unconfirmed"
          : job.state,
    log: edge ? "summary" : "jobs.output",
    startedAt: job.createdAt,
    endedAt: job.endedAt ?? null,
  };
}
