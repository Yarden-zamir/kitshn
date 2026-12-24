#!/usr/bin/env node
// The entry of the CLI. `node scripts/build.ts` bundles it to `dist/kitshn.mjs`. A Tab loads only the completion.
import { COMPLETE_COMMAND, quickTab, tabOf } from "./completion.ts";

const argv = process.argv.slice(2);
const isTab = argv[0] === COMPLETE_COMMAND;
const lines = isTab
  ? await quickTab(tabOf(argv, "app"), process.env, () => null, [process.execPath, process.argv[1]!])
  : null;
if (lines !== null) console.log(lines.join("\n"));
else {
  const [{ runCli }, { processIo }] = await Promise.all([import("./cli.ts"), import("./process-io.ts")]);
  const io = processIo();
  process.exitCode = await runCli(argv, io);
  io.close();
}
// A Tab has its answer, so a keychain that still thinks holds no shell.
if (isTab) process.stdout.write("", () => process.exit());
