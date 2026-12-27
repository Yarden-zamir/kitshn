// The restic-to-R2 backup engine (docs/v3/architecture.md section 4), generalized from the Compose backups of
// kitshn 2 (K-1811 to K-1820) through capability 7: any plugin gives `paths` and optional commands.
// - With `dump`: one pass after the dump command wrote a consistent copy into a path. The workload never stops.
// - Else with `quiesce` and `resume`: a live pass (the bulk), then a quiesced pass (the changes). A crash marker holds
//   the `resume` command, so a daemon that stops in the middle resumes the workload at its next start (K-1816).
// - Else: one pass while the workload runs.
// restic runs in a pinned, network-less container and reaches R2 through a per-job Unix-socket proxy (K-1813).
import { BACKUP_LIMIT_BYTES, BACKUP_POLICY, PACK_MIB } from "@kitshn/core/backups";
import { CARD_ISSUE_DETAIL_MAX, type CardIssue, storageText } from "@kitshn/core/client";
import { Schema } from "effect";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "./job-shim.ts";
import { decode, readEach } from "./plugins/common.ts";
import type { BackupReport } from "./protocol.ts";
import { type Argv, type Runner, errorText, must } from "./run.ts";

/** K-1812: restic 0.19.1, the multi-arch image index pinned by digest. */
export const RESTIC_IMAGE =
  "restic/restic:0.19.1@sha256:136600b6ff6843d61d355f7f71f460a166429f35de6fd11b568fece3c9a4d510";
/** busybox, pinned by digest, for the restore swap inside a volume (K-818). */
export const HELPER_IMAGE =
  "busybox:1.38@sha256:fd7dc98638c8e305f4dc34e979f1c0fdfdcaeb0fbf8fcff77ae834b6da3d7e6e";

/** restic exits with 10 when the repository does not exist (restic 0.17 and later). */
const NO_REPOSITORY = 10;
/** K-1820: the folder names that a restore uses inside each path. */
const RESTORING = ".kitshn-restore";
const BEFORE = ".kitshn-before";
const MOVED_IN = ".kitshn-moved-in";
/** K-1820: a run that holds the state from before a restore keeps this tag for 7 days. */
export const BEFORE_TAG = "before-restore";
/** K-1816: the quiesced pass stops after this long, so a stuck pass never keeps the workload paused. */
export const QUIESCE_LIMIT_MS = 10 * 60_000;

const PATH_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/** One path to back up: a Docker volume or a host folder. It is `/data/<name>` inside the restic container. */
export type BackupPath = { readonly name: string } & (
  { readonly volume: string } | { readonly folder: string }
);

/** Capability 7. Each command runs through the runner of the daemon. */
export interface BackupHook {
  readonly paths: readonly BackupPath[];
  /** Writes a consistent copy (such as `sqlite3 .backup` or `pg_dump`) into one of the paths, with no downtime. */
  readonly dump?: Argv;
  /** Stops writes for the second pass, such as `docker compose pause`. Needs `resume`. */
  readonly quiesce?: Argv;
  readonly resume?: Argv;
  /** Stops and starts the workload around the swap of a restore. */
  readonly stop?: Argv;
  readonly start?: Argv;
}

