// A Bun macro: Bun runs it while it builds and puts the string that it returns into the bundle.
import { readFileSync } from "node:fs";

/** The text of `src/index.ts`, the `kitshn` module that a recipe imports. */
export const indexSource = (): string => readFileSync(new URL("../index.ts", import.meta.url), "utf8");
