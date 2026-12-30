// The first steps of a daemon start (`v3/main.ts`). K-629: they run before any other module of the daemon loads. Keep this file and its imports small.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { format } from "node:util";
import { replace, stopsForGood } from "./kept.ts";
import { restartSoon } from "./restart.ts";
import type { Platform } from "./service.ts";
import { exitText, readMarker, runGate, writeMarker } from "./update.ts";

/**
 * K-601: whether a program serves this plugin socket. A second daemon would take the sockets and the ports of the
 * first, so it asks before it changes anything. A busy daemon answers late, so the connection alone counts. The file of
 * a daemon that crashed refuses it. The socket that this daemon kept over its own update answers, so `holds` (kept.ts)
 * comes first.
 */
export const isServed = (socket: string) =>
  new Promise<boolean>((resolve) => {
    const client = connect(socket);
    const done = (served: boolean) => {
      client.destroy();
      resolve(served);
    };
    client.on("connect", () => done(true));
    client.on("error", () => done(false));
    // Nothing here may stop a start.
  }).catch(() => false);

/** K-622: the daemon log on Windows keeps at most this much, and one older file. */
const LOG_BYTES = 1024 * 1024;

/**
 * K-622: the task runs the daemon in `conhost --headless`, where its output goes nowhere. So on Windows the daemon
 * also writes it to `daemon.log` in its data folder. On every system, each exit logs its code and its reason, and a
 * crash of a new daemon notes the reason in `update.json`, so its rollback names it (K-629).
 */
export function exitLog(os: Platform, data: string, version: string, log: (text: string) => void) {
  const file = os === "win32" ? join(data, "daemon.log") : null;
  const append = (text: string) => {
    if (!file) return;
    try {
      mkdirSync(data, { recursive: true });
      if (existsSync(file) && statSync(file).size > LOG_BYTES) renameSync(file, `${file}.1`);
      appendFileSync(file, `${text}\n`);
    } catch {
      // A log that cannot be written never stops the daemon.
    }
  };
  let lastError = "";
  for (const level of ["log", "warn", "error"] as const) {
    const write = console[level].bind(console);
    console[level] = (...args: Array<unknown>) => {
      write(...args);
      const text = format(...args);
      if (level === "error") lastError = text;
      append(text);
    };
  }
  /** The update that brought this version, while it can still go back. */
  const trial = () => {
    const marker = readMarker(data, log);
    return marker?.state === "pending" && marker.to === version ? marker : null;
  };
  let crash: string | null = null;
  const crashed = (error: unknown) => {
    crash = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.exit(1);
  };
  process.on("uncaughtException", crashed);
  // One failed request ends only itself: an end here would take every app of the machine along. A version on trial ends.
  process.on("unhandledRejection", (error) =>
    trial() ? crashed(error) : console.error("kitshn: a step failed, and the daemon goes on:", error),
  );
  process.on("exit", (code) => {
    const reason = crash ?? (code === 0 ? "" : lastError);
    append(
      `${new Date().toISOString()} kitshn ${version} exits with code ${code}${reason ? `: ${reason}` : ""}`,
    );
    if (code === 0) return;
    const marker = trial();
    if (!marker) return;
    try {
      writeMarker(data, { ...marker, lastExit: exitText(code, reason) });
    } catch {
      // The gate then rolls back without the reason.
    }
    // The next start counts too, and the third one brings the version before back. Here the callers can wait for it.
    if (os === "win32" || stopsForGood()) return;
    try {
      replace(process.execPath, process.argv.slice(2));
    } catch (error) {
      append(`${String(error)}; the service manager starts it`);
    }
  });
}

/**
 * For work that lasts as long as the daemon. Its end ends the process too, whatever the reason, so the service manager
 * starts it again. Work that a timer starts does not need it, because its next turn starts anew.
 */
export function endsDaemon(name: string, work: Promise<void>, stopping: AbortSignal) {
  const ended = (error: unknown) => {
    if (stopping.aborted) return;
    // Thrown outside of the promise, it is an `uncaughtException`.
    queueMicrotask(() => {
      throw error ?? new Error(`${name} ended.`);
    });
  };
  work.then(ended, ended);
}

/** K-629: returns false when the previous daemon comes back, so this start ends here. */
export async function updateGate(
  os: Platform,
  data: string,
  version: string,
  log: (text: string) => void,
): Promise<boolean> {
  const outcome = await runGate(
    {
      read: () => readMarker(data, log),
      write: (marker) => writeMarker(data, marker),
      exists: existsSync,
      rename: renameSync,
    },
    { binary: process.execPath, version, windows: os === "win32", now: Date.now(), log },
  );
  if (outcome === "start") return true;
  restartSoon(os, log);
  return false;
}
