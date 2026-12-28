// The processes of event handlers. A `command` handler is a Job, which keeps its output. An offline trigger and the
// callback of a `recipe` handler run here, and their output is never read. A fence or cancellation kills the whole
// process group.
import {
  type EventPayload,
  NO_RECIPE_RUNTIME,
  type RunEnd,
  SECRET_KEY_PATTERN,
  namesCommit,
  secretValuesOf,
  steeringKeyText,
  steersPrograms,
} from "@kitshn/core";
import type { JobId } from "@kitshn/core/client";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import {
  BUILD_CHILD,
  type RecipeRuntime,
  recipeChildArgv,
  recipeChildEnv,
  runtimeModule,
} from "kitshn/recipe-callback";
import type { DeliveryHandler } from "./deliveries.ts";
import { type Checkouts, CommitRefused } from "./event-checkout.ts";
import { type BuildStart, callOf } from "./event-run.ts";
import type { JobProcess, Jobs } from "./jobs.ts";
import { PrintedLog } from "./printed.ts";
import type { Publish } from "./release-files.ts";
import { type Argv, errorText } from "./run.ts";

export interface Spawned {
  /** The exit code, or null when a signal ended it. */
  readonly exited: Promise<number | null>;
  /** Ends the process and its group at once. */
  kill(): void;
}

export interface SpawnOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** Messages of a Bun or Node child (`process.send`); missing: no IPC channel. */
  readonly ipc?: (message: unknown) => void;
}

export type Spawn = (argv: Argv, options: SpawnOptions) => Spawned & { send?(message: unknown): void };

/**
 * Kills a process group. Known limit: Windows has no process groups, so `taskkill /T /F` ends the tree from the
 * process, and a child whose parent already ended is missed (as for Jobs, job-shim.ts).
 */
export function killGroup(pid: number) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is gone.
  }
}

export const spawnGroup: Spawn = (argv, options) => {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: { ...options.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: process.platform !== "win32",
    windowsHide: true,
    // `cmd.exe /s /c "<line>"` takes the line as written; Bun's quoting of each argument would break its quotes.
    windowsVerbatimArguments: process.platform === "win32" && argv[0] === "cmd.exe",
    ...(options.ipc === undefined
      ? {}
      : { ipc: (message: unknown) => options.ipc?.(message), serialization: "json" as const }),
  });
  return {
    exited: child.exited.then(() => child.exitCode),
    kill: () => killGroup(child.pid),
    send: (message: unknown) => {
      try {
        child.send(message);
      } catch {
        // The child ended or closed its channel; its exit settles the run.
      }
    },
  };
};

/** The argv that runs one command line through the shell of this platform. */
export const shellArgv = (run: string, platform: NodeJS.Platform = process.platform): Argv =>
  platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", `"${run}"`] : ["sh", "-c", run];

/** What a command learns of its commit. Each variable is empty when the event names none. */
interface Commit {
  readonly sha?: string | undefined;
  readonly branch?: string | undefined;
  readonly tag?: string | undefined;
  readonly pr?: number | undefined;
}

/**
 * The variables of one handler run: the secrets of its subscription, then the event (`KITSHN_EVENT_JSON`, the
 * delivery, the attempt, the checkpoint as JSON and the path of its file, each empty when none). A secret never replaces a `KITSHN_*` variable.
 * A key that is no variable name fails, which a vault card never holds (`SECRET_KEY_PATTERN`), and so does one that
 * steers programs (`steersPrograms`).
 */
export function eventVars(
  secrets: Readonly<Record<string, string>>,
  run: {
    readonly event: unknown;
    readonly deliveryId: string;
    readonly attempt: number;
    readonly checkpoint: unknown;
    readonly file?: string | null;
    readonly commit?: Commit;
  },
): Record<string, string> {
  for (const key of Object.keys(secrets))
    if (!SECRET_KEY_PATTERN.test(key))
      throw new Error(`kitshn sent a secret whose key ${key} is no variable name`);
    // kitshn refuses it already. An older one does not.
    else if (steersPrograms(key)) throw new Error(steeringKeyText(key));
  const { sha = "", branch = "", tag = "", pr = "" } = run.commit ?? {};
  return {
    ...secrets,
    KITSHN_EVENT_JSON: JSON.stringify(run.event),
    KITSHN_DELIVERY_ID: run.deliveryId,
    KITSHN_ATTEMPT: String(run.attempt),
    KITSHN_CHECKPOINT:
      run.checkpoint === null || run.checkpoint === undefined ? "" : JSON.stringify(run.checkpoint),
    // A visitor named the file. The command gets the path only as this variable, never as text inside the command.
    KITSHN_FILE: run.file ?? "",
    KITSHN_SHA: sha,
    KITSHN_BRANCH: branch,
    KITSHN_TAG: tag,
    KITSHN_PR: String(pr),
  };
}

