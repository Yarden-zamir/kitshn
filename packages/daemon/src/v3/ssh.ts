// `exec.ssh` on this machine (K-638): the Worker signs a short-lived SSH user certificate, and a Session carries
// the SSH bytes to the local sshd on 127.0.0.1:22. The daemon keeps the CA public key of kitshn from `accepted` in its
// data folder. sshd trusts it only after `kitshn ssh install`, which root runs once: it copies the key to a file of
// root and points `TrustedUserCAKeys` at that file. sshd never reads a file that the daemon user can change, because
// the holder of the CA key file could log in as any user.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname, join, posix, win32 } from "node:path";
import {
  type LinuxPackageManager,
  linuxOpensshInstall,
  linuxPackageManager,
  onPath,
} from "kitshn/install-hint";
import { type Platform, pathsFor, windowsElevated } from "../service.ts";

/** The CA public key of kitshn as the daemon last heard it, in its data folder. */
export const caFileOf = (data: string) => join(data, "ssh-user-ca.pub");

/** An OpenSSH public key line, as `exec.ssh` takes one (`SshPublicKey` of `@kitshn/core`). */
const KEY_LINE =
  /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}( [^\r\n]{0,256})?$/;

/** The files of sshd on a platform: its main config, the folder of its drop-ins, and the root copy of the CA key. */
export function sshdPaths(platform: Platform, env: Record<string, string | undefined> = process.env) {
  if (platform === "win32") {
    const folder = win32.join(env["ProgramData"] || "C:\\ProgramData", "ssh");
    return {
      config: win32.join(folder, "sshd_config"),
      dropIns: null,
      ca: win32.join(folder, "kitshn_user_ca.pub"),
      sshd: [win32.join(env["SystemRoot"] || "C:\\Windows", "System32", "OpenSSH", "sshd.exe")],
    };
  }
  return {
    config: "/etc/ssh/sshd_config",
    dropIns: "/etc/ssh/sshd_config.d",
    ca: "/etc/ssh/kitshn_user_ca.pub",
    sshd: ["/usr/sbin/sshd", "/usr/local/sbin/sshd", "/sbin/sshd"],
  };
}

