// The commands that set a machine up: `kitshn join`, `rekey`, `service`, `skill`, `servers` and `ssh install`. They read
// process.argv themselves and load only when one of them runs, so `kitshn run` keeps its small start (K-629).
import {
  fingerprintOf,
  newMachineKey,
  openJoin,
  type JoinSecrets,
  type MachinePrivateKey,
} from "@kitshn/core/machine";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, homedir, platform as osPlatform } from "node:os";
import { dirname, join } from "node:path";
import { replaceFile, writeMacLauncher } from "../mac-launcher.ts";
import {
  bindMetricsPort,
  chooseMetricsPort,
  clearTunnelRemoved,
  pinArgs,
  readPin,
  unlessTunnelRemoved,
} from "../pin.ts";
import { scanServers, serverTable } from "../servers.ts";
import {
  type Platform,
  WINDOWS_CLOUDFLARED,
  cloudflaredUrl,
  macLauncher,
  ownUid,
  pathsFor,
  serviceCommands,
  serviceFile,
  serviceLogs,
  serviceRestart,
  tunnelCommands,
  tunnelServiceFile,
  tunnelStateOf,
  windowsElevated,
} from "../service.ts";
import { overview } from "kitshn/help";
import { fetchSkill, showSkill } from "kitshn/skill";
import { checkSkill, globalSkillPaths, installGlobalSkill, installRepoSkill } from "../skill.ts";
import { ownSid } from "../winpipe.ts";
import { runningV3Daemon } from "./machine-cli.ts";
import type { SetupCommand } from "./main.ts";
import { sshInstall } from "./ssh.ts";

const platform = ((): Platform => {
  const value = osPlatform();
  if (value === "linux" || value === "darwin" || value === "win32") return value;
  throw new Error(`kitshn runs on Linux, macOS and Windows (K-601), not on ${value}.`);
})();
const paths = pathsFor(platform, process.env);

const log = (text: string) => console.log(`${new Date().toISOString()} ${text}`);

/** C6 of the UX audit: bad arguments exit 2, with the next step. */
function usage(text: string): never {
  console.error(`kitshn: ${text}`);
  process.exit(2);
}

function fail(text: string): never {
  console.error(`kitshn: ${text}`);
  process.exit(1);
}

function readConfig(): JoinSecrets {
  if (!existsSync(paths.config))
    fail(`this machine has not joined yet. Run: kitshn join <code> --server <address>`);
  return JSON.parse(readFileSync(paths.config, "utf8")) as JoinSecrets;
}

/**
 * K-1702: the private half of the machine key lives next to `machine.json`, mode 0600 in a folder with mode
 * 0700.
 */
const keyFile = join(dirname(paths.config), "machine.key");
/** K-1703, K-1706: a key from a join or rekey code waits here until kitshn takes it. */
const codeKeyFile = `${keyFile}.rekey`;

/** Writes a key through a rename, so a stop never leaves half a key. */
function writeKey(file: string, key: MachinePrivateKey) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(key)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * K-602, K-1703: trades the join code and the public half of a new machine key for the machine secrets, and saves
 * both for the daemon user only.
 */
