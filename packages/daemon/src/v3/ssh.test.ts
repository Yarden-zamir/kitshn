import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionProblem } from "./session-health.ts";
import { caFileOf, keepCaKey, sshProblem, sshdConfigChange, trustedCaOf } from "./ssh.ts";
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
