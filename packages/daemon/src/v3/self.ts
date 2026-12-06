// The argv that starts this binary again, for a job-shim and for `kitshn ssh-shim`. It has a module of its own: the entry
// (main.ts) awaits the daemon modules at its top level, and in a compiled binary a module that imports a value of the
// entry waits for the entry, which waits for it, so the daemon never starts. Import only types from main.ts.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

/** The compiled binary alone, or `bun main.ts` in development and tests. */
export function selfCommand(): readonly [string, ...string[]] {
  const runtime = basename(process.execPath).toLowerCase();
  return runtime === "bun" || runtime === "bun.exe"
    ? [process.execPath, fileURLToPath(new URL("./main.ts", import.meta.url))]
    : [process.execPath];
}
