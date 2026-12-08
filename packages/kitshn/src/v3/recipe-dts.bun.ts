// A compiled Bun binary, such as the daemon, has no tsc and no source beside it (its `import.meta.url` is a virtual
// `/$bunfs/` path). So Bun puts the declarations into the build with a macro. Node and vitest have no macros, which is
// why only the `bun` condition of `#recipe-dts` names this file.
import { buildRecipeDeclarations } from "./recipe-dts.macro.ts" with { type: "macro" };

export const RECIPE_DTS: string | null = buildRecipeDeclarations();
