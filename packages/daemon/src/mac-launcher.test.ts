import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { installMacLauncher } from "./mac-launcher.ts";
import { macLauncher, pathsFor, serviceFile } from "./service.ts";

/** An installed Mac in a temporary home: a daemon that answers `version`, and the plist of an earlier release. */
function installedMac(options: { readonly version?: string; readonly program?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "kitshn-launcher-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  // A home folder can hold a quote and a space.
  const binary = join(home, "it's a bin", "kitshn");
  mkdirSync(dirname(binary));
  const release = (version: string) => {
    writeFileSync(
      binary,
      `#!/bin/sh\n[ "$1" = version ] && echo ${version} && exit\necho ${version} pid=$$ "$@"\n`,
    );
    chmodSync(binary, 0o755);
  };
  release(options.version ?? "new");
  const plist = pathsFor("darwin", {}, home).service;
  mkdirSync(dirname(plist), { recursive: true });
  const before = serviceFile("darwin", binary, {}, home).replace(
    macLauncher(home),
    () => options.program ?? binary,
  );
  writeFileSync(plist, before);
  const lines: Array<string> = [];
  const install = (job: string | null = "com.kitshn.daemon") =>
    installMacLauncher({
      job: job ?? undefined,
      home,
      plist,
      binary,
      version: "new",
      log: (text) => lines.push(text),
    });
  return { home, binary, plist, before, lines, install, release, now: () => readFileSync(plist, "utf8") };
}

describe.skipIf(process.platform === "win32")("the launcher of an installed Mac (K-601)", () => {
  it("changes only the program of the plist, and only once", () => {
    const mac = installedMac();
    mac.install();
    expect(mac.now()).toBe(serviceFile("darwin", mac.binary, {}, mac.home));
    expect(mac.lines).toEqual([`launchd starts ${macLauncher(mac.home)} from the next login`]);
    mac.install();
    expect(mac.lines).toHaveLength(1);
    // Nothing else stays in the folder that launchd reads.
    expect(readdirSync(dirname(mac.plist))).toEqual(["com.kitshn.daemon.plist"]);
  });

  it("starts the release that is at the path of the daemon, in the process that launchd started", () => {
    const mac = installedMac();
    mac.install();
    const launcher = macLauncher(mac.home);
    const script = readFileSync(launcher, "utf8");
    for (const version of ["new", "newer", "new"]) {
      mac.release(version);
      const run = spawnSync(launcher, ["run", "--data", "a b"], { encoding: "utf8" });
      expect(run.stdout).toBe(`${version} pid=${run.pid} run --data a b\n`);
    }
    expect(readFileSync(launcher, "utf8")).toBe(script);
  });

  it("keeps the plist when the launcher does not start this release, and tries again", () => {
    const mac = installedMac({ version: "other" });
    mac.install();
    expect(mac.now()).toBe(mac.before);
    expect(mac.lines[0]).toContain("the next start tries again");
    mac.release("new");
    mac.install();
    expect(mac.now()).toContain(macLauncher(mac.home));
  });

  it("leaves a plist that starts another program, and a Mac with no service", () => {
    const mac = installedMac({ program: "/opt/wrapper" });
    mac.install();
    expect(mac.now()).toBe(mac.before);
    const wrapped = installedMac();
    const text = wrapped.before.replace("<dict>", "<dict><key>Program</key><string>/opt/wrapper</string>");
    writeFileSync(wrapped.plist, text);
    wrapped.install();
    expect(wrapped.now()).toBe(text);
    rmSync(mac.plist);
    mac.install();
    expect(existsSync(mac.plist)).toBe(false);
    expect(existsSync(macLauncher(mac.home))).toBe(false);
    expect(mac.lines).toEqual([]);
  });

  it("changes no service for a daemon that launchd did not start", () => {
    const mac = installedMac();
    for (const job of [null, "0", "com.example.mine"]) mac.install(job);
    expect(mac.now()).toBe(mac.before);
    expect(mac.lines).toEqual([]);
  });

  it("keeps the permissions of the plist and a change that its owner makes meanwhile", () => {
    const mac = installedMac();
    chmodSync(mac.plist, 0o400);
    mac.install();
    expect(mac.now()).toBe(mac.before);
    expect(mac.lines[0]).toContain("the next start tries again");
    chmodSync(mac.plist, 0o600);
    // The owner writes while the launcher starts this release for its check.
    writeFileSync(mac.binary, `#!/bin/sh\nprintf '<!-- mine -->' >> '${mac.plist}'\necho new\n`);
    mac.install();
    expect(mac.now()).toBe(serviceFile("darwin", mac.binary, {}, mac.home) + "<!-- mine -->");
    expect(statSync(mac.plist).mode & 0o777).toBe(0o600);
  });

  it("writes through a plist that links into another folder", () => {
    const mac = installedMac();
    const target = join(mac.home, "dotfiles.plist");
    writeFileSync(target, mac.before);
    rmSync(mac.plist);
    symlinkSync(target, mac.plist);
    mac.install();
    expect(lstatSync(mac.plist).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toContain(macLauncher(mac.home));
  });
});
