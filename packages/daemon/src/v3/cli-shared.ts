// What the entry (main.ts) shares with the modules that it loads. A module that main.ts loads imports only types from
// main.ts (self.ts says why), so the values that both need live here.
import { posix } from "node:path";
import type { Platform } from "../service.ts";

/** The plugin socket of a daemon that no flag or variable names: `plugins.sock` in `data`, or a pipe on Windows. */
export const defaultPluginSocket = (os: Platform, data: string) =>
  os === "win32" ? "\\\\.\\pipe\\kitshn-plugins" : posix.join(data, "plugins.sock");
