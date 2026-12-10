import { describe, expect, it } from "vitest";
import { linuxPackageManager, opensshClientMissing } from "./install-hint.ts";

describe("install hints", () => {
  it("picks the first package manager on the machine", () => {
    expect(linuxPackageManager((program) => program === "zypper" || program === "dnf")).toBe("dnf");
    expect(linuxPackageManager(() => false)).toBeNull();
  });

  it.each([
    ["apt-get", "sudo apt-get update && sudo apt-get install -y openssh-client"],
    ["dnf", "sudo dnf install -y openssh-clients"],
    ["yum", "sudo yum install -y openssh-clients"],
    ["pacman", "sudo pacman -S --noconfirm openssh"],
    ["apk", "sudo apk add openssh-client"],
    ["zypper", "sudo zypper install -y openssh"],
  ] as const)("installs the OpenSSH client with %s", (manager, command) => {
    expect(opensshClientMissing("ssh", "linux", manager)).toBe(
      [
        "kitshn ssh needs the OpenSSH client, and ssh is not on PATH.",
        "Install it:",
        `  ${command}`,
        "Then run kitshn ssh again.",
      ].join("\n"),
    );
  });

  it("names the packages when it knows no package manager", () => {
    expect(opensshClientMissing("ssh-keygen", "linux", null)).toContain(
      "with the package manager of this system: openssh-client",
    );
  });

  it("installs the OpenSSH client on Windows and macOS", () => {
    expect(opensshClientMissing("ssh", "win32", null)).toContain(
      "\n  Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0\n",
    );
    const mac = opensshClientMissing("ssh-keygen", "darwin", null);
    expect(mac).toContain("/usr/bin/ssh-keygen");
    expect(mac).toContain("\n  brew install openssh");
  });
});
