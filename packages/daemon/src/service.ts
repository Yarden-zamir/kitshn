import { CLOUDFLARED } from "./cloudflared-pin.ts";
import { copyFileSync, existsSync, statSync, truncateSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

export type Platform = "linux" | "darwin" | "win32";

/**
 * K-621: Windows has no user ids. Its pipe admits only the daemon user, SYSTEM and administrators, so every caller
 * there counts as the daemon user, under this id.
 */
export const WINDOWS_UID = -1;
export const ownUid = () => process.getuid?.() ?? WINDOWS_UID;

/** K-622: the daemon's own cloudflared on Windows, by a name that no other cloudflared on the PC has. */
export const WINDOWS_CLOUDFLARED = "kitshn-cloudflared.exe";

/** K-622: the Task Scheduler folder of the two tasks; the system service "Cloudflared" is not a task, so no clash. */
export const WINDOWS_TASKS = { daemon: "\\kitshn\\daemon", tunnel: "\\kitshn\\tunnel" } as const;

export interface Paths {
  /** Holds the machine token and the tunnel token, mode 0600 (K-602). */
  readonly config: string;
  /** cloudflared and the 30-day sample history (K-606). */
  readonly data: string;
  /** The service file of the platform. */
  readonly service: string;
  /** K-603: the service file of the tunnel, a second user service next to the daemon. */
  readonly tunnelService: string;
  /** K-701: the local socket of the daemon. */
  readonly socket: string;
  /** K-701: the socket for the users in `localUsers`, in a folder of the daemon user that others can pass. */
  readonly sharedSocket: string;
  /** The log file of the daemon; null on Linux, where the user journal keeps it. */
  readonly log: string | null;
  /** The log file of the tunnel: only macOS has one (launchd writes it); Linux uses the journal. */
  readonly tunnelLog: string | null;
}

/** The log files that the macOS LaunchAgents write, in `~/Library/Logs` where Console finds them. */
export const macLogFile = (home: string, service: "daemon" | "tunnel") =>
  join(home, "Library", "Logs", `kitshn-${service}.log`);

/** A log file over this size moves to `<file>.1` when the daemon checks it (`capLogFile`). */
export const LOG_CAP_BYTES = 5_000_000;

/**
 * Keeps a log file that a service manager appends to under `maxBytes`: it copies the file to `<file>.1` and empties it.
 * A rename would not do: launchd keeps the file open and would go on writing into `<file>.1`.
 */
export function capLogFile(file: string, maxBytes = LOG_CAP_BYTES): boolean {
  if (!existsSync(file) || statSync(file).size <= maxBytes) return false;
  copyFileSync(file, `${file}.1`);
  truncateSync(file, 0);
  return true;
}

export function pathsFor(
  platform: Platform,
  env: Record<string, string | undefined>,
  home = homedir(),
  uid = ownUid(),
): Paths {
  if (platform === "win32") {
    // K-623: the user's own local app data; the join gives only the user and SYSTEM access to it.
    const folder = win32.join(env["LOCALAPPDATA"] || win32.join(home, "AppData", "Local"), "kitshn");
    return {
      socket: windowsPipe(env),
      // K-624: no shared pipe for other local users in v1.
      sharedSocket: "",
      config: win32.join(folder, "machine.json"),
      data: folder,
      service: win32.join(folder, "task-daemon.xml"),
      tunnelService: win32.join(folder, "task-tunnel.xml"),
      // K-622: the daemon writes it itself (boot.ts); cloudflared on Windows logs nowhere.
      log: win32.join(folder, "daemon.log"),
      tunnelLog: null,
    };
  }
  if (platform === "darwin") {
    const support = join(home, "Library", "Application Support", "kitshn");
    return {
      socket: join(support, "kitshn.sock"),
      sharedSocket: sharedSocketOf(uid),
      config: join(support, "machine.json"),
      data: support,
      service: join(home, "Library", "LaunchAgents", "com.kitshn.daemon.plist"),
      tunnelService: join(home, "Library", "LaunchAgents", "com.kitshn.tunnel.plist"),
      log: macLogFile(home, "daemon"),
      tunnelLog: macLogFile(home, "tunnel"),
    };
  }
  const config = env["XDG_CONFIG_HOME"] || join(home, ".config");
  const data = env["XDG_DATA_HOME"] || join(home, ".local", "share");
  // systemd sets XDG_RUNTIME_DIR for a user service; a shell without a login session may not.
  const runtime = env["XDG_RUNTIME_DIR"] || `/run/user/${uid}`;
  return {
    socket: join(runtime, "kitshn", "kitshn.sock"),
    sharedSocket: sharedSocketOf(uid),
    config: join(config, "kitshn", "machine.json"),
    data: join(data, "kitshn"),
    service: join(config, "systemd", "user", "kitshn.service"),
    tunnelService: join(config, "systemd", "user", "kitshn-tunnel.service"),
    log: null,
    tunnelLog: null,
  };
}

/** K-621: the named pipe of the daemon of this Windows user. */
export const windowsPipe = (env: Record<string, string | undefined>) =>
  `\\\\.\\pipe\\kitshn-${(env["USERNAME"] || "user").toLowerCase().replaceAll("\\", "-")}`;

/**
 * K-622: a PowerShell command that stops the processes of `image` whose full path is one of `paths` (and whose
 * command line ends with ` <lastArgument>`), never by name alone.
 */
function stopByPath(
  image: string,
  paths: ReadonlyArray<string>,
  lastArgument?: string,
): ReadonlyArray<string> {
  const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
  const argument = lastArgument ? ` -and $_.CommandLine -match ${quote(`\\s${lastArgument}$`)}` : "";
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Get-CimInstance Win32_Process -Filter ${quote(`Name="${image}"`)} | Where-Object { @(${paths.map(quote).join(", ")}) -contains $_.ExecutablePath${argument} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
  ];
}

/**
 * K-622: whether `whoami /groups` shows an elevated token (high or system integrity). Tasks that an elevated
 * window makes carry an access list that the user's normal token cannot use, so the daemon would be denied.
 */
export const windowsElevated = (whoamiGroups: string) =>
  whoamiGroups.includes("S-1-16-12288") || whoamiGroups.includes("S-1-16-16384");

/** K-622: the Windows account of the tasks, as Task Scheduler names it. */
const windowsUser = (env: Record<string, string | undefined>) =>
  env["USERDOMAIN"] ? `${env["USERDOMAIN"]}\\${env["USERNAME"] ?? ""}` : (env["USERNAME"] ?? "");

/**
 * K-622: a Task Scheduler task of the user that starts at logon, with no time limit. `conhost --headless` runs the
 * console program with no window. Task Scheduler does not
 * start an action again after it exits, so a trigger every 5 minutes starts it again; a running one ignores it. The
 * repetition of a logon trigger runs only after the next logon, so a time trigger repeats from the registration on.
 * K-629: a failed run starts again after 1 minute (999 times, the most Task Scheduler allows), so a new daemon that
 * crashes reaches its rollback sooner.
 */
function windowsTask(
  env: Record<string, string | undefined>,
  description: string,
  command: string,
  args: string,
) {
  const user = xml(windowsUser(env));
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${xml(description)}</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
      <Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
    </LogonTrigger>
    <TimeTrigger>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <Hidden>true</Hidden>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>conhost.exe</Command><Arguments>${xml(`--headless "${command}" ${args}`)}</Arguments></Exec>
  </Actions>
</Task>
`;
}

/** K-701: the private socket folder sits in a folder that only its user can pass, so the shared one is in /tmp. */
export const sharedSocketOf = (uid: number) => `/tmp/kitshn-${uid}/kitshn.sock`;
const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * K-601: the script that launchd starts on macOS, in the data folder. After a login, launchd pins the hash of an ad-hoc
 * signed program that it starts and kills the first start of another one, so each update would cost a killed start. It
 * pins no script, and this one stays the same across updates. Login Items shows its file name, so that is `kitshn`.
 */
export const macLauncher = (home: string) =>
  join(home, "Library", "Application Support", "kitshn", "launch", "kitshn");

/** `exec` keeps the process id, so launchd and the permissions of macOS see the daemon itself. */
export const macLauncherText = (binary: string) =>
  `#!/bin/sh\nexec '${binary.replaceAll("'", "'\\''")}' "$@"\n`;

/**
 * K-601: a user service. systemd restarts the daemon after a crash and after `restart` (exit 0); launchd
 * does the same with KeepAlive. A user service needs no root; on Linux it runs without a login only with
 * `loginctl enable-linger`.
 */
export function serviceFile(
  platform: Platform,
  binary: string,
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): string {
  if (platform === "win32") return windowsTask(env, "kitshn daemon", binary, "run");
  if (platform === "darwin") {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.kitshn.daemon</string>
  <key>ProgramArguments</key><array><string>${xml(macLauncher(home))}</string><string>run</string></array>
  <key>StandardOutPath</key><string>${xml(macLogFile(home, "daemon"))}</string>
  <key>StandardErrorPath</key><string>${xml(macLogFile(home, "daemon"))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`;
  }
  return `[Unit]
Description=kitshn daemon
After=network-online.target
Wants=network-online.target

[Service]
ExecStart="${binary}" run
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

/**
 * K-603: the tunnel is its own user service, so a restart or an update of the daemon never stops it. The token
 * stays in a file of the user (`--token-file`), not on the command line.
 */
export function tunnelServiceFile(
  platform: Platform,
  cloudflared: string,
  tokenFile: string,
  env: Record<string, string | undefined> = process.env,
  // K-632: the tunnel's own metrics port, where the daemon reads whether it is connected.
  tunnelArgs: ReadonlyArray<string> = [],
  home = homedir(),
): string {
  // K-622: its own empty config next to the token, so the tunnel never shares a `.cloudflared` config with another
  // cloudflared on the PC.
  if (platform === "win32")
    return windowsTask(
      env,
      "kitshn tunnel (cloudflared)",
      cloudflared,
      `--no-autoupdate --config "${win32.join(win32.dirname(tokenFile), "cloudflared.yml")}" tunnel ${tunnelArgs.join(" ")} run --token-file "${tokenFile}"`,
    );
  if (platform === "darwin") {
    const args = [cloudflared, "--no-autoupdate", "tunnel", ...tunnelArgs, "run", "--token-file", tokenFile];
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.kitshn.tunnel</string>
  <key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>StandardOutPath</key><string>${xml(macLogFile(home, "tunnel"))}</string>
  <key>StandardErrorPath</key><string>${xml(macLogFile(home, "tunnel"))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`;
  }
  return `[Unit]
Description=kitshn tunnel (cloudflared)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart="${cloudflared}" --no-autoupdate tunnel ${tunnelArgs.join(" ")} run --token-file "${tokenFile}"
Restart=always
RestartSec=5
# K-634: cloudflared with --protocol http2 unregisters but does not exit, so the default 90 s stop keeps the tunnel down.
TimeoutStopSec=10

[Install]
WantedBy=default.target
`;
}

/** One step of a service command; `mayFail` for a step whose failure means "already so". */
export interface Step {
  readonly argv: ReadonlyArray<string>;
  readonly mayFail: boolean;
  /** It goes on without its caller: a command that runs in a Session of the daemon ends with the daemon. */
  readonly alone?: true;
}

/** A restart of a running service: `steps`, or `fallback` when a step fails (macOS: an agent that is not loaded). */
export interface Restart {
  readonly steps: ReadonlyArray<Step>;
  readonly fallback: ReadonlyArray<Step>;
}

/**
 * K-603: start (idempotent), restart with a changed service file, stop and read the tunnel service. On macOS a
 * changed plist needs `bootout` and `bootstrap`; `kickstart` would run the old definition. `recover` restarts a
 * stuck cloudflared with the same service file (K-603, tunnel-watchdog.ts).
 */
export function tunnelCommands(
  platform: Platform,
  file: string,
  uid: number,
  env: Record<string, string | undefined> = process.env,
) {
  if (platform === "win32") {
    const name = WINDOWS_TASKS.tunnel;
    const create = { argv: ["schtasks", "/Create", "/TN", name, "/XML", file, "/F"], mayFail: false };
    const run = { argv: ["schtasks", "/Run", "/TN", name], mayFail: false };
    // `/End` ends the task and its conhost but not the program inside, so the process goes too: by its full path,
    // so the tunnel of another user and a system cloudflared stay.
    const end = { argv: ["schtasks", "/End", "/TN", name], mayFail: true };
    const kill = {
      argv: stopByPath(WINDOWS_CLOUDFLARED, [win32.join(win32.dirname(file), WINDOWS_CLOUDFLARED)]),
      mayFail: true,
    };
    return {
      start: [create, { ...run, mayFail: true }],
      restart: [end, kill, create, run],
      recover: { steps: [end, kill, create, run], fallback: [] },
      stop: [end, kill, { argv: ["schtasks", "/Delete", "/TN", name, "/F"], mayFail: true }],
      // The task state of schtasks is in the language of Windows, so the check looks for the process instead.
      // Only this user's processes count; another user's kitshn tunnel is not this one.
      state: [
        "tasklist",
        "/FI",
        `IMAGENAME eq ${WINDOWS_CLOUDFLARED}`,
        "/FI",
        `USERNAME eq ${windowsUser(env)}`,
        "/FO",
        "CSV",
        "/NH",
      ],
    } satisfies Record<string, ReadonlyArray<Step> | ReadonlyArray<string> | Restart>;
  }
  if (platform === "darwin") {
    const bootstrap = { argv: ["launchctl", "bootstrap", `gui/${uid}`, file], mayFail: false };
    const bootout = { argv: ["launchctl", "bootout", `gui/${uid}`, file], mayFail: true };
    return {
      // `bootstrap` fails when the agent is loaded already.
      start: [{ ...bootstrap, mayFail: true }],
      restart: [bootout, bootstrap],
      // `kickstart` fails for an agent that is not loaded, which `bootstrap` loads and starts.
      recover: {
        steps: [{ argv: ["launchctl", "kickstart", "-k", `gui/${uid}/com.kitshn.tunnel`], mayFail: false }],
        fallback: [bootstrap],
      },
      stop: [bootout],
      state: ["launchctl", "print", `gui/${uid}/com.kitshn.tunnel`],
    } satisfies Record<string, ReadonlyArray<Step> | ReadonlyArray<string> | Restart>;
  }
  const reload = { argv: ["systemctl", "--user", "daemon-reload"], mayFail: false };
  return {
    start: [
      reload,
      { argv: ["systemctl", "--user", "enable", "--now", "kitshn-tunnel.service"], mayFail: false },
    ],
    restart: [
      reload,
      { argv: ["systemctl", "--user", "enable", "kitshn-tunnel.service"], mayFail: false },
      { argv: ["systemctl", "--user", "restart", "kitshn-tunnel.service"], mayFail: false },
    ],
    recover: {
      steps: [{ argv: ["systemctl", "--user", "restart", "kitshn-tunnel.service"], mayFail: false }],
      fallback: [],
    },
    stop: [{ argv: ["systemctl", "--user", "disable", "--now", "kitshn-tunnel.service"], mayFail: true }],
    state: ["systemctl", "--user", "is-active", "kitshn-tunnel.service"],
  } satisfies Record<string, ReadonlyArray<Step> | ReadonlyArray<string> | Restart>;
}

/** K-605: the tunnel state for the status report, from the output of the state command. */
export function tunnelStateOf(platform: Platform, output: string): "starting" | "running" | "stopped" {
  if (platform === "darwin") return output.includes("state = running") ? "running" : "stopped";
  if (platform === "win32") return output.includes(`"${WINDOWS_CLOUDFLARED}"`) ? "running" : "stopped";
  const state = output.trim();
  if (state === "active") return "running";
  return state === "activating" || state === "reloading" ? "starting" : "stopped";
}

/** The commands that start and stop the service of the platform. */
export function serviceCommands(platform: Platform, file: string, uid: number, binary = process.execPath) {
  if (platform === "win32") {
    const name = WINDOWS_TASKS.daemon;
    return {
      start: [
        ["schtasks", "/Create", "/TN", name, "/XML", file, "/F"],
        ["schtasks", "/Run", "/TN", name],
      ],
      // `/End` leaves the program inside conhost running. The daemon is this binary with `run`; a kitshn command,
      // such as this `service install`, has other arguments and keeps running.
      stop: [
        ["schtasks", "/End", "/TN", name],
        stopByPath(win32.basename(binary), [binary], "run"),
        ["schtasks", "/Delete", "/TN", name, "/F"],
      ],
    };
  }
  if (platform === "darwin") {
    return {
      start: [["launchctl", "bootstrap", `gui/${uid}`, file]],
      stop: [["launchctl", "bootout", `gui/${uid}`, file]],
    };
  }
  return {
    start: [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "kitshn.service"],
    ],
    stop: [
      ["systemctl", "--user", "disable", "--now", "kitshn.service"],
      ["systemctl", "--user", "daemon-reload"],
    ],
  };
}

/**
 * Restarts the daemon of the domain `$0`. After the plist `$1` changed, launchd can refuse each start of the program
 * with 78 (EX_CONFIG), and `kickstart` still ends with 0. Only then, or when the service is not loaded, this loads the
 * file again. After any other failure launchd starts the program again by itself, and with a file that cannot load,
 * `bootout` would take the daemon away for good.
 */
const MAC_RESTART = `launchctl kickstart -k "$0/com.kitshn.daemon"
sleep 3
state=$(launchctl print "$0/com.kitshn.daemon" || echo "last exit code = 78")
case $state in *"state = running"*) exit 0 ;; *"last exit code = 78"*) ;; *) exit 0 ;; esac
plutil -lint -s "$1" || exit 1
launchctl bootout "$0/com.kitshn.daemon"
for try in 1 2 3 4 5 6 7 8 9 10; do
  launchctl bootstrap "$0" "$1" && exit 0
  sleep 1
done
exit 1`;

/** `kitshn service restart`: the steps that restart the daemon service. */
export function serviceRestart(
  platform: Platform,
  file: string,
  uid: number,
  binary = process.execPath,
): ReadonlyArray<Step> {
  if (platform === "win32") {
    const name = WINDOWS_TASKS.daemon;
    return [
      { argv: ["schtasks", "/End", "/TN", name], mayFail: true },
      { argv: stopByPath(win32.basename(binary), [binary], "run"), mayFail: true },
      { argv: ["schtasks", "/Run", "/TN", name], mayFail: false },
    ];
  }
  if (platform === "darwin")
    return [{ argv: ["/bin/sh", "-c", MAC_RESTART, `gui/${uid}`, file], mayFail: false, alone: true }];
  return [{ argv: ["systemctl", "--user", "restart", "kitshn.service"], mayFail: false }];
}

export interface LogOptions {
  readonly tunnel: boolean;
  readonly follow: boolean;
  readonly lines: number;
}

/**
 * `kitshn service logs`: the command that shows the daemon (or tunnel) log, or a reason when the platform keeps none.
 * Linux reads the user journal; macOS and Windows read the files of `Paths`.
 */
export function serviceLogs(
  platform: Platform,
  paths: Pick<Paths, "log" | "tunnelLog">,
  options: LogOptions,
): { readonly argv: ReadonlyArray<string> } | { readonly reason: string } {
  const lines = String(options.lines);
  if (platform === "linux")
    return {
      argv: [
        "journalctl",
        "--user",
        "-u",
        options.tunnel ? "kitshn-tunnel.service" : "kitshn.service",
        "-n",
        lines,
        "--no-pager",
        ...(options.follow ? ["-f"] : []),
      ],
    };
  const file = options.tunnel ? paths.tunnelLog : paths.log;
  if (file === null) return { reason: "the tunnel keeps no log file on Windows." };
  if (platform === "win32") {
    const quoted = `'${file.replaceAll("'", "''")}'`;
    return {
      argv: [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-Content -LiteralPath ${quoted} -Tail ${lines}${options.follow ? " -Wait" : ""}`,
      ],
    };
  }
  return { argv: ["tail", "-n", lines, ...(options.follow ? ["-F"] : []), file] };
}

/** The cloudflared download for this platform (K-603). The daemon never uses another program's copy. */
export function cloudflaredUrl(
  platform: Platform,
  arch: string,
): { url: string; archive: boolean; sha256: string } {
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  if (!cpu) throw new Error(`kitshn has no cloudflared for the CPU ${arch}.`);
  const archive = platform === "darwin";
  const os = platform === "win32" ? "windows" : platform;
  const name = `cloudflared-${os}-${cpu}${archive ? ".tgz" : platform === "win32" ? ".exe" : ""}`;
  const { version, sha256 } = CLOUDFLARED;
  if (!Object.hasOwn(sha256, name))
    throw new Error(`kitshn has no cloudflared for ${os} on the CPU ${arch}.`);
  return {
    url: `https://github.com/cloudflare/cloudflared/releases/download/${version}/${name}`,
    archive,
    sha256: sha256[name as keyof typeof sha256],
  };
}

/** K-617: where kitshn releases live. Each release edge-<version> holds the daemons and SHA256SUMS. */
export const RELEASES = "https://github.com/Yarden-zamir/kitshn/releases/download";

/** K-617: how long a daemon waits for the files of its release before the update fails. */
const RELEASE_WAIT_MS = 10 * 60_000;
/** K-617: a release file that is missing gets a try every 30 seconds, for RELEASE_WAIT_MS. */
const RELEASE_RETRY_MS = 30_000;
const RELEASE_TRIES = RELEASE_WAIT_MS / RELEASE_RETRY_MS + 1;
/** K-617: a try that gets no answer in this time counts as failed, so one hung connection never stalls the wait. */
const RELEASE_ANSWER_MS = 20_000;

/** K-617: the GitHub API of the same releases. It can work while RELEASES fails: 504 for hours on 2026-11-08. */
const RELEASE_API = "https://api.github.com/repos/Yarden-zamir/kitshn/releases";

type ReleaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

interface ReleaseIo {
  readonly fetch: ReleaseFetch;
  readonly sleep: (ms: number) => Promise<void>;
}

const realIo: ReleaseIo = {
  // Only the answer has the time limit: the body of a daemon can take longer on a slow link.
  fetch: async (url, init) => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`no answer in ${RELEASE_ANSWER_MS / 1000} seconds`)),
      RELEASE_ANSWER_MS,
    );
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The API address of the asset `name` in a release that the GitHub API answered, or null. */
function assetAddress(release: unknown, name: string): string | null {
  if (
    typeof release !== "object" ||
    release === null ||
    !("assets" in release) ||
    !Array.isArray(release.assets)
  )
    throw new Error("the GitHub API answered a release with no asset list");
  const assets: ReadonlyArray<unknown> = release.assets;
  for (const asset of assets)
    if (typeof asset === "object" && asset !== null && "name" in asset && "url" in asset)
      if (asset.name === name && typeof asset.url === "string") return asset.url;
  return null;
}

/**
 * K-617: one file of edge-<version>. When the download address gives no answer or a 5xx, the file comes through the
 * GitHub API. A 404 goes back as it is: the file is not uploaded yet.
 */
// The API allows 60 calls per hour per address without a token, and a 10-minute wait for 2 files can use 84.
// A call over the limit fails like any other try. Revisit when several machines update from one address.
export async function releaseFile(version: string, name: string, get: ReleaseFetch): Promise<Response> {
  const direct = await get(`${RELEASES}/edge-${version}/${name}`).catch((error: unknown) => String(error));
  if (typeof direct !== "string" && direct.status < 500) return direct;
  if (typeof direct !== "string") await direct.body?.cancel();
  const failed = typeof direct === "string" ? direct : `HTTP ${direct.status}`;
  const headers = { "user-agent": "kitshn", "x-github-api-version": "2022-11-28" };
  const release = await get(`${RELEASE_API}/tags/edge-${version}`, {
    headers: { ...headers, accept: "application/vnd.github+json" },
  });
  if (!release.ok) {
    await release.body?.cancel();
    throw new Error(`${failed}, and HTTP ${release.status} from the GitHub API`);
  }
  const address = assetAddress(await release.json(), name);
  if (!address) throw new Error(`${failed}, and the GitHub API lists no ${name}`);
  return get(address, { headers: { ...headers, accept: "application/octet-stream" } });
}

/**
 * K-617: the files of edge-<version>, in the order of `names`. A Worker can go live before the release workflow
 * uploads them, and GitHub can fail for a moment, so a missing file is not ready yet: the download waits and tries
 * again. It gives up only after all tries.
 */
export async function releaseFiles(
  version: string,
  names: ReadonlyArray<string>,
  log: (line: string) => void,
  io: ReleaseIo = realIo,
): Promise<
  | { readonly ok: true; readonly responses: ReadonlyArray<Response> }
  | { readonly ok: false; readonly reason: string }
> {
  let missing = "";
  for (let attempt = 1; attempt <= RELEASE_TRIES; attempt++) {
    const answers = await Promise.all(
      names.map((name) => releaseFile(version, name, io.fetch).catch((error: unknown) => String(error))),
    );
    const responses = answers.filter((answer) => answer instanceof Response);
    if (responses.length === names.length && responses.every((response) => response.ok))
      return { ok: true, responses };
    for (const response of responses) await response.body?.cancel();
    missing = names
      .flatMap((name, index) => {
        const answer = answers[index];
        if (answer instanceof Response) return answer.ok ? [] : [`${name} (HTTP ${answer.status})`];
        return [`${name} (${answer})`];
      })
      .join(", ");
    if (attempt === RELEASE_TRIES) break;
    log(
      `update: try ${attempt}/${RELEASE_TRIES} of edge-${version} found no ${missing}; next try in 30 seconds`,
    );
    await io.sleep(RELEASE_RETRY_MS);
  }
  return {
    ok: false,
    reason: `The release edge-${version} has no ${missing} after ${RELEASE_WAIT_MS / 60_000} minutes.`,
  };
}

/** The daemon file of a platform in a release. */
export function releaseAsset(platform: Platform, arch: string): string {
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (!cpu) throw new Error(`kitshn has no daemon for the CPU ${arch}.`);
  // K-620: only x64 on Windows; revisit when a Windows arm64 machine joins.
  if (platform === "win32") {
    if (cpu !== "x64") throw new Error(`kitshn has no Windows daemon for the CPU ${arch}.`);
    return "kitshn-windows-x64.exe";
  }
  return `kitshn-${platform}-${cpu}`;
}

/** The hash that SHA256SUMS (the output of sha256sum) lists for one file, or null. */
export function expectedHash(sums: string, file: string): string | null {
  for (const line of sums.split("\n")) {
    const [hash, name] = line.trim().split(/\s+\*?/);
    if (name === file && hash && /^[0-9a-f]{64}$/.test(hash)) return hash;
  }
  return null;
}

/**
 * K-1714: the one stable answer that marks kitshn 2 or 3 for tools that pick a `kitshn` binary. KitSHn 1 has no
 * `version --json`, so its failure or another answer marks it. Fields are only added, never renamed. `protocol` is
 * the protocol of this binary (K-724); a kitshn 2 binary before it omits it, which reads as 2.0.0.
 */
export const versionJson = (version: string, protocol: string, generation: 2 | 3) =>
  JSON.stringify({ product: "kitshn", generation, version, protocol });
