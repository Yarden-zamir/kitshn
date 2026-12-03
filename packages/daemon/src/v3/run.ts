// The one way daemon v3 runs programs. Plugins and the backup engine take a `Runner`, so tests inject a fake one and
// need no Docker, nftables or restic.

export type Argv = readonly [string, ...string[]];

export interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

/** Which output of a program a chunk of `Runner.stream` comes from. */
export type Output = "stdout" | "stderr";

export interface Runner {
  /** Runs a program to its end and keeps the end of its output. */
  run(argv: Argv, options?: RunOptions): Promise<Ran>;
  /**
   * Runs a program and passes each chunk of its stdout and stderr on; never keeps the bytes. `options.stdin` is
   * written to the program, then its stdin closes. Returns the exit code.
   */
  stream(
    argv: Argv,
    onChunk: (bytes: Uint8Array, output: Output) => void,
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
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, stdout: stdout.slice(-STDOUT_KEEP), stderr: stderr.slice(-STDERR_KEEP) };
    } catch (error) {
      return { code: null, stdout: "", stderr: String(error) };
    }
  },
  /**
   * A stop sends SIGTERM, then SIGKILL after `KILL_GRACE_MS`, and stops reading at once: a grandchild that keeps the
   * pipes open can no longer hold the call. Known limit: such a grandchild keeps running; revisit when the runner
   * starts each program in its own process group.
   */
  async stream(argv, onChunk, signal, options = {}) {
    const child = Bun.spawn([...argv], {
      stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
      stdout: "pipe",
      stderr: "pipe",
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    const readers = [child.stdout.getReader(), child.stderr.getReader()] as const;
    let kill: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      for (const reader of readers) reader.cancel().catch(() => {});
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    const pump = async (reader: (typeof readers)[number], output: Output) => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          onChunk(value, output);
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
      clearTimeout(kill);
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
