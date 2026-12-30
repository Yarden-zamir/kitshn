import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionProblem, tunnelStatus } from "./session-health.ts";
import {
  type SshTrustIo,
  caFileOf,
  installSshTrust,
  keepCaKey,
  sameCaPath,
  sshProblem,
  sshdConfigChange,
  trustedCaOf,
  sshInstallCommand,
  sshdNotListening,
  sshdSetupProblem,
} from "./ssh.ts";
import { tempFolder } from "./testkit.ts";

const CA = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl kitshn";

describe("kitshn ssh install", () => {
  it("adds a drop-in when sshd_config includes its folder, else one line at the top of the config", () => {
    const withDropIns = "Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n";
    expect(sshdConfigChange(withDropIns, "/etc/ssh/kitshn_user_ca.pub", "/etc/ssh/sshd_config.d")).toEqual({
      file: "drop-in",
      text: expect.stringContaining("\nTrustedUserCAKeys /etc/ssh/kitshn_user_ca.pub\n"),
    });
    // An Include inside a Match block holds only for that block, so it does not count.
    const plain = "Port 22\nMatch User git\n  Include /etc/ssh/sshd_config.d/*.conf\n";
    const change = sshdConfigChange(plain, "/etc/ssh/kitshn_user_ca.pub", "/etc/ssh/sshd_config.d");
    expect(change?.file).toBe("main");
    expect(change?.text.split("\n")[1]).toBe("TrustedUserCAKeys /etc/ssh/kitshn_user_ca.pub");
    expect(change?.text.endsWith(plain)).toBe(true);
    // A second install changes nothing, and Windows keeps its CRLF and quotes a path with a space.
    expect(
      sshdConfigChange(change!.text, "/etc/ssh/kitshn_user_ca.pub", "/etc/ssh/sshd_config.d"),
    ).toBeNull();
    const windows = sshdConfigChange("Port 22\r\n", "C:\\Program Data\\ssh\\ca.pub", null);
    expect(windows?.text).toContain('\r\nTrustedUserCAKeys "C:\\Program Data\\ssh\\ca.pub"\r\nPort 22\r\n');
  });

  /** An sshd in a temp folder: `-T` answers `effective`, `-t` answers `checks`. */
  function machine(options: { main: string; effective?: string; checks?: boolean; hostKeys?: boolean }) {
    const folder = tempFolder();
    const paths = {
      config: join(folder, "sshd_config"),
      dropIns: join(folder, "sshd_config.d"),
      ca: join(folder, "kitshn_user_ca.pub"),
    };
    writeFileSync(paths.config, options.main.split("DROPINS").join(paths.dropIns));
    const owned: string[] = [];
    let hostKeys = options.hostKeys ?? true;
    const keygens: number[] = [];
    const io: SshTrustIo = {
      platform: "linux",
      paths,
      sshd: (args) =>
        !hostKeys
          ? { ok: false, output: "sshd: no hostkeys available -- exiting." }
          : args[0] === "-T"
            ? { ok: true, output: options.effective ?? "port 22\n" }
            : { ok: options.checks ?? true, output: "line 1: Bad configuration option" },
      own: (file) => owned.push(file),
    };
    const keygen = () => {
      keygens.push(1);
      hostKeys = true;
      return { ok: true, output: "" };
    };
    return { paths, io, owned, keygen, keygens, dropIn: join(paths.dropIns, "00-kitshn.conf") };
  }

  it("trusts the CA through a drop-in, in a drop-in folder that it makes, with files of root", () => {
    const m = machine({ main: "Include DROPINS/*.conf\nPort 22\n" });
    installSshTrust(CA, m.io);
    expect(readFileSync(m.dropIn, "utf8")).toContain(`TrustedUserCAKeys ${m.paths.ca}\n`);
    expect(readFileSync(m.paths.ca, "utf8")).toBe(`${CA}\n`);
    expect(statSync(m.paths.ca).mode & 0o777).toBe(0o644);
    expect(m.owned).toEqual([m.paths.ca, m.dropIn]);
    expect(readFileSync(m.paths.config, "utf8")).toBe(`Include ${m.paths.dropIns}/*.conf\nPort 22\n`);
  });

  it("trusts the CA through a line at the top of the main config when it includes no drop-ins", () => {
    const m = machine({ main: "Port 22\n" });
    writeFileSync(m.paths.ca, "an old key\n", { mode: 0o600 });
    installSshTrust(CA, m.io);
    expect(readFileSync(m.paths.config, "utf8")).toContain(`\nTrustedUserCAKeys ${m.paths.ca}\nPort 22\n`);
    // A file that existed gets the mode too.
    expect(statSync(m.paths.ca).mode & 0o777).toBe(0o644);
    expect(existsSync(m.paths.dropIns)).toBe(false);
  });

  it("puts every file back when sshd -t refuses the config", () => {
    const dropIns = machine({ main: "Include DROPINS/*.conf\n", checks: false });
    expect(() => installSshTrust(CA, dropIns.io)).toThrow("sshd -t refused the config");
    expect(existsSync(dropIns.paths.ca)).toBe(false);
    expect(existsSync(dropIns.paths.dropIns)).toBe(false);
    const main = machine({ main: "Port 22\n", checks: false });
    writeFileSync(main.paths.ca, "an old key\n");
    expect(() => installSshTrust(CA, main.io)).toThrow("sshd -t refused the config");
    expect(readFileSync(main.paths.ca, "utf8")).toBe("an old key\n");
    expect(readFileSync(main.paths.config, "utf8")).toBe("Port 22\n");
  });

  it("refuses a machine whose sshd trusts another CA file, and a symlink at the CA path, and writes nothing", () => {
    const other = machine({
      main: "Port 22\n",
      effective: "port 22\ntrustedusercakeys /etc/ssh/corp_ca.pub\n",
    });
    expect(() => installSshTrust(CA, other.io)).toThrow(
      "sshd already trusts the CA file /etc/ssh/corp_ca.pub",
    );
    expect(existsSync(other.paths.ca)).toBe(false);
    expect(readFileSync(other.paths.config, "utf8")).toBe("Port 22\n");
    const linked = machine({ main: "Port 22\n" });
    const target = join(tempFolder(), "target");
    writeFileSync(target, "keep\n");
    symlinkSync(target, linked.paths.ca);
    expect(() => installSshTrust(CA, linked.io)).toThrow("is a symlink");
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(readFileSync(linked.paths.config, "utf8")).toBe("Port 22\n");
  });

  it("makes the host keys of a fresh Mac (ssh-keygen -A) when sshd -T has none, then trusts the CA", () => {
    const fresh = machine({ main: "Port 22\n", hostKeys: false });
    // Without the keygen step (Linux), the missing keys fail as before.
    expect(() => installSshTrust(CA, fresh.io)).toThrow("no hostkeys available");
    installSshTrust(CA, { ...fresh.io, platform: "darwin", keygen: fresh.keygen });
    expect(fresh.keygens).toHaveLength(1);
    expect(readFileSync(fresh.paths.ca, "utf8")).toBe(`${CA}\n`);
  });

  it("names kitshn by its full path for sudo when it lives outside the system folders", () => {
    expect(sshInstallCommand("darwin", "/Users/ya/.local/bin/kitshn")).toBe(
      "sudo /Users/ya/.local/bin/kitshn ssh install",
    );
    expect(sshInstallCommand("linux", "/home/ya/my bin/kitshn")).toBe(
      'sudo "/home/ya/my bin/kitshn" ssh install',
    );
    expect(sshInstallCommand("darwin", "/opt/homebrew/bin/kitshn")).toBe("sudo kitshn ssh install");
    expect(sshInstallCommand("win32", "C:\\k\\kitshn.exe")).toContain("administrator PowerShell");
    // With its data folder it also works for root and for another administrator.
    expect(
      sshInstallCommand(
        "darwin",
        "/Users/ya/.local/bin/kitshn",
        "/Users/ya/Library/Application Support/kitshn",
      ),
    ).toBe(
      'sudo /Users/ya/.local/bin/kitshn ssh install --data "/Users/ya/Library/Application Support/kitshn"',
    );
    expect(sshInstallCommand("linux", "/usr/local/bin/kitshn", "/srv/kitshn")).toBe(
      "sudo kitshn ssh install --data /srv/kitshn",
    );
  });

  it("names the commands that install sshd, and on Windows start it once so it writes sshd_config", () => {
    const linux = (manager: Parameters<typeof sshdSetupProblem>[2]) =>
      sshdSetupProblem("linux", { sshd: false, config: true }, manager, "sudo kitshn ssh install");
    expect(linux("apt-get")).toBe(
      [
        "this machine has no OpenSSH server (sshd). Install it:",
        "  sudo apt-get update && sudo apt-get install -y openssh-server",
        "Then run sudo kitshn ssh install again.",
      ].join("\n"),
    );
    expect(linux("dnf")).toContain("\n  sudo dnf install -y openssh-server\n");
    expect(linux("yum")).toContain("\n  sudo yum install -y openssh-server\n");
    expect(linux("pacman")).toContain("\n  sudo pacman -S --noconfirm openssh\n");
    expect(linux("apk")).toContain("\n  sudo apk add openssh\n");
    expect(linux("zypper")).toContain("\n  sudo zypper install -y openssh\n");
    expect(linux(null)).toContain("with the package manager of this system: openssh-server");

    const install = sshInstallCommand("win32");
    const windows = sshdSetupProblem("win32", { sshd: false, config: false }, null, install);
    expect(windows).toContain(
      "\n  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0\n  Start-Service sshd\n  Set-Service -Name sshd -StartupType Automatic\n",
    );
    expect(windows).toContain(`Then run ${install} again.`);
    const unstarted = sshdSetupProblem("win32", { sshd: true, config: false }, null, install);
    expect(unstarted).toContain("\n  Start-Service sshd\n");
    expect(unstarted).not.toContain("Add-WindowsCapability");

    expect(
      sshdSetupProblem("darwin", { sshd: false, config: true }, null, "sudo kitshn ssh install"),
    ).toContain("Remote Login");
    // Only Windows needs sshd_config before the install: elsewhere kitshn writes its line into a new one.
    expect(sshdSetupProblem("linux", { sshd: true, config: false }, "apt-get", "x")).toBeNull();
    expect(sshdSetupProblem("win32", { sshd: true, config: true }, null, "x")).toBeNull();
  });

  it("names the commands that start sshd now and at boot when nothing listens on port 22", () => {
    expect(sshdNotListening("linux", "apt-get")).toContain("\n  sudo systemctl enable --now ssh");
    expect(sshdNotListening("linux", "dnf")).toContain("\n  sudo systemctl enable --now sshd");
    expect(sshdNotListening("linux", "apk")).toContain(
      "\n  sudo rc-update add sshd && sudo rc-service sshd start",
    );
    expect(sshdNotListening("linux", null)).toContain("ssh on Debian and Ubuntu");
    expect(sshdNotListening("win32", null)).toContain(
      "\n  Start-Service sshd\n  Set-Service -Name sshd -StartupType Automatic",
    );
    expect(sshdNotListening("darwin", null)).toContain("sudo systemsetup -setremotelogin on");
  });

  it("knows its own CA file in sshd -T: on Windows with any case and either slash", () => {
    const ca = "C:\\ProgramData\\ssh\\kitshn_user_ca.pub";
    expect(sameCaPath("c:/programdata/ssh/kitshn_user_ca.pub", ca, "win32")).toBe(true);
    expect(sameCaPath(`"${ca}"`, ca, "win32")).toBe(true);
    expect(sameCaPath("C:\\ProgramData\\ssh\\corp.pub", ca, "win32")).toBe(false);
    expect(sameCaPath("/etc/ssh/Kitshn_user_ca.pub", "/etc/ssh/kitshn_user_ca.pub", "linux")).toBe(false);
  });

  it("reads the CA file that sshd trusts from sshd -T", () => {
    expect(trustedCaOf("port 22\ntrustedusercakeys /etc/ssh/corp_ca.pub\n")).toBe("/etc/ssh/corp_ca.pub");
    expect(trustedCaOf("port 22\ntrustedusercakeys none\n")).toBeNull();
    expect(trustedCaOf("port 22\n")).toBeNull();
  });

  it("keeps the CA key of kitshn, and says what SSH still needs", async () => {
    const data = tempFolder();
    const installed = join(data, "installed.pub");
    const up = async () => true;
    expect(await sshProblem(data, "linux", up, installed, "/usr/local/bin/kitshn")).toBe(
      "kitshn sent no SSH CA yet",
    );
    expect(keepCaKey(data, "not a key")).toBe(false);
    expect(keepCaKey(data, CA)).toBe(true);
    expect(keepCaKey(data, CA)).toBe(false);
    expect(readFileSync(caFileOf(data), "utf8")).toBe(`${CA}\n`);
    expect(await sshProblem(data, "linux", up, installed, "/usr/local/bin/kitshn")).toContain(
      `run sudo kitshn ssh install --data ${data} once`,
    );
    writeFileSync(installed, "ssh-ed25519 AAAAold\n");
    expect(await sshProblem(data, "linux", up, installed, "/usr/local/bin/kitshn")).toContain(
      `changed: run sudo kitshn ssh install --data ${data} again`,
    );
    writeFileSync(installed, `${CA}\n`);
    expect(await sshProblem(data, "linux", async () => false, installed, "/usr/local/bin/kitshn")).toBe(
      "no sshd listens on 127.0.0.1:22",
    );
    expect(await sshProblem(data, "linux", up, installed, "/usr/local/bin/kitshn")).toBeNull();
  });
});

