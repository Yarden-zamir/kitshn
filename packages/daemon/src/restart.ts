// K-601: a restart of the daemon by its service manager.
import { spawn, spawnSync } from "node:child_process";
import { leave, replace, rest, stopsForGood } from "./kept.ts";
import { type Platform, WINDOWS_TASKS } from "./service.ts";

/**
 * K-622: the PowerShell that starts the daemon task again. A process that the daemon spawns belongs to the run of the
 * task, and the task ignores a start while that run lasts (`IgnoreNew`). So the waiter runs outside it: WMI creates it
 * as a child of its own service. It waits until the task no longer runs, at most 2 minutes, then starts it.
 * `Get-ScheduledTask` names the state in English on every Windows language, unlike `schtasks /Query`.
 */
export function windowsRestartArgs(task: string = WINDOWS_TASKS.daemon): Array<string> {
  const cut = task.lastIndexOf("\\") + 1;
  const path = task.slice(0, cut).replaceAll("'", "''");
  const name = task.slice(cut).replaceAll("'", "''");
  const waiter = [
    "$end = (Get-Date).AddSeconds(120)",
    `do { Start-Sleep 2; $state = (Get-ScheduledTask -TaskPath '${path}' -TaskName '${name}').State } while ($state -eq 'Running' -and (Get-Date) -lt $end)`,
    `Start-ScheduledTask -TaskPath '${path}' -TaskName '${name}'`,
  ].join("; ");
  const encoded = Buffer.from(waiter, "utf16le").toString("base64");
  const launcher = [
    "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
    `$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded}'; ProcessStartupInformation = $startup }`,
    "exit $made.ReturnValue",
  ].join("; ");
  return ["-NoProfile", "-NonInteractive", "-Command", launcher];
}

/** How long the parts of the daemon have to close before a restart. A service app gets 5 s to end. */
const STOP_MS = 10_000;
/** A long request gets this long to end, while new ones still go through. */
const REST_MS = 10_000;

/** Replaces this process with the program at `file`. Returns only by throwing, when the program could not start. */
export type Exec = (file: string, args: Array<string>) => void;

/**
 * K-601: ends this run so that the daemon starts again from the file at its path.
 *
 * - Linux and macOS: it runs the file in this same process, so the service manager sees no end and does not wait before
 *   the next start (systemd: `RestartSec`), and the listening sockets stay open (kept.ts). A Mac with a service file from
 *   before the launcher (mac-launcher.ts) starts the program itself, and launchd kills the first start of another one,
 *   which it does not do here. If the file cannot run, or ends, the service manager starts it.
 * - Windows (K-622): Task Scheduler does not start an action that ended, so a waiter outside the task starts it again
 *   once this run is over.
 */
export function restartSoon(
  platform: Platform,
  log: (text: string) => void,
  beforeExit?: () => void | Promise<void>,
  exec: Exec = replace,
) {
  if (platform === "win32") {
    const made = spawnSync("powershell.exe", windowsRestartArgs(), {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    if (made.status !== 0) {
      // The time trigger of the task still starts the daemon within 5 minutes.
      log(
        `the task restart through WMI failed (${made.error ? String(made.error) : `exit ${made.status}, ${(made.stdout + made.stderr).trim().slice(-300)}`}); trying schtasks directly`,
      );
      spawn("schtasks", ["/Run", "/TN", WINDOWS_TASKS.daemon], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    } else log("the daemon task starts again once this run is over");
  }
  setTimeout(async () => {
    // Whoever stops the daemon also ends the process, once its parts are closed.
    if (stopsForGood()) return;
    try {
      if (platform !== "win32") {
        await rest(REST_MS);
        await leave();
      }
      const stopped = Promise.resolve(beforeExit?.()).then(() => true);
      const late = new Promise<false>((resolve) => setTimeout(() => resolve(false), STOP_MS));
      // The sockets close first, so a part that never closes would leave a machine that nobody can reach.
      if (!(await Promise.race([stopped, late])))
        log("the daemon did not close in time and starts again anyway");
    } finally {
      if (!stopsForGood()) {
        if (platform !== "win32") {
          try {
            // In the compiled daemon, `argv` holds the runtime and the entry before the words of the command.
            exec(process.execPath, process.argv.slice(2));
          } catch (error) {
            log(`the daemon could not start in place (${String(error)}); the service manager starts it`);
          }
        }
        process.exit(0);
      }
    }
  }, 500);
}
