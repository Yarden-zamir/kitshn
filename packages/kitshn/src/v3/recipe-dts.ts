// The `.d.ts` of the `kitshn` module, when the build carries it. On Node and in tests there is none: recipe-cli.ts
// builds it from the source. Bun takes recipe-dts.bun.ts instead (the `bun` condition of `#recipe-dts` in package.json).
export const RECIPE_DTS: string | null = null;
