import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { writeMacLauncher } from "./mac-launcher.ts";

it.skipIf(process.platform === "win32")(
  "the launcher starts the release that is at the path of the daemon, in the process that launchd started (K-601)",
  () => {
    const home = mkdtempSync(join(tmpdir(), "kitshn-launcher-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    // A home folder can hold a quote and a space.
    const binary = join(home, "it's a bin", "kitshn");
    mkdirSync(dirname(binary));
    const launcher = writeMacLauncher(home, binary);
    const script = readFileSync(launcher, "utf8");
    for (const version of ["old", "new", "old"]) {
      writeFileSync(binary, `#!/bin/sh\necho ${version} pid=$$ "$@"\n`);
      chmodSync(binary, 0o755);
      const run = spawnSync(launcher, ["run", "--data", "a b"], { encoding: "utf8" });
      expect(run.stdout).toBe(`${version} pid=${run.pid} run --data a b\n`);
    }
    // It stays the same across updates, so launchd has nothing to pin.
    expect(writeMacLauncher(home, binary)).toBe(launcher);
    expect(readFileSync(launcher, "utf8")).toBe(script);
  },
);
