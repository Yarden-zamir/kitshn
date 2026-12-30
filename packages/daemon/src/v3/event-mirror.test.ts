// What the daemon removes from its mirrors and what it leaves, with a clock that a test moves.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { type CheckoutOptions, type CheckoutRequest, type Checkouts, checkouts } from "./event-checkout.ts";
import { type Runner, bunRunner } from "./run.ts";
import { SHIM, git, tempFolder, until } from "./testkit.ts";

const DAY = 24 * 3_600_000;

function source() {
  const dir = tempFolder();
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "uploadpack.allowFilter", "true");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (text: string) => {
    writeFileSync(join(dir, "code"), text);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", text);
    return git(dir, "rev-parse", "HEAD");
  };
  return { dir, main: commit("one"), commit };
}

function world(remote: string, runner: Runner = bunRunner) {
  const data = tempFolder();
  const repos = join(data, "repos");
  mkdirSync(repos);
  let ahead = 0;
  const logs: string[] = [];
  const cleanups: string[] = [];
  const options: CheckoutOptions = {
    data,
    log: (line) => void logs.push(line),
    remoteUrl: () => remote,
    manyPacks: 0,
    now: () => Date.now() + ahead,
    runner: {
      ...runner,
      async stream(argv, ...rest) {
        const code = await runner.stream(argv, ...rest);
        if (argv.includes("gc")) cleanups.push(argv[2]!);
        return code;
      },
    },
  };
  // One daemon has a data folder. The first sweep of a second one would delete what this one moves.
  let checkout: Checkouts | undefined;
  const start = () => (checkout ??= checkouts(options));
  const build = (
    revision: string,
    more: Partial<CheckoutRequest> = {},
    work: (folder: string) => string | Promise<string> = (folder) =>
      readFileSync(join(folder, "code"), "utf8"),
  ) =>
    start()(
      {
        cardId: "shop",
        repo: { fullName: "acme/shop", token: "fake", expiresAt: "x", defaultBranch: "main" },
        revision,
        signal: new AbortController().signal,
        ...more,
      } as CheckoutRequest,
      async (folder) => work(folder),
    );
  /** A mirror of this card that no run needed for a month. */
  const old = (name: string, cardId = name) => {
    const mirror = join(repos, `${name}.git`);
    mkdirSync(mirror);
    writeFileSync(join(mirror, "config"), `[kitshn]\n\tmirror = ${cardId}\n`);
    const at = new Date(Date.now() - 31 * DAY);
    writeFileSync(join(mirror, "kitshn-used"), "");
    utimesSync(join(mirror, "kitshn-used"), at, at);
    return mirror;
  };
  const pass = (ms: number) => void (ahead += ms);
  return {
    data,
    repos,
    mirror: join(repos, "shop.git"),
    logs,
    cleanups,
    start,
    build,
    old,
    pass,
  };
}

it(
  "keeps the mirror of a build that runs, also when the clock jumps",
  async () => {
    const repo = source();
    const { build, mirror, old, pass } = world(repo.dir);
    const go = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const long = build(repo.main, {}, async (folder) => {
      started.resolve();
      await go.promise;
      return git(folder, "log", "--format=%s");
    });
    await started.promise;
    // The daily look after a run of another card removes what nobody needs.
    await build(repo.main, { cardId: "other" });
    const gone = old("zzz");
    pass(31 * DAY);
    await build(repo.main, { cardId: "other" });
    await until(() => !existsSync(gone), "the look", SHIM.waitMs);
    expect(existsSync(mirror)).toBe(true);
    go.resolve();
    expect(await long).toBe("one");
  },
  SHIM.timeout,
);

it.skipIf(process.platform === "win32")("removes only mirrors that the daemon made", async () => {
  const { data, logs, old, repos, start } = world("");
  const mirrors = [old("aaa"), old("zzz")];
  // Nobody can remove a file from this one, or write one.
  const outside = join(data, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "notes"), "mine");
  symlinkSync(outside, join(repos, "linked.git"));
  symlinkSync(join(data, "nowhere"), join(repos, "dangling.git"));
  writeFileSync(join(repos, "file.git"), "x");
  mkdirSync(join(repos, "closed.git"), { mode: 0o500 });
  // Somebody's own repository, also a partial one, a copy of a mirror, and a name that no card has.
  const own = join(repos, "own.git");
  mkdirSync(join(own, "objects"), { recursive: true });
  writeFileSync(join(own, "config"), '[remote "origin"]\n\tpartialclonefilter = blob:none\n');
  const copy = old("copy", "aaa");
  const odd = old("my own backup");
  start();
  // The look takes the entries in the order of the file system, so a link can go after both mirrors.
  const gone = [...mirrors.map((each) => basename(each)), "linked.git", "dangling.git"];
  await until(() => !readdirSync(repos).some((name) => gone.includes(name)), "the look");
  expect(readdirSync(repos).toSorted()).toEqual(
    ["closed.git", "copy.git", "file.git", "my own backup.git", "own.git"].toSorted(),
  );
  expect([readdirSync(own).toSorted(), existsSync(copy), existsSync(odd)]).toEqual([
    ["config", "objects"],
    true,
    true,
  ]);
  expect(readdirSync(outside)).toEqual(["notes"]);
  expect(logs).toEqual([]);
});