export interface MachineToken {
  readonly server: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface Proxy {
  /** The socket that the restic container mounts at `/run/kitshn/proxy.sock`. */
  readonly socket: string;
  readonly repository: string;
  stop(): void;
}

export interface BackupEnv {
  readonly runner: Runner;
  /** The data folder of the daemon. */
  readonly data: string;
  /** Starts the per-job proxy of one repository in a private folder. */
  readonly proxy: (repository: string, folder: string) => Proxy;
  readonly now?: () => number;
}

export interface BackupJob {
  readonly cardId: string;
  readonly runId: string;
  readonly password: string;
  readonly bucketBytes: number;
  readonly prune: boolean;
  readonly limitMs?: number;
}

export interface RestoreJob {
  readonly cardId: string;
  readonly runId: string;
  readonly beforeRunId: string;
  readonly password: string;
  readonly paths: readonly string[];
  readonly limitMs?: number;
}

export interface RestoreOutcome {
  readonly ok: boolean;
  readonly output: string;
  /** Also on a failed restore, once its `before-restore` run exists, so the way back stays (K-1820). */
  readonly backup?: BackupReport;
}

const shortName = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
/** K-1813: the private folder of the proxy socket of one job; short, so the socket path fits (K-607). */
export const jobFolder = (data: string, runId: string) => join(data, "run", shortName(runId));
/** K-1816: the crash marker of a quiesced workload. */
const quiescedFolder = (data: string) => join(data, "quiesced");
/** K-1820: the marker of a restore in progress. */
const restoringFolder = (data: string) => join(data, "restoring");
const markerName = (cardId: string) => `${shortName(cardId)}.json`;
const Words = Schema.NonEmptyArray(Schema.String);
const QuiesceMarker = Schema.Struct({ cardId: Schema.String, resume: Words });
const RestoreMarker = Schema.Struct({
  cardId: Schema.String,
  phase: Schema.Literals(["writing", "swapping", "cleaning"]),
  paths: Schema.Array(
    Schema.Union([
      Schema.Struct({ name: Schema.String, volume: Schema.String }),
      Schema.Struct({ name: Schema.String, folder: Schema.String }),
    ]),
  ),
  stop: Schema.NullOr(Words),
  start: Schema.NullOr(Words),
});
type RestoreMarker = typeof RestoreMarker.Type;

/** What a person has to do when a marker of this kind cannot be read. kitshn never guesses which app it was. */
const UNREADABLE = {
  quiesced:
    "A backup stopped in the middle, and its app can still be paused. Find it with docker ps --filter status=paused and wake it with docker unpause. Then delete",
  restoring: `A restore stopped in the middle. Look at the data of its app: a folder ${BEFORE} holds the files from before. Then delete`,
} as const;

/** The markers of one kind with their files. One that cannot be read stays there, and the log says what to do. */
const markersIn = <S extends Schema.Top & Schema.Decoder<unknown>>(
  data: string,
  kind: keyof typeof UNREADABLE,
  schema: S,
  onError: (name: string, error: unknown) => void,
): { readonly file: string; readonly marker: S["Type"] }[] =>
  readEach(
    join(data, kind),
    (name) => {
      const file = join(data, kind, name);
      return name.endsWith(".json")
        ? { file, marker: decode(schema, JSON.parse(readFileSync(file, "utf8"))) }
        : null;
    },
    onError,
  );
const says = (data: string, kind: keyof typeof UNREADABLE, log: (text: string) => void) => (name: string) =>
  log(`cannot read ${join(data, kind, name)}. ${UNREADABLE[kind]} this file.`);

/** The markers that nobody can read, as problems of the machine. Each goes when somebody deletes its file. */
export function markerIssues(data: string): CardIssue[] {
  const issues: CardIssue[] = [];
  const found = (kind: keyof typeof UNREADABLE, schema: Schema.Top & Schema.Decoder<unknown>) =>
    markersIn(data, kind, schema, (name) => {
      const since = statSync(join(data, kind, name), { throwIfNoEntry: false })?.mtimeMs;
      if (since === undefined) return;
      const file = `${kind}/${name}`;
      issues.push({
        kind: "machine_marker",
        severity: "critical",
        slotId: `${kind}_${shortName(name)}`,
        since: Math.floor(since),
        detail: `${UNREADABLE[kind]} ${file}.`.slice(0, CARD_ISSUE_DETAIL_MAX),
      });
    });
  found("quiesced", QuiesceMarker);
  found("restoring", RestoreMarker);
  return issues;
}

const mountOf = (path: BackupPath) => ("volume" in path ? path.volume : path.folder);

function checkHook(hook: BackupHook) {
  if (hook.paths.length === 0) throw new Error("the backup hook names no path");
  for (const path of hook.paths)
    if (!PATH_NAME.test(path.name)) throw new Error(`the backup path name ${path.name} is not valid`);
  if (new Set(hook.paths.map((path) => path.name)).size !== hook.paths.length)
    throw new Error("the backup hook names a path twice");
  if ((hook.quiesce === undefined) !== (hook.resume === undefined))
    throw new Error("a backup hook with quiesce needs resume, and the other way round");
}

/** The `summary` line of `restic backup --json`. */
export function backupSummary(stdout: string): { snapshot: string; bytes: number; added: number } {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    const message = JSON.parse(line) as Record<string, unknown>;
    if (message["message_type"] !== "summary") continue;
    const snapshot = message["snapshot_id"];
    const bytes = message["total_bytes_processed"];
    const added = message["data_added"];
    if (typeof snapshot !== "string" || typeof bytes !== "number" || typeof added !== "number")
      throw new Error(`restic sent a summary that kitshn cannot read: ${line.slice(0, 300)}`);
    return { snapshot, bytes, added };
  }
  throw new Error("restic sent no summary.");
}