async function joinCommand(code: string | undefined, server: string | undefined) {
  if (!code || !server)
    usage(
      "join needs the code of the join panel and the server:\n  kitshn join <code> --server https://kitshn.example.com",
    );
  // K-623: Windows ignores file modes, so before the key goes in, only the user and SYSTEM get the folder, with no
  // inherited access.
  if (platform === "win32") {
    mkdirSync(dirname(paths.config), { recursive: true });
    // SIDs, not names: SYSTEM has another name in some languages, and a bare user name can match a domain account.
    const sid = ownSid();
    if (sid === null) fail("kitshn cannot read the SID of this Windows account (K-623).");
    const grant = spawnSync(
      "icacls",
      [
        dirname(paths.config),
        "/inheritance:r",
        "/grant:r",
        `*${sid}:(OI)(CI)F`,
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
      ],
      { encoding: "utf8", windowsHide: true },
    );
    if (grant.status !== 0)
      fail(`icacls could not protect ${dirname(paths.config)}: ${grant.stdout}${grant.stderr}`);
  }
  // K-1703: the key pair comes first, in machine.key.rekey before kitshn stores its public half, so a wrong code
  // never replaces a valid key. The next challenge that names it promotes it.
  const key = await newMachineKey();
  writeKey(codeKeyFile, key);
  const response = await fetch(new URL("/join/exchange", server), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, publicKey: key.x }),
  });
  const body = (await response.json().catch(() => null)) as {
    iv?: string;
    sealed?: string;
    error?: string;
  } | null;
  if (!response.ok || !body?.iv || !body.sealed) {
    rmSync(codeKeyFile, { force: true });
    fail(body?.error ?? `the server answered ${response.status}.`);
  }
  const secrets = await openJoin(code, { iv: body.iv, sealed: body.sealed });
  mkdirSync(dirname(paths.config), { recursive: true, mode: 0o700 });
  // An older file can have looser permissions; tighten them before the secrets go in.
  if (existsSync(paths.config)) chmodSync(paths.config, 0o600);
  writeFileSync(paths.config, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  renameSync(codeKeyFile, keyFile);
  clearTunnelRemoved(paths.data);
  console.log(`Joined as machine ${secrets.machineId} with the key ${await fingerprintOf(key.x)}.`);
}

/**
 * K-1706, K-1708: trades a key code for a new key. Only the daemon's own connection to kitshn changes; the tunnel
 * and the apps keep serving. A stopped daemon signs with the new `machine.key` when it starts.
 */
async function rekeyCommand(code: string | undefined) {
  if (!code) usage("rekey needs the key code of the machine panel:\n  kitshn rekey <code>");
  const config = readConfig();
  // In its own file before kitshn stores its public half, so a failed write cannot lock the machine out, a wrong
  // code cannot replace a valid key, and a rotation or a reconnect never touches it. The next challenge that
  // names it promotes it.
  const key = await newMachineKey();
  writeKey(codeKeyFile, key);
  const response = await fetch(new URL("/join/rekey", config.server), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, machineId: config.machineId, publicKey: key.x }),
  });
  const body = (await response.json().catch(() => null)) as { fingerprint?: string; error?: string } | null;
  if (!response.ok || !body?.fingerprint) {
    rmSync(codeKeyFile, { force: true });
    fail(body?.error ?? `the server answered ${response.status}.`);
  }
  // A running daemon promotes machine.key.rekey itself (`signingKey`) when the next challenge names it, and kitshn
  // makes it connect again (K-1708). A rename here would race that promotion, so the key waits for the daemon.
  if ((await runningV3Daemon(platform, process.env, paths.data, config.machineId)) !== null) {
    console.log(`Saved the new key ${body?.fingerprint}. The daemon takes it when it connects again.`);
    return;
  }
  renameSync(codeKeyFile, keyFile);
  console.log(
    `Saved the new key ${body?.fingerprint} in ${keyFile}. The daemon is not running. It signs with the new key when it starts.`,
  );
}

/** One service step. A step that may fail means "already so", such as ending a task that does not exist, so it is quiet. */
const run = (argv: ReadonlyArray<string>, mayFail = false) => {
  const [program = "", ...rest] = argv;
  const result = spawnSync(program, rest, { stdio: mayFail ? "ignore" : "inherit", windowsHide: true });
  if (result.status === 0 || mayFail) return;
  // K-622: tasks that an administrator window made are not the user's to replace.
  const hint =
    platform === "win32" && program === "schtasks"
      ? " If an administrator window made the kitshn tasks before, remove them in an administrator PowerShell with `kitshn service uninstall`, then run the join again in a normal window."
      : "";
  fail(`${argv.join(" ")} failed.${hint}`);
};

