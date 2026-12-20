// The daemon runs only bundled JavaScript. Recipe functions run in a separate Bun or Node process.
export interface CompileJob {
  readonly entry: string;
  readonly outfile: string;
  readonly define: Record<string, string>;
  /** null selects native AOT. An explicit cross target uses the JIT. */
  readonly target: Bun.Build.CompileTarget | null;
}

const { entry, outfile, define, target } = (await Bun.stdin.json()) as CompileJob;
const result = await Bun.build({
  entrypoints: [entry],
  define,
  compile: {
    outfile,
    trim: true,
    disallowCodeGenerationFromStrings: "strict",
    ...(target === null ? { aot: true } : { target }),
  },
});
for (const log of result.logs) console.error(String(log));
if (!result.success) process.exit(1);
