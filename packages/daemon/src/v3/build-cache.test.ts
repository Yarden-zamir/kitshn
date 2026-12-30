import type { BuildCache, BuildCacheReport } from "@kitshn/core/client";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BuildCacheKeeper } from "./build-cache.ts";
import type { Ran, Runner } from "./run.ts";
import { tempFolder } from "./testkit.ts";

const prune = (gb: number) =>
  `docker buildx prune --builder rootless --force --max-used-space ${gb}000000000`;

/** A machine whose Docker answers this, with a stand-in for the command. */
function machine(
  answer: {
    options?: string[] | null;
    root?: (home: string) => string;
    info?: Partial<Ran>;
    help?: Partial<Ran>;
    context?: () => string;
    prune?: () => Partial<Ran> | Promise<Partial<Ran>>;
  } = {},
) {
  const home = join(tempFolder(), "home", "kitshn");
  const own = join(home, ".local/share/docker");
  mkdirSync(own, { recursive: true });
  const data = join(home, "data");
  mkdirSync(data);
  const commands: string[] = [];
  const logs: string[] = [];
  const told: (BuildCacheReport | null)[] = [];
  const run: Runner["run"] = async (argv) => {
    const command = argv.join(" ");
    const ok = { code: 0, stdout: "", stderr: "" };
    if (command.endsWith("--help"))
      return { ...ok, stdout: "      --max-used-space bytes   Maximum", ...answer.help };
    const {
      options = ["name=seccomp,profile=builtin", "name=rootless"],
      root = (): string => own,
      context,
    } = answer;
    const said = { options, root: root(home), builder: context?.() ?? "rootless" };
    return { ...ok, stdout: JSON.stringify(said), ...answer.info };
  };
  const stream: Runner["stream"] = async (argv, onChunk, signal) => {
    commands.push(argv.join(" "));
    const stopped = new Promise<Partial<Ran>>((done) =>
      signal.addEventListener("abort", () => done({ code: null, stdout: "" })),
    );
    const ran = { code: 0, stdout: "ID\nabc\nTotal:\t14.25GB\n", stderr: "" };
    Object.assign(ran, await Promise.race([Promise.resolve(answer.prune?.() ?? {}), stopped]));
    for (const output of ["stdout", "stderr"] as const)
      await onChunk(new TextEncoder().encode(ran[output]), output);
    return ran.code;
  };
  const keeper = (set?: BuildCache | null | (() => BuildCache | null), as = home) => {
    const made: BuildCacheKeeper = new BuildCacheKeeper({
      data,
      runner: { run, stream },
      log: (line) => logs.push(line),
      set: () => (typeof set === "function" ? set() : set),
      onChanged: () => told.push(made.report()),
      home: as,
    });
    return made;
  };
  return { home, data, keeper, logs, commands, told };
}
const shared = { options: ["name=seccomp"], root: () => "/var/lib/docker" };