/** K-1817: the runs that a repository holds, from `restic snapshots --json`. */
export function keptRuns(stdout: string): string[] {
  const snapshots = JSON.parse(stdout) as Array<{ tags?: string[] }>;
  return snapshots.flatMap((snapshot) =>
    (snapshot.tags ?? []).filter((tag) => tag.startsWith("run-")).map((tag) => tag.slice("run-".length)),
  );
}

/** K-1817: the runs from before a restore that are older than 7 days. */
export function oldWaysBack(stdout: string, now: number): string[] {
  const snapshots = JSON.parse(stdout) as Array<{ id: string; time: string }>;
  return snapshots
    .filter((snapshot) => Date.parse(snapshot.time) < now - 7 * 24 * 3_600_000)
    .map((snapshot) => snapshot.id);
}

/** K-1812: restic in a container with no network; the password comes from the environment, never argv. */
class Restic {
  constructor(
    private readonly runner: Runner,
    private readonly env: Readonly<Record<string, string>>,
    private readonly socket: string,
    private readonly cache: string,
    private readonly host: string,
  ) {}

  argv(
    paths: readonly BackupPath[],
    writable: boolean,
    name: string | null,
    command: readonly string[],
  ): Argv {
    return [
      "docker",
      "run",
      "--rm",
      ...(name ? ["--name", name] : []),
      "--network",
      "none",
      "-e",
      "RESTIC_REPOSITORY",
      "-e",
      "RESTIC_PASSWORD",
      "-e",
      "RESTIC_PACK_SIZE",
      "-e",
      "RESTIC_CACHE_DIR=/cache",
      "-v",
      `${this.socket}:/run/kitshn/proxy.sock`,
      "-v",
      `${this.cache}:/cache`,
      ...paths.flatMap((path) => ["-v", `${mountOf(path)}:/data/${path.name}${writable ? "" : ":ro"}`]),
      RESTIC_IMAGE,
      ...command,
    ];
  }

  call(what: string, command: readonly string[], paths: readonly BackupPath[] = [], writable = false) {
    return must(this.runner, what, this.argv(paths, writable, null, command), { env: this.env });
  }

  probe(command: readonly string[]) {
    return this.runner.run(this.argv([], false, null, command), { env: this.env });
  }

  async backup(paths: readonly BackupPath[], tags: readonly string[], name: string | null = null) {
    const stdout = await must(
      this.runner,
      "restic backup",
      this.argv(paths, false, name, [
        "backup",
        "--json",
        "--host",
        this.host,
        ...tags.flatMap((tag) => ["--tag", tag]),
        ...[RESTORING, BEFORE, MOVED_IN].flatMap((folder) => ["--exclude", `/data/*/${folder}`]),
        "/data",
      ]),
      { env: this.env },
    );
    return backupSummary(stdout);
  }
}