type Vars = Record<string, string>;
/** The environment of the daemon itself, with no unset entry. */
export function daemonEnv(): Vars {
  const env: Vars = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  return env;
}

/**
 * Runs one command line to its end in the home folder, with `env` and `vars`. An abort kills its
 * process group. Resolves with the exit code (null for a signal or a kill); throws when it cannot start.
 */
export async function runCommandLine(
  run: string,
  vars: Readonly<Record<string, string>>,
  signal: AbortSignal,
  spawn: Spawn = spawnGroup,
  env: () => Vars = daemonEnv,
): Promise<number | null> {
  if (signal.aborted) return null;
  const child = spawn(shellArgv(run), { env: { ...env(), ...vars }, cwd: homedir() });
  const kill = () => child.kill();
  signal.addEventListener("abort", kill, { once: true });
  try {
    return await child.exited;
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

/** The commit of a GitHub event, and what names it for the command. */
function commitOf(data: unknown) {
  const { sha, headSha, branch, tag, pr } = data as Partial<
    EventPayload<"github.pushed"> & EventPayload<"github.tagged"> & EventPayload<"github.pr_synced">
  >;
  return { sha: sha ?? headSha, branch, tag, pr };
}

/** What a Job of an event runs: a line of shell, or a function of the recipe, which gets `input` on its stdin. */
interface Program extends Pick<JobProcess, "argv" | "env" | "verbatim"> {
  readonly input?: BuildStart;
}

/** What a function of the recipe needs of this machine: its Bun or Node, and the zone of the last `accepted`. */
export interface Functions {
  readonly runtime: () => RecipeRuntime | null;
  readonly zone: () => string | null;
}

/**
 * The handler of a command, and of a function that builds a commit: a Job (jobs.ts), so its output is a log that a person
 * reads while it runs, with the keys masked. A build runs in a checkout of the commit of its event. With keys, that commit
 * must be on the default branch, because whoever writes the commit reads them. The code of a function comes from a second
 * checkout, of the deploy. With `files`, a build that passed puts them into the release of its tag before the checkout
 * goes. A command of any other event runs in the home folder.
 */
export function commandHandler(
  jobs: Pick<Jobs, "start" | "note" | "forget">,
  checkouts: Checkouts,
  publish: Publish,
  functions: Functions,
  /** What each command starts with, besides its own variables (`CommandPath.env`). */
  baseEnv: () => Vars = daemonEnv,
): DeliveryHandler {
  return async (run) => {
    const { lease, file, signal } = run;
    const { secrets, secretKeys, repo } = run.credentials;
    const { handler, event, execution } = lease;
    const maskValues = secretValuesOf(secrets, secretKeys);
    const start = async (
      { argv, env, input, ...program }: Program,
      cwd: string,
      commit: Commit,
      log?: PrintedLog,
    ): Promise<RunEnd> => {
      // Beside the checkout, in the private folder that a new daemon clears. The text can hold a key.
      const why = log === undefined ? "" : `${cwd}.why`;
      const vars = { ...eventVars(secrets, { ...lease, file, commit }), KITSHN_WHY: why };
      if (signal.aborted) throw new Error("the run stopped before its command started");
      const command: JobProcess = {
        // A Mac that nobody uses falls asleep in the middle of a build.
        argv: process.platform === "darwin" ? ["/usr/bin/caffeinate", "-i", ...argv] : argv,
        cwd: input?.folder ?? cwd,
        env: { ...env, ...vars },
        stdin: input !== undefined,
        maskValues,
        endsWithDaemon: true,
        // Its checkout goes, and the token for its files comes, only when nothing of it runs any more.
        ...(namesCommit(event.type) ? { leavesNothing: true } : {}),
        ...program,
      };
      const job = await jobs.start(execution.id as JobId, command, undefined, log?.take);
      const kill = () => void job.signal("KILL");
      if (signal.aborted) kill();
      signal.addEventListener("abort", kill, { once: true });
      try {
        if (input !== undefined)
          void job
            .stdin(new TextEncoder().encode(JSON.stringify({ ...input, commit: cwd })))
            .then(() => job.endStdin());
        const { code: exit, signal: by } = await job.ended;
        const printed = log?.end();
        if (printed !== undefined) run.printed(printed);
        const raw = Bun.file(why).slice(0, 2 ** 18);
        const text = log === undefined || exit === 0 ? "" : await raw.text().catch(() => "");
        // Masked first: white space can be a part of a key.
        const said = log?.clean(text).replace(/\s+/g, " ").trim().slice(0, 300).toWellFormed();
        return { _tag: "exited", code: exit, signal: by, ...(said && { why: said }) };
      } finally {
        if (why !== "") rmSync(why, { force: true });
        signal.removeEventListener("abort", kill);
      }
    };
    const shell = (line: string): Program => ({
      argv: shellArgv(line),
      env: baseEnv(),
      ...(process.platform === "win32" ? { verbatim: true } : {}),
    });
    if (!namesCommit(event.type) && handler.kind === "command")
      return start(shell(handler.run), homedir(), {});
    const { sha, ...named } = commitOf(event.data);
    if (repo === null || sha === undefined) throw new Error("kitshn gave no repo token for this commit");
    const id = execution.id as JobId;
    let slowly = false;
    const slow = (progress: string) => {
      if (!slowly) run.gettingCode((slowly = true));
      jobs.note(id, `kitshn still gets the code. ${progress}`.trim());
    };
    const keys = Object.keys(secrets).length > 0;
    if (keys && event.type === "github.pr_synced") throw new CommitRefused("a pull request gets no keys");
    const build = (program: Program) =>
      checkouts(
        {
          cardId: event.subject,
          repo,
          revision: sha,
          signal,
          slow,
          ...(keys ? { branch: repo.defaultBranch } : {}),
        },
        async (folder, commit) => {
          if (slowly) {
            run.gettingCode((slowly = false));
            // Else the log ends with an old line about the fetch until the program writes something.
            jobs.note(id, "kitshn has the code.");
          }
          // The fetch and the checkout take a while, and a newer commit can have canceled this run meanwhile.
          if ((await run.heartbeat()) !== "ok") throw new Error("the run stopped before its command started");
          const log = new PrintedLog([folder, ...(program.input ? [program.input.folder] : [])], maskValues);
          const end = await start(program, folder, { ...named, sha: commit }, log);
          const { files, prerelease } = lease;
          const { tag } = named;
          if (files === undefined || tag === undefined || end._tag !== "exited" || end.code !== 0) return end;
          run.commandEnded();
          let awake: { kill(): void } | null = null;
          try {
            if (process.platform === "darwin")
              awake = Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(process.pid)], {
                stdio: ["ignore", "ignore", "ignore"],
              });
            const release = await publish({
              folder,
              files,
              ...(prerelease === undefined ? {} : { prerelease }),
              tag,
              commit,
              token: () => run.releaseToken(),
              holds: async () => (await run.heartbeat()) === "ok",
              signal,
              says: (line) => jobs.note(id, log.clean(line)),
            });
            return {
              ...end,
              release: "problem" in release ? { problem: log.clean(release.problem) } : release,
            };
          } catch (error) {
            if (signal.aborted) throw error;
            // The build passed, so no other machine builds it again.
            const problem = `The build passed, but kitshn could not publish it: ${errorText(error)}`;
            return { ...end, release: { problem: log.clean(problem).slice(0, 1000) } };
          } finally {
            awake?.kill();
          }
        },
      );
    if (handler.kind === "command") return build(shell(handler.run)).finally(() => jobs.forget(id));
    const runtime = functions.runtime();
    if (runtime === null) throw new Error(NO_RECIPE_RUNTIME);
    const own = run.credentials.code ?? repo;
    const call = callOf(handler.export, lease, own, functions.zone());
    return checkouts(
      { cardId: handler.repo, repo: own, revision: handler.revision, signal, slow },
      (folder) =>
        build({
          argv: recipeChildArgv(runtime, BUILD_CHILD),
          env: recipeChildEnv(baseEnv()) as Vars,
          input: { ...call, folder, runtime: runtimeModule() },
        }),
    ).finally(() => jobs.forget(id));
  };
}
