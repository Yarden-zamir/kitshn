// A compiled Bun binary, such as the daemon, holds no `src/index.ts` beside it: its `import.meta.url` is a virtual
// `/$bunfs/` path. So Bun puts the text of the module into the build with a macro. Node and vitest have no macros,
// which is why only the `bun` condition of `#recipe-runtime` names this file.
import { indexSource } from "./recipe-runtime.macro.ts" with { type: "macro" };

export const RECIPE_RUNTIME_SOURCE: string | null = indexSource();
