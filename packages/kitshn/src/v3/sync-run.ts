// `kitshn run <machine> --sync -- <command...>`: one-shot remote compute on a copy of a local folder. It sends the
// folder as a tar stream into a new scratch folder on the machine, runs the command there with its output streamed
// back, copies each `--out` path back into the folder, and always deletes the scratch folder. Each step is one
// `exec.run` under the one rule.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { errorText, fail } from "../cli-error.ts";
import { EXIT, callData, isRecord, nameWithId, usage } from "./common.ts";
import { writeTo } from "./process-io.ts";
import {
  exitCodeOf,
  exitOf,
  grantOf,
  machineOf,
  openSession,
  runArgv,
  runJobSession,
  sessionRoute,
  stderrOf,
  type Place,
  type Remote,
  type RunFlags,
} from "./remote.ts";
import { pumpJob, sessionKey, type SessionRoute } from "./session.ts";

export interface SyncFlags {
  /** The local folder to send, and where `--out` paths land. */
  readonly dir: string;
  /** Paths below the scratch folder to copy back, each relative. */
  readonly out: readonly string[];
}

/** Folders that a sync outside a git repo never sends. */
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([".git", "node_modules"]);
/** The exit code of a step of kitshn itself on the machine, as ssh exits on its own failure. */
const SETUP_FAILED = EXIT.remote;

/** The per-user base folder for a deterministic `--out` sync id `$1`. */
const SCRATCH_BASE = '"${TMPDIR:-/tmp}/kitshn-sync-$(id -u)"';

/**
 * Single-call sync when `--out` is empty: creates a fresh private scratch folder with `mktemp -d`, removes it on any
 * exit/signal via `trap`, unpacks stdin, and runs the command. Deterministic argv (no random UUID) so "Approve once"
 * succeeds on retry and cleanup runs on the machine even if the CLI drops.
 */
export const UNPACK_AND_RUN_CLEAN = `c=$1; shift
d=$(mktemp -d "\${TMPDIR:-/tmp}/kitshn-sync-XXXXXX") || exit ${SETUP_FAILED}
trap 'rm -rf -- "$d"' EXIT INT TERM HUP
tar -xf - -C "$d" || { echo "kitshn: could not unpack the files into $d." >&2; exit ${SETUP_FAILED}; }
cd -- "$d/$c" || exit ${SETUP_FAILED}
"$@"`;

/**
 * Makes a user-owned scratch folder for `--out`, unpacks stdin into it and runs the command in `$2`.
 * Uses `umask 077` in a subshell instead of `mkdir -m 700` because Git for Windows (MSYS2 `noacl`) fails `mkdir -m`
 * with `Permission denied`, while POSIX systems create both directories (and any missing intermediate directory) mode
 * `0700` without changing the child's umask. A tolerant `chmod 700` after each creation also restores `0700` under a
 * Linux default ACL (which bypasses `umask`) without failing on MSYS2 `noacl`.
 */
export const UNPACK_AND_RUN = `base=${SCRATCH_BASE}
(umask 077 && mkdir -p -- "$base") && [ -O "$base" ] && [ ! -L "$base" ] || exit ${SETUP_FAILED}
chmod 700 -- "$base" 2>/dev/null || :
d="$base/$1"; c=$2; shift 2
rm -rf -- "$d" && (umask 077 && mkdir -- "$d") || exit ${SETUP_FAILED}
chmod 700 -- "$d" 2>/dev/null || :
tar -xf - -C "$d" || { echo "kitshn: could not unpack the files into $d." >&2; exit ${SETUP_FAILED}; }
cd -- "$d/$c" || exit ${SETUP_FAILED}
exec "$@"`;

