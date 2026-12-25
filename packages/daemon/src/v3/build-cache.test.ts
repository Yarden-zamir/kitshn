import { mkdirSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cacheCleaner } from "./build-cache.ts";
import type { Ran, Runner } from "./run.ts";
import { tempFolder } from "./testkit.ts";

const PRUNE = "docker builder prune --force --filter until=168h";

/** A machine whose `docker info` answers this, with a stand-in for the command. */
function machine(answer: {
  options?: string[] | null;
  root?: (home: string) => string;
  info?: Partial<Ran>;
  prune?: Partial<Ran>;
}) {
  const home = join(tempFolder(), "home", "kitshn");
  const own = join(home, ".local/share/docker");
  mkdirSync(own, { recursive: true });
  const data = join(home, "data");
  mkdirSync(data);
  const commands: string[] = [];
  const logs: string[] = [];
  const run: Runner["run"] = async (argv) => {
    commands.push(argv.join(" "));
    const ok = { code: 0, stdout: "", stderr: "" };
    if (argv[1] === "builder") return { ...ok, stdout: "ID\nabc\nTotal:\t26.4GB\n", ...answer.prune };
    const { options = ["name=seccomp,profile=builtin", "name=rootless"], root = (): string => own } = answer;
    return { ...ok, stdout: JSON.stringify({ options, root: root(home) }), ...answer.info };
  };
  const runner = { run } as Runner;
  const cleaner = (as = home) => cacheCleaner({ data, runner, log: (line) => logs.push(line) }, as);
  return {
    home,
    data,
    cleaner,
    logs,
    prunes: () => commands.filter((command) => command === PRUNE).length,
    commands,
  };
}

describe("old build cache", () => {
  it("goes on a rootless Docker in the home of the daemon's user, and the log says how much", async () => {
    const box = machine({});
    await box.cleaner()();
    expect(box.commands.at(-1)).toBe(PRUNE);
    expect(box.logs).toEqual(["old build cache: Total:\t26.4GB"]);
  });

  it.each<[string, Parameters<typeof machine>[0]]>([
    [
      "Docker Desktop, or one of the whole computer",
      { options: ["name=seccomp"], root: () => "/var/lib/docker" },
    ],
    ["one of the whole computer with its data in this home", { options: ["name=seccomp"] }],
    ["one without security options", { options: null }],
    ["a rootless one of another user", { root: () => "/usr" }],
    ["a rootless one on another computer", { root: () => "/home/nobody-here/.local/share/docker" }],
    ["no Docker", { info: { code: 1, stderr: "Cannot connect to the Docker daemon" } }],
    ["an answer that is no JSON", { info: { stdout: "WARNING" } }],
  ])("stays on %s", async (_what, answer) => {
    const box = machine(answer);
    await box.cleaner()();
    expect(box.prunes()).toBe(0);
  });

  it("follows a link to the home, and takes no folder that only starts with its name", async () => {
    const box = machine({});
    const link = join(tempFolder(), "link");
    symlinkSync(box.home, link);
    await box.cleaner(link)();
    expect(box.prunes()).toBe(1);
    const beside = machine({
      root: (home: string): string => {
        mkdirSync(`${home}-2/docker`, { recursive: true });
        return `${home}-2/docker`;
      },
    });
    await beside.cleaner()();
    expect(beside.prunes()).toBe(0);
  });

  it("goes at most once a day, also after a restart and after a failure", async () => {
    const box = machine({ prune: { code: 1, stderr: "no space left on device" } });
    // Two builds end at the same moment, and then the daemon starts again.
    const clean = box.cleaner();
    await Promise.all([clean(), clean()]);
    await box.cleaner()();
    expect(box.prunes()).toBe(1);
    expect(box.logs).toEqual(["old build cache stays: no space left on device"]);
    const yesterday = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(join(box.data, "build-cache-cleaned"), yesterday, yesterday);
    await box.cleaner()();
    expect(box.prunes()).toBe(2);
  });
});
