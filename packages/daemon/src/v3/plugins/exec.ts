// The `exec` machine plugin: Path B (docs/v3/architecture.md section 3). Both ops target the `place` card of this
// machine and nothing else; the Worker checks the same, so a grant on any other card never runs a command.
// - `exec.run` runs a command and streams its bytes live over `/connect`.
// - `exec.call` runs a command to its end and answers its exit code, stdout and stderr as JSON, so a plugin on the
//   socket gets them through `call-op`.
// The daemon never stores the output; the kernel keeps one `jobs` row with who, where, the command and the outcome.
import { Schema } from "effect";
import type { MachinePlugin, OpContext } from "../plugin.ts";
import type { Output, RunOptions, Runner } from "../run.ts";
import { Command, Text, decode } from "./common.ts";

/** `exec.call` stops a command after this time, unless the input names another one. */
export const CALL_TIMEOUT_MS = 60_000;
/**
 * The longest `timeoutMs` of `exec.call`. It stays below the time in which the Worker waits for any machine op
 * (`MACHINE_CALL_TIMEOUT_MS`, 10 minutes), so the daemon stops the command and answers before the Worker gives up.
 */
export const CALL_MAX_TIMEOUT_MS = 9 * 60_000;
/** `exec.call` keeps at most this many bytes of stdout and stderr together, so its answer fits in one message. */
export const CALL_OUTPUT_MAX_BYTES = 256 * 1024;
/**
 * The largest `stdin` of an exec op, in UTF-8 bytes. An op input travels as one JSON message: over the Worker
 * WebSocket (32 MiB a message on Cloudflare) and, from a plugin, as one `call-op` line (`MAX_LINE_BYTES`, 1 MiB).
 * Ordinary text escapes to at most twice its size in JSON so it stays under that line (known limit: a payload of
 * mostly control characters escapes up to 6x and can still hit `MAX_LINE_BYTES`; revisit if callers send raw
 * control-heavy text over the plugin socket).
 */
export const STDIN_MAX_BYTES = 256 * 1024;

const Stdin = Schema.String.check(
  Schema.makeFilter((text: string) => Buffer.byteLength(text) <= STDIN_MAX_BYTES, {
    expected: `a stdin of at most ${STDIN_MAX_BYTES} bytes of UTF-8`,
  }),
);

const RunInput = Schema.Struct({
  argv: Command,
  cwd: Schema.NullOr(Text),
  env: Schema.Record(Schema.String, Schema.String),
  /** UTF-8 text for the program's stdin, which closes after it. Without it, the program gets no stdin. At most `STDIN_MAX_BYTES`. */
  stdin: Schema.optionalKey(Stdin),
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

/** Throws unless the op targets the place card of this machine. */
function onMachine(context: OpContext, machineId: string, op: string) {
  if (context.cardId !== machineId)
    throw new Error(
      `${op} runs only on the place card ${machineId} of this machine, not on ${context.cardId ?? "no card"}`,
    );
}

export function execPlugin({
  runner,
  machineId,
}: {
  readonly runner: Runner;
  /** The place id of this machine: the only card that exec ops target. */
  readonly machineId: string;
}): MachinePlugin {
  return {
    name: "exec",
    version: "3.1.0",
    ops: {
      "exec.run": {
        mode: "stream",
        level: "control",
        async run(context, sink) {
          onMachine(context, machineId, "exec.run");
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
          onMachine(context, machineId, "exec.call");
          const input = decode(CallInput, context.input);
          const [program, ...args] = input.argv;
          const timeoutMs = Math.min(input.timeoutMs ?? CALL_TIMEOUT_MS, CALL_MAX_TIMEOUT_MS);
          const timeout = AbortSignal.timeout(timeoutMs);
          // The Worker link can close first: then nobody waits for the answer, so the command stops too.
          const stop = context.signal === undefined ? timeout : AbortSignal.any([timeout, context.signal]);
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
            stop,
            runOptions(input),
          );
          if (context.signal?.aborted)
            throw new Error("the link to kitshn closed, so the command was stopped");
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
