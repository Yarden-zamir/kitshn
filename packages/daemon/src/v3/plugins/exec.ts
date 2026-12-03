// The `exec` machine plugin: Path B (docs/v3/architecture.md section 3). `exec.run` on the `place` card runs a
// command and streams its bytes live over `/connect`. The daemon never stores the output; the kernel keeps one
// `jobs` row with who, where, the command and the outcome.
import { Schema } from "effect";
import type { MachinePlugin } from "../plugin.ts";
import type { Runner } from "../run.ts";
import { Command, Text, decode } from "./common.ts";

const RunInput = Schema.Struct({
  argv: Command,
  cwd: Schema.NullOr(Text),
  env: Schema.Record(Schema.String, Schema.String),
});

export function execPlugin({ runner }: { readonly runner: Runner }): MachinePlugin {
  return {
    name: "exec",
    version: "3.0.0",
    ops: {
      "exec.run": {
        mode: "stream",
        level: "control",
        async run(context, sink) {
          const input = decode(RunInput, context.input);
          const [program, ...args] = input.argv;
          const code = await runner.stream([program!, ...args], sink.write, sink.signal, {
            env: input.env,
            ...(input.cwd === null ? {} : { cwd: input.cwd }),
          });
          // The viewer left: the run was stopped on purpose, so the code says nothing.
          if (sink.signal.aborted) return;
          if (code !== 0) throw new Error(`the command exited with ${String(code)}`);
        },
      },
    },
  };
}