async function openRepository(env: BackupEnv, cardId: string, password: string, proxy: Proxy) {
  const cache = join(env.data, "cache", "restic", shortName(cardId));
  mkdirSync(cache, { recursive: true });
  const restic = new Restic(
    env.runner,
    { RESTIC_REPOSITORY: proxy.repository, RESTIC_PASSWORD: password, RESTIC_PACK_SIZE: String(PACK_MIB) },
    proxy.socket,
    cache,
    `kitshn-${cardId}`,
  );
  const opened = await restic.probe(["cat", "config"]);
  if (opened.code === NO_REPOSITORY) await restic.call("restic init", ["init"]);
  else if (opened.code !== 0)
    throw new Error(`restic cannot open the repository: ${opened.stderr.trim().slice(-1000)}`);
  return restic;
}

/** K-1816: resumes each workload whose backup stopped while it was quiesced. A failed resume keeps its marker. */
export async function resumeQuiesced(env: BackupEnv, log: (text: string) => void) {
  const markers = markersIn(env.data, "quiesced", QuiesceMarker, says(env.data, "quiesced", log));
  for (const { file, marker } of markers) {
    const ran = await env.runner.run(marker.resume);
    log(
      `resume of ${marker.cardId} after a stop in the middle of a backup: ${ran.code === 0 ? "done" : ran.stderr.trim()}`,
    );
    if (ran.code === 0) rmSync(file, { force: true });
  }
}

/** One backup run of a hook, without the retention. */
async function backupRun(
  env: BackupEnv,
  restic: Restic,
  cardId: string,
  runId: string,
  hook: BackupHook,
  tags: readonly string[],
  limitMs: number,
): Promise<Omit<BackupReport, "kept">> {
  const paths = hook.paths.map((path) => path.name);
  if (hook.dump) {
    await must(env.runner, "the dump command", hook.dump);
    const pass = await restic.backup(hook.paths, [`run-${runId}`, ...tags]);
    return {
      snapshotId: pass.snapshot,
      sizeBytes: pass.bytes,
      addedBytes: pass.added,
      mode: "dump",
      pauseMs: 0,
      paths,
    };
  }
  if (!hook.quiesce || !hook.resume) {
    const pass = await restic.backup(hook.paths, [`run-${runId}`, ...tags]);
    return {
      snapshotId: pass.snapshot,
      sizeBytes: pass.bytes,
      addedBytes: pass.added,
      mode: "live",
      pauseMs: 0,
      paths,
    };
  }
  const resume = hook.resume;
  const live = await restic.backup(hook.paths, [`live-${runId}`]);
  const marker = join(quiescedFolder(env.data), markerName(cardId));
  const container = `kitshn-backup-${shortName(runId)}`;
  const now = env.now ?? Date.now;
  let limit: ReturnType<typeof setTimeout> | null = null;
  let quiescedAt = 0;
  let quiet: Awaited<ReturnType<Restic["backup"]>>;
  try {
    mkdirSync(quiescedFolder(env.data), { recursive: true });
    writeJsonFile(marker, { cardId, resume });
    quiescedAt = now();
    await must(env.runner, "the quiesce command", hook.quiesce);
    limit = setTimeout(() => void env.runner.run(["docker", "kill", container]), limitMs);
    quiet = await restic.backup(hook.paths, [`run-${runId}`, ...tags], container);
  } catch (error) {
    throw new Error(
      `the quiesce or the quiesced pass failed, or ran longer than ${Math.round(limitMs / 1000)} s, so the workload runs on without it: ${errorText(error)}`,
    );
  } finally {
    if (limit) clearTimeout(limit);
    try {
      await must(env.runner, "the resume command (the next daemon start tries again)", resume);
      rmSync(marker, { force: true });
    } finally {
      await restic.call("restic forget of the live pass", ["forget", live.snapshot]);
    }
  }
  return {
    snapshotId: quiet.snapshot,
    sizeBytes: quiet.bytes,
    addedBytes: live.added + quiet.added,
    mode: "two-pass",
    pauseMs: now() - quiescedAt,
    paths,
  };
}

