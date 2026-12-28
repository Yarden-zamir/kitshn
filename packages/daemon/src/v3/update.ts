// The self-update of daemon v3: the `update` job (K-612, K-617) and the watch of a new daemon (K-629). The swap, the
// marker and the start gate are the ones of kitshn 2 (`../update.ts`), so a v2 daemon that installs v3 at the cutover
// and a v3 daemon that installs the next release keep the same way back.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { rest } from "../kept.ts";
import { restartSoon } from "../restart.ts";
import { type Platform, expectedHash, releaseAsset, releaseFiles } from "../service.ts";
import {
  type InstallFiles,
  UPDATE_STABLE_MS,
  type UpdateMarker,
  dropStep,
  installUpdate,
  markerPath,
  nextBinaryName,
  readMarker,
  restorePrevious,
  runStep,
  writeMarker,
} from "../update.ts";
import { join } from "node:path";
import { type Connection, JobHub, type JobOutcome, type JobRunner, type recoveryFiles } from "./connect.ts";
import type { SessionServer } from "./sessions.ts";
import type { JobCommand, UpdateCommand, WaitingUpdate } from "./protocol.ts";
import { writeJsonFile } from "./job-shim.ts";
import { readJson } from "./plugins/common.ts";
import { isRelease } from "./protocol.ts";
import { errorText } from "./run.ts";

/** An update waits this long for a moment without a long request. */
const REST_MS = 60_000;

type Download =
  | { readonly ok: true; readonly files: ReadonlyArray<Uint8Array> }
  | { readonly ok: false; readonly reason: string };

/** The outside world of the `update` job, so a test runs it with no network and no real binary. */
export interface UpdateIo {
  /** K-617: the files of `edge-<version>`, in the order of `names`. */
  readonly download: (version: string, names: ReadonlyArray<string>) => Promise<Download>;
  /** Writes the new binary as an executable file, in place of a leftover one. */
  readonly writeBinary: (path: string, bytes: Uint8Array) => void;
  readonly files: InstallFiles;
  /** Waits for a moment without a long request, for a while. */
  readonly rest?: () => Promise<void>;
  /** K-601: exits soon, so the service manager starts the new binary. */
  readonly restart: () => void;
  readonly log: (text: string) => void;
}

export interface UpdateTarget {
  /** The running binary. */
  readonly binary: string;
  /** The release of the running binary, or `dev` from source. */
  readonly version: string;
  readonly os: Platform;
  readonly arch: string;
}

export interface UpdateSessions extends Pick<SessionServer, "reserveUpdate" | "releaseUpdate"> {
  /** The way back is on disk. From here on a restart reads that, and no longer the waiting update. */
  readonly installed: () => void;
}

function waiting(version: string, count: number) {
  return `Update to edge-${version} waiting for ${count} active Session(s) to finish. Will retry when idle.`;
}

interface Attempt {
  readonly id: number;
  readonly version: string;
  readonly command: UpdateCommand;
  readonly stop: AbortController;
  /**
   * When the wait began. A newer release does not start it again, else a terminal that is open for days would always
   * look like a short wait.
   */
  readonly since: number;
  /** Something opened during the download, so the update waits again. */
  opened: boolean;
}

// The Worker guards one attempt per release. Keep the newest request outside the serial backup/restore
// queue while waiting, then let JobHub persist and replay any failure under the original attempt id.
export class UpdateHub extends JobHub {
  readonly #file: string;
  #receipt: number | undefined;
  #waiting: Attempt | undefined;
  /** The last connection that heard which update this machine has. */
  #told: Connection | undefined;

