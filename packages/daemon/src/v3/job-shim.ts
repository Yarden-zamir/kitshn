// The job-shim (docs/v3/architecture.md section 4, K-639): one detached process per Job, which the daemon binary
// starts in its `job-shim <folder>` mode. It owns the process of the Job and outlives the daemon, so a Job survives a
// daemon restart and an update. The daemon talks to it over `shimSocket`.
// 1. It reads `ShimSpec` as JSON on stdin, starts the program as the leader of its own process group, writes
//    `shim.json` and answers one line on stdout: `{"ready":true}` or `{"error":"..."}`. It writes nothing more there.
// 2. It writes the first `SPOOL_MAX_BYTES` of stdout and stderr to the spool files `out` and `err` (mode 0600), and
//    the end of the program to `exit.json`, then it exits. A full disk stops only these files. K-1834: each value of
//    `maskValues` shows as `[secret]` in both files and in every frame, as the shim masks the output before it keeps or
//    sends any of it.
// 3. Both sides of the socket send Session frames (`session.ts` of `@kitshn/core`), each after its length as a u32. The shim
//    sends `stdout`, `stderr` and `exit`; the daemon sends `stdin`, `close` (the end of stdin) and `signal`. One
//    connection at a time: a new one replaces the old. A slow reader slows the program down, as a pipe does.
// The environment, with the store values that `secrets` named, comes only on stdin and never touches the disk.
// `machines/whole-script`: a script comes there too, so no process list shows it. It is a file of this user only while its
// program runs: the shim removes it before it writes the end, and the daemon does when it finds the shim gone.
import type { DeployReport } from "./protocol.ts";
import {
  type SessionFrame,
  type SignalName,
  SessionFrameError,
  decodeFrame,
  encodeFrame,
} from "@kitshn/core/client";
import { SCRIPT_NAME, createSecretByteScrubber } from "@kitshn/core";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { type Server, type Socket, createServer } from "node:net";
import { join } from "node:path";
import { KILL_GRACE_MS, errorText } from "./run.ts";

/** The files of a Job folder. */
export const JOB_FILES = {
  info: "shim.json",
  out: "out",
  err: "err",
  exit: "exit.json",
  /** The folder of the script of a Job, while its program runs. */
  script: "script",
  /** A Session with no process (`ssh`, `forward`, `connect`, `op`) while it is open. */
  session: "session.json",
  /** kitshn confirmed the end, so nobody has to keep it any more. */
  acknowledged: "acknowledged",
} as const;

/**
 * K-639: the spool keeps this much of the start of stdout and of stderr. Known limit: a Session still gets every byte live,
 * but `jobs.output` reads only the start of a longer output; revisit with a rotating spool when long-running Jobs need
 * their recent output there.
 */
export const SPOOL_MAX_BYTES = 16 * 1024 * 1024;
/** The reader of the shim socket refuses a longer frame and drops the connection. */
const WIRE_MAX_BYTES = 1024 * 1024;
/**
 * One output frame carries at most this much. A read of a pipe returns all that Bun read ahead of the shim: megabytes
 * when the daemon connected late or the machine is busy.
 */
const OUTPUT_FRAME_BYTES = 64 * 1024;
/** After the program ends, a program that it left in the background can hold its pipes: a read waits this long. */
export const PIPE_GRACE_MS = 1000;
/** A daemon that went away before it connected leaves the shim to spool on its own after this time. */
const FIRST_CONNECTION_MS = 5000;
/** How often a shim tries again to write the end of its program on a full disk. */
const DISK_RETRY_MS = 2000;
/**
 * A daemon that got the end can have it in memory only, and one that stopped maybe never read it. For this long after
 * the last one, the shim still gives it to the next, unless kitshn confirms it before.
 */
const HEARD_MS = 60 * 60 * 1000;

const isDiskFull = (error: unknown) =>
  ["ENOSPC", "EDQUOT"].includes(String((error as NodeJS.ErrnoException).code));