/** Writes the paths after `$1` that exist as a tar stream on stdout and removes the scratch folder on exit. */
export const PACK_OUT = `base=${SCRATCH_BASE}; d="$base/$1"
trap 'rm -rf -- "$d"; rmdir -- "$base" 2>/dev/null || true' EXIT
cd -- "$d" || exit ${SETUP_FAILED}
shift; n=$#
for p do
  if [ -e "$p" ] || [ -h "$p" ]; then set -- "$@" "./$p"; else echo "kitshn: --out $p does not exist after the command." >&2; fi
done
shift "$n"
if [ $# -eq 0 ]; then tar -cf - -T /dev/null; else tar -cf - -- "$@"; fi`;

export const REMOVE_SCRATCH = `base=${SCRATCH_BASE}; rm -rf -- "$base/$1"; rmdir -- "$base" 2>/dev/null || true`;

const shell = (script: string, ...args: readonly string[]) => ["sh", "-c", script, "kitshn-sync", ...args];

/** `path` as relative POSIX segments that stay inside their folder, or a usage error that names `flag`. */
export function insidePath(path: string, flag: string): string {
  const slashed = path.replaceAll("\\", "/");
  const drive = slashed.length >= 2 && slashed[1] === ":";
  if (slashed.startsWith("/") || drive)
    return usage(`${flag} takes a path relative to the synced folder, not ${path}.`);
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) return usage(`${flag} cannot leave the synced folder: ${path}.`);
  if (parts.length === 0)
    return usage(`${flag} names a file or folder inside the synced folder, not ${path}.`);
  return parts.join("/");
}

const isInside = (root: string, path: string) => path === root || path.startsWith(root + sep);

/** Every file below `dir` with no `.git` or `node_modules` folder on its path, symlinks included, as POSIX paths. */
function walk(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : walk(dir, rel);
    return [rel];
  });
}

/** The paths that git shows in `dir` (tracked and untracked, without the ignored ones), or null outside a repo. */
function gitFiles(dir: string, warn: (line: string) => void): string[] | null {
  try {
    const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1024 * 1024 * 1024,
    });
    return listed.split("\0").filter((path) => path !== "");
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null; stderr?: string | Buffer };
    const stderr = typeof err.stderr === "string" ? err.stderr : (err.stderr?.toString("utf8") ?? "");
    if (
      err.code === "ENOENT" ||
      (err.status === 128 && stderr.toLowerCase().includes("not a git repository"))
    )
      return null;
    warn(
      `kitshn: git ls-files failed (${stderr.trim() || errorText(error)}); falling back to scanning ${dir} without .gitignore.`,
    );
    return null;
  }
}

/**
 * The files of `dir` that a sync sends: the files that git shows inside a repo, else every file but `.git` and
 * `node_modules`. It skips a tracked file that is gone, a folder (a submodule), and a symlink that leaves `dir`.
 */
export function syncFiles(dir: string, warn: (line: string) => void): string[] {
  const root = realpathSync(dir);
  const candidates = gitFiles(dir, warn) ?? walk(dir);
  return candidates.filter((rel) => {
    if (rel.split("/").includes(".git")) return false;
    const full = join(dir, rel);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      // A tracked file that the working tree deleted.
      return false;
    }
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(full);
      } catch {
        warn(`kitshn: skips ${rel}: its symlink points to nothing.`);
        return false;
      }
      if (isInside(root, target)) return true;
      warn(`kitshn: skips ${rel}: its symlink points outside ${dir}.`);
      return false;
    }
    if (stat.isFile()) return true;
    if (stat.isDirectory())
      warn(`kitshn: skips ${rel}: a folder that git does not list file by file (a submodule?).`);
    return false;
  });
}

