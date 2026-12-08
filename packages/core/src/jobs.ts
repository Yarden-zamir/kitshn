// The kinds and states of a Job (docs/v3/architecture.md section 4). Free of `effect`, so the UI imports the lists and
// the edge `jobs` table checks them.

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