const tunnel = tunnelCommands(platform, paths.tunnelService, ownUid());

/** K-622: Task Scheduler reads a task file as UTF-16 with its byte order mark; the other service files are UTF-8. */
const serviceBytes = (text: string) =>
  platform === "win32" ? Buffer.from(`\ufeff${text}`, "utf16le") : Buffer.from(text, "utf8");

/** Writes a file only when its bytes change. Returns whether it changed. */
function writeChanged(file: string, text: string | Buffer, mode: number): boolean {
  const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  if (existsSync(file) && readFileSync(file).equals(bytes)) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes, { mode });
  chmodSync(file, mode);
  return true;
}

/**
 * K-603: installs the tunnel as its own user service and starts it. It restarts the tunnel only when cloudflared,
 * its token or its service file changed, so a daemon restart or update never stops the tunnel. A `background` call comes
 * from a timer, so a failed step must not end the daemon. A removed machine gets no service back (K-615).
 */
const ensureTunnel = (config: JoinSecrets, background = false) =>
  unlessTunnelRemoved(paths.data, () => installTunnel(config, background));

async function installTunnel(config: JoinSecrets, background: boolean) {
  const { file: binary, fresh } = await ensureCloudflared();
  const tokenFile = join(paths.data, "tunnel-token");
  const tokenChanged = writeChanged(tokenFile, config.tunnelToken, 0o600);
  // K-622: the empty config keeps the tunnel off any `.cloudflared` config of the user.
  if (platform === "win32")
    writeChanged(
      join(paths.data, "cloudflared.yml"),
      // cloudflared logs an error for a config with only comments, so it holds one setting that the task also sets.
      "# kitshn: no other local settings (K-622)\nno-autoupdate: true\n",
      0o600,
    );
  const unitChanged = writeChanged(
    paths.tunnelService,
    serviceBytes(
      tunnelServiceFile(platform, binary, tokenFile, process.env, [
        "--metrics",
        `127.0.0.1:${await tunnelMetricsPort()}`,
        ...pinArgs(readPin(pinFile())),
      ]),
    ),
    0o644,
  );
  const steps = fresh || tokenChanged || unitChanged ? tunnel.restart : tunnel.start;
  for (const step of steps) run(step.argv, step.mayFail || background);
}

/**
 * K-603, K-615: stops and removes the tunnel service and its token file, on `kitshn service uninstall`.
 * Map removal does not call this function. The cloudflared binary stays in the data folder.
 */
function removeTunnel() {
  for (const step of tunnel.stop) run(step.argv, step.mayFail);
  rmSync(paths.tunnelService, { force: true });
  rmSync(join(paths.data, "tunnel-token"), { force: true });
}

/** `kitshn service restart [--tunnel]`: restarts the daemon (or the tunnel) service. */
function restartService(tunnelToo: boolean) {
  if (tunnelToo) {
    for (const step of tunnel.restart) run(step.argv, step.mayFail);
    return console.log("Restarted the kitshn tunnel.");
  }
  const { steps, fallback } = serviceRestart(platform, paths.service, ownUid());
  if (!existsSync(paths.service))
    fail("the daemon is not installed as a service. Run: kitshn service install");
  const [first, ...rest] = steps;
  // macOS: `kickstart` fails for an agent that is not loaded, which `bootstrap` loads and starts.
  if (first !== undefined && fallback.length > 0) {
    const [program = "", ...args] = first.argv;
    if (spawnSync(program, args, { stdio: "ignore" }).status !== 0)
      for (const step of fallback) run(step.argv, step.mayFail);
  } else if (first !== undefined) run(first.argv, first.mayFail);
  for (const step of rest) run(step.argv, step.mayFail);
  console.log("Restarted the kitshn daemon.");
}

