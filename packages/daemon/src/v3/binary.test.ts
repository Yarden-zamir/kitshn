import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("the compiled daemon", () => {
  // A module that main.ts loads and that imports a value of main.ts waits for the entry, which waits for it: from source
  // every command runs, but the release binary hangs, and an update strands the machine. So each kind of command that
  // loads its own modules runs here once: `run` (daemon.ts), `status` (machine-cli.ts) and a setup command
  // (setup-cli.ts).
  const folder = mkdtempSync(join(tmpdir(), "k3-"));
  const binary = join(folder, "kitshn");
  const machineFile = join(folder, "machine.json");
  beforeAll(() => {
    const build = spawnSync("bun", ["build", "src/v3/main.ts", "--compile", `--outfile=${binary}`], {
      cwd: new URL("../..", import.meta.url).pathname,
      encoding: "utf8",
    });
    expect(build.status, build.stderr).toBe(0);
  }, 60_000);
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync(binary, args, { encoding: "utf8", env: { ...process.env, HOME: folder }, timeout: 20_000 });

  it("starts: it reaches its machine files instead of hanging on the import of its modules", () => {
    const ran = run("run", "--data", folder, "--config", machineFile);
    expect(ran.error).toBeUndefined();
    expect(ran.stderr).toContain("this machine has not joined yet");
  });

  it("answers status and a setup command", () => {
    const status = run("status", "--data", folder, "--config", machineFile);
    expect(status.error).toBeUndefined();
    expect(status.stderr).toContain("this machine has not joined yet");
    const servers = run("servers", "--help");
    expect(servers.error).toBeUndefined();
    expect(servers.status, servers.stderr).toBe(0);
  });

  it("answers help and a Tab with no login: the help module and the completion of the app CLI", () => {
    const help = run("--help");
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("Daemon & setup");
    const vault = run("vault", "--help");
    expect(vault.status, vault.stderr).toBe(0);
    expect(vault.stdout).toContain("kitshn vault - read and set the keys of your stores");
    const tab = run("__complete", "--shell", "bash", "--", "sta");
    expect(tab.status, tab.stderr).toBe(0);
    expect(tab.stdout).toBe(":\nstats\nstate\nstatus\n");
    expect(tab.stderr).toBe("");
  });

  it("writes the editor types of a recipe, with no tsc or source beside the binary", () => {
    const app = join(folder, "app");
    mkdirSync(app);
    writeFileSync(
      join(app, "kitshn.recipe.ts"),
      'import { defineApp, site } from "kitshn";\nexport default defineApp(site({ folder: "." }));\n',
    );
    const types = run("types", "--dir", app);
    expect(types.status, types.stderr).toBe(0);
    expect(readFileSync(join(app, "kitshn-env.d.ts"), "utf8")).toContain("defineApp");
  });
});