  /** `confirmed`: resolves once the last update of this daemon counts, so the next one does not replace its way back. */
  constructor(
    files: ReturnType<typeof recoveryFiles>,
    private readonly report: (line: string) => void,
    private readonly sessions: SessionServer,
    private readonly confirmed: Promise<void> = Promise.resolve(),
  ) {
    super(files, report);
    this.#file = join(files.folder, "waiting-update.json");
    // Never install a stale release on restart. The Worker can reissue the current one after the failure.
    let saved;
    try {
      saved = readJson<{ id: number; version: string } | null>(this.#file, null);
    } catch {
      this.report("Cannot read the waiting update receipt. No update was resumed.");
      return;
    }
    if (
      saved &&
      Number.isSafeInteger(saved.id) &&
      typeof saved.version === "string" &&
      isRelease(saved.version)
    ) {
      this.#receipt = saved.id;
      this.#fail(saved.id, saved.version, "The daemon restarted while waiting for Sessions.");
    }
  }

  /** What `session-health` says of the update, or null when none waits. */
  waits(now = Date.now()): WaitingUpdate | null {
    if (!this.#waiting) return null;
    return { waitedMs: Math.max(0, now - this.#waiting.since), ...this.sessions.open() };
  }

  /**
   * Tells kitshn that this machine has the update. A new connection says it before its `status`, so kitshn does not send
   * the update again when the last connection lost the message.
   */
  #receive() {
    if (!this.#waiting) return;
    const { id, version } = this.#waiting;
    this.tell({ type: "jobProgress", id, chunk: "", updateVersion: version });
  }

  override attach(connection: Connection) {
    super.attach(connection);
    // A connection attaches again each time that it repeats its reports.
    if (this.#told === connection) return;
    this.#told = connection;
    this.#receive();
  }

  /** Capture the exact attempt starting now. A newer release can supersede a download, but
   * once the marker can be written the rollback watch owns recovery, even after a crash. */
  admission(): UpdateSessions {
    const attempt = this.#waiting;
    const sessions = this.sessions;
    if (!attempt) throw new Error("No pending update.");
    return {
      reserveUpdate: () => {
        if (attempt.stop.signal.aborted) return false;
        if (sessions.reserveUpdate()) return true;
        attempt.opened = sessions.size > 0;
        return false;
      },
      releaseUpdate: () => sessions.releaseUpdate(),
      installed: () => this.#forget(),
    };
  }

  override acknowledge(id: number) {
    super.acknowledge(id);
    if (this.#receipt === id) this.#forget();
  }

  #forget() {
    try {
      rmSync(this.#file, { force: true });
      this.#receipt = undefined;
    } catch {
      this.report("Cannot remove the waiting update receipt.");
    }
  }

  #fail(id: number, version: string, output: string) {
    this.report(output);
    super.enqueue({ run: async () => ({ ok: false, output }) }, id, { kind: "update", version });
  }

  override enqueue(jobs: JobRunner, id: number, command: JobCommand) {
    if (command.kind !== "update") return super.enqueue(jobs, id, command);
    if (this.#waiting?.id === id || this.#receipt === id) return;
    this.#waiting?.stop.abort();
    const { version } = command;
    const since = this.#waiting?.since ?? Date.now();
    const attempt: Attempt = { id, version, command, stop: new AbortController(), since, opened: false };
    this.#waiting = attempt;
    let saved = true;
    try {
      writeJsonFile(this.#file, { id, version });
      this.#receipt = id;
    } catch {
      saved = false;
    }
    this.#receive();
    if (!saved) {
      this.#waiting = undefined;
      return this.#fail(id, version, "Cannot save the pending update.");
    }
    this.#whenIdle(jobs, attempt);
  }

  /**
   * Runs the update once the last one is confirmed and nothing is open. Only a newer release or the end of the daemon
   * stops the wait.
   */
  #whenIdle(jobs: JobRunner, attempt: Attempt) {
    const { id, version, command, stop } = attempt;
    attempt.opened = false;
    if (this.sessions.size) this.report(waiting(version, this.sessions.size));
    void this.confirmed
      .then(() => this.sessions.waitForIdle(stop.signal))
      .then((idle) => {
        if (stop.signal.aborted)
          return this.#fail(id, version, "A newer update superseded the waiting release.");
        if (!idle) {
          this.#waiting = undefined;
          return this.#fail(id, version, "The daemon stopped while waiting for Sessions.");
        }
        super.enqueue(
          {
            run: async (cmd) =>
              stop.signal.aborted ? { ok: false, output: "Update superseded." } : jobs.run(cmd),
          },
          id,
          command,
          () => {
            const again = attempt.opened && !stop.signal.aborted;
            if (again) this.#whenIdle(jobs, attempt);
            else if (this.#waiting === attempt) this.#waiting = undefined;
            return again;
          },
        );
      });
  }
}

/**
 * K-612, K-617, K-629: the `update` job. It downloads the daemon of `edge-<version>`, checks it against the
 * checksum that kitshn sent, swaps it in through `installUpdate` (start check, marker, previous binary kept), and restarts.
 * `pending` says that the last update waits for its confirmation, so its way back stays.
 */
export function selfUpdater(
  io: UpdateIo,
  target: UpdateTarget,
  pending: () => boolean,
): (version: string, sessions?: UpdateSessions, sums?: UpdateCommand["sums"]) => Promise<JobOutcome> {
  const failed = (output: string): JobOutcome => ({ ok: false, output });
  /** True from the start of a download until the restart, so two updates never share the `.new` file. */
  let busy = false;

  let reserved = false;
  async function install(
    version: string,
    sessions?: UpdateSessions,
    sums?: UpdateCommand["sums"],
  ): Promise<JobOutcome> {
    const name = `${releaseAsset(target.os, target.arch)}.gz`;
    const named = sums?.[name];
    if (sums !== undefined && named === undefined)
      return failed(`kitshn names no checksum of ${name} of edge-${version}, so nothing was installed.`);
    // A kitshn from before it sent checksums, as after it went back to its previous version. Then those of the release.
    const download = await io.download(version, named === undefined ? ["SHA256SUMS", name] : [name]);
    if (!download.ok) return failed(download.reason);
    const packed = download.files.at(-1);
    if (packed === undefined || download.files.length !== (named === undefined ? 2 : 1))
      throw new Error("the download answered fewer files than it was asked for.");
    const expected = named ?? expectedHash(new TextDecoder().decode(download.files[0]), name);
    const actual = createHash("sha256").update(packed).digest("hex");
    if (expected !== actual)
      return failed(
        named === undefined
          ? `${name} of edge-${version} does not match its SHA256SUMS.`
          : `${name} of edge-${version} at GitHub is not the file that kitshn names (SHA-256 ${named}), so nothing was installed. This machine goes on with edge-${target.version}. Look who changed that release, then release kitshn again.`,
      );
    // A long answer, such as the one of a language model, gets time to end. New requests still go through.
    await io.rest?.();
    // A Session may have arrived during the download. Do not start the marker clock or touch the
    // executable until admission is closed. `UpdateHub` then waits again, without the disk queue.
    if (sessions) {
      reserved = sessions.reserveUpdate();
      if (!reserved) return failed("The daemon cannot reserve an idle update window.");
    }
    const windows = target.os === "win32";
    const next = nextBinaryName(target.binary, windows);
    io.writeBinary(next, gunzipSync(packed));
    const refused = await installUpdate(io.files, {
      binary: target.binary,
      next,
      windows,
      // Known limit: daemon v3 sends the job result before the restart, and the v3 Worker reads the release from
      // `status`, so the marker names no job. Revisit when the Worker keeps update jobs in its `jobs` table.
      jobId: 0,
      from: target.version,
      to: version,
      now: Date.now(),
      // Known limit: K-636 checks the providers of kitshn 2. The v3 plugins are built in; revisit when external
      // plugins on the plugin socket must come back before an update counts.
      providers: [],
    });
    if (refused !== null) return failed(refused);
    sessions?.installed();
    io.log(`updated ${target.version} to ${version}; restarting`);
    io.restart();
    return {
      ok: true,
      output: `Installed edge-${version}; the daemon restarts. edge-${target.version} comes back if the new daemon does not stay connected to kitshn.`,
    };
  }

  return async (version, sessions, sums) => {
    if (!isRelease(version)) return failed(`kitshn named no valid release (${version}).`);
    // A daemon run from source has the runtime as its binary; replacing that would break the runtime.
    if (target.version === "dev") return failed("This daemon runs from source; update it from the repo.");
    if (version === target.version) return { ok: true, output: `Already at ${version}.` };
    if (busy) return failed("Another update of this daemon runs now.");
    if (pending()) return failed("The last update of this daemon waits for its confirmation.");
    busy = true;
    try {
      const outcome = await install(version, sessions, sums);
      // After a swap the daemon restarts, so it stays busy until it exits.
      if (!outcome.ok) busy = false;
      return outcome;
    } catch (error) {
      busy = false;
      return failed(`The update failed: ${errorText(error)}`);
    } finally {
      if (!busy && reserved) {
        sessions?.releaseUpdate();
        reserved = false;
      }
    }
  };
}

/** The file work of the watch, so a test runs it on a fake folder. */
export interface WatchIo {
  readonly read: () => UpdateMarker | null;
  readonly write: (marker: UpdateMarker) => void;
  readonly remove: () => void;
  /** K-629: puts `marker.previous` back in place of the running binary. */
  readonly restorePrevious: (marker: UpdateMarker) => Promise<void>;
  readonly restart: () => void;
  readonly log: (text: string) => void;
}

/**
 * K-629: the watch of a new daemon after the start gate let it run. Until kitshn accepts a connection, a timer rolls it
 * back at the deadline. After that, the connection must stay up for UPDATE_STABLE_MS before the update counts. A
 * connection that drops sooner counts as a failed start (`dropStep`).
 */
export class UpdateWatch {
  #marker: UpdateMarker | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #confirmed = Promise.withResolvers<void>();
  /** Resolves once no new daemon waits for its confirmation. One that goes back ends before that. */
  readonly confirmed = this.#confirmed.promise;

  constructor(
    private readonly io: WatchIo,
    private readonly version: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** True while a new daemon waits for its confirmation. */
  get pending() {
    return this.#marker !== null;
  }

  start() {
    const marker = this.io.read();
    const step = runStep(marker, this.version);
    if (step.kind === "none" || marker === null) return this.#confirmed.resolve();
    if (step.kind === "report") {
      // Known limit: the v3 Worker takes no late job result, so the reason goes to the log only.
      this.io.log(`the update to edge-${marker.to} failed: ${step.reason}`);
      this.#confirmed.resolve();
      this.io.remove();
      return;
    }
    this.#marker = marker;
    this.#deadline(marker);
  }

  accepted() {
    if (this.#marker === null) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#confirm(), UPDATE_STABLE_MS);
  }

  dropped() {
    const marker = this.#marker;
    if (marker === null) return;
    clearTimeout(this.#timer);
    const step = dropStep(marker, this.now());
    if (step.kind === "roll-back") return void this.#rollBack(marker, step.reason);
    this.#marker = step.marker;
    try {
      this.io.write(step.marker);
    } catch (error) {
      return void this.#rollBack(step.marker, `kitshn could not write update.json (${errorText(error)}).`);
    }
    this.#deadline(step.marker);
  }

  stop() {
    clearTimeout(this.#timer);
  }

  #deadline(marker: UpdateMarker) {
    this.#timer = setTimeout(
      () => void this.#rollBack(marker, "The new daemon did not reach kitshn within 5 minutes."),
      Math.max(0, marker.deadline - this.now()),
    );
  }

  #confirm() {
    const marker = this.#marker;
    if (marker === null) return;
    this.#marker = null;
    // First, because no later update would ever run if the marker did not go.
    this.#confirmed.resolve();
    this.io.remove();
    this.io.log(`edge-${marker.to} stayed connected; edge-${marker.from} stays at ${marker.previous}`);
  }

  async #rollBack(marker: UpdateMarker, reason: string) {
    clearTimeout(this.#timer);
    this.#marker = null;
    this.io.log(`the update to edge-${marker.to} failed: ${reason} edge-${marker.from} comes back.`);
    try {
      await this.io.restorePrevious(marker);
    } catch (error) {
      // This daemon keeps running, so the marker goes and the next update can run.
      this.io.log(`the previous daemon could not come back: ${errorText(error)}`);
      this.#confirmed.resolve();
      this.io.remove();
      return;
    }
    // After the swap, as in `runGate`.
    try {
      this.io.write({ ...marker, state: "rolled-back", reason });
    } catch (error) {
      this.io.log(`update.json was not written: ${errorText(error)}`);
    }
    this.io.restart();
  }
}

/** The real files, network and restart of the update job and the watch. */
export function nodeUpdateIo(
  data: string,
  os: Platform,
  log: (text: string) => void,
  beforeExit?: () => void | Promise<void>,
): { readonly update: UpdateIo; readonly watch: WatchIo } {
  const restart = () => restartSoon(os, log, beforeExit);
  // A daemon with a finished marker must start also when its disk is too full to delete a file.
  const remove = () => {
    try {
      rmSync(markerPath(data), { force: true });
    } catch (error) {
      log(`update.json stays: ${errorText(error)}`);
    }
  };
  return {
    update: {
      async download(version, names) {
        const answer = await releaseFiles(version, names, log);
        if (!answer.ok) return answer;
        const files = await Promise.all(
          answer.responses.map(async (response) => new Uint8Array(await response.arrayBuffer())),
        );
        return { ok: true, files };
      },
      writeBinary(path, bytes) {
        // A leftover file keeps its old mode, so start fresh and set the mode explicitly.
        rmSync(path, { force: true });
        writeFileSync(path, bytes);
        chmodSync(path, 0o755);
      },
      files: {
        rename: renameSync,
        copy: (from, to) => {
          copyFileSync(from, to);
          chmodSync(to, 0o755);
        },
        remove: (path) => rmSync(path, { force: true }),
        version: (binary) => {
          const check = spawnSync(binary, ["version"], {
            encoding: "utf8",
            timeout: 30_000,
            windowsHide: true,
          });
          if (check.status === 0) return { ok: true, version: check.stdout.trim() };
          return {
            ok: false,
            error: check.error
              ? String(check.error)
              : `exit ${check.status}, ${(check.stdout + check.stderr).trim().slice(-300)}`,
          };
        },
        writeMarker: (marker) => writeMarker(data, marker),
        removeMarker: remove,
      },
      rest: () => rest(REST_MS),
      restart,
      log,
    },
    watch: {
      read: () => readMarker(data, log),
      write: (marker) => writeMarker(data, marker),
      remove,
      restorePrevious: (marker) =>
        restorePrevious(
          { rename: renameSync },
          process.execPath,
          marker.previous,
          os === "win32",
          Date.now(),
        ),
      restart,
      log,
    },
  };
}
