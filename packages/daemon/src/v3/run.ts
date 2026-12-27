// The one way daemon v3 runs programs. Plugins and the backup engine take a `Runner`, so tests inject a fake one and
// need no Docker, nftables or restic.

export type Argv = readonly [string, ...string[]];

export interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** It did not end within `timeoutMs`. */
  readonly timedOut?: true;
}

export interface RunOptions {
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

/** Which output of a program a chunk of `Runner.stream` comes from. */
export type Output = "stdout" | "stderr";

export interface Runner {
  /** Runs a program to its end and keeps the end of its output. */
  run(argv: Argv, options?: RunOptions): Promise<Ran>;
  /**
   * Runs a program and passes each chunk of its stdout and stderr on; never keeps the bytes. `options.stdin` is
   * written to the program, then its stdin closes. Returns the exit code. When `onChunk` returns a promise, the next
   * chunk of that output waits for it, so a slow reader slows the program down instead of filling memory.
   */
  stream(
    argv: Argv,
    onChunk: (bytes: Uint8Array, output: Output) => void | Promise<void>,
    signal: AbortSignal,
    options?: RunOptions,
  ): Promise<number | null>;
}

/** A program that ignores SIGTERM this long after a stop gets SIGKILL. */
export const KILL_GRACE_MS = 5000;

/** Keeps this many characters of the end of stdout; restic summaries come at the end. */
const STDOUT_KEEP = 1_000_000;
const STDERR_KEEP = 8000;

export const bunRunner: Runner = {
  async run(argv, options = {}) {
    try {
      const child = Bun.spawn([...argv], {
        stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
      let timedOut = false;
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            }, options.timeoutMs);
      try {
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (timedOut)
          return {
            code: null,
            stdout: stdout.slice(-STDOUT_KEEP),
            stderr: "command timed out",
            timedOut: true,
          };
        return { code, stdout: stdout.slice(-STDOUT_KEEP), stderr: stderr.slice(-STDERR_KEEP) };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return { code: null, stdout: "", stderr: String(error) };
    }
  },
  /**
   * On POSIX the program leads its own process group. A stop sends SIGTERM to the group, then SIGKILL after
   * `KILL_GRACE_MS`, and stops reading at once, so a program in the background ends too and cannot hold the call.
   * Known limit: Windows has no process groups, so there only the main process ends; revisit with a Job Object when
   * a Windows machine runs programs that start their own.
   */
  async stream(argv, onChunk, signal, options = {}) {
    const posix = process.platform !== "win32";
    const child = Bun.spawn([...argv], {
      stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      detached: posix,
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    const readers = [child.stdout.getReader(), child.stderr.getReader()] as const;
    /** Signals every process of the run. Returns false when none is left. */
    const signalAll = (name: NodeJS.Signals | 0): boolean => {
      try {
        if (posix) process.kill(-child.pid, name);
        else child.kill(name);
        return true;
      } catch {
        return false;
      }
    };
    let kill: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      signalAll("SIGTERM");
      kill = setTimeout(() => signalAll("SIGKILL"), KILL_GRACE_MS);
      // The timer never holds the daemon open.
      kill.unref();
      for (const reader of readers) reader.cancel().catch(() => {});
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    const pump = async (reader: (typeof readers)[number], output: Output) => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          await onChunk(value, output);
        }
      } catch {
        // A stop cancelled the reader.
      }
    };
    try {
      await Promise.all([pump(readers[0], "stdout"), pump(readers[1], "stderr")]);
      return await child.exited;
    } finally {
      signal.removeEventListener("abort", stop);
      // After a stop, a program in the background that ignores SIGTERM keeps the group alive: the timer stays, so
      // SIGKILL still ends it. The group keeps its id reserved until its last process ends.
      if (kill !== undefined && (!posix || !signalAll(0))) clearTimeout(kill);
    }
  },
};

/** Runs a program and throws with the end of its stderr when it fails. Returns stdout. */
export async function must(runner: Runner, what: string, argv: Argv, options?: RunOptions): Promise<string> {
  const ran = await runner.run(argv, options);
  if (ran.code !== 0)
    throw new Error(`${what} failed (${String(ran.code)}): ${ran.stderr.trim().slice(-2000)}`);
  return ran.stdout;
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
