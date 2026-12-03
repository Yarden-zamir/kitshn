// The `exec` machine plugin: Path B (docs/v3/architecture.md section 3). Both ops target the `place` card.
// - `exec.run` runs a command and streams its bytes live over `/connect`.
// - `exec.call` runs a command to its end and answers its exit code, stdout and stderr as JSON, so a plugin on the
//   socket gets them through `call-op`.
// The daemon never stores the output; the kernel keeps one `jobs` row with who, where, the command and the outcome.
import { Schema } from "effect";
import type { MachinePlugin } from "../plugin.ts";
import type { Output, RunOptions, Runner } from "../run.ts";
import { Command, Text, decode } from "./common.ts";

/** `exec.call` stops a command after this time, unless the input names another one. */
export const CALL_TIMEOUT_MS = 60_000;
/** The longest `timeoutMs` of `exec.call`: the time in which the Worker waits for any machine op. */
export const CALL_MAX_TIMEOUT_MS = 10 * 60_000;
/** `exec.call` keeps at most this many bytes of stdout and stderr together, so its answer fits in one message. */
export const CALL_OUTPUT_MAX_BYTES = 256 * 1024;

const RunInput = Schema.Struct({
  argv: Command,
  cwd: Schema.NullOr(Text),
  env: Schema.Record(Schema.String, Schema.String),
  /** UTF-8 text for the program's stdin, which closes after it. Without it, the program gets no stdin. */
  stdin: Schema.optionalKey(Schema.String),
});

const CallInput = Schema.Struct({
  ...RunInput.fields,
  /** At most `CALL_MAX_TIMEOUT_MS`; a longer one is cut to it. */
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});

/** What `exec.call` answers. `truncated`: the output was longer than `CALL_OUTPUT_MAX_BYTES`, so its end is gone. */
export interface CallOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

const runOptions = (input: typeof RunInput.Type): RunOptions => ({
  env: input.env,
  ...(input.cwd === null ? {} : { cwd: input.cwd }),
  ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
});

export function execPlugin({ runner }: { readonly runner: Runner }): MachinePlugin {
  return {
    name: "exec",
    version: "3.1.0",
    ops: {
      "exec.run": {
        mode: "stream",
        level: "control",
        async run(context, sink) {
          const input = decode(RunInput, context.input);
          const [program, ...args] = input.argv;
          const code = await runner.stream([program!, ...args], sink.write, sink.signal, runOptions(input));
          // The viewer left: the run was stopped on purpose, so the code says nothing.
          if (sink.signal.aborted) return;
          if (code !== 0) throw new Error(`the command exited with ${String(code)}`);
        },
      },
      "exec.call": {
        mode: "call",
        level: "control",
        async run(context): Promise<CallOutput> {
          const input = decode(CallInput, context.input);
          const [program, ...args] = input.argv;
          const timeoutMs = Math.min(input.timeoutMs ?? CALL_TIMEOUT_MS, CALL_MAX_TIMEOUT_MS);
          const timeout = AbortSignal.timeout(timeoutMs);
          const kept: Record<Output, Uint8Array[]> = { stdout: [], stderr: [] };
          let keptBytes = 0;
          let truncated = false;
          const code = await runner.stream(
            [program!, ...args],
            (bytes, output) => {
              const room = CALL_OUTPUT_MAX_BYTES - keptBytes;
              if (bytes.byteLength > room) truncated = true;
              if (room <= 0) return;
              const part = bytes.slice(0, room);
              kept[output].push(part);
              keptBytes += part.byteLength;
            },
            timeout,
            runOptions(input),
          );
          if (timeout.aborted)
            throw new Error(`the command ran longer than ${timeoutMs} ms, so it was stopped`);
          if (code === null) throw new Error("the command ended with no exit code");
          // A cut can split a character; the decoder puts U+FFFD in its place.
          const text = (output: Output) => new TextDecoder().decode(Buffer.concat(kept[output]));
          return { exitCode: code, stdout: text("stdout"), stderr: text("stderr"), truncated };
        },
      },
    },
  };
}