/** K-1817, K-1820: the retention; a run from before a restore stays 7 days from its own time. */
async function forget(restic: Restic, prune: boolean, now: number) {
  await restic.call("restic forget", [
    "forget",
    "--group-by",
    "host",
    ...BACKUP_POLICY,
    "--keep-tag",
    BEFORE_TAG,
  ]);
  const old = oldWaysBack(
    await restic.call("restic snapshots", ["snapshots", "--json", "--tag", BEFORE_TAG]),
    now,
  );
  if (old.length > 0) await restic.call("restic forget of old ways back", ["forget", ...old]);
  if (prune) await restic.call("restic prune", ["prune"]);
  return keptRuns(await restic.call("restic snapshots", ["snapshots", "--json"]));
}

/** K-1818: backups wait while the bucket holds 8 GB or more of the 10 GB free plan, without the files of visitors. */
export function bucketProblem(bucketBytes: number): string | null {
  return bucketBytes >= BACKUP_LIMIT_BYTES
    ? `Without the uploads of visitors, R2 holds ${storageText(bucketBytes)}, and backups wait at ${storageText(BACKUP_LIMIT_BYTES)} (K-1818). Free space, then run the backup again.`
    : null;
}

/** Runs `use` with an open repository and its proxy, and always stops the proxy. */
async function withRepository<T>(
  env: BackupEnv,
  cardId: string,
  runId: string,
  password: string,
  use: (restic: Restic) => Promise<T>,
): Promise<T> {
  const folder = jobFolder(env.data, runId);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const proxy = env.proxy(cardId, folder);
  try {
    return await use(await openRepository(env, cardId, password, proxy));
  } finally {
    proxy.stop();
    rmSync(folder, { recursive: true, force: true });
  }
}

/** K-1816, K-1817: one backup run of a card. Throws with the reason when it fails. */
export async function backup(env: BackupEnv, job: BackupJob, hook: BackupHook): Promise<BackupReport> {
  checkHook(hook);
  const full = bucketProblem(job.bucketBytes);
  if (full) throw new Error(full);
  return withRepository(env, job.cardId, job.runId, job.password, async (restic) => {
    const report = await backupRun(
      env,
      restic,
      job.cardId,
      job.runId,
      hook,
      [],
      job.limitMs ?? QUIESCE_LIMIT_MS,
    );
    const kept = await forget(restic, job.prune, (env.now ?? Date.now)());
    return { ...report, kept };
  });
}

/** Runs a shell script of the helper image in one path, with the path at `/s`. */
export const inPath = (runner: Runner, what: string, path: BackupPath, script: string) =>
  must(runner, `${what} in ${path.name}`, [
    "docker",
    "run",
    "--rm",
    "--network",
    "none",
    "-v",
    `${mountOf(path)}:/s`,
    HELPER_IMAGE,
    "sh",
    "-c",
    script,
  ]);

/** Every entry of a folder, also hidden ones, as busybox `sh` globs. */
const ENTRIES = (folder: string) => `${folder}/* ${folder}/.[!.]* ${folder}/..?*`;

/**
 * K-1820: the swap. The files of now move to `.kitshn-before`; each restored entry that moves in is written to
 * `.kitshn-moved-in` first, so the way back removes only those. `set -e` stops at the first failed move.
 */
export const SWAP = `set -e
cd /s
mkdir ${BEFORE}
for f in ${ENTRIES(".")}; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  case "$f" in ./${BEFORE}|./${RESTORING}|./${MOVED_IN}) continue ;; esac
  mv -- "$f" ${BEFORE}/
done
: > ${MOVED_IN}
for f in ${ENTRIES(RESTORING)}; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  printf '%s\\n' "\${f#${RESTORING}/}" >> ${MOVED_IN}
  mv -- "$f" ./
done
rmdir ${RESTORING}`;

/** K-1820: the way back after a failed swap: only the entries that moved in go, and the files of now come back. */
export const UNSWAP = `set -e
cd /s
[ -d ${BEFORE} ] || exit 0
if [ -f ${MOVED_IN} ]; then
  while IFS= read -r f; do rm -rf -- "./$f"; done < ${MOVED_IN}
  rm ${MOVED_IN}
fi
for f in ${ENTRIES(BEFORE)}; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  mv -- "$f" ./
done
rmdir ${BEFORE}`;

