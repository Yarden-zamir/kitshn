#!/usr/bin/env node
// The entry of `kitshn-ssh`. `node scripts/build.ts` bundles it to `dist/kitshn-ssh.mjs`.
import { processIo } from "./process-io.ts";
import { runSshShim } from "./ssh-shim.ts";

const io = processIo();
process.exitCode = await runSshShim(process.argv.slice(2), io);
io.close();
