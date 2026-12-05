#!/usr/bin/env node
// The entry of the CLI. `node scripts/build.ts` bundles it to `dist/kitshn.mjs`.
import { text } from "node:stream/consumers";
import { runCli } from "./cli.ts";

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  write: (bytes) => process.stdout.write(bytes),
  stdin: () => text(process.stdin),
});