const CLEAN_RESTORE = `rm -rf /s/${RESTORING}`;
const CLEAN_BEFORE = `rm -rf /s/${BEFORE} /s/${MOVED_IN}`;

type RestorePhase = RestoreMarker["phase"];

function markRestore(data: string, marker: RestoreMarker) {
  mkdirSync(restoringFolder(data), { recursive: true });
  writeJsonFile(join(restoringFolder(data), markerName(marker.cardId)), marker);
}
const unmarkRestore = (data: string, cardId: string) =>
  rmSync(join(restoringFolder(data), markerName(cardId)), { force: true });

/**
 * K-1820: after a stop in the middle of a restore. While writing: the new copies go. While swapping: the workload
 * stops, the files of now come back, and it starts. While cleaning: the old files go.
 */
export async function finishRestores(env: BackupEnv, log: (text: string) => void) {
  const markers = markersIn(env.data, "restoring", RestoreMarker, says(env.data, "restoring", log));
  for (const { file, marker } of markers) {
    try {
      if (marker.phase === "swapping" && marker.stop) await must(env.runner, "the stop command", marker.stop);
      for (const path of marker.paths) {
        if (marker.phase === "swapping") await inPath(env.runner, "way back", path, UNSWAP);
        await inPath(
          env.runner,
          "clean-up",
          path,
          marker.phase === "cleaning" ? CLEAN_BEFORE : CLEAN_RESTORE,
        );
      }
      if (marker.phase === "swapping" && marker.start)
        await must(env.runner, "the start command", marker.start);
      rmSync(file, { force: true });
      log(`finished the restore of ${marker.cardId} that stopped while ${marker.phase}`);
    } catch (error) {
      log(
        `the restore of ${marker.cardId} that stopped while ${marker.phase} needs a hand: ${errorText(error)}`,
      );
    }
  }
}

/**
 * K-1820: checks every path before the workload stops, backs up the state of now as `before-restore`, writes the run
 * into `.kitshn-restore` of each path while the workload runs, and swaps only when every write worked. The point of
 * no return is a swap whose workload started: after it, a failed clean-up is only a note for the next daemon start.
 */
export async function restore(env: BackupEnv, job: RestoreJob, hook: BackupHook): Promise<RestoreOutcome> {
  checkHook(hook);
  const missing = job.paths.filter((name) => !hook.paths.some((path) => path.name === name));
  if (missing.length > 0)
    return {
      ok: false,
      output: `The card has no path ${missing.join(", ")} now, so kitshn changed nothing.`,
    };
  const used = hook.paths.filter((path) => job.paths.includes(path.name));
  const marker = (phase: RestorePhase): RestoreMarker => ({
    cardId: job.cardId,
    phase,
    paths: used,
    stop: hook.stop ?? null,
    start: hook.start ?? null,
  });
  const { runner } = env;
  let report: BackupReport | undefined;
  return withRepository(env, job.cardId, job.beforeRunId, job.password, async (restic) => {
    let stopped = false;
    const swapped: BackupPath[] = [];
    try {
      const [snapshot] = JSON.parse(
        await restic.call("restic snapshots", ["snapshots", "--json", "--tag", `run-${job.runId}`]),
      ) as Array<{ id: string }>;
      if (!snapshot) throw new Error(`The backup run ${job.runId} has no snapshot in the repository.`);
      report = {
        ...(await backupRun(
          env,
          restic,
          job.cardId,
          job.beforeRunId,
          hook,
          [BEFORE_TAG],
          job.limitMs ?? QUIESCE_LIMIT_MS,
        )),
        kept: [],
      };
      markRestore(env.data, marker("writing"));
      for (const path of used) {
        await inPath(runner, "clean-up", path, `${CLEAN_RESTORE} && ${CLEAN_BEFORE}`);
        await restic.call(
          `restic restore of ${path.name}`,
          ["restore", `${snapshot.id}:/data/${path.name}`, "--target", `/data/${path.name}/${RESTORING}`],
          [path],
          true,
        );
      }
      markRestore(env.data, marker("swapping"));
      if (hook.stop) await must(runner, "the stop command", hook.stop);
      stopped = true;
      for (const path of used) {
        swapped.push(path);
        await inPath(runner, "swap", path, SWAP);
      }
      if (hook.start) await must(runner, "the start command", hook.start);
    } catch (error) {
      const notes = [`The restore failed, and the data of before stays: ${errorText(error)}`];
      const note = (step: Promise<unknown>) => step.catch((failed: unknown) => notes.push(errorText(failed)));
      // A start that failed half-way leaves some services running; they stop before the files of now come back.
      if (stopped && hook.stop) await note(must(runner, "the stop command", hook.stop));
      for (const path of swapped) await note(inPath(runner, "way back", path, UNSWAP));
      for (const path of used) await note(inPath(runner, "clean-up", path, CLEAN_RESTORE));
      if (stopped && hook.start) await note(must(runner, "the start command", hook.start));
      if (notes.length === 1) unmarkRestore(env.data, job.cardId);
      return { ok: false, output: notes.join("\n"), ...(report ? { backup: report } : {}) };
    }
    markRestore(env.data, marker("cleaning"));
    const left: string[] = [];
    for (const path of used)
      await inPath(runner, "clean-up", path, CLEAN_BEFORE).catch((failed: unknown) =>
        left.push(errorText(failed)),
      );
    if (left.length === 0) unmarkRestore(env.data, job.cardId);
    return {
      ok: true,
      output: [
        `restored ${job.cardId} to ${job.runId}; the state from before is ${job.beforeRunId}`,
        ...left.map((note) => `clean-up left for the next daemon start: ${note}`),
      ].join("\n"),
      backup: report,
    };
  });
}