describe("sessionProblem", () => {
  const ready = {
    placeId: "m1",
    hostname: "kitshn-s-m1.example.com",
    zone: "example.com",
    tunnel: "ready",
    edge: null,
    exposure: { accepted: [{ cardId: "m1" as never, hostname: "kitshn-s-m1.example.com" }], dropped: [] },
    ssh: null,
  } as const;

  it("names the first reason why a client cannot open a Session here", () => {
    expect(sessionProblem(ready)).toBeNull();
    expect(tunnelStatus({ ...ready, ssh: "ssh unavailable" })).toBe("ready");
    expect(tunnelStatus({ ...ready, tunnel: "stopped" })).toBe("stopped");
    expect(tunnelStatus({ ...ready, hostname: null })).toBe("no-host");
    expect(tunnelStatus({ ...ready, exposure: null })).toBe("unconfirmed");
    expect(sessionProblem({ ...ready, hostname: null, zone: null })).toContain("no zone yet");
    expect(sessionProblem({ ...ready, tunnel: "stopped" })).toContain("does not run");
    expect(sessionProblem({ ...ready, tunnel: "down", edge: false })).toContain("port 7844 looks blocked");
    expect(sessionProblem({ ...ready, tunnel: "down", edge: true })).toBe(
      "the tunnel has no connection to Cloudflare",
    );
    const dropped = {
      accepted: [],
      dropped: [{ cardId: "m1" as never, hostname: "kitshn-s-m1.example.com", reason: "taken" }],
    };
    expect(sessionProblem({ ...ready, exposure: dropped })).toContain("did not accept the session host");
    expect(sessionProblem({ ...ready, exposure: { accepted: [], dropped: [] } })).toContain("yet");
    expect(sessionProblem({ ...ready, ssh: "no sshd listens on 127.0.0.1:22" })).toBe(
      "exec.ssh: no sshd listens on 127.0.0.1:22",
    );
  });
});
