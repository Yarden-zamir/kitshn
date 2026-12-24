import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTarGz } from "@kitshn/core/bundle";
import { expect, it } from "vitest";
import { withBundle, type Bundle } from "./bundle.ts";

const git = (folder: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", folder, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

it("packs the same files from two checkouts, without git's own, and cleans up", async () => {
  const work = mkdtempSync(join(tmpdir(), "kitshn-checkouts-"));
  try {
    const source = join(work, "source");
    mkdirSync(join(source, "lib"), { recursive: true });
    git(source, "init", "-q");
    writeFileSync(join(source, "compose.yml"), "services: {}\n");
    writeFileSync(join(source, ".gitignore"), "dist\n");
    writeFileSync(join(source, "lib/run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    git(source, "add", ".");
    git(source, "commit", "-qm", "one");
    const paths = (bundle: Bundle) =>
      readTarGz(readFileSync(bundle.archive))
        .map(({ path }) => path)
        .sort();
    const seen: Bundle[] = [];
    for (const name of ["one", "two"]) {
      const checkout = join(work, name);
      git(work, "clone", "-q", source, checkout);
      // A submodule and a worktree have a file with this name.
      writeFileSync(join(checkout, "lib/.git"), `gitdir: ${checkout}`);
      mkdirSync(join(checkout, "node_modules"));
      writeFileSync(join(checkout, ".env.local"), "TOKEN=x");
      await withBundle("compose", checkout, undefined, async (bundle) => {
        seen.push(bundle);
        expect(paths(bundle)).toEqual([".gitignore", "compose.yml", "lib", "lib/run.sh"]);
      });
    }
    expect(seen[0]!.files).toEqual(seen[1]!.files);
    expect(seen[0]!.files.count).toBe(3);
    expect(seen.some(({ archive }) => existsSync(archive))).toBe(false);
    // A service takes what is committed, also when the folder holds more.
    await withBundle("service", join(work, "one"), undefined, async (bundle) =>
      expect(paths(bundle)).toEqual([".gitignore", "compose.yml", "lib", "lib/run.sh"]),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