/**
 * K-1813: a proxy on a Unix socket that adds the machine's Access headers. It lives as long as one job and answers
 * only below a random secret path, so nothing else on the machine can use it. Packs are at most 32 MiB, so the proxy
 * buffers each body: the Worker needs a Content-Length to stream a pack to R2, and restic refuses a read without one.
 */
export function startProxy(machine: MachineToken, repository: string, folder: string): Proxy {
  const socket = join(folder, "proxy.sock");
  // K-607: `sun_path` holds 104 bytes on macOS and 108 on Linux, with the closing NUL.
  const limit = process.platform === "darwin" ? 103 : 107;
  if (Buffer.byteLength(socket) > limit)
    throw new Error(
      `the socket path ${socket} is longer than ${limit} bytes; use a shorter data folder (K-607)`,
    );
  rmSync(socket, { force: true });
  const secret = crypto.randomUUID();
  const base = new URL(`/connect/backups/${encodeURIComponent(repository)}`, machine.server);
  const server = Bun.serve({
    unix: socket,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(`/${secret}/`)) return new Response("Wrong path.", { status: 403 });
      // The local socket goes idle while a whole pack crosses the network. Allow Bun's longest finite wait.
      server.timeout(request, 255);
      const headers = new Headers({
        "CF-Access-Client-Id": machine.clientId,
        "CF-Access-Client-Secret": machine.clientSecret,
        // A range and its length refer to the stored bytes.
        "accept-encoding": "identity",
      });
      for (const name of ["content-type", "range", "accept"]) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      const answer = await fetch(`${base.href}${url.pathname.slice(secret.length + 1)}${url.search}`, {
        method: request.method,
        headers,
        body: request.method === "POST" ? await request.arrayBuffer() : null,
        redirect: "manual",
      });
      if (request.method === "HEAD") return answer;
      // Bun can decode a compressed reply even when we requested identity. Restic needs the buffered length.
      const out = new Headers(answer.headers);
      out.delete("content-length");
      out.delete("content-encoding");
      return new Response(await answer.arrayBuffer(), { status: answer.status, headers: out });
    },
  });
  return {
    socket,
    repository: `rest:http+unix:///run/kitshn/proxy.sock:/${secret}/`,
    stop: () => {
      void server.stop(true);
      rmSync(socket, { force: true });
    },
  };
}