/** A local tar that writes `files` of `dir` as a stream, with no macOS metadata. */
function packLocal(dir: string, files: readonly string[]) {
  const tar = spawn("tar", ["-cf", "-", "--no-xattrs", "--no-recursion", "-C", dir, "--null", "-T", "-"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  tar.stdin!.on("error", () => {});
  tar.stdin!.end(files.map((file) => `./${file}\0`).join(""));
  return tar;
}

/** So long after the end of the command the local `tar` may still take for its own. */
const TAR_END_MS = 5000;
/** Two blocks of zeros end an archive. A `tar` that unpacks one without them says nothing. */
const END_MARKER_BYTES = 1024;

/**
 * The output of the local `tar`. The machine can be done before the padding at the end arrived. Then the rest is read and
 * dropped, because `tar` would fail at a broken pipe or wait at a full one, and its exit code would say nothing.
 * `sent.zeros` counts the zero bytes at the end of what went out, up to the end marker of an archive.
 */
async function* wholeOutput(output: Readable, sent: { zeros: number }): AsyncGenerator<Uint8Array, void> {
  try {
    for await (const bytes of output.iterator({
      destroyOnReturn: false,
    }) as AsyncIterableIterator<Uint8Array>) {
      const tail = bytes.subarray(-END_MARKER_BYTES);
      const zeros = tail.length - 1 - tail.findLastIndex((byte) => byte !== 0);
      sent.zeros = Math.min(zeros === bytes.length ? sent.zeros + zeros : zeros, END_MARKER_BYTES);
      yield bytes;
    }
  } finally {
    output.resume();
  }
}

/** The deepest folder of `path` that exists, resolved; it must stay inside `root`. */
function checkParent(root: string, path: string, rel: string) {
  let existing = dirname(path);
  while (!existsSync(existing)) existing = dirname(existing);
  if (!isInside(root, realpathSync(existing)))
    return fail(`--out ${rel}: ${existing} leaves the synced folder through a symlink.`);
  mkdirSync(dirname(path), { recursive: true });
}

/** Copies the unpacked entry `from` to `to` below `root`: a symlink that leaves `root` stays behind. */
function place(root: string, from: string, to: string, rel: string, warn: (line: string) => void) {
  checkParent(root, to, rel);
  const stat = lstatSync(from);
  const existing = existsSync(to) || isLink(to) ? lstatSync(to) : null;
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(from);
    if (!isInside(root, resolve(dirname(to), target))) {
      warn(`kitshn: does not copy back ${rel}: its symlink points outside the synced folder.`);
      return;
    }
    if (existing !== null) rmSync(to, { recursive: true });
    symlinkSync(target, to);
    return;
  }
  if (stat.isDirectory()) {
    // A symlink or a file in the place of a folder goes, so nothing writes through it.
    if (existing !== null && !existing.isDirectory()) unlinkSync(to);
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from))
      place(root, join(from, name), join(to, name), `${rel}/${name}`, warn);
    return;
  }
  if (existing?.isDirectory()) return fail(`--out ${rel}: ${to} is a folder here and a file on the machine.`);
  if (existing !== null) unlinkSync(to);
  copyFileSync(from, to);
  chmodSync(to, stat.mode & 0o777);
}

const isLink = (path: string) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Copies the `out` paths of the scratch folder into `dir`. They unpack into a new local folder first, so no symlink of
 * the stream or of `dir` makes a write land outside `dir`. Answers 0, or the code of the step that failed.
 */
