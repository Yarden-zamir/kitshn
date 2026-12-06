// The argv that starts this binary again, for a job-shim and for `kitshn ssh-shim`. It has a module of its own: the entry
// (main.ts) loads the daemon modules while it runs, and in a compiled binary a module that imports a value of the entry
// can wait for the entry, which waits for it, so the daemon never starts. Import only types from main.ts; a value that
// main.ts and a module both need goes in cli-shared.ts.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

/** The compiled binary alone, or `bun main.ts` in development and tests. */
export function selfCommand(): readonly [string, ...string[]] {
  const runtime = basename(process.execPath).toLowerCase();
  return runtime === "bun" || runtime === "bun.exe"
    ? [process.execPath, fileURLToPath(new URL("./main.ts", import.meta.url))]
    : [process.execPath];
}
