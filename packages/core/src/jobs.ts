// The kinds and states of a Job (docs/v3/architecture.md section 4). Free of `effect`, so the UI imports the lists and
// the edge `jobs` table checks them.

/**
 * What a `jobs` row records. A Session always has a Job, so its Pass names one: `exec.run` a command, `action` an
 * Action, `exec.ssh` an SSH shell, `exec.forward` a TCP forward, `ports.connect` a `kitshn connect` run, and `session`
 * a Session of a plugin op (such as the live logs of `compose.logs_live`).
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
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * `canceled`: a caller stopped the Job (`jobs.stop`) or closed its Session. `lost`: its daemon restarted and found
 * the Job's process gone, so its exit code is unknown.
 */
export const JOB_STATES = ["queued", "running", "succeeded", "failed", "canceled", "lost"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const ACTIVE_JOB_STATES = ["queued", "running"] as const satisfies readonly JobState[];

/** The variable names that change how the host itself, `docker`, a shell or a runtime behaves. */
const HOST_ENV_NAMES = new Set(["PATH", "HOME", "IFS", "ENV", "BASH_ENV", "SHELLOPTS", "ZDOTDIR", "TMPDIR"]);
const HOST_ENV_PREFIXES = [
  "LD_",
  "DYLD_",
  "DOCKER_",
  "COMPOSE_",
  "SSL_",
  "SSH_",
  "NODE_",
  "BUN_",
  "XDG_",
  "GIT_",
];
const isEnvNameChar = (char: string, first: boolean) =>
  char === "_" ||
  (char >= "A" && char <= "Z") ||
  (char >= "a" && char <= "z") ||
  (!first && char >= "0" && char <= "9");

/**
 * Why an Action may not get the variable `name`, or null when it may. An Action gets variables only from its stores
 * (`--secrets`), and a store key must not steer the host: the Worker checks each name when it hands out the spec, and
 * the daemon checks it again. `exec.run` skips this check, because its caller has full power on the machine anyway.
 * The match ignores case: tools read `http_proxy` as well as `HTTP_PROXY`, and zsh ties `path` to `PATH`.
 */
export function actionEnvProblem(name: string): string | null {
  if (name === "" || ![...name].every((char, index) => isEnvNameChar(char, index === 0)))
    return `The variable name ${JSON.stringify(name)} is not of the form [A-Za-z_][A-Za-z0-9_]*.`;
  const upper = name.toUpperCase();
  if (
    HOST_ENV_NAMES.has(upper) ||
    HOST_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    upper.startsWith("PYTHON") ||
    upper.endsWith("_PROXY")
  )
    return `An Action never gets the variable ${name}: it steers the host.`;
  return null;
}
