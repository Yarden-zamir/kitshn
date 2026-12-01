#!/usr/bin/env node
// The entry of the v3 CLI. `scripts/build.ts` builds `src/cli.ts` until the cutover.
import { runCli } from "./cli.ts";

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  write: (bytes) => process.stdout.write(bytes),
});
