// The Jobs of this machine (docs/v3/architecture.md section 4, K-639). A Job that runs a process lives in a
// job-shim (job-shim.ts); the daemon holds one connection to each running shim, so it hears every end, and a Session
// attaches to that connection. A Job folder in `<data>/jobs/` holds the spool and the end, so `jobs.output` reads it
// after the process ended and a restarted daemon finds its shims again. A Session with no process (`ssh`, `forward`,
// `connect`, a plugin op) gets a folder too, so a restart reports it `lost` instead of leaving it running.
import type { JobId } from "@kitshn/core/client";
import { createHash } from "node:crypto";
import {
  type Stats,
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  renameSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { type Socket, connect } from "node:net";
import { join, sep } from "node:path";
import { type SignalName } from "@kitshn/core/client";
import {
  JOB_FILES,
  SPOOL_MAX_BYTES,
  type ShimExit,
  type ShimInfo,
  type ShimSpec,
  WireReader,
  dropScript,
  shimSocket,
  wireFrame,
  writeJsonFile,
} from "./job-shim.ts";
import type { ExitStatus } from "./plugin.ts";
import type { DaemonV3Message, JobOutput } from "./protocol.ts";
import { type Argv, errorText } from "./run.ts";

export type JobEvent = Extract<DaemonV3Message, { type: "job-report" }>["event"];

/** A new shim answers this fast, or its Job fails to start. */
export const SHIM_START_MS = 15_000;
/** A shim that gave no answer gets this long to show its exit and the end of its stderr. */
export const SHIM_EXIT_WAIT_MS = 500;
/** The longest stdin frame on the shim socket, well below the longest frame that the shim reads. */
const STDIN_FRAME_BYTES = 64 * 1024;
/** The end of the stderr of a shim that did not start, for its error. */
const SHIM_STDERR_BYTES = 16 * 1024;
/** The most that kitshn says before a program starts. */
const EARLY_MAX = 64 * 1024;
/** Stands in the spool of an op where a part is missing. The log of the daemon has the reason. */
const GAP = Buffer.from(
  "\nkitshn: A part of this output is missing here, because this machine could not save it.\n",
);
/** The folder of a Job that ended and that kitshn heard stays this long, so `jobs.output` can read its spool. */
export const JOB_KEEP_MS = 7 * 24 * 3600_000;

/** A process of a Job, as the job spec of the Worker makes it (`processOf` of sessions.ts). */
export interface JobProcess {
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: boolean;
  /** The job-shim stops the program after this long (an Action's `timeoutMs`). */
  readonly timeoutMs?: number;
  /** The values that the job-shim masks in stdout and stderr before the spool and the Session see them. */
  readonly maskValues?: readonly string[];
  /** The job-shim kills the program when this daemon goes, for work that is only valid with its lease. */
  readonly endsWithDaemon?: true;
  /** The job-shim kills what the program left in the background, for work in a folder that goes with it. */
  readonly leavesNothing?: true;
  /** Windows: the argv is a `cmd.exe` line that is quoted already. */
  readonly verbatim?: true;
  /** The word `at` of `argv` is the file name of this script. */
  readonly script?: { readonly at: number; readonly text: string };
}

/** Where the output of a running Job goes: the Session that started it or attached to it. */
export interface JobSink {
  /** Resolves when the client may take more, so the program waits for a slow client. */
  output(bytes: Uint8Array, channel: "stdout" | "stderr"): Promise<void>;
  exit(exit: ShimExit): void;
  /** A newer Session attached, so this one gets nothing more. */
  replaced(): void;
}

export interface JobsOptions {
  /** The daemon's private data folder; Job folders go in `jobs/` there. */
  readonly data: string;
  /** The argv that starts this binary; `job-shim <folder>` follows it. */
  readonly shimCommand: () => Promise<Argv>;
  readonly log: (text: string) => void;
  /** Sends a `job-report`. False when the daemon has no connection to kitshn, so the end waits for the next one. */
  readonly report: (jobId: JobId, event: JobEvent) => boolean;
  readonly now?: () => number;
}

const statusOf = (exit: ShimExit): JobEvent =>
  exit.lost === true
    ? { kind: "lost" }
    : {
        kind: "exit",
        code: exit.code,
        signal: exit.signal,
        ...(exit.deploy === undefined ? {} : { deploy: exit.deploy }),
      };

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process runs as another user, so it is alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The longest start of `bytes` that ends on a whole UTF-8 character, so a page never splits one. */
export function utf8Prefix(bytes: Uint8Array): number {
  const end = bytes.byteLength;
  // A character has at most 4 bytes: look at the last 3 for the lead byte of a cut one.
  for (let back = 1; back <= Math.min(3, end); back++) {
    const byte = bytes[end - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return size > back ? end - back : end;
  }
  return end;
}

function readSpool(file: string, from: number, max: number): Uint8Array {
  let stat: Stats;
  try {
    stat = statSync(file);
  } catch {
    return new Uint8Array(0);
  }
  const length = Math.max(0, Math.min(max, stat.size - from));
  if (length === 0) return new Uint8Array(0);
  const bytes = new Uint8Array(length);
  const fd = openSync(file, "r");
  try {
    const read = readSync(fd, bytes, 0, length, from);
    return bytes.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Hears the output of a Job from its first byte, whoever attaches meanwhile. */
export type JobEar = (bytes: Uint8Array, channel: "stdout" | "stderr") => void;

/** A running Job of this daemon: the connection to its shim. */
export class JobHandle {
  #socket: Socket | null = null;
  #sink: JobSink | null = null;
  #ended: ShimExit | null = null;
  #pendingSignal: SignalName | null = null;
  #settle: (exit: ShimExit) => void = () => {};
  /** The end of the process. */
  readonly ended: Promise<ShimExit>;

  constructor(
    readonly jobId: JobId,
    readonly folder: string,
    private readonly log: (text: string) => void,
    private readonly ear?: JobEar,
  ) {
    this.ended = new Promise((resolve) => (this.#settle = resolve));
  }

  get running() {
    return this.#ended === null;
  }

  /** Connects to the shim. Resolves false when nothing listens. */
  connect(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = connect(shimSocket(this.folder));
      socket.once("error", () => resolve(false));
      socket.once("connect", () => {
        this.#socket = socket;
        const pending = this.#pendingSignal;
        if (pending !== null) {
          this.#pendingSignal = null;
          void this.#write({ channel: "signal", stream: 0, name: pending });
        }
        resolve(true);
        this.#read(socket);
      });
    });
  }

  #read(socket: Socket) {
    const reader = new WireReader();
    let queue: Promise<void> = Promise.resolve();
    let sawExit = false;
    socket.on("data", (chunk: Buffer) => {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch (error) {
        this.log(`the shim of the Job ${this.jobId} sent a broken frame: ${errorText(error)}`);
        socket.destroy();
        return;
      }
      // One chunk at a time: the socket waits while the Session has no credit, and so does the program.
      socket.pause();
      queue = queue.then(async () => {
        for (const frame of frames) {
          if (frame.channel === "stdout" || frame.channel === "stderr") {
            this.ear?.(frame.bytes, frame.channel);
            await this.#sink?.output(frame.bytes, frame.channel).catch(() => {});
          } else if (frame.channel === "exit") {
            sawExit = true;
            this.#end({ jobId: this.jobId, code: frame.code, signal: frame.signal, endedAt: Date.now() });
            // The shim waits for this close before it exits, so it never cuts output that the daemon has not read.
            socket.end();
          }
        }
        socket.resume();
      });
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (this.#socket === socket) this.#socket = null;
      void queue.then(() => {
        // The output stream broke before its `exit`, so the Session may have missed output: it ends with an error and
        // never with the code of `exit.json`. The Job itself still settles from `exit.json` below.
        if (!sawExit && this.#ended === null && this.#sink !== null) {
          const sink = this.#sink;
          this.#sink = null;
          sink.exit({
            jobId: this.jobId,
            code: null,
            signal: null,
            error: "the output stream ended before the Job finished",
            endedAt: Date.now(),
          });
        }
        return this.recheck();
      });
    });
  }

  /** The shim connection closed or never opened: read the end it wrote, connect again, or call the Job lost. */
  async recheck() {
    if (this.#ended !== null) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const exit = readJson<ShimExit>(join(this.folder, JOB_FILES.exit));
      if (exit !== null) return this.#end(exit);
      const info = readJson<ShimInfo>(join(this.folder, JOB_FILES.info));
      if (info === null || !alive(info.shimPid)) break;
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      if (await this.connect()) return;
    }
    const exit = readJson<ShimExit>(join(this.folder, JOB_FILES.exit));
    this.#end(exit ?? { jobId: this.jobId, code: null, signal: null, lost: true, endedAt: Date.now() });
  }

  #end(exit: ShimExit) {
    if (this.#ended !== null) return;
    this.#ended = exit;
    this.#sink?.exit(exit);
    this.#sink = null;
    this.#settle(exit);
  }

  /** Sends the output to `sink` from now on; a Session that attached before gets `replaced`. */
  attach(sink: JobSink) {
    if (this.#ended !== null) return sink.exit(this.#ended);
    const before = this.#sink;
    this.#sink = sink;
    before?.replaced();
  }

  /** Stops sending to `sink`; the output goes only to the spool until another Session attaches. */
  detach(sink: JobSink) {
    if (this.#sink === sink) this.#sink = null;
  }

  #write(frame: Parameters<typeof wireFrame>[0]): Promise<void> {
    const socket = this.#socket;
    if (socket === null || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => socket.write(wireFrame(frame), () => resolve()));
  }

  /**
   * Writes stdin. Resolves when the shim socket took it, which is when the client gets credit again. A frame of the
   * client can be as long as its window (`STREAM_WINDOW_BYTES`), which the shim socket refuses, so it goes in pieces.
   */
  async stdin(bytes: Uint8Array): Promise<void> {
    // Every piece goes on the socket now, so a later `close` or `signal` never passes one of them.
    const writes: Promise<void>[] = [];
    for (let start = 0; start < bytes.byteLength; start += STDIN_FRAME_BYTES)
      writes.push(
        this.#write({ channel: "stdin", stream: 0, bytes: bytes.subarray(start, start + STDIN_FRAME_BYTES) }),
      );
    await Promise.all(writes);
  }

  endStdin(): Promise<void> {
    return this.#write({ channel: "close", stream: 0 });
  }

  signal(name: SignalName): Promise<void> {
    if (this.#ended !== null) return Promise.resolve();
    if (this.#socket === null || this.#socket.destroyed) {
      // If the shim socket broke while the program is still running, keep the signal so `recheck()` delivers it on
      // reconnect instead of letting an orphaned program run on after its Session ended.
      this.#pendingSignal = name;
      return Promise.resolve();
    }
    return this.#write({ channel: "signal", stream: 0, name });
  }

  /** The daemon stops: the shim and its program keep running. */
  disconnect() {
    this.#socket?.removeAllListeners("close");
    this.#socket?.destroy();
    this.#socket = null;
  }
}

export class Jobs {
  readonly #running = new Map<JobId, JobHandle>();
  readonly #pending = new Set<JobId>();
  /** The ends that a full disk did not take. They go to kitshn from here. */
  readonly #unsaved = new Map<JobId, ShimExit>();
  /** The spools of an op in the daemon that miss a part and do not say so yet. */
  readonly #gaps = new Map<JobId, Set<"stdout" | "stderr">>();
  /** What kitshn says of a Job whose program did not start yet. It becomes the start of the output. */
  readonly #early = new Map<JobId, string>();
  readonly #root: string;
  readonly #now: () => number;

  constructor(private readonly options: JobsOptions) {
    this.#root = join(options.data, "jobs");
    this.#now = options.now ?? Date.now;
  }

  /** The folder of a Job: a hash of its id, so any stored id makes a short path for its socket. */
  folder(jobId: string): string {
    return join(this.#root, createHash("sha256").update(jobId).digest("hex").slice(0, 16));
  }

  get(jobId: JobId): JobHandle | null {
    return this.#running.get(jobId) ?? null;
  }

  /** Whether this Job came to this machine. Its folder is there before anything of it starts (`#newFolder`). */
  knows(jobId: JobId): boolean {
    return this.#running.has(jobId) || this.#unsaved.has(jobId) || existsSync(this.folder(jobId));
  }

  /** Whether a running Job started in `folder`. Yes too while one runs that does not say where. */
  uses(folder: string): boolean {
    const cwdOf = (job: JobHandle) => readJson<ShimInfo>(join(job.folder, JOB_FILES.info))?.cwd;
    const cwds = [...this.#running.values()].map(cwdOf);
    return cwds.some((cwd) => !cwd || `${cwd}${sep}`.startsWith(folder + sep));
  }

  /** Its run is over, also when no program started. */
  forget(jobId: JobId) {
    this.#early.delete(jobId);
  }

  #newFolder(jobId: JobId): string {
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    const folder = this.folder(jobId);
    // A job id runs once: a Pass or a job-start that comes twice never starts the program twice.
    if (existsSync(folder)) throw new Error(`the Job ${jobId} already ran on this machine`);
    mkdirSync(folder, { mode: 0o700 });
    return folder;
  }

  /**
   * Starts the process of a Job in a new job-shim, with its output going to `sink` from the first byte. Resolves once
   * the process runs; throws with the reason when it could not start, after it recorded that end.
   */
  async start(jobId: JobId, process: JobProcess, sink?: JobSink, ear?: JobEar): Promise<JobHandle> {
    const folder = this.#newFolder(jobId);
    try {
      return await this.#startShim(jobId, process, folder, sink, ear);
    } catch (error) {
      // Command resolution or spawn can fail before the shim writes anything.
      if (!existsSync(join(folder, JOB_FILES.info))) this.closeSession(jobId, { code: null, signal: null });
      throw error;
    }
  }

  async #startShim(
    jobId: JobId,
    process: JobProcess,
    folder: string,
    sink?: JobSink,
    ear?: JobEar,
  ): Promise<JobHandle> {
    const early = this.#early.get(jobId);
    const spec: ShimSpec = { jobId, ...process, ...(early !== undefined && { early }) };
    const shim = Bun.spawn([...(await this.options.shimCommand()), "job-shim", folder], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      // Its own session (POSIX) or no console (Windows), so the end of the daemon's process group, terminal or
      // console never reaches the Job. K-641: on Windows it also keeps the shim out of the kill-on-close Job Object
      // that Bun puts every other child in, so the shim outlives the daemon. Known limits, untested on a machine:
      // Task Scheduler can end a shim with the daemon task when it holds the task in a Job Object (revisit with
      // CREATE_BREAKAWAY_FROM_JOB if Windows Jobs show up `lost` after a restart), and launchd ends only the process
      // group of the daemon, which a shim left (revisit if macOS Jobs show up `lost` after an update).
      detached: true,
      windowsHide: true,
    });
    // Read from the start, so a shim that dies before it answers leaves its reason.
    const stderr = tailOf(shim.stderr, SHIM_STDERR_BYTES);
    try {
      await shim.stdin.write(JSON.stringify(spec));
      await shim.stdin.end();
    } catch {
      // The shim is gone: its exit and stderr say why.
    }
    const answer = await firstLine(shim.stdout, SHIM_START_MS);
    let problem = "";
    if (answer === null) {
      // The stdout of a shim that died ends before its exit is known.
      await Promise.race([shim.exited, sleep(SHIM_EXIT_WAIT_MS)]);
      const end =
        shim.exitCode !== null
          ? `it exited with code ${shim.exitCode}`
          : shim.signalCode !== null
            ? `it ended with ${shim.signalCode}`
            : `it gave no answer in ${SHIM_START_MS / 1000} s`;
      // A shim that hangs before it answers never gets its Job: it and any program it started go.
      killShim(shim, folder);
      this.#dropScript(jobId, folder);
      await Promise.race([stderr.done, sleep(SHIM_EXIT_WAIT_MS)]);
      const text = stderr.text().trim();
      problem = text === "" ? end : `${end}: ${text.slice(-500)}`;
    }
    // The shim says nothing more; it keeps running after the daemon.
    void shim.stdout.cancel().catch(() => {});
    stderr.stop();
    shim.unref();
    const ready = answer !== null && readAnswer(answer);
    if (ready === false || ready.ready !== true) {
      const error =
        ready === false
          ? `the job-shim did not start: ${problem}`
          : (ready.error ?? "the job-shim answered no ready");
      if (!existsSync(join(folder, JOB_FILES.exit)))
        this.#keepEnd(jobId, folder, { jobId, code: null, signal: null, error, endedAt: this.#now() });
      this.#report(jobId, folder);
      throw new Error(error);
    }
    const handle = new JobHandle(jobId, folder, this.options.log, ear);
    if (sink !== undefined) handle.attach(sink);
    // A shim that went at once (a short program, with no daemon to wait for) left its end on disk.
    if (!(await handle.connect())) void handle.recheck();
    this.#track(handle);
    this.options.report(jobId, { kind: "start" });
    return handle;
  }

  #track(handle: JobHandle) {
    this.#running.set(handle.jobId, handle);
    void handle.ended.then((exit) => {
      this.#running.delete(handle.jobId);
      this.#dropScript(handle.jobId, handle.folder);
      if (exit.lost === true)
        this.options.log(`the Job ${handle.jobId} is lost: its shim is gone and left no end`);
      // The shim writes the file too, but not on a full disk.
      if (!existsSync(join(handle.folder, JOB_FILES.exit))) this.#keepEnd(handle.jobId, handle.folder, exit);
      this.#report(handle.jobId, handle.folder);
    });
  }

  /** The shim does it at the end of the program. This is for one that was killed. */
  #dropScript(jobId: JobId, folder: string) {
    if (!dropScript(folder)) this.options.log(`the script of the Job ${jobId} could not be removed`);
  }

  /** The Job of a folder: its shim, its Session with no process, or its end names it; null when none does. */
  #jobIdOf(folder: string): JobId | null {
    const named =
      readJson<ShimInfo>(join(folder, JOB_FILES.info))?.jobId ??
      readJson<{ jobId: string }>(join(folder, JOB_FILES.session))?.jobId ??
      readJson<ShimExit>(join(folder, JOB_FILES.exit))?.jobId;
    return typeof named === "string" ? (named as JobId) : null;
  }

  #report(jobId: JobId, folder: string) {
    if (existsSync(join(folder, JOB_FILES.acknowledged))) return;
    this.#pending.add(jobId);
    const unsaved = this.#unsaved.get(jobId);
    if (unsaved !== undefined) this.#keepEnd(jobId, folder, unsaved);
    const exit = unsaved ?? readJson<ShimExit>(join(folder, JOB_FILES.exit));
    if (exit !== null) this.options.report(jobId, statusOf(exit));
  }

  /** Keeps the end of a Job in its folder. On a full disk it stays in memory, and each report tries it again. */
  #keepEnd(jobId: JobId, folder: string, exit: ShimExit) {
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      for (const output of this.#gaps.get(jobId) ?? []) this.spool(jobId, output, new Uint8Array());
      writeJsonFile(join(folder, JOB_FILES.exit), exit);
      this.#unsaved.delete(jobId);
      this.#gaps.delete(jobId);
    } catch (error) {
      if (!this.#unsaved.has(jobId))
        this.options.log(`the end of the Job ${jobId} is only in memory: ${errorText(error)}`);
      this.#unsaved.set(jobId, exit);
    }
  }

  /** Only a durable acknowledgement permits pruning. */
  acknowledge(jobId: JobId) {
    const folder = this.folder(jobId);
    const unsaved = this.#unsaved.get(jobId);
    if (unsaved !== undefined) this.#keepEnd(jobId, folder, unsaved);
    if (this.#unsaved.delete(jobId)) {
      this.#pending.delete(jobId);
      this.#gaps.delete(jobId);
      // No room for a receipt, so a file that is there becomes it. The shim that still has the end sees it and leaves.
      for (const name of [JOB_FILES.info, JOB_FILES.session])
        try {
          renameSync(join(folder, name), join(folder, JOB_FILES.acknowledged));
          // Else it has the time at which the Job started, and the log of a long one would go at once.
          utimesSync(join(folder, JOB_FILES.acknowledged), this.#now() / 1000, this.#now() / 1000);
        } catch {
          // The Job has the other one, or none. Without a receipt kitshn hears `lost` after a restart, and keeps the end.
        }
      return;
    }
    try {
      if (readJson<ShimExit>(join(folder, JOB_FILES.exit))?.jobId === jobId) {
        writeFileSync(join(folder, JOB_FILES.acknowledged), "");
        this.#pending.delete(jobId);
      }
    } catch {
      this.options.log("Cannot save a Job receipt. The daemon will send the exit again.");
    }
  }

  /** A redeemed process never started. A duplicate redemption must leave the original Job alone. */
  failBeforeStart(jobId: JobId) {
    if (!existsSync(this.folder(jobId))) this.#ended(jobId, { code: null, signal: null });
  }

  /** A Session with no process opened: its folder marks it, so a restart reports it `lost`. */
  openSession(jobId: JobId) {
    writeJsonFile(join(this.#newFolder(jobId), JOB_FILES.session), { jobId, startedAt: this.#now() });
    this.options.report(jobId, { kind: "start" });
  }

  /** Keeps output of an op that runs in the daemon, as the job-shim does for a process: the start of each stream. */
  spool(jobId: JobId, output: "stdout" | "stderr", bytes: Uint8Array) {
    const file = join(this.folder(jobId), output === "stdout" ? JOB_FILES.out : JOB_FILES.err);
    const gaps = this.#gaps.get(jobId) ?? new Set();
    let size: number | undefined;
    const more = gaps.has(output) ? Buffer.concat([GAP, bytes]) : bytes;
    try {
      size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      if (size < SPOOL_MAX_BYTES)
        appendFileSync(file, more.subarray(0, SPOOL_MAX_BYTES - size), { mode: 0o600 });
      gaps.delete(output);
    } catch (error) {
      if (gaps.has(output))
        try {
          // The next try writes the whole line about the gap, so no part of it stays.
          if (size !== undefined) truncateSync(file, size);
        } catch {
          // Nothing is there.
        }
      else this.options.log(`the Job ${jobId} could not keep its output: ${errorText(error)}`);
      this.#gaps.set(jobId, gaps.add(output));
    }
  }

  /** A Session with no process, or the op in it, ended. */
  closeSession(jobId: JobId, status: ExitStatus) {
    const folder = this.folder(jobId);
    if (existsSync(folder) && !existsSync(join(folder, JOB_FILES.exit))) this.#ended(jobId, status);
  }

  /** Keeps the end of a Job with no process and tells kitshn. */
  #ended(jobId: JobId, status: ExitStatus) {
    const folder = this.folder(jobId);
    this.#keepEnd(jobId, folder, { jobId, ...status, endedAt: this.#now() });
    this.#report(jobId, folder);
  }

  /** Signals a running Job. */
  async stop(jobId: JobId, signal: SignalName): Promise<void> {
    const handle = this.#running.get(jobId);
    if (handle === undefined) throw new Error(`no process of the Job ${jobId} runs on this machine`);
    await handle.signal(signal);
  }

  /** Adds a line of kitshn to the output, before the program starts or after it ended. */
  note(jobId: JobId, line: string) {
    if (!existsSync(this.folder(jobId)))
      return void this.#early.set(jobId, `${this.#early.get(jobId) ?? ""}${line}\n`.slice(0, EARLY_MAX));
    const file = join(this.folder(jobId), JOB_FILES.out);
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    const open = size > 0 && readSpool(file, size - 1, 1)[0] !== 10;
    this.spool(jobId, "stdout", new TextEncoder().encode(`${open ? "\n" : ""}${line}\n`));
  }

  /**
   * `jobs.output`: the spool from byte offsets, at most `maxBytes` of stdout and stderr together. `goesOn`: this machine
   * holds the run of an event, which is a Job before its program starts and after it ended.
   */
  output(
    jobId: JobId,
    from: { readonly out: number; readonly err: number },
    maxBytes: number,
    goesOn = false,
  ): JobOutput {
    const folder = this.folder(jobId);
    if (goesOn && !existsSync(folder)) {
      const early = Buffer.from(this.#early.get(jobId) ?? "").subarray(from.out, from.out + maxBytes);
      const end = utf8Prefix(early);
      const next = { out: from.out + end, err: from.err };
      return { out: early.toString("utf8", 0, end), err: "", next, done: false };
    }
    if (!goesOn && !existsSync(join(folder, JOB_FILES.info)) && !existsSync(join(folder, JOB_FILES.out)))
      throw new Error(
        `the Job ${jobId} has no output on this machine (it keeps none, or its folder expired)`,
      );
    const files = { out: join(folder, JOB_FILES.out), err: join(folder, JOB_FILES.err) };
    const size = (file: string) => (existsSync(file) ? statSync(file).size : 0);
    // Each stream gets half, and the other one takes what a stream leaves.
    const half = Math.ceil(maxBytes / 2);
    const outWant = Math.max(0, size(files.out) - from.out);
    const errWant = Math.max(0, size(files.err) - from.err);
    const outMax = Math.min(outWant, Math.max(half, maxBytes - errWant));
    const out = readSpool(files.out, from.out, outMax);
    const err = readSpool(files.err, from.err, maxBytes - out.byteLength);
    const outEnd = outWant <= out.byteLength ? out.byteLength : utf8Prefix(out);
    const errEnd = errWant <= err.byteLength ? err.byteLength : utf8Prefix(err);
    const next = { out: from.out + outEnd, err: from.err + errEnd };
    const decoder = new TextDecoder();
    return {
      out: decoder.decode(out.subarray(0, outEnd)),
      err: decoder.decode(err.subarray(0, errEnd)),
      next,
      done:
        !goesOn &&
        (this.#unsaved.has(jobId) ||
          [JOB_FILES.exit, JOB_FILES.acknowledged].some((name) => existsSync(join(folder, name)))) &&
        next.out >= size(files.out) &&
        next.err >= size(files.err),
    };
  }

  /**
   * At start: connects to every shim that still runs, and settles the rest. A shim that is gone with no end makes its
   * Job `lost`, and so does a Session that was open when the daemon stopped. Only the hourly cleanup needs
   * metadata from acknowledged Jobs. Reading thousands of those files can delay a Windows restart by seconds.
   */
  async recover(): Promise<void> {
    if (!existsSync(this.#root)) return;
    for (const name of readdirSync(this.#root)) {
      const folder = join(this.#root, name);
      if (existsSync(join(folder, JOB_FILES.acknowledged))) continue;
      const jobId = this.#jobIdOf(folder);
      if (jobId === null) {
        // A shim that never answered: its start failed and kitshn heard that from the caller.
        rmSync(folder, { recursive: true, force: true });
        continue;
      }
      if (existsSync(join(folder, JOB_FILES.exit))) {
        this.#dropScript(jobId, folder);
        this.#report(jobId, folder);
        continue;
      }
      if (existsSync(join(folder, JOB_FILES.info))) {
        // A shim that still runs can be busy or not listen yet: `recheck` connects again while it lives, and only
        // then calls the Job lost. It runs on, so the start of the daemon never waits for it.
        const handle = new JobHandle(jobId, folder, this.options.log);
        this.#track(handle);
        if (await handle.connect())
          this.options.log(`the Job ${jobId} still runs; the daemon follows it again`);
        else void handle.recheck();
        continue;
      }
      // A Session with no process that was open when the daemon stopped.
      this.#keepEnd(jobId, folder, { jobId, code: null, signal: null, lost: true, endedAt: this.#now() });
      this.options.log(`the Job ${jobId} is lost: its Session was open when the daemon stopped`);
      this.#report(jobId, folder);
    }
  }

  /** Resend after reconnect and periodically, even if an acknowledgement alone was lost. */
  flushReports() {
    for (const jobId of this.#pending) this.#report(jobId, this.folder(jobId));
    // The shim persists the exit before a slow Session can drain its last output frame.
    for (const [id, handle] of this.#running) {
      if (!this.#pending.has(id) && existsSync(join(handle.folder, JOB_FILES.exit)))
        this.#report(id, handle.folder);
    }
  }

  /** Drops the folders of Jobs that ended more than `JOB_KEEP_MS` ago and that kitshn heard. */
  async prune() {
    if (!existsSync(this.#root)) return;
    let count = 0;
    for (const name of readdirSync(this.#root)) {
      // Let heartbeats and incoming sessions run between batches, including on slow disks.
      if (++count % 16 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const folder = join(this.#root, name);
      const receipt = statSync(join(folder, JOB_FILES.acknowledged), { throwIfNoEntry: false });
      if (receipt === undefined) continue;
      // A full disk took no end. The receipt then has the time of the confirmation.
      const endedAt = readJson<ShimExit>(join(folder, JOB_FILES.exit))?.endedAt ?? receipt.mtimeMs;
      if (this.#now() - endedAt > JOB_KEEP_MS) rmSync(folder, { recursive: true, force: true });
    }
  }

  /** The daemon stops: every shim keeps its program running. */
  close() {
    for (const handle of this.#running.values()) handle.disconnect();
    this.#running.clear();
  }
}

/** The answer line of a shim; a line that is no JSON object reads as an answer with no ready. */
function readAnswer(line: string): { ready?: boolean; error?: string } {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return { error: `the job-shim answered ${line.slice(0, 200)}` };
  }
}

function killShim(shim: Bun.Subprocess, folder: string) {
  shim.kill("SIGKILL");
  const info = readJson<ShimInfo>(join(folder, JOB_FILES.info));
  if (info === null) return;
  try {
    if (process.platform === "win32") process.kill(info.childPid);
    else process.kill(-info.childPid, "SIGKILL");
  } catch {
    // It never ran, or it is gone.
  }
}

/** The first line of a stream, or null when it ends or `timeoutMs` passes first. */
async function firstLine(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs));
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), timeout]);
      if (read === null || read.done) return null;
      text += decoder.decode(read.value, { stream: true });
      const newline = text.indexOf("\n");
      if (newline >= 0) return text.slice(0, newline);
    }
  } finally {
    reader.releaseLock();
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Keeps the last `maxBytes` of a stream as it comes. `done` resolves when it ends or `stop` cancels it. */
function tailOf(stream: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = stream.getReader();
  let kept = new Uint8Array(0);
  const done = (async () => {
    try {
      for (;;) {
        const read = await reader.read();
        if (read.done) return;
        const both = new Uint8Array(kept.byteLength + read.value.byteLength);
        both.set(kept);
        both.set(read.value, kept.byteLength);
        kept = both.subarray(Math.max(0, both.byteLength - maxBytes));
      }
    } catch {
      // The pipe broke or `stop` cancelled it.
    }
  })();
  return {
    done,
    text: () => new TextDecoder().decode(kept),
    stop: () => void reader.cancel().catch(() => {}),
  };
}
