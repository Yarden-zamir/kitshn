// Preloaded into a job-shim: its disk has room for `FULL_AFTER` bytes of output, and for the end of the program only once
// the file `FULL_UNTIL` is there. As on a real disk, a write takes what fits, and only the next one fails.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

let room = Number(process.env["FULL_AFTER"] ?? "Infinity");
const until = process.env["FULL_UNTIL"];
const full = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
const { writeSync, writeFileSync, existsSync, fstatSync } = fs;
const write = (fd: number, bytes: Uint8Array, start = 0, length = bytes.byteLength - start, at?: number) => {
  // What the shim says to the daemon, and bytes that take the place of others.
  if (fd < 3 || (at !== undefined && at + length <= fstatSync(fd).size))
    return writeSync(fd, bytes, start, length, at);
  if (room === 0) throw full();
  const fits = Math.min(room, length);
  room -= fits;
  return writeSync(fd, bytes, start, fits, at);
};
const now = Date.now.bind(Date);
const clock = process.env["CLOCK"];
/** Its clock is as many milliseconds ahead as the file `CLOCK` says. */
Date.now = () =>
  now() + (clock !== undefined && existsSync(clock) ? Number(fs.readFileSync(clock, "utf8")) : 0);
fs.writeSync = write as typeof fs.writeSync;
fs.writeFileSync = (file, ...rest) => {
  if (until !== undefined && String(file).includes("exit.json") && !existsSync(until)) throw full();
  writeFileSync(file, ...rest);
};
syncBuiltinESMExports();