it("looks only after the sweep of old checkouts, which would delete a mirror that it moves", async () => {
  const { data, old, start } = world("");
  const mirror = old("aaa");
  const left = join(data, "event-runs", "r-old");
  mkdirSync(left, { recursive: true });
  for (let n = 0; n < 200; n++) writeFileSync(join(left, String(n)), "");
  start();
  // At each turn, because a sweep that nobody waits for ends soon after.
  while (existsSync(mirror)) await new Promise(setImmediate);
  expect(existsSync(left)).toBe(false);
});

// The look takes the entries in the order of the file system, so with one of these names the good one goes first.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
  ["aaa", "zzz"],
  ["zzz", "aaa"],
] as const)("goes on after a mirror that it cannot remove (%s beside %s)", async (closed, open) => {
  const { logs, old, start } = world("");
  const [bad, good] = [old(closed), old(open)];
  rmSync(join(bad, "kitshn-used"));
  chmodSync(bad, 0o500);
  onTestFinished(() => chmodSync(bad, 0o700));
  // It is gone from its place long before the look goes on to the other one.
  for (let n = 0; n < 500; n++) writeFileSync(join(good, String(n)), "");
  start();
  await until(() => !existsSync(good) && logs.length > 0, "the look");
  expect(existsSync(bad)).toBe(true);
  expect(logs[0]).toContain(`the mirror ${bad} was not removed`);
});

it.skipIf(process.platform === "win32")("does nothing behind a link in place of all mirrors", async () => {
  const { data, old, repos, start } = world("");
  old("aaa");
  const real = join(data, "real");
  renameSync(repos, real);
  symlinkSync(real, repos);
  start();
  await Bun.sleep(200);
  expect(readdirSync(join(real, "aaa.git")).toSorted()).toEqual(["config", "kitshn-used"]);
});

it(
  "cleans up after runs that are refused, after a wrong clock, and leaves nothing of a cleanup that fails",
  async () => {
    const repo = source();
    const { build, cleanups, logs, mirror, pass } = world(repo.dir, {
      ...bunRunner,
      async stream(argv, ...rest) {
        if (!argv.includes("gc")) return bunRunner.stream(argv, ...rest);
        writeFileSync(join(argv[2]!, "objects", "pack", ".tmp-1-pack-new.pack"), "x");
        return 128;
      },
    });
    const refused = () =>
      expect(build(repo.main, { branch: "nowhere" })).rejects.toThrow("is not on nowhere");
    pass(3650 * DAY);
    await refused();
    pass(-3650 * DAY);
    await refused();
    await Bun.sleep(50);
    expect(cleanups).toEqual([]);
    // Another git can still write to this one.
    writeFileSync(join(mirror, "objects", "pack", "tmp_pack_other"), "x");
    pass(DAY + 1);
    await refused();
    await until(() => logs.length > 0, "the cleanup", SHIM.waitMs);
    expect(cleanups).toEqual([mirror]);
    expect(readdirSync(join(mirror, "objects", "pack")).filter((name) => /^\.?tmp/.test(name))).toEqual([
      "tmp_pack_other",
    ]);
  },
  SHIM.timeout,
);

it(
  "leaves no checkout, and still cleans up, when a run stops just as its code is ready",
  async () => {
    const repo = source();
    let after = 0;
    let out = new AbortController();
    const { build, cleanups, data, pass } = world(repo.dir, {
      ...bunRunner,
      async stream(argv, ...rest) {
        const code = await bunRunner.stream(argv, ...rest);
        // The checkout is done. The code goes through some promises before the run gets it.
        if (argv.includes("checkout"))
          void (async () => {
            for (let n = 0; n < after; n++) await Promise.resolve();
            out.abort();
          })();
        return code;
      },
    });
    const ends: string[] = [];
    for (; after < 10; after++) {
      out = new AbortController();
      ends.push(await build(repo.main, { signal: out.signal }).catch(() => "stopped"));
      await until(() => readdirSync(join(data, "event-runs")).length === 0, `the removal after ${after}`);
    }
    expect(new Set(ends)).toEqual(new Set(["stopped", "one"]));
    pass(DAY + 1);
    await build(repo.main);
    await until(() => cleanups.length > 0, "the cleanup", SHIM.waitMs);
  },
  SHIM.timeout,
);
