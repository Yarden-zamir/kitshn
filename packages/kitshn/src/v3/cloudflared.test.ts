import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError } from "../cli-error.ts";
import {
  cloudflaredCandidates,
  findCloudflared,
  isExecutableFile,
  type CloudflaredLookup,
} from "./cloudflared.ts";

/** A lookup where only `present` paths can run. */
const lookup = (
  platform: NodeJS.Platform,
  env: CloudflaredLookup["env"],
  present: readonly string[],
): CloudflaredLookup => ({
  env,
  platform,
  home: platform === "win32" ? "C:\\Users\\me" : "/home/me",
  isExecutable: (path) => present.includes(path),
});

describe("findCloudflared", () => {
  it("takes KITSHN_CLOUDFLARED first, and fails rather than run another copy when it names nothing to run", () => {
    expect(
      findCloudflared(
        lookup("darwin", { KITSHN_CLOUDFLARED: "/x/cf", PATH: "/usr/bin" }, [
          "/x/cf",
          "/usr/bin/cloudflared",
        ]),
      ),
    ).toBe("/x/cf");
    expect(() =>
      findCloudflared(
        lookup("darwin", { KITSHN_CLOUDFLARED: "/x/typo", PATH: "/usr/bin" }, ["/usr/bin/cloudflared"]),
      ),
    ).toThrow("KITSHN_CLOUDFLARED names /x/typo, which is not a file that you can run");
  });

  it("takes PATH, then the copy of the daemon, then the package manager folders", () => {
    const own = "/home/me/Library/Application Support/kitshn/cloudflared";
    expect(findCloudflared(lookup("darwin", { PATH: "/a:/b" }, ["/b/cloudflared", own]))).toBe(
      "/b/cloudflared",
    );
    // The copy that the daemon downloaded wins over a Homebrew folder that a short PATH misses.
    expect(
      findCloudflared(lookup("darwin", { PATH: "/usr/bin:/bin" }, [own, "/opt/homebrew/bin/cloudflared"])),
    ).toBe(own);
    expect(findCloudflared(lookup("darwin", { PATH: "/bin" }, ["/opt/homebrew/bin/cloudflared"]))).toBe(
      "/opt/homebrew/bin/cloudflared",
    );
    expect(
      findCloudflared(lookup("linux", { PATH: "", XDG_DATA_HOME: "/data" }, ["/data/kitshn/cloudflared"])),
    ).toBe("/data/kitshn/cloudflared");
    expect(findCloudflared(lookup("linux", {}, ["/home/me/.local/share/kitshn/cloudflared"]))).toBe(
      "/home/me/.local/share/kitshn/cloudflared",
    );
  });

  it("looks for cloudflared.exe on the Path of Windows, then the daemon's kitshn-cloudflared.exe", () => {
    const windows = lookup("win32", { Path: "C:\\tools;C:\\bin", LOCALAPPDATA: "C:\\L" }, []);
    expect(cloudflaredCandidates(windows)).toEqual([
      "C:\\tools\\cloudflared.exe",
      "C:\\bin\\cloudflared.exe",
      "C:\\L\\kitshn\\kitshn-cloudflared.exe",
    ]);
  });

  it("names the install command of the platform and KITSHN_CLOUDFLARED when it finds none", () => {
    const message = (platform: NodeJS.Platform) => {
      try {
        findCloudflared(lookup(platform, { PATH: "/bin" }, []));
      } catch (error) {
        if (error instanceof CliError) return error.message;
      }
      throw new Error("no CliError");
    };
    expect(message("darwin")).toBe(
      [
        "kitshn login needs cloudflared, and it is not on PATH or in the usual folders.",
        "Install it:",
        "  brew install cloudflared",
        "Or point kitshn at a copy:",
        "  export KITSHN_CLOUDFLARED=/path/to/cloudflared",
        "(A joined machine keeps one at /home/me/Library/Application Support/kitshn/cloudflared.)",
      ].join("\n"),
    );
    expect(message("win32")).toContain("winget install --id Cloudflare.cloudflared");
    expect(message("linux")).toContain(
      "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/",
    );
  });

  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("counts only a file that this user may run", () => {
    const folder = mkdtempSync(join(tmpdir(), "kitshn-cf-"));
    folders.push(folder);
    const runnable = join(folder, "cloudflared");
    const plain = join(folder, "plain");
    writeFileSync(runnable, "#!/bin/sh\n");
    writeFileSync(plain, "");
    chmodSync(runnable, 0o755);
    mkdirSync(join(folder, "dir"));
    expect(isExecutableFile(runnable)).toBe(true);
    expect(isExecutableFile(plain)).toBe(false);
    expect(isExecutableFile(join(folder, "dir"))).toBe(false);
    expect(isExecutableFile(join(folder, "missing"))).toBe(false);
  });
});