describe("the build cache of a machine", () => {
  it("keeps 10 GB on a Docker of kitshn alone, and says when and how much went, also after a restart", async () => {
    const box = machine();
    const keeper = box.keeper(null);
    expect(keeper.report()).toBeNull();
    await keeper.look();
    expect(box.told).toEqual([{ docker: "own" }]);
    await keeper.clean();
    expect(box.commands).toEqual([prune(10)]);
    const report = { docker: "own", last: { at: expect.any(Number), freed: 14_250_000_000 } };
    expect(box.told.at(-1)).toEqual(report);
    expect(box.logs).toEqual(["build cache: 14.3 GB removed, at most 10 GB stay"]);
    const again = box.keeper(null);
    await again.look();
    expect(again.report()).toEqual(keeper.report());
  });

  it.each<[string, Parameters<typeof machine>[0]]>([
    ["Docker Desktop, or one of the whole computer", shared],
    ["one of the whole computer with its data in this home", { options: ["name=seccomp"] }],
    ["one without security options", { options: null }],
    ["a rootless one of another user", { root: () => "/usr" }],
    ["a rootless one on another computer", { root: () => "/home/nobody-here/.local/share/docker" }],
  ])("starts as off on %s, until somebody sets a size", async (_what, answer) => {
    const box = machine(answer);
    const keeper = box.keeper(null);
    await keeper.clean();
    expect(box.commands).toEqual([]);
    expect(keeper.report()).toEqual({ docker: "shared" });
    await box.keeper(25).clean();
    expect(box.commands).toEqual([prune(25)]);
  });

  it.each<[string, BuildCache | null | undefined, Parameters<typeof machine>[0], BuildCacheReport]>([
    ["the card says off", "off", {}, { docker: "own" }],
    ["kitshn did not say anything yet", undefined, {}, { docker: "own" }],
    ["Docker names no context", 10, { context: () => "" }, { docker: "own" }],
    ["its answer is no JSON", 10, { info: { stdout: "WARNING" } }, { docker: "shared" }],
    ["no Docker answers", 10, { info: { code: 1 } }, { docker: "none" }],
    [
      "Docker has no option for a size",
      10,
      { help: { stdout: "      --keep-storage bytes" } },
      { docker: "own", old: true },
    ],
  ])("removes nothing while %s", async (_what, set, answer, report) => {
    const box = machine(answer);
    const keeper = box.keeper(set);
    await keeper.clean();
    expect(box.commands).toEqual([]);
    expect(keeper.report()).toEqual(report);
  });

  it("follows a link to the home, and takes no folder that only starts with its name", async () => {
    const box = machine();
    const link = join(tempFolder(), "link");
    symlinkSync(box.home, link);
    const linked = box.keeper(null, link);
    await linked.look();
    expect(linked.report()).toEqual({ docker: "own" });
    const beside = machine({
      root: (home: string): string => {
        mkdirSync(`${home}-2/docker`, { recursive: true });
        return `${home}-2/docker`;
      },
    }).keeper(null);
    await beside.look();
    expect(beside.report()).toEqual({ docker: "shared" });
  });

  it("says that a clean-up failed, and why only in the log", async () => {
    const box = machine({ prune: () => ({ code: 1, stdout: "", stderr: "no space left on device" }) });
    const keeper = box.keeper(5);
    await keeper.clean();
    expect(keeper.report()).toEqual({ docker: "own", last: { at: expect.any(Number), freed: null } });
    expect(box.logs).toEqual(["the clean-up of the build cache failed: no space left on device"]);
  });

  it("says that Docker is too old when BuildKit refuses the size, and tries again after the next build", async () => {
    const refused = {
      code: 1,
      stderr: "ERROR: buildkit v0.17.0+ is required for max-used-space and min-free-space filters",
    };
    const answers = [refused, {}];
    const box = machine({ prune: () => answers.shift()! });
    const keeper = box.keeper(5);
    await keeper.clean();
    expect(keeper.report()).toEqual({ docker: "own", old: true });
    await keeper.look();
    expect(keeper.report()).toEqual({ docker: "own", old: true });
    await keeper.clean();
    expect(keeper.report()).toEqual({
      docker: "own",
      last: { at: expect.any(Number), freed: 14_250_000_000 },
    });
  });

  it("keeps the last answer of a Docker that is slow now", async () => {
    const answer: Parameters<typeof machine>[0] = {};
    const box = machine(answer);
    const keeper = box.keeper(5);
    const slow = { code: null, stdout: "", timedOut: true } as const;
    Object.assign(answer, { info: slow, help: slow });
    await keeper.clean();
    expect(keeper.report()).toBeNull();
    Object.assign(answer, { info: undefined, help: undefined });
    await keeper.look();
    Object.assign(answer, { info: slow, help: slow });
    // The card keeps it. A clean-up needs an answer of its own.
    await keeper.clean();
    expect(keeper.report()).toEqual({ docker: "own" });
    expect(box.commands).toEqual([]);
  });

  it("cleans only the builder that its own look found, when somebody changes the context", async () => {
    let shared = false;
    const answer: Parameters<typeof machine>[0] = {
      context: () => (shared ? "company" : "rootless"),
      root: (home) => (shared ? "/var/lib/docker" : join(home, ".local/share/docker")),
    };
    const box = machine(answer);
    const keeper = box.keeper(null);
    await keeper.look();
    shared = true;
    answer.info = { code: null, stdout: "", timedOut: true };
    await keeper.clean();
    delete answer.info;
    await keeper.clean();
    expect(box.commands).toEqual([]);
    shared = false;
    await keeper.clean();
    expect(box.commands).toEqual([prune(10)]);
  });

  it.each(["{}", "[]", "{", '{"at":-1,"freed":5}', '{"at":5,"freed":-1}', '{"at":5,"freed":"5"}', "7"])(
    "names no clean-up when its file says %s",
    async (text) => {
      const box = machine();
      writeFileSync(join(box.data, "build-cache.json"), text);
      const keeper = box.keeper(null);
      await keeper.look();
      expect(keeper.report()).toEqual({ docker: "own" });
    },
  );

  it.each<[BuildCache, number[]]>([
    ["off", [5]],
    [50, [5, 50]],
    [5, [5]],
  ])("stops a clean-up for 5 GB when the card says %s, and starts again for a size", async (next, sizes) => {
    let set: BuildCache = 5;
    let end = () => {};
    const first = new Promise<void>((done) => (end = done));
    const box = machine({ prune: () => first.then(() => ({})) });
    const keeper = box.keeper(() => set);
    const cleaned = keeper.clean();
    while (box.commands.length === 0) await new Promise((done) => setTimeout(done, 1));
    set = next;
    keeper.settingChanged();
    if (next !== "off") end();
    await cleaned;
    expect(box.commands).toEqual(sizes.map(prune));
    expect(box.logs.some((line) => line.includes("stopped, because the setting changed"))).toBe(next !== 5);
    expect(keeper.report()).toHaveProperty("docker", "own");
    expect(keeper.report()?.last === undefined).toBe(next === "off");
  });

  it("goes on while Docker answers nothing for a moment, because the card says the same", async () => {
    let end = () => {};
    const first = new Promise<void>((done) => (end = done));
    const answer: Parameters<typeof machine>[0] = { prune: () => first.then(() => ({})) };
    const box = machine(answer);
    let set: BuildCache | null = null;
    const keeper = box.keeper(() => set);
    const cleaned = keeper.clean();
    while (box.commands.length === 0) await new Promise((done) => setTimeout(done, 1));
    answer.info = { code: 1 };
    await keeper.look();
    keeper.settingChanged();
    // The default in words is the same size.
    set = 10;
    keeper.settingChanged();
    end();
    await cleaned;
    expect(box.commands).toEqual([prune(10)]);
    expect(box.logs).toEqual(["build cache: 14.3 GB removed, at most 10 GB stay"]);
  });

  it("runs once at a time, and once more for all builds that end meanwhile", async () => {
    let end = () => {};
    const first = new Promise<void>((done) => (end = done));
    const box = machine({ prune: () => first.then(() => ({})) });
    const keeper = box.keeper(5);
    const cleaned = keeper.clean();
    while (box.commands.length === 0) await new Promise((done) => setTimeout(done, 1));
    const more = [keeper.clean(), keeper.clean()];
    end();
    await Promise.all([cleaned, ...more]);
    expect(box.commands).toHaveLength(2);
    await keeper.clean();
    expect(box.commands).toHaveLength(3);
  });
});