/** Keeps the CA key of an `accepted`. Returns whether the file changed. A key that is no key line is ignored. */
export function keepCaKey(data: string, key: string | null): boolean {
  if (key === null || !KEY_LINE.test(key.trim())) return false;
  const file = caFileOf(data);
  const text = `${key.trim()}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  writeFileSync(file, text, { mode: 0o644 });
  return true;
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** Whether something accepts TCP on 127.0.0.1:22. */
export const probeSshd = (port = 22, timeoutMs = 2000) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

/** The folders where `sudo` (its `secure_path`) and a fresh shell find `kitshn` by name. */
const SYSTEM_BIN = new Set(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"]);

/**
 * The command that runs `kitshn ssh install` as root. The join script puts the binary in `~/.local/bin`, which `sudo`
 * does not search (and a fresh Mac has no such folder on its path), so a binary outside the system folders goes by its
 * full path. With the data folder the command works for each administrator and for root, not only for the user of
 * kitshn, who may have no `sudo`.
 */
export function sshInstallCommand(platform: Platform, binary = process.execPath, data?: string): string {
  if (platform === "win32") return "kitshn ssh install in an administrator PowerShell";
  const word = (path: string) => (path.includes(" ") ? `"${path}"` : path);
  const program = SYSTEM_BIN.has(dirname(binary)) ? "kitshn" : word(binary);
  return `sudo ${program} ssh install${data === undefined ? "" : ` --data ${word(data)}`}`;
}

/** Why `exec.ssh` does not work on this machine, or null when it does. */
export async function sshProblem(
  data: string,
  platform: Platform,
  probe: () => Promise<boolean> = probeSshd,
  installedCa = sshdPaths(platform).ca,
  binary = process.execPath,
): Promise<string | null> {
  const ca = readText(caFileOf(data))?.trim() ?? null;
  if (ca === null) return "kitshn sent no SSH CA yet";
  const installed = readText(installedCa)?.trim() ?? null;
  const install = sshInstallCommand(platform, binary, data);
  if (installed === null) return `sshd does not trust kitshn yet: run ${install} once`;
  if (installed !== ca) return `the SSH CA of kitshn changed: run ${install} again`;
  if (!(await probe())) return "no sshd listens on 127.0.0.1:22";
  return null;
}

/** The PowerShell lines that start sshd on Windows now and at each boot. */
const WINDOWS_START_SSHD = ["  Start-Service sshd", "  Set-Service -Name sshd -StartupType Automatic"];

/**
 * Why `kitshn ssh install` cannot start yet, with the commands that fix it, or null when it can: the machine has no
 * sshd, or a Windows sshd never started, so its `sshd_config` does not exist yet (OpenSSH on Windows writes it on the
 * first start). `install` is the command that runs `kitshn ssh install` again (`sshInstallCommand`).
 */
export function sshdSetupProblem(
  platform: Platform,
  found: { readonly sshd: boolean; readonly config: boolean },
  manager: LinuxPackageManager | null,
  install: string,
): string | null {
  const again = `Then run ${install} again.`;
  if (!found.sshd) {
    if (platform === "win32")
      return [
        "this machine has no OpenSSH server (sshd.exe). Install and start it in an administrator PowerShell:",
        "  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0",
        ...WINDOWS_START_SSHD,
        again,
      ].join("\n");
    if (platform === "darwin")
      return [
        "this Mac has no /usr/sbin/sshd, which ships with macOS.",
        "Check that Remote Login can turn on in System Settings > General > Sharing. If sshd is still missing, the macOS install is damaged: reinstall macOS from Recovery.",
        again,
      ].join("\n");
    return [
      "this machine has no OpenSSH server (sshd). Install it:",
      ...linuxOpensshInstall("server", manager),
      again,
    ].join("\n");
  }
  if (platform === "win32" && !found.config)
    return [
      "sshd_config of OpenSSH does not exist yet: Windows writes it when sshd starts for the first time. Start sshd in an administrator PowerShell:",
      ...WINDOWS_START_SSHD,
      again,
    ].join("\n");
  return null;
}

/** What to print when nothing listens on 127.0.0.1:22 after `kitshn ssh install`: how to start sshd, and at boot. */
export function sshdNotListening(platform: Platform, manager: LinuxPackageManager | null): string {
  if (platform === "darwin")
    return "Remote Login is off, so nothing listens on 127.0.0.1:22. Turn it on in System Settings > General > Sharing > Remote Login, or run: sudo systemsetup -setremotelogin on";
  if (platform === "win32")
    return [
      "No sshd listens on 127.0.0.1:22 yet. Start it in an administrator PowerShell:",
      ...WINDOWS_START_SSHD,
    ].join("\n");
  // Alpine runs OpenRC; Debian and Ubuntu name the systemd service ssh, the other systems sshd.
  const command =
    manager === "apk"
      ? "sudo rc-update add sshd && sudo rc-service sshd start"
      : `sudo systemctl enable --now ${manager === "apt-get" ? "ssh" : "sshd"}`;
  const note = manager === null ? " (the service is ssh on Debian and Ubuntu)" : "";
  return [`No sshd listens on 127.0.0.1:22 yet. Start it, and at each boot${note}:`, `  ${command}`].join(
    "\n",
  );
}

const MARK = "# kitshn ssh install: trust the SSH user CA of kitshn (exec.ssh)";

/** The first word of a config line, in lowercase. */
const keywordOf = (line: string) => line.trim().split(/\s+/)[0]?.toLowerCase() ?? "";

/** The lines of an sshd config before its first `Match`, where a keyword holds for every connection. */
const globalLines = (config: string) => {
  const lines = config.split(/\r?\n/);
  const match = lines.findIndex((line) => keywordOf(line) === "match");
  return match < 0 ? lines : lines.slice(0, match);
};

/**
 * How `kitshn ssh install` makes sshd trust `caPath`: a drop-in when the main config includes its drop-in folder,
 * else a line at the top of the main config, where no `Match` block holds it. Null when the main config has the line.
 */
export function sshdConfigChange(
  main: string,
  caPath: string,
  dropIns: string | null,
):
  | { readonly file: "drop-in"; readonly text: string }
  | { readonly file: "main"; readonly text: string }
  | null {
  const line = `TrustedUserCAKeys ${caPath.includes(" ") ? `"${caPath}"` : caPath}`;
  const usesDropIns =
    dropIns !== null &&
    globalLines(main).some((text) => keywordOf(text) === "include" && text.includes(posix.basename(dropIns)));
  if (usesDropIns) return { file: "drop-in", text: `${MARK}\n${line}\n` };
  if (main.includes(MARK)) return null;
  // A config of Windows can be UTF-8 with CRLF; the new lines keep its line ends.
  const newline = main.includes("\r\n") ? "\r\n" : "\n";
  return { file: "main", text: `${MARK}${newline}${line}${newline}${main}` };
}

/** The value of `trustedusercakeys` in `sshd -T`, or null when sshd names none. */
export function trustedCaOf(effective: string): string | null {
  for (const line of effective.split(/\r?\n/)) {
    if (keywordOf(line) !== "trustedusercakeys") continue;
    const value = line.trim().slice("trustedusercakeys".length).trim();
    return value === "" || value.toLowerCase() === "none" ? null : value;
  }
  return null;
}

/**
 * Whether the CA file that `sshd -T` names is `caPath`. Windows paths ignore case and take either slash, so
 * `c:/programdata/ssh/x.pub` is `C:\ProgramData\ssh\x.pub` there. Known limit: no Windows machine has checked how its
 * `sshd -T` prints the path; revisit if `kitshn ssh install` on Windows refuses its own CA file as another one.
 */
export function sameCaPath(trusted: string, caPath: string, platform: Platform): boolean {
  const unquoted = (path: string) =>
    path.length > 1 && path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
  if (platform !== "win32") return unquoted(trusted) === caPath;
  const normal = (path: string) => unquoted(path).split("\\").join("/").toLowerCase();
  return normal(trusted) === normal(caPath);
}

/** What `installSshTrust` touches on the machine. */
export interface SshTrustIo {
  readonly platform: Platform;
  readonly paths: Pick<ReturnType<typeof sshdPaths>, "config" | "dropIns" | "ca">;
  /** Runs sshd with `-T` (the effective config) or `-t` (a check of the config). */
  readonly sshd: (args: readonly string[]) => { readonly ok: boolean; readonly output: string };
  /** Makes a file that kitshn wrote belong to root (`chown 0:0`), so no other user can change what sshd trusts. */
  readonly own: (file: string) => void;
  /** Makes the missing host keys of sshd (`ssh-keygen -A`). Only macOS gets it: a fresh Mac has none until Remote Login. */
  readonly keygen?: () => { readonly ok: boolean; readonly output: string };
}

/** `sshd -T` on a Mac that never turned on Remote Login: it has no host keys yet. */
const NO_HOST_KEYS = "no hostkeys available";

/**
 * Makes sshd trust `ca`, the CA key line of kitshn: the CA file (root, 0644), then the config line (`sshdConfigChange`),
 * then `sshd -t`. It refuses when sshd trusts another CA file, since sshd takes one `TrustedUserCAKeys`, and when a
 * file that it would write is a symlink, which could point the write of root anywhere. When a step fails, every file
 * and folder that it wrote comes back as it was, so a broken config never stops sshd. Throws with the reason.
 */
export function installSshTrust(ca: string, io: SshTrustIo): void {
  const { paths, platform } = io;
  let effective = io.sshd(["-T"]);
  if (!effective.ok && effective.output.includes(NO_HOST_KEYS) && io.keygen !== undefined) {
    const made = io.keygen();
    if (!made.ok)
      throw new Error(`ssh-keygen -A could not make the host keys of sshd: ${made.output.slice(-500)}`);
    effective = io.sshd(["-T"]);
  }
  if (!effective.ok) throw new Error(`sshd -T failed: ${effective.output.slice(-500)}`);
  const trusted = trustedCaOf(effective.output);
  if (trusted !== null && !sameCaPath(trusted, paths.ca, platform))
    throw new Error(
      `sshd already trusts the CA file ${trusted}. Add this line to that file yourself, then reload sshd:\n${ca}`,
    );
  const main = readText(paths.config) ?? "";
  const change = sshdConfigChange(main, paths.ca, paths.dropIns);
  const dropIn = paths.dropIns === null ? null : join(paths.dropIns, "00-kitshn.conf");
  for (const file of [paths.ca, ...(change?.file === "drop-in" && dropIn !== null ? [dropIn] : [])])
    if (isLink(file)) throw new Error(`${file} is a symlink. Remove it, then run this again.`);

  /** The files as they were before, to put back on a failure; null: the file did not exist. */
  const before = new Map<string, string | null>();
  let madeFolder: string | undefined;
  const write = (file: string, text: string) => {
    if (!before.has(file)) before.set(file, readText(file));
    writeFileSync(file, text, { mode: 0o644 });
  };
  const restore = () => {
    for (const [file, text] of before)
      try {
        if (text === null) rmSync(file, { force: true });
        else writeFileSync(file, text);
      } catch {
        // Best effort: the error that made the install fail is the one to show.
      }
    if (madeFolder !== undefined) rmSync(madeFolder, { recursive: true, force: true });
  };
  try {
    write(paths.ca, `${ca}\n`);
    // A file that existed keeps its mode and owner through a write, so both are set each time.
    if (platform !== "win32") chmodSync(paths.ca, 0o644);
    io.own(paths.ca);
    if (change?.file === "drop-in" && dropIn !== null && paths.dropIns !== null) {
      madeFolder = mkdirSync(paths.dropIns, { recursive: true, mode: 0o755 });
      write(dropIn, change.text);
      io.own(dropIn);
    } else if (change?.file === "main") write(paths.config, change.text);
    const checked = io.sshd(["-t"]);
    if (!checked.ok)
      throw new Error(`sshd -t refused the config, so kitshn put it back: ${checked.output.slice(-500)}`);
  } catch (error) {
    restore();
    throw error;
  }
}

const isLink = (file: string) => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

/** The home folder of a user, from /etc/passwd on Linux and /Users on macOS. */
function homeOf(user: string, platform: Platform): string {
  if (platform === "darwin") return posix.join("/Users", user);
  for (const line of (readText("/etc/passwd") ?? "").split("\n")) {
    const fields = line.split(":");
    if (fields[0] === user && fields[5]) return fields[5];
  }
  return posix.join("/home", user);
}

function fail(text: string): never {
  console.error(`kitshn: ${text}`);
  process.exit(1);
}

const run = (argv: readonly string[]) => {
  const [program = "", ...rest] = argv;
  const ran = spawnSync(program, rest, { encoding: "utf8", windowsHide: true });
  return { ok: ran.status === 0, output: `${ran.stdout ?? ""}${ran.stderr ?? ""}`.trim() };
};

/**
 * `kitshn ssh install [--data <folder>]`: run once as root (an administrator on Windows). It reads the CA key that
 * the daemon of the user who ran sudo keeps, copies it to a file of root, and makes sshd trust it. It refuses a
 * machine whose sshd trusts another CA file, because sshd takes one `TrustedUserCAKeys`.
 */
export async function sshInstall(platform: Platform, args: readonly string[], env = process.env) {
  if (platform === "win32") {
    const groups = spawnSync("whoami", ["/groups"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
    if (!windowsElevated(groups)) fail("run kitshn ssh install in an administrator PowerShell.");
  } else if (process.getuid?.() !== 0) fail(`run it as root: ${sshInstallCommand(platform)}`);
  const index = args.indexOf("--data");
  const user = env["SUDO_USER"];
  const data =
    (index >= 0 ? args[index + 1] : undefined) ??
    (platform !== "win32" && user && user !== "root"
      ? pathsFor(platform, {}, homeOf(user, platform)).data
      : pathsFor(platform, env).data);
  const ca = readText(caFileOf(data))?.trim();
  if (!ca || !KEY_LINE.test(ca))
    fail(
      `${caFileOf(data)} holds no SSH CA of kitshn. Start the daemon and wait until kitshn status says connected, or name its data folder with --data.`,
    );
  const paths = sshdPaths(platform, env);
  const sshd = paths.sshd.find((file) => existsSync(file));
  const manager = platform === "linux" ? linuxPackageManager((program) => onPath(program, env)) : null;
  const problem = sshdSetupProblem(
    platform,
    { sshd: sshd !== undefined, config: existsSync(paths.config) },
    manager,
    sshInstallCommand(platform),
  );
  if (problem !== null || sshd === undefined) fail(problem ?? "this machine has no OpenSSH server (sshd).");
  try {
    installSshTrust(ca, {
      platform,
      paths,
      sshd: (args) => run([sshd, ...args]),
      // Known limit: Windows has no chown, so the files take the ACL of the sshd folder, which OpenSSH keeps for
      // administrators and SYSTEM. Revisit if sshd on Windows refuses the CA file for its permissions.
      own: platform === "win32" ? () => {} : (file) => chownSync(file, 0, 0),
      ...(platform === "darwin" ? { keygen: () => run(["/usr/bin/ssh-keygen", "-A"]) } : {}),
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const reloaded =
    platform === "darwin"
      ? // launchd starts sshd for each connection, so it reads the config again by itself.
        true
      : platform === "win32"
        ? run(["powershell", "-NoProfile", "-Command", "Restart-Service sshd"]).ok
        : run(["systemctl", "reload", "ssh"]).ok || run(["systemctl", "reload", "sshd"]).ok;
  // launchd answers on port 22 only while Remote Login is on, so the probe tells whether it is.
  const listening = await probeSshd();
  console.log(
    [
      `sshd trusts the SSH user CA of kitshn (${paths.ca}). exec.ssh can only log in as the daemon’s non-root OS user.`,
      ...(reloaded ? [] : ["Reload sshd so it reads the new config."]),
      ...(listening ? [] : [sshdNotListening(platform, manager)]),
      "Run this again when kitshn status says that the SSH CA of kitshn changed.",
    ].join("\n"),
  );
}