async function copyBack(
  remote: Remote,
  cardId: string,
  route: SessionRoute,
  id: string,
  out: readonly string[],
  dir: string,
  stopped: () => boolean,
  onSession: (close: (() => void) | null) => void,
): Promise<number> {
  const { client, io } = remote;
  const staging = mkdtempSync(join(tmpdir(), "kitshn-sync-"));
  try {
    const key = await sessionKey();
    const data = await callData(client, "exec.run", {
      cardId,
      argv: shell(PACK_OUT, id, ...out),
      stdin: false,
      key: key.thumbprint,
    });
    const session = await openSession(remote, grantOf("exec.run", data), key, route);
    onSession(() => session.close());
    if (stopped()) session.close();
    const tar = spawn("tar", ["-xf", "-", "-C", staging], { stdio: ["pipe", "ignore", "inherit"] });
    const unpacked = exitOf(tar, "kitshn run --sync --out needs tar on this machine.");
    const write = writeTo(tar.stdin!);
    let exit;
    try {
      exit = await pumpJob(session, { stdout: write, stderr: stderrOf(io), stdin: null });
    } finally {
      onSession(null);
      tar.stdin!.end();
    }
    const unpackCode = await unpacked;
    if (exit.error !== undefined) {
      io.err(`kitshn: the machine could not pack --out: ${exit.error}`);
      return EXIT.remote;
    }
    const packCode = exitCodeOf(exit);
    if (packCode !== 0) {
      io.err(`kitshn: the machine could not pack --out (exit ${packCode}).`);
      return packCode;
    }
    if (unpackCode !== 0) {
      io.err(`kitshn: could not unpack --out here (tar exit ${unpackCode}).`);
      return unpackCode;
    }
    const root = realpathSync(dir);
    for (const rel of out) {
      const from = join(staging, rel);
      if (existsSync(from) || isLink(from)) place(root, from, join(root, rel), rel, io.err);
    }
    return EXIT.ok;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Deletes the scratch folder; a failure prints the command that deletes it by hand. */
async function removeScratch(remote: Remote, target: string, machine: Place, id: string) {
  const { placeId: cardId, name } = machine;
  const manual = `kitshn run ${target} -- ${shell(REMOVE_SCRATCH, id)
    .map((word) => `'${word.replaceAll("'", "'\\''")}'`)
    .join(" ")}`;
  try {
    const data = await callData(remote.client, "exec.run", {
      cardId,
      argv: shell(REMOVE_SCRATCH, id),
      wait: true,
    });
    if (isRecord(data) && data["kind"] === "done" && data["exitCode"] === 0) return;
    remote.io.err(
      `kitshn: could not delete the scratch folder on ${nameWithId(name, cardId)}. Delete it with: ${manual}`,
    );
  } catch (error) {
    remote.io.err(
      `kitshn: could not delete the scratch folder on ${nameWithId(name, cardId)} (${errorText(error)}). Delete it with: ${manual}`,
    );
  }
}

/**
 * `kitshn run <machine> --sync [--dir <path>] [--out <path>]... [--cwd <subdir>] -- <command...>`. Exits with the code
 * of the command; a failed copy back of a command that exited 0 exits 255. Local signals stay caught until the
 * scratch folder is gone: the first Ctrl-C goes to the command, and a signal skips the copy back.
 */
export async function syncRun(
  remote: Remote,
  target: string,
  argv: readonly string[],
  flags: RunFlags,
  sync: SyncFlags,
): Promise<number> {
  const { client, io } = remote;
  const subdir = flags.cwd === null ? "." : insidePath(flags.cwd, "--cwd");
  const out = sync.out.map((path) => insidePath(path, "--out"));
  if (!existsSync(sync.dir) || !statSync(sync.dir).isDirectory())
    return usage(`--dir ${sync.dir} is no folder.`);
  const files = syncFiles(sync.dir, io.err);
  const root = realpathSync(sync.dir);
  const machine = await machineOf(client, target);
  const cardId = machine.placeId;
  const command = runArgv(machine, argv, flags.sh);
  const route = await sessionRoute(remote);
  // Deterministic per (machine, dir, cwd, out, argv) so an Ask approved "once" matches on retry.
  const id = createHash("sha256")
    .update(JSON.stringify([cardId, root, subdir, out, command]))
    .digest("hex")
    .slice(0, 16);
  const keepScratch = out.length > 0;

  let signalled = false;
  let closeCopy: (() => void) | null = null;
  const opening = new AbortController();
  const stopSignal =
    io.onSignal?.(() => {
      signalled = true;
      opening.abort();
      closeCopy?.();
    }) ?? (() => {});
  let needsCleanup = false;
  try {
    const key = await sessionKey();
    const wrapped = keepScratch
      ? shell(UNPACK_AND_RUN, id, subdir, ...command)
      : shell(UNPACK_AND_RUN_CLEAN, subdir, ...command);
    const data = await callData(client, "exec.run", {
      cardId,
      argv: wrapped,
      ...(Object.keys(flags.env).length === 0 ? {} : { env: flags.env }),
      ...(flags.secrets.length === 0 ? {} : { secrets: flags.secrets }),
      ...(flags.allowKeys.length === 0 ? {} : { allowKeys: flags.allowKeys }),
      ...(flags.notify ? { notify: true } : {}),
      stdin: true,
      key: key.thumbprint,
    });
    needsCleanup = keepScratch;
    if (signalled) return 130;
    const grant = grantOf("exec.run", data);
    const started = Date.now();
    const session = await openSession(remote, grant, key, route, {
      timeoutMs: flags.timeoutMs,
      signal: opening.signal,
    }).catch((error: unknown) => {
      if (signalled) return null;
      throw error;
    });
    if (session === null || signalled) {
      session?.close();
      return 130;
    }
    const waited = Date.now() - started;
    io.err(`kitshn: sending ${files.length} files of ${sync.dir} to ${nameWithId(machine.name, cardId)}.`);
    const tar = packLocal(sync.dir, files);
    const packed = exitOf(tar, "kitshn run --sync needs tar on this machine.");
    packed.catch(() => {});
    let code: number = EXIT.remote;
    const sent = { zeros: 0 };
    /** Whether `tar` still ran when the command ended. Node can hear of its end a moment later. */
    let ran = false;
    try {
      const job = { cardId, jobId: grant.jobId };
      code = await runJobSession(
        io,
        session,
        wholeOutput(tar.stdout!, sent),
        flags.timeoutMs,
        undefined,
        job,
        waited,
      );
      ran = tar.exitCode === null && tar.signalCode === null;
    } finally {
      // After a success the machine has the whole archive, and this tar can still need a moment to end. Then its own
      // exit code counts, because a kill would look like a failure of tar.
      if (code !== 0 && tar.exitCode === null) tar.kill();
    }
    let late: ReturnType<typeof setTimeout> | undefined;
    const stopLate = new Promise<number>((resolve) => {
      late = setTimeout(() => {
        tar.kill();
        tar.stdout!.destroy();
        // The machine unpacked what it got. Without the end marker, that can be a part.
        resolve(sent.zeros === END_MARKER_BYTES ? 0 : EXIT.remote);
      }, TAR_END_MS);
    });
    const packCode = await Promise.race([packed, stopLate]).finally(() => clearTimeout(late));
    // The machine may have run the command on a part of the files, unless it got the whole archive before the signal.
    // Ctrl-C reaches this tar too, and then the answer of the command counts.
    const whole = tar.signalCode !== null && ran && sent.zeros === END_MARKER_BYTES;
    if (packCode !== 0 && code === 0 && !whole && !signalled) {
      io.err(`kitshn: the local tar failed (exit ${packCode}).`);
      code = EXIT.remote;
    }
    if (!keepScratch) return code;
    if (signalled) {
      io.err("kitshn: stopped, so --out is not copied back.");
      return code;
    }
    let copied: number;
    try {
      copied = await copyBack(
        remote,
        cardId,
        route,
        id,
        out,
        sync.dir,
        () => signalled,
        (close) => (closeCopy = close),
      );
      // PACK_OUT removes the scratch folder via its EXIT trap once it starts.
      needsCleanup = false;
    } catch (error) {
      if (!signalled) throw error;
      io.err("kitshn: stopped while copying --out back.");
      return code;
    }
    return code === 0 && copied !== 0 ? EXIT.remote : code;
  } finally {
    if (needsCleanup) await removeScratch(remote, target, machine, id);
    stopSignal();
  }
}
