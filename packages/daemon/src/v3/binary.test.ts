import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempFolder } from "./testkit.ts";

describe("the compiled daemon", () => {
  // A module that main.ts loads and that imports a value of main.ts waits for the entry, which waits for it: from source
  // the daemon starts, but the release binary hangs before its first connection, and an update strands the machine.
  it("starts: it reaches its machine files instead of hanging on the import of its modules", () => {
    const folder = tempFolder();
    const binary = join(folder, "kitshn");
    const build = spawnSync("bun", ["build", "src/v3/main.ts", "--compile", `--outfile=${binary}`], {
      cwd: new URL("../..", import.meta.url).pathname,
      encoding: "utf8",
    });
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync(binary, ["run", "--data", folder, "--config", join(folder, "machine.json")], {
      encoding: "utf8",
      env: { ...process.env, HOME: folder },
      timeout: 20_000,
    });
    expect(run.error).toBeUndefined();
    expect(run.stderr).toContain("this machine has not joined yet");
  }, 60_000);
});