/** `kitshn service logs [--tunnel] [--follow] [--lines N]`: shows the log of the daemon or the tunnel. */
function showLogs(args: ReadonlyArray<string>, lines: string | undefined) {
  const count = lines === undefined ? 100 : Number(lines);
  if (!Number.isInteger(count) || count <= 0) usage("--lines takes a positive whole number.");
  const command = serviceLogs(platform, paths, {
    tunnel: args.includes("--tunnel"),
    follow: args.includes("--follow") || args.includes("-f"),
    lines: count,
  });
  if ("reason" in command) fail(command.reason);
  const file = command.argv.at(-1) ?? "";
  if (platform === "darwin" && !existsSync(file))
    fail(`${file} does not exist yet. Run kitshn service install once to turn the log on.`);
  const [program = "", ...rest] = command.argv;
  const result = spawnSync(program, rest, { stdio: "inherit", windowsHide: true });
  process.exit(result.status ?? 1);
}

async function serviceCommand(action: string | undefined, args: ReadonlyArray<string> = [], lines?: string) {
  const file = paths.service;
  const commands = serviceCommands(platform, file, ownUid());
  if (action === "install") {
    if (
      platform === "win32" &&
      windowsElevated(spawnSync("whoami", ["/groups"], { encoding: "utf8", windowsHide: true }).stdout ?? "")
    )
      fail(
        "run this in a normal PowerShell window, not as administrator: the daemon runs as you, and tasks that an administrator window makes are not yours to start (K-622).",
      );
    // The tunnel service starts before the old daemon stops, so a daemon that still runs its own cloudflared
    // hands over with no gap.
    await ensureTunnel(readConfig());
    mkdirSync(dirname(file), { recursive: true });
    // A second install replaces the running daemon, for example after a new download. A failed write, such as on a full
    // disk, leaves it running.
    if (platform === "darwin") writeMacLauncher(homedir(), process.execPath);
    // The file can be a link into a dotfiles folder.
    const target = existsSync(file) ? realpathSync(file) : file;
    replaceFile(target, serviceBytes(serviceFile(platform, process.execPath)), 0o644);
    for (const argv of commands.stop) run(argv, true);
    for (const argv of commands.start) run(argv);
    console.log(`kitshn runs as a user service (${file}).`);
    if (platform === "linux") {
      console.log("For a start without a login, the user needs lingering: loginctl enable-linger $USER");
    }
  } else if (action === "uninstall") {
    for (const argv of commands.stop) run(argv, true);
    rmSync(file, { force: true });
    if (platform === "darwin") rmSync(macLauncher(homedir()), { force: true });
    removeTunnel();
    const folders = [...new Set([dirname(paths.config), paths.data])];
    console.log(
      `Removed ${file}, ${paths.tunnelService} and the tunnel token. These folders stay: ${folders.join(", ")}` +
        ` (${paths.config} and machine.key hold the machine token and key; the data folder holds cloudflared,` +
        ` the apps and their data). Delete them with: rm -r ${folders.map((folder) => `"${folder}"`).join(" ")}`,
    );
  } else if (action === "restart") restartService(args.includes("--tunnel"));
  else if (action === "logs") showLogs(args, lines);
  else
    usage(
      `service takes install, uninstall, restart or logs${action === undefined ? "" : `, not ${action}`}:\n  kitshn service install\n  kitshn service logs --follow\nRun kitshn service --help for flags.`,
    );
}