/** What the daemon writes on the stdin of a new shim. `env` is the whole environment of the program. */
export interface ShimSpec {
  readonly jobId: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: boolean;
  /** Stop the program (TERM, then KILL after the grace) once it ran this long. The shim holds the timer, so a daemon restart keeps it. */
  readonly timeoutMs?: number;
  /** Values masked as `[secret]` in stdout and stderr before the spool and the daemon get them (`maskValues`). */
  readonly maskValues?: readonly string[];
  /** Kill the program when the daemon goes, or never comes. Any other program outlives it. */
  readonly endsWithDaemon?: true;
  /** Kill what the program left in the background when it ends. Known limit: not a child with a group of its own. */
  readonly leavesNothing?: true;
  /** `windowsVerbatimArguments` of the program. */
  readonly verbatim?: true;
  /** The word `at` of `argv` is the file name of this script, and the program gets its path. */
  readonly script?: { readonly at: number; readonly text: string };
  /** The start of the spool of stdout: what kitshn said before the program started. */
  readonly early?: string;
}

/** `shim.json`: written once the program runs. */
export interface ShimInfo {
  readonly v: 1;
  readonly jobId: string;
  readonly shimPid: number;
  readonly childPid: number;
  readonly startedAt: number;
  /** The folder where the program started. A shim of an older version does not say it. */
  readonly cwd?: string;
}

/**
 * `exit.json`: the end of a Job. `jobId` names the Job when no `shim.json` or `session.json` does (a program that did
 * not start). `error`: the program did not start. `lost`: the daemon found the shim gone with no end, so the exit code
 * is unknown.
 */
export interface ShimExit {
  readonly jobId: string;
  readonly code: number | null;
  readonly signal: string | null;
  readonly error?: string;
  readonly lost?: true;
  /** The release of a deploy Session (`ExitStatus.deploy`). */
  readonly deploy?: DeployReport;
  readonly endedAt: number;
}

/** The socket of the shim of a Job folder: `sock` in it, or a named pipe on Windows. */
export const shimSocket = (folder: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32"
    ? `\\\\.\\pipe\\kitshn-job-${createHash("sha256").update(folder).digest("hex").slice(0, 24)}`
    : join(folder, "sock");

/** The argv with the path of the script, which this writes. It takes only a new folder and a new file, so no link leads out. */
function withScript(folder: string, { argv, script }: ShimSpec): readonly string[] {
  if (script === undefined) return argv;
  if (process.platform === "win32") throw new Error("a script needs Linux or macOS");
  const name = argv[script.at] ?? "";
  if (!SCRIPT_NAME.test(name)) throw new Error("the script has no safe name");
  mkdirSync(join(folder, JOB_FILES.script), { mode: 0o700 });
  const path = join(folder, JOB_FILES.script, name);
  writeFileSync(path, script.text, { flag: "wx", mode: 0o600 });
  return argv.with(script.at, path);
}

/** Removes the script of a Job. False: it is still there. */
export function dropScript(folder: string): boolean {
  try {
    rmSync(join(folder, JOB_FILES.script), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Writes JSON through a rename, mode 0600, so a reader never sees half a file. */
export function writeJsonFile(file: string, value: unknown) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, file);
}

/** One frame on the shim socket: its length as a u32, then the Session frame. */
export function wireFrame(frame: SessionFrame): Uint8Array {
  const body = encodeFrame(frame);
  const bytes = new Uint8Array(4 + body.byteLength);
  new DataView(bytes.buffer).setUint32(0, body.byteLength);
  bytes.set(body, 4);
  return bytes;
}

/** Reads the frames of the shim socket from its chunks. Throws `SessionFrameError` on a broken stream. */
export class WireReader {
  #buffer: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): SessionFrame[] {
    this.#buffer = this.#buffer.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([this.#buffer, chunk]);
    const frames: SessionFrame[] = [];
    while (this.#buffer.byteLength >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length > WIRE_MAX_BYTES) throw new SessionFrameError(`a frame of ${length} bytes is too long`);
      if (this.#buffer.byteLength < 4 + length) break;
      frames.push(decodeFrame(this.#buffer.subarray(4, 4 + length)));
      this.#buffer = this.#buffer.subarray(4 + length);
    }
    return frames;
  }
}

/** Waits until a socket takes more, or closes. */
const drained = (socket: Socket) =>
  new Promise<void>((resolve) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolve();
    };
    socket.on("drain", done);
    socket.on("close", done);
  });

/**
 * Signals the process group of the program. Known limit: Windows has no process groups and the shim makes no Job
 * Object, so every signal ends the program and its children with `taskkill /T /F`, and a child whose parent already
 * ended is missed. Revisit with a Job Object through `bun:ffi` when Windows machines run Jobs that leave children.
 */
function signalGroup(pid: number, name: SignalName) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, `SIG${name}`);
  } catch {
    // The group is gone.
  }
}

