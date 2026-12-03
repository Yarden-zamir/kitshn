// The daemon binary starts here. K-629: the update gate of `kitshn run` runs before any other module of the daemon
// loads, so a release that crashes while it loads or starts still rolls back. Keep this file and its imports small.
import { platform } from "node:os";
import { exitLog, updateGate } from "./boot.ts";
import { pathsFor } from "./service.ts";

declare const KITSHN_VERSION: string;
const VERSION = typeof KITSHN_VERSION === "string" ? KITSHN_VERSION : "dev";
const log = (text: string) => console.log(`${new Date().toISOString()} ${text}`);

async function start() {
  const os = platform();
  // main.ts refuses another system with its own message.
  if (process.argv[2] !== "run" || (os !== "linux" && os !== "darwin" && os !== "win32")) return true;
  const data = pathsFor(os, process.env).data;
  exitLog(os, data, VERSION, log);
  log(`kitshn ${VERSION} starts (${process.execPath})`);
  return updateGate(os, data, VERSION, log);
}

if (await start()) await import("./main.ts");
