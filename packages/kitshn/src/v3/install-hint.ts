// The install commands that kitshn prints when a program that it runs is missing: the OpenSSH client for
// `kitshn ssh` here, and the OpenSSH server for `kitshn ssh install` in the daemon. The bootstrap and join scripts
// keep their own copy in sh (`install_hint`), since they run before any kitshn binary exists.
import { posix } from "node:path";
import { isExecutableFile } from "./cloudflared.ts";

/** The Linux package managers that kitshn names, in the order it looks for them. */
export const LINUX_PACKAGE_MANAGERS = ["apt-get", "dnf", "yum", "pacman", "apk", "zypper"] as const;
export type LinuxPackageManager = (typeof LINUX_PACKAGE_MANAGERS)[number];

/** The first package manager that `has` finds, or null. */
export function linuxPackageManager(has: (program: string) => boolean): LinuxPackageManager | null {
  return LINUX_PACKAGE_MANAGERS.find((manager) => has(manager)) ?? null;
}

/** Whether a program is an executable file in a folder of PATH (a Linux or macOS PATH). */
export function onPath(program: string, env: Readonly<Record<string, string | undefined>> = process.env) {
  return (env["PATH"] ?? "")
    .split(":")
    .filter((dir) => dir !== "")
    .some((dir) => isExecutableFile(posix.join(dir, program)));
}

/** The command that installs `packages` with `manager`, for a user who is not root. */
export function linuxInstallCommand(manager: LinuxPackageManager, packages: readonly string[]): string {
  const names = packages.join(" ");
  switch (manager) {
    case "apt-get":
      return `sudo apt-get update && sudo apt-get install -y ${names}`;
    case "dnf":
    case "yum":
      return `sudo ${manager} install -y ${names}`;
    case "pacman":
      return `sudo pacman -S --noconfirm ${names}`;
    case "apk":
      return `sudo apk add ${names}`;
    case "zypper":
      return `sudo zypper install -y ${names}`;
  }
}

/** The OpenSSH packages of each package manager. Arch, Alpine (server) and openSUSE ship one package for both. */
export const OPENSSH_PACKAGES: Readonly<
  Record<LinuxPackageManager, { readonly client: string; readonly server: string }>
> = {
  "apt-get": { client: "openssh-client", server: "openssh-server" },
  dnf: { client: "openssh-clients", server: "openssh-server" },
  yum: { client: "openssh-clients", server: "openssh-server" },
  pacman: { client: "openssh", server: "openssh" },
  apk: { client: "openssh-client", server: "openssh" },
  zypper: { client: "openssh", server: "openssh" },
};

/** The install lines of an OpenSSH part on Linux: the command of `manager`, or the package names when it is unknown. */
export function linuxOpensshInstall(part: "client" | "server", manager: LinuxPackageManager | null) {
  if (manager !== null) return [`  ${linuxInstallCommand(manager, [OPENSSH_PACKAGES[manager][part]])}`];
  return part === "client"
    ? [
        "  with the package manager of this system: openssh-client (Debian, Ubuntu, Alpine), openssh-clients (Fedora, RHEL), or openssh (Arch, openSUSE)",
      ]
    : [
        "  with the package manager of this system: openssh-server (Debian, Ubuntu, Fedora, RHEL), or openssh (Arch, Alpine, openSUSE)",
      ];
}

/** What to print when `program` of the OpenSSH client (ssh or ssh-keygen) is not on PATH. */
export function opensshClientMissing(
  program: string,
  platform: NodeJS.Platform,
  manager: LinuxPackageManager | null,
): string {
  const head = `kitshn ssh needs the OpenSSH client, and ${program} is not on PATH.`;
  if (platform === "win32")
    return [
      head,
      "Install it in an administrator PowerShell:",
      "  Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0",
      "Then open a new terminal and run kitshn ssh again.",
    ].join("\n");
  if (platform === "darwin")
    return [
      head,
      `macOS ships it as /usr/bin/${program}: put /usr/bin on PATH, or install OpenSSH:`,
      "  brew install openssh",
    ].join("\n");
  return [head, "Install it:", ...linuxOpensshInstall("client", manager), "Then run kitshn ssh again."].join(
    "\n",
  );
}
