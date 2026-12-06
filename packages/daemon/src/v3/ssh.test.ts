import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionProblem } from "./session-health.ts";
import {
  type SshTrustIo,
  caFileOf,
  installSshTrust,
  keepCaKey,
  sameCaPath,
  sshProblem,
  sshdConfigChange,
  trustedCaOf,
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
  function machine(options: { main: string; effective?: string; checks?: boolean }) {
    const folder = tempFolder();
    const paths = {
      config: join(folder, "sshd_config"),
      dropIns: join(folder, "sshd_config.d"),
      ca: join(folder, "kitshn_user_ca.pub"),
    };
    writeFileSync(paths.config, options.main.split("DROPINS").join(paths.dropIns));
    const owned: string[] = [];
    const io: SshTrustIo = {
      platform: "linux",
      paths,
      sshd: (args) =>
        args[0] === "-T"
          ? { ok: true, output: options.effective ?? "port 22\n" }
          : { ok: options.checks ?? true, output: "line 1: Bad configuration option" },
      own: (file) => owned.push(file),
    };
    return { paths, io, owned, dropIn: join(paths.dropIns, "00-kitshn.conf") };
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
    expect(await sshProblem(data, "linux", up, installed)).toBe("kitshn sent no SSH CA yet");
    expect(keepCaKey(data, "not a key")).toBe(false);
    expect(keepCaKey(data, CA)).toBe(true);
    expect(keepCaKey(data, CA)).toBe(false);
    expect(readFileSync(caFileOf(data), "utf8")).toBe(`${CA}\n`);
    expect(await sshProblem(data, "linux", up, installed)).toContain("run sudo kitshn ssh install once");
    writeFileSync(installed, "ssh-ed25519 AAAAold\n");
    expect(await sshProblem(data, "linux", up, installed)).toContain(
      "changed: run sudo kitshn ssh install again",
    );
    writeFileSync(installed, `${CA}\n`);
    expect(await sshProblem(data, "linux", async () => false, installed)).toBe(
      "no sshd listens on 127.0.0.1:22",
    );
    expect(await sshProblem(data, "linux", up, installed)).toBeNull();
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