/** K-603: the cloudflared of the tunnel service, downloaded once. `fresh` says that this call downloaded it. */
async function ensureCloudflared(): Promise<{ file: string; fresh: boolean }> {
  const file = join(paths.data, platform === "win32" ? WINDOWS_CLOUDFLARED : "cloudflared");
  if (existsSync(file)) return { file, fresh: false };
  mkdirSync(paths.data, { recursive: true });
  const { url, archive } = cloudflaredUrl(platform, arch());
  log(`downloading cloudflared from ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`cloudflared download failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (archive) {
    const tgz = `${file}.tgz`;
    writeFileSync(tgz, bytes);
    const result = spawnSync("tar", ["-xzf", tgz, "-C", paths.data]);
    rmSync(tgz, { force: true });
    if (result.status !== 0) throw new Error("cloudflared archive could not be unpacked.");
  } else writeFileSync(file, bytes);
  chmodSync(file, 0o755);
  return { file, fresh: true };
}

const pinFile = () => join(paths.data, "tunnel-pin.json");
const metricsPortFile = () => join(paths.data, "tunnel-metrics-port");

const keptMetricsPort = () => {
  const port = Number(readText(metricsPortFile()).trim());
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
};

/** K-632: a free port once, kept in the data folder; see `chooseMetricsPort`. */
async function tunnelMetricsPort() {
  const port = await chooseMetricsPort(
    keptMetricsPort(),
    readTunnelState() === "running",
    async (kept) => (await bindMetricsPort(kept)) !== null,
    async () => {
      const free = await bindMetricsPort(0);
      if (free === null) throw new Error("no free port for the metrics of the tunnel");
      return free;
    },
  );
  writeChanged(metricsPortFile(), String(port), 0o600);
  return port;
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

function readTunnelState() {
  const [program = "", ...rest] = tunnel.state;
  return tunnelStateOf(platform, spawnSync(program, rest, { encoding: "utf8" }).stdout ?? "");
}

/** K-619: the listening ports of this machine, the same scan that the site wizard of the map shows. */
async function serversCommand(asJson: boolean) {
  const servers = await scanServers(platform, [], true);
  if (asJson) return void process.stdout.write(`${JSON.stringify(servers)}\n`);
  if (servers.length === 0) return console.log("No server listens on this machine.");
  for (const line of serverTable(servers)) console.log(line);
  console.log("Share one with: kitshn share localhost:<port> --card <id> --hostname <name>");
}

/** Only a joined installation may supply a persistent copy. Public reads need no token. */
async function skillCommand(args: readonly string[]) {
  const [action, guide] = args;
  const home = homedir();
  try {
    if (action === "show") {
      const server =
        process.env.KITSHN_SERVER || (existsSync(paths.config) ? readConfig().server : undefined);
      const offline = () => {
        if (guide)
          throw new Error(
            "This guide is unavailable. Check its name with kitshn skill show or use the kitshn package offline.",
          );
        const file = join(globalSkillPaths(home).dir, "SKILL.md");
        if (!existsSync(file)) {
          console.error("kitshn: no installed guide. Set KITSHN_SERVER or use the kitshn package offline.");
          return overview("daemon") + "\n";
        }
        console.error(
          "kitshn: showing the installed copy. Task guides require a connection or the kitshn package.",
        );
        return readFileSync(file, "utf8");
      };
      process.stdout.write(await showSkill(guide, server, offline, console.error));
      return;
    }
    const { version, text } = await fetchSkill(readConfig().server);
    if (action === "install")
      console.log(
        args.includes("--repo")
          ? installRepoSkill(process.cwd(), version, text)
          : installGlobalSkill(home, version, text),
      );
    else if (action === "check") {
      const result = checkSkill(home, process.cwd(), version, text);
      for (const line of result.lines) console.log(line);
      if (!result.ok) process.exit(1);
    } else
      usage(
        "name what to do with the skill:\n  kitshn skill show [guide]\n  kitshn skill install [--repo]\n  kitshn skill check",
      );
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/** Runs one setup command with its arguments (`process.argv` after the command name). */
export async function runSetupCommand(command: SetupCommand, args: ReadonlyArray<string>) {
  const flag = (name: string) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  switch (command) {
    case "join":
      return joinCommand(args[0], flag("--server"));
    case "rekey":
      return rekeyCommand(args[0]);
    case "service":
      return serviceCommand(args[0], args.slice(1), flag("--lines"));
    case "skill":
      return skillCommand(args);
    case "servers":
      return serversCommand(args.includes("--json"));
    case "ssh":
      return sshInstall(platform, args);
  }
}
