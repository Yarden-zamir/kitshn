// The source of the `kitshn` module that a recipe imports, when the build carries it. On Node and in tests it reads
// none: `runtimeModule` (evaluate.ts) reads `src/index.ts` from the disk. Bun takes recipe-runtime.bun.ts instead
// (the `bun` condition of `#recipe-runtime` in package.json).
export const RECIPE_RUNTIME_SOURCE: string | null = null;