function listen(server: Server, path: string) {
  if (process.platform !== "win32") rmSync(path, { force: true });
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const umask = process.platform === "win32" ? null : process.umask(0o077);
    try {
      server.listen(path, () => {
        if (process.platform !== "win32") chmodSync(path, 0o600);
        resolve();
      });
    } finally {
      if (umask !== null) process.umask(umask);
    }
  });
}

/** The spec on the stdin of a shim; throws with a reason a person reads when it is none. */
export function readShimSpec(text: string): ShimSpec {
  if (text.trim() === "") throw new Error("the job-shim got no Job on stdin");
  const spec = JSON.parse(text) as Partial<ShimSpec> | null;
  if (typeof spec?.jobId !== "string" || !Array.isArray(spec.argv) || spec.argv.length === 0)
    throw new Error("the job-shim got no Job on stdin");
  return spec as ShimSpec;
}

/** The `job-shim <folder>` mode of the binary. Resolves when the program ended and the shim wrote its end. */
export async function runJobShim(folder: string): Promise<void> {
  // The answer is the only line on stdout. It waits until the pipe took it, as the binary exits right after a
  // failed start. If the daemon already closed the pipe (EPIPE), swallow it so a live Job keeps running and still
  // writes exit.json for the next daemon start.
  const answer = (line: object) =>
    new Promise<void>((resolve) => {
      const done = () => {
        process.stdout.off("error", done);
        resolve();
      };
      process.stdout.once("error", done);
      try {
        process.stdout.write(`${JSON.stringify(line)}\n`, done);
      } catch {
        done();
      }
    });
  const posix = process.platform !== "win32";
  /** What a start that failed half-way leaves to clean up. */
  const known: { spec?: ShimSpec; child?: Bun.Subprocess } = {};
  /**
   * A shim that cannot start answers why, so the daemon never fails a Job with no reason. It ends the program that it
   * started, and records the end when it knows the Job.
   */
  const fail = async (error: unknown) => {
    const text = errorText(error);
    if (known.child !== undefined) {
      signalGroup(known.child.pid, "KILL");
      await known.child.exited;
    }
    dropScript(folder);
    if (known.spec !== undefined)
      try {
        const exit: ShimExit = {
          jobId: known.spec.jobId,
          code: null,
          signal: null,
          error: text,
          endedAt: Date.now(),
        };
        writeJsonFile(join(folder, JOB_FILES.exit), exit);
      } catch {
        // The folder is gone: the daemon records the end from the answer.
      }
    await answer({ error: text });
  };
  let started;
  try {
    // K-641: a synchronous read (assumes Bun gives the child a blocking stdin pipe, which holds on macOS/Linux/Windows).
    // In the compiled Windows binary, `await Bun.stdin.text()` here never settles, so the shim exits 0 with no answer.
    // The daemon ends stdin right after the spec, so this read ends at once.
    const spec = (known.spec = readShimSpec(readFileSync(0, "utf8")));
    const spool = {
      out: openSync(join(folder, JOB_FILES.out), "w", 0o600),
      err: openSync(join(folder, JOB_FILES.err), "w", 0o600),
    };
    if (spec.early !== undefined) writeSync(spool.out, spec.early);
    const child = Bun.spawn([...withScript(folder, spec)], {
      cwd: spec.cwd,
      env: { ...spec.env },
      stdin: spec.stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: posix,
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim === true,
    });
    known.child = child;
    const info: ShimInfo = {
      v: 1,
      jobId: spec.jobId,
      shimPid: process.pid,
      childPid: child.pid,
      startedAt: Date.now(),
      cwd: spec.cwd,
    };
    writeJsonFile(join(folder, JOB_FILES.info), info);
    started = { spec, spool, child };
  } catch (error) {
    return fail(error);
  }
  const { spec, spool, child } = started;

  let current: Socket | null = null;
  let ended: ShimExit | null = null;
  /** When the last daemon connected after the end, so it can have it. 0: none did. */
  let heard = 0;
  const alone = () => {
    if (spec.endsWithDaemon === true && current === null && ended === null) signalGroup(child.pid, "KILL");
  };
  let firstConnection = () => {};
  /** The daemon connects right after `ready`; until then the output waits, so its Session sees all of it. */
  const connected = new Promise<void>((resolve) => {
    firstConnection = resolve;
    setTimeout(() => {
      resolve();
      alone();
    }, FIRST_CONNECTION_MS);
  });
  const exitFrame = (exit: ShimExit) =>
    wireFrame({ channel: "exit", stream: 0, code: exit.code, signal: exit.signal });
  /** Sends a frame to the daemon, if one is connected, and waits while its socket is full. */
  const send = async (frame: SessionFrame) => {
    const socket = current;
    if (socket === null || socket.destroyed) return;
    if (!socket.write(wireFrame(frame))) await drained(socket);
  };

  const sink = spec.stdin ? (child.stdin as Bun.FileSink) : null;
  let stdinChain: Promise<unknown> = Promise.resolve();
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stopAfter =
    spec.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          if (ended !== null) return;
          signalGroup(child.pid, "TERM");
          killTimer ??= setTimeout(() => {
            if (ended === null) signalGroup(child.pid, "KILL");
          }, KILL_GRACE_MS);
        }, spec.timeoutMs);
  const handle = (frame: SessionFrame, socket: Socket) => {
    switch (frame.channel) {
      case "stdin":
        if (sink === null) return;
        // The daemon gives the client credit when the socket took its frame, so a program that reads no stdin
        // holds the client back through this pause.
        socket.pause();
        stdinChain = stdinChain
          .then(async () => {
            await sink.write(frame.bytes);
            await sink.flush();
          })
          .catch(() => {})
          .finally(() => socket.resume());
        return;
      case "close":
        if (sink !== null) stdinChain = stdinChain.then(() => sink.end()).catch(() => {});
        return;
      case "signal":
        signalGroup(child.pid, frame.name);
        // A program that ignores TERM gets KILL after the grace, as `Runner.stream` does.
        if (frame.name === "TERM" && killTimer === undefined)
          killTimer = setTimeout(() => {
            if (ended === null) signalGroup(child.pid, "KILL");
          }, KILL_GRACE_MS);
        return;
      default:
        // `resize` needs a terminal, which a Job never has; the daemon sends nothing else.
        return;
    }
  };
  const server = createServer((socket) => {
    current?.destroy();
    current = socket;
    firstConnection();
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (current !== socket) return;
      current = null;
      alone();
    });
    if (ended !== null) {
      socket.end(exitFrame(ended), () => (heard = Date.now()));
      return;
    }
    const reader = new WireReader();
    socket.on("data", (chunk: Buffer) => {
      let frames: SessionFrame[];
      try {
        frames = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) handle(frame, socket);
    });
  });
  const socketPath = shimSocket(folder);
  try {
    await listen(server, socketPath);
  } catch (error) {
    return fail(error);
  }
  await answer({ ready: true });

  const kept = { out: Buffer.byteLength(spec.early ?? ""), err: 0 };
  /** Why both spools ended early. The program and its live output go on. */
  let note: Buffer | null = null;
  /** Whether output of this spool is missing, and whether the spool says so. */
  const cut = { out: false, err: false };
  const told = { out: false, err: false };
  /** Writes that at the end of the spool, or on a disk with no room in place of its last bytes. */
  const tellSpool = () => {
    for (const file of ["out", "err"] as const) {
      if (note === null || !cut[file] || told[file]) continue;
      const text = note;
      const writes = (at: number) => {
        try {
          ftruncateSync(spool[file], kept[file]);
          return writeSync(spool[file], text, 0, text.byteLength, at) === text.byteLength;
        } catch {
          return false;
        }
      };
      told[file] = writes(kept[file]) || writes(Math.max(0, kept[file] - text.byteLength));
    }
  };
  /**
   * After the program ended, a program that it left in the background can hold its pipes, so a read that waits longer
   * than `PIPE_GRACE_MS` from then on ends its pump. A send that waits for a slow client never does: the output that
   * is in the pipes goes out whole. Known limit: a program in the background that writes at least once per grace keeps
   * the Job running until it stops writing; revisit with a cap on the time after the end if Jobs stay running long
   * after their program ended.
   */
  let exited = false;
  /** The pumps that wait for a read, each with the start of its grace. */
  const reading = new Set<() => void>();
  const pump = async (stream: ReadableStream<Uint8Array>, file: "out" | "err") => {
    const channel = file === "out" ? "stdout" : "stderr";
    const reader = stream.getReader();
    const scrubber = createSecretByteScrubber(spec.maskValues ?? []);
    const keep = async (chunk: Uint8Array) => {
      const saved = chunk.subarray(0, SPOOL_MAX_BYTES - kept[file]);
      const failed = note !== null;
      let at = 0;
      try {
        // A disk that gets full can take a part of a write without an error.
        while (note === null && at < saved.byteLength) {
          const more = writeSync(spool[file], saved, at);
          at += more;
          kept[file] += more;
        }
      } catch (error) {
        const why = isDiskFull(error) ? "The disk of this machine is full" : errorText(error);
        note = Buffer.from(`\nkitshn: ${why}, so it did not save the rest of this output.\n`);
      }
      if (at < saved.byteLength && !cut[file]) {
        cut[file] = true;
        tellSpool();
      }
      // Never on stdout: that belongs to the program, and somebody can pipe it into a file.
      if (!failed && note !== null) await send({ channel: "stderr", stream: 0, bytes: note });
      for (let start = 0; start < chunk.byteLength; start += OUTPUT_FRAME_BYTES)
        await send({ channel, stream: 0, bytes: chunk.subarray(start, start + OUTPUT_FRAME_BYTES) });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = () => {
      timer = setTimeout(() => void reader.cancel().catch(() => {}), PIPE_GRACE_MS);
    };
    try {
      for (;;) {
        if (exited) grace();
        else reading.add(grace);
        const read = await reader.read();
        reading.delete(grace);
        clearTimeout(timer);
        if (read.done) break;
        await keep(scrubber.push(read.value));
      }
    } catch {
      // The pipe broke.
    }
    // The tail that the scrubber held, in case it was the start of a secret.
    await keep(scrubber.flush()).catch(() => {});
  };
  await connected;
  const pumps = Promise.all([pump(child.stdout, "out"), pump(child.stderr, "err")]);
  await child.exited;
  if (posix && spec.leavesNothing === true) signalGroup(child.pid, "KILL");
  dropScript(folder);
  exited = true;
  for (const grace of reading) grace();
  reading.clear();
  await pumps;
  clearTimeout(killTimer);
  clearTimeout(stopAfter);
  const signal = child.signalCode === null ? null : String(child.signalCode);
  const end: ShimExit = {
    jobId: spec.jobId,
    code: signal === null ? child.exitCode : null,
    signal: signal?.startsWith("SIG") ? signal.slice(3) : signal,
    endedAt: Date.now(),
  };
  ended = end;
  /** Whether nobody has to try it again. */
  const saved = () => {
    tellSpool();
    try {
      writeJsonFile(join(folder, JOB_FILES.exit), end);
      return true;
    } catch (error) {
      // The daemon can have written it.
      return existsSync(join(folder, JOB_FILES.exit)) || !isDiskFull(error);
    }
  };
  let safe = saved();
  const last = current as Socket | null;
  if (last !== null && !last.destroyed) {
    // K-641: the output can still sit in the socket (megabytes in a Windows named pipe) while the daemon waits for
    // the credit of a slow Session. Write `exit` without closing so the daemon's socket does not auto-close on FIN
    // while its read queue is paused; wait until the daemon closes the socket after handling `exit` (or goes away).
    const closed = new Promise((resolve) => last.once("close", resolve));
    last.resume();
    last.write(exitFrame(ended));
    await closed;
    heard = Date.now();
  }
  // Without the file, only this shim still knows the end after a restart. The next daemon connects and gets it.
  const confirmed = () => existsSync(join(folder, JOB_FILES.acknowledged));
  while (!safe && !confirmed() && !(heard > 0 && Date.now() - heard > HEARD_MS)) {
    await new Promise((resolve) => setTimeout(resolve, DISK_RETRY_MS));
    safe = saved();
  }
  for (const fd of Object.values(spool))
    try {
      closeSync(fd);
    } catch {
      // Some file systems say only now that a write failed.
    }
  server.close();
  if (posix) rmSync(socketPath, { force: true });
}
