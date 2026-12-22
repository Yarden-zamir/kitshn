// The daemon runs only bundled JavaScript. Recipe functions run in a separate Bun or Node process.
export interface CompileJob {
  readonly entry: string;
  readonly bundleOnly: boolean;
  readonly outfile: string;
  readonly define: Record<string, string>;
  /** null selects native AOT. An explicit cross target uses the JIT. */
  readonly target: Bun.Build.CompileTarget | null;
}

const { entry, outfile, define, target, bundleOnly } = (await Bun.stdin.json()) as CompileJob;
const inputs = { entrypoints: [entry], define };
const result = bundleOnly
  ? await Bun.build({ ...inputs, target: "bun" })
  : await Bun.build({
      ...inputs,
      compile: {
        outfile,
        trim: true,
        disallowCodeGenerationFromStrings: "strict",
        ...(target === null ? { aot: true } : { target }),
      },
    });
for (const log of result.logs) console.error(log);
if (!result.success) process.exit(1);
if (bundleOnly) {
  if (result.outputs.length !== 1) throw new Error("Expected one daemon bundle");
  await Bun.write(outfile, result.outputs[0]!);
}
