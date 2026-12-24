// The first steps of a daemon start (`v3/main.ts`). K-629: they run before any other module of the daemon loads. Keep this file and its imports small.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { format } from "node:util";
import { restartSoon } from "./restart.ts";
import type { Platform } from "./service.ts";
import { exitText, readMarker, runGate, writeMarker } from "./update.ts";

/** How long a daemon takes at most to answer `status`: it pings kitshn first (`STATUS_PING_MS` of daemon.ts). */
const ANSWER_MS = 4000;

/**
 * K-601: whether a daemon serves this plugin socket. A second one would take the sockets and the ports of the first, so
 * it asks before it changes anything. A file that nobody serves, or a program that stays silent, is no daemon.
 */
export const serves = (socket: string, timeoutMs = ANSWER_MS) =>
  new Promise<boolean>((resolve) => {
    const client = connect(socket);
    const done = (answered: boolean) => {
      clearTimeout(timer);
      client.destroy();
      resolve(answered);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    client.on("connect", () => client.write(`${JSON.stringify({ type: "status", id: "status" })}\n`));
    client.on("data", () => done(true));
    client.on("error", () => done(false));
    client.on("close", () => done(false));
    // Nothing here may stop a start.
  }).catch(() => false);

/** When a daemon made its socket: each start makes a new one. null: no file, as for a pipe of Windows. */
export const socketMade = (os: Platform, socket: string) =>
  os === "win32" ? null : (statSync(socket, { throwIfNoEntry: false })?.ctimeMs ?? null);

/** Waits for the daemon after a restart. `made`: `socketMade` from before it, so the old daemon does not count. */
export async function comesBack(os: Platform, socket: string, made: number | null, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  do {
    if ((made === null || socketMade(os, socket) !== made) && (await serves(socket))) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < end);
  return false;
}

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
  let crash: string | null = null;
  const crashed = (error: unknown) => {
    crash = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.exit(1);
  };
  process.on("uncaughtException", crashed);
  process.on("unhandledRejection", crashed);
  process.on("exit", (code) => {
    const reason = crash ?? (code === 0 ? "" : lastError);
    append(
      `${new Date().toISOString()} kitshn ${version} exits with code ${code}${reason ? `: ${reason}` : ""}`,
    );
    if (code === 0) return;
    const marker = readMarker(data, log);
    if (marker?.state !== "pending" || marker.to !== version) return;
    try {
      writeMarker(data, { ...marker, lastExit: exitText(code, reason) });
    } catch {
      // The gate then rolls back without the reason.
    }
  });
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
