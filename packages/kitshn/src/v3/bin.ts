#!/usr/bin/env node
// The entry of the CLI. `node scripts/build.ts` bundles it to `dist/kitshn.mjs`.
import { runCli } from "./cli.ts";
import { processIo } from "./process-io.ts";

const io = processIo();
process.exitCode = await runCli(process.argv.slice(2), io);
io.close();
