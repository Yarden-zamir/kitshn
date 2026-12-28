// A command of an event with real git repositories and real job-shims: which commit it gets, who gets keys, and what
// becomes of it when its daemon or its lease goes.
import { NO_RECIPE_RUNTIME, type Printed } from "@kitshn/core";
import type { JobId } from "@kitshn/core/client";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { HandlerRun } from "./deliveries.ts";
import { type CheckoutOptions, CommitRefused, NoCode, checkouts } from "./event-checkout.ts";
import { type Functions, commandHandler } from "./event-command.ts";
import { isolatedEnv } from "./binary-fixture.ts";
import { Jobs } from "./jobs.ts";
import type { Publish } from "./release-files.ts";
import { SessionServer, execPort } from "./sessions.ts";
import { type Runner, bunRunner } from "./run.ts";
import { selfCommand } from "./self.ts";
import { SHIM, git, noFunctions, noPublish, tempFolder, testJobs, until } from "./testkit.ts";

/** `main` with one commit, `feature` with one more, an annotated tag on each, and the head of a fork's pull request. */
function source() {
  const dir = tempFolder();
  const commit = (text: string) => {
    writeFileSync(join(dir, "code"), text);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", text);
    return git(dir, "rev-parse", "HEAD");
  };
  git(dir, "init", "--quiet", "--initial-branch=main");
  const main = commit("one");
  git(dir, "tag", "-a", "v1", "-m", "v1");
  git(dir, "checkout", "--quiet", "-b", "feature");
  const feature = commit("two");
  git(dir, "tag", "v2-beta");
  const fork = git(dir, "commit-tree", "-p", main, "-m", "fork", `${main}^{tree}`);
  git(dir, "update-ref", "refs/pull/1/head", fork);
  return { dir, main, feature, fork, tag: git(dir, "rev-parse", "v1") };
}

function world(
  remote: string | ((fullName: string) => string),
  runner: Runner = bunRunner,
  publish: Publish = noPublish,
  functions: Functions = noFunctions,
  limits: Pick<CheckoutOptions, "idleMs" | "slowMs" | "now" | "manyPacks"> = {},
  baseEnv?: () => Record<string, string>,
) {
  const data = tempFolder();
  const { jobs, reports } = testJobs(data);
  const checkout = checkouts({
    data,
    runner,
    log: () => {},
    remoteUrl: typeof remote === "string" ? () => remote : remote,
    ...limits,
  });
  const handler = commandHandler(jobs, checkout, publish, functions, baseEnv);
  let runs = 0;
  const start = (
    type: string,
    event: object,
    command: string | { readonly export: string; readonly revision: string; readonly repo?: string },
    {
      secrets = {} as Record<string, string>,
      signal = new AbortController().signal,
      defaultBranch = "main",
      heartbeat = async () => "ok",
      files = undefined as readonly string[] | undefined,
      prerelease = undefined as boolean | undefined,
      steps = [] as string[],
    } = {},
  ) => {
    runs += 1;
    const id = `d${runs}_1` as JobId;
    let printed: Printed | null = null;
    const end = handler({
      printed: (said: Printed) => void (printed = said),
      lease: {
        deliveryId: `d${runs}`,
        attempt: 1,
        execution: { id, target: "machine", attempt: 1, log: "jobs.output" },
        event: { id: "e1", type, subject: "shop", data: event },
        handler:
          typeof command === "string"
            ? { kind: "command", run: command }
            : { kind: "recipe", repo: "shop", ...command },
        checkpoint: null,
        timeoutMs: 60_000,
        files,
        prerelease,
      },
      credentials: {
        secrets,
        secretKeys: Object.keys(secrets),
        repo: type.startsWith("github.")
          ? { fullName: "acme/shop", token: "fake-token-that-reads-the-shop", expiresAt: "x", defaultBranch }
          : null,
        ...(typeof command === "object" &&
          command.repo !== undefined && {
            code: {
              fullName: "acme/tools",
              token: "fake-token-that-reads-the-tools",
              expiresAt: "x",
              defaultBranch: "main",
            },
          }),
      },
      file: null,
      signal,
      heartbeat,
      commandEnded: () => void steps.push("the time of the command stops"),
      gettingCode: (is: boolean) => void steps.push(is ? "gets the code" : "has the code"),
      releaseToken: async () => {
        steps.push("token");
        return { fullName: "acme/shop", token: "fake-token-that-writes-the-release", expiresAt: "x" };
      },
    } as unknown as HandlerRun);
    return { id, end, printed: () => printed, log: () => jobs.output(id, { out: 0, err: 0 }, 10_000).out };
  };
  const left = () => (existsSync(join(data, "event-runs")) ? readdirSync(join(data, "event-runs")) : []);
  return { data, jobs, reports, start, left };
}

const pushed = (sha: string, branch: string) => ({ sha, branch });
const tagged = (sha: string, tag: string) => ({ sha, tag });
const passed = { _tag: "exited", code: 0, signal: null };
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe.skipIf(process.platform === "win32")("the command of an event", () => {
  it("starts with the PATH of a command, read at its start", async () => {
    let path = "/usr/bin:/bin";
    const { start } = world("", undefined, undefined, undefined, undefined, () => ({ PATH: path }));
    path += ":/of/the/person";
    const { end, log } = start("card.changed", {}, 'echo "$PATH"');
    expect(await end).toMatchObject(passed);
    expect(log()).toBe("/usr/bin:/bin:/of/the/person\n");
  });

  it(
    "runs in a clean checkout of exactly the commit of its event, and leaves nothing behind",
    async () => {
      const repo = source();
      const { start, left } = world(repo.dir);
      const show =
        'echo "$(cat code) $(git rev-parse HEAD) $KITSHN_SHA b=$KITSHN_BRANCH t=$KITSHN_TAG p=$KITSHN_PR"; git status --porcelain; touch rubbish';
      const branch = start("github.pushed", pushed(repo.feature, "feature"), show);
      expect(await branch.end).toEqual(passed);
      expect(branch.log()).toBe(`two ${repo.feature} ${repo.feature} b=feature t= p=\n`);
      // GitHub names the tag object of an annotated tag. The command gets the commit.
      expect(repo.tag).not.toBe(repo.main);
      const tag = start("github.tagged", tagged(repo.tag, "v1"), show);
      expect(await tag.end).toEqual(passed);
      expect(tag.log()).toBe(`one ${repo.main} ${repo.main} b= t=v1 p=\n`);
      const pull = start("github.pr_synced", { headSha: repo.feature, pr: 7 }, show);
      expect(await pull.end).toEqual(passed);
      expect(pull.log()).toBe(`two ${repo.feature} ${repo.feature} b= t= p=7\n`);
      expect(left()).toEqual([]);
      // The token is only for the fetch.
      const env = start("github.pushed", pushed(repo.main, "main"), "env; git config --list");
      await env.end;
      expect(env.log()).not.toContain("fake-token-that-reads-the-shop");
      expect(env.log()).not.toContain(btoa("x-access-token:fake-token-that-reads-the-shop"));
      // Any other event names no commit.
      const other = start("job.ended", {}, 'pwd; echo "sha=$KITSHN_SHA"', {
        secrets: { KITSHN_SHA: "from a card" },
      });
      await other.end;
      expect(other.log()).toBe(`${process.env["HOME"]}\nsha=\n`);
      // A key of a card never says how the shell starts.
      const steered = start("job.ended", {}, "echo hello", { secrets: { BASH_ENV: "x", API_KEY: "y" } });
      await expect(steered.end).rejects.toThrow("The key BASH_ENV changes how programs start");
    },
    SHIM.timeout,
  );

  it(
    "gives the commit the end of its masked log and its notes, and only an event of a commit has them",
    async () => {
      const repo = source();
      const { start } = world(repo.dir);
      const run = start(
        "github.pushed",
        pushed(repo.main, "main"),
        'echo "at $PWD/src/a.ts with $API_KEY in $HOME"; echo "::error file=$PWD/src/a.ts,line=3::$API_KEY is wrong" >&2; exit 4',
        { secrets: { API_KEY: "s3cret-value" } },
      );
      expect(await run.end).toEqual({ ...passed, code: 4 });
      const { log, notes } = run.printed()!;
      expect(log.split("\n").toSorted()).toEqual([
        "::error file=src/a.ts,line=3::[secret] is wrong",
        "at src/a.ts with [secret] in ~",
      ]);
      expect(notes).toEqual([
        { level: "failure", path: "src/a.ts", startLine: 3, endLine: 3, message: "[secret] is wrong" },
      ]);
      const other = start("job.ended", {}, "echo hello");
      await other.end;
      expect(other.printed()).toBeNull();
    },
    SHIM.timeout,
  );

  it(
    "never runs a commit that no branch or tag holds, and gives keys only to a commit on the default branch",
    async () => {
      const repo = source();
      const { start, left, reports } = world(repo.dir);
      const secrets = { API_KEY: "s3cret" };
      const run = 'echo "key=$API_KEY"';
      for (const [event, given, why] of [
        [pushed(repo.fork, "main"), {}, "is on no branch or tag"],
        [pushed("a".repeat(40), "main"), {}, "is on no branch or tag"],
        [pushed(repo.feature, "feature"), { secrets }, "is not on main"],
        [tagged(repo.feature, "v2-beta"), { secrets }, "is not on main"],
        // GitHub names the branch of now. Another one was the default when the commit came.
        [pushed(repo.feature, "feature"), { secrets, defaultBranch: "main" }, "is not on main"],
        [tagged(repo.main, "v1"), { secrets, defaultBranch: "trunk" }, "is not on trunk"],
      ] as const) {
        const refused = start("github.pushed", event, run, given).end;
        await expect(refused).rejects.toThrow(CommitRefused);
        await expect(refused).rejects.toThrow(why);
      }
      const pull = start("github.pr_synced", { headSha: repo.main, pr: 7 }, run, { secrets });
      await expect(pull.end).rejects.toThrow(CommitRefused);
      expect(reports).toEqual([]);
      const release = start("github.tagged", tagged(repo.tag, "v1"), run, { secrets });
      expect(await release.end).toEqual(passed);
      expect(release.log()).toBe("key=[secret]\n");
      // A branch that starts at a commit of the default branch has no code of its own yet.
      expect(await start("github.pushed", pushed(repo.main, "new"), run, { secrets }).end).toEqual(passed);
      expect(left()).toEqual([]);
    },
    SHIM.timeout,
  );

  it(
    "reports the exit code, shows its output while it runs, and ends with every child when its lease goes",
    async () => {
      const repo = source();
      const { start, left, jobs } = world(repo.dir);
      expect(await start("github.pushed", pushed(repo.main, "main"), "exit 75").end).toEqual({
        ...passed,
        code: 75,
      });
      // A command can say why too, as `notHere` of a function does.
      const says = 'echo "on battery" > "$KITSHN_WHY"; exit 75';
      expect(await start("github.pushed", pushed(repo.main, "main"), says).end).toEqual({
        ...passed,
        code: 75,
        why: "on battery",
      });
      // Neither its log nor a run that passed says why.
      for (const [line, code] of [
        ['echo "the build failed: an older line"; exit 5', 5],
        ['echo no > "$KITSHN_WHY"', 0],
      ] as const)
        expect(await start("github.pushed", pushed(repo.main, "main"), line).end).toEqual({
          ...passed,
          code,
        });
      expect(left()).toEqual([]);
      const lease = new AbortController();
      const long = start("github.pushed", pushed(repo.main, "main"), "sleep 60 & echo $!; wait", {
        signal: lease.signal,
      });
      await until(() => jobs.get(long.id) !== null && /\d+\n/.test(long.log()), "the output", SHIM.waitMs);
      const child = Number(long.log());
      expect(gone(child)).toBe(false);
      if (process.platform === "darwin")
        expect(await bunRunner.run(["pmset", "-g", "assertions"])).toMatchObject({
          stdout: expect.stringContaining("caffeinate"),
        });
      lease.abort();
      expect(await long.end).toEqual({ _tag: "exited", code: null, signal: "KILL" });
      await until(() => gone(child), "the end of the child", SHIM.waitMs);
      expect(left()).toEqual([]);
    },
    SHIM.timeout,
  );

  it("never starts a command whose run was canceled during the checkout", async () => {
    const repo = source();
    const { start, left, reports } = world(repo.dir);
    const run = start("github.pushed", pushed(repo.main, "main"), "echo ran", {
      heartbeat: async () => "canceled",
    });
    await expect(run.end).rejects.toThrow("the run stopped");
    expect(reports).toEqual([]);
    expect(left()).toEqual([]);
  });

  it(
    "has a log from the lease to the end: nothing yet, the lines so far, and what kitshn does after the program",
    async () => {
      const repo = source();
      const fetching = Promise.withResolvers<void>();
      const uploading = Promise.withResolvers<void>();
      const runner: Runner = {
        ...bunRunner,
        async stream(argv, ...rest) {
          if (argv.includes("fetch")) await fetching.promise;
          return bunRunner.stream(argv, ...rest);
        },
      };
      const { data, start, jobs } = world(repo.dir, runner, async ({ says, prerelease }) => {
        expect(prerelease).toBe(false);
        says("kitshn puts 1 file into the release of v1.");
        await uploading.promise;
        return { url: "https://github.com/x", files: [{ name: "app.dmg", size: 4 }] };
      });
      const server = new SessionServer({ jobs } as never);
      const port = execPort(jobs, server, { home: data } as never);
      const open = server.openRun()!;
      const read = async (from = { out: 0, err: 0 }) => port.output(id, from, 10_000);
      const go = join(data, "go");
      const run = start(
        "github.tagged",
        tagged(repo.tag, "v1"),
        `echo one; while [ ! -e ${go} ]; do sleep 0.05; done; printf two`,
        { files: ["*.dmg"], prerelease: false },
      );
      const { id } = run;
      // Of a Job that this machine does not hold, it still says that it has nothing.
      await expect(read()).rejects.toThrow("has no output on this machine");
      open.started(id, () => {});
      const nothing = { out: "", err: "", next: { out: 0, err: 0 }, done: false };
      expect(await read()).toEqual(nothing);
      fetching.resolve();
      await until(() => jobs.get(id) !== null && run.log() !== "", "the first line", SHIM.waitMs);
      const first = await read();
      expect(first).toEqual({ ...nothing, out: "one\n", next: { out: 4, err: 0 } });
      expect(await read(first.next)).toEqual({ ...nothing, next: first.next });
      writeFileSync(go, "");
      await until(() => run.log().includes("kitshn puts"), "the line of kitshn", SHIM.waitMs);
      expect(await read(first.next)).toMatchObject({
        out: "two\nkitshn puts 1 file into the release of v1.\n",
        done: false,
      });
      uploading.resolve();
      await run.end;
      expect(await read()).toMatchObject({ done: false });
      open.ended();
      expect(await read()).toMatchObject({
        out: expect.stringMatching(/^one\ntwo\nkitshn puts/),
        done: true,
      });
    },
    SHIM.timeout,
  );

  it(
    "leaves no folder of a checkout that failed, and lets no other fetch hold up its end",
    async () => {
      const repo = source();
      const fetching = Promise.withResolvers<void>();
      const fetches = Promise.withResolvers<void>();
      let mode: "broken" | "slow" | null = "broken";
      const runner: Runner = {
        ...bunRunner,
        async run(argv, options) {
          return bunRunner.run(argv, options);
        },
        async stream(argv, ...rest) {
          if (mode === "broken" && argv.includes("checkout")) {
            await rest[0](Buffer.from("No space left on device"), "stderr");
            return 128;
          }
          if (mode === "slow" && argv.includes("fetch")) {
            fetches.resolve();
            await fetching.promise;
          }
          return bunRunner.stream(argv, ...rest);
        },
      };
      const { data, start, left } = world(repo.dir, runner);
      const event = pushed(repo.main, "main");
      await expect(start("github.pushed", event, "true").end).rejects.toThrow("No space left");
      expect(left()).toEqual([]);
      mode = null;
      const go = join(data, "go");
      const first = start("github.pushed", event, `while [ ! -e ${go} ]; do sleep 0.05; done`);
      await until(() => left().length === 1, "the first checkout", SHIM.waitMs);
      mode = "slow";
      const second = start("github.pushed", event, "true");
      await fetches.promise;
      writeFileSync(go, "");
      expect(await first.end).toEqual(passed);
      fetching.resolve();
      expect(await second.end).toEqual(passed);
      expect(left()).toEqual([]);
    },
    SHIM.timeout,
  );

  describe("a repository with many old files", () => {
    /** GitHub leaves files out when somebody asks, and gives a single one later. */
    const big = () => {
      const repo = source();
      git(repo.dir, "config", "uploadpack.allowFilter", "true");
      git(repo.dir, "config", "uploadpack.allowAnySHA1InWant", "true");
      return repo;
    };
    const missing = (mirror: string) =>
      git(mirror, "rev-list", "--objects", "--all", "--missing=print")
        .split("\n")
        .filter((line) => line.startsWith("?")).length;
    const packs = (mirror: string) =>
      readdirSync(join(mirror, "objects", "pack")).filter((name) => name.startsWith("tmp_"));
    /** A fetch that writes a pack each few ms for as long as `goes` says, and then stands still until it is stopped. */
    const hangs = (mirror: () => string, goes: (written: number) => boolean): Runner => ({
      ...bunRunner,
      async stream(argv, onChunk, signal, options) {
        if (!argv.includes("fetch")) return bunRunner.stream(argv, onChunk, signal, options);
        const file = join(mirror(), "objects", "pack", "tmp_pack_mine");
        for (let written = 1; !signal.aborted; written++) {
          if (goes(written)) writeFileSync(file, "x".repeat(written));
          await Bun.sleep(10);
        }
        return null;
      },
    });

    it(
      "gets every commit and tag, and only the files of its own commit",
      async () => {
        const repo = big();
        const { data, start } = world(repo.dir);
        const mirror = join(data, "repos", "shop.git");
        const run = start(
          "github.pushed",
          pushed(repo.feature, "feature"),
          "cat code; git log --format=%s; git describe --tags; git show HEAD~1:code",
        );
        expect(await run.end).toEqual(passed);
        // An old file comes when the build asks for it.
        expect(run.log()).toBe("two" + "two\none\nv2-beta\n" + "one");
        const other = world(repo.dir);
        await other.start("github.pushed", pushed(repo.feature, "feature"), "true").end;
        expect(missing(join(other.data, "repos", "shop.git"))).toBe(1);
        // It went to the git folder of that build, not into the mirror.
        expect(missing(mirror)).toBe(1);
        // The head of a fork is on GitHub too, and no lazy fetch brings it in.
        await expect(start("github.pushed", pushed(repo.fork, "main"), "true").end).rejects.toThrow(
          "is on no branch or tag",
        );
      },
      SHIM.timeout,
    );

    it(
      "goes on with a mirror that has all files already",
      async () => {
        const repo = big();
        const { data, start } = world(repo.dir);
        mkdirSync(join(data, "repos"));
        git(data, "clone", "--quiet", "--mirror", repo.dir, "repos/shop.git");
        git(repo.dir, "checkout", "--quiet", "main");
        writeFileSync(join(repo.dir, "code"), "three");
        git(repo.dir, "commit", "--quiet", "-am", "three");
        const sha = git(repo.dir, "rev-parse", "HEAD");
        const run = start("github.pushed", pushed(sha, "main"), "cat code; git show HEAD~1:code");
        expect(await run.end).toEqual(passed);
        expect(run.log()).toBe("threeone");
      },
      SHIM.timeout,
    );

    it(
      "may take as long as it moves, and ends when it stands still",
      async () => {
        const repo = big();
        const folders: string[] = [];
        const mirror = () => join(folders[0]!, "repos", "shop.git");
        const idleMs = 400;
        let last = 0;
        const { data, start } = world(
          repo.dir,
          hangs(mirror, (written) => written < 100 && (last = Date.now()) > 0),
          noPublish,
          noFunctions,
          { idleMs },
        );
        folders.push(data);
        const begun = Date.now();
        const error = await start("github.pushed", pushed(repo.main, "main"), "true").end.catch(
          (failed: unknown) => failed,
        );
        expect(error).toBeInstanceOf(NoCode);
        expect((error as NoCode).shown).toContain("The fetch of the repository stopped: no data came");
        expect(last - begun).toBeGreaterThan(idleMs * 2);
        // What it got so far goes at once. One that a daemon before left goes when it is old.
        expect(packs(mirror())).toEqual([]);
        const old = join(mirror(), "objects", "pack", "tmp_pack_old");
        writeFileSync(old, "x");
        const hourAgo = new Date(Date.now() - 3_600_000);
        utimesSync(old, hourAgo, hourAgo);
        const next = world(repo.dir);
        mkdirSync(join(next.data, "repos"));
        renameSync(mirror(), join(next.data, "repos", "shop.git"));
        expect(await next.start("github.pushed", pushed(repo.main, "main"), "true").end).toEqual(passed);
        expect(packs(join(next.data, "repos", "shop.git"))).toEqual([]);
      },
      SHIM.timeout,
    );

    it(
      "says in the log how far it is, and the program writes after that",
      async () => {
        const repo = big();
        const go = Promise.withResolvers<void>();
        const runner: Runner = {
          ...bunRunner,
          async stream(argv, onChunk, ...rest) {
            if (argv.includes("fetch")) {
              await onChunk(
                Buffer.from("remote: hi\nReceiving objects:  43% (43/100), 5.00 MiB\r"),
                "stderr",
              );
              await go.promise;
            }
            return bunRunner.stream(argv, onChunk, ...rest);
          },
        };
        const { data, jobs, start } = world(repo.dir, runner, noPublish, noFunctions, { slowMs: 200 });
        const steps: string[] = [];
        const command = `touch ${data}/began; while [ ! -e ${data}/go ]; do sleep 0.05; done; echo ran; exit 75`;
        const run = start("github.pushed", pushed(repo.main, "main"), command, { steps });
        const read = (from = 0) => jobs.output(run.id, { out: from, err: 0 }, 10_000, true);
        await until(() => read().out !== "", "the first line");
        const line = "kitshn still gets the code. Receiving objects:  43% (43/100), 5.00 MiB\n";
        const early = read();
        expect(early).toMatchObject({ out: line, done: false });
        expect(read(early.next.out).out.replaceAll(line, "")).toBe("");
        go.resolve();
        // A program that writes nothing yet: the log does not end with an old line about the fetch.
        await until(() => existsSync(join(data, "began")), "the program", SHIM.waitMs);
        expect(read().out.replaceAll(/kitshn still gets the code\..*\n/g, "")).toBe("kitshn has the code.\n");
        writeFileSync(join(data, "go"), "");
        // It gives the commit back. Its log is there right after that.
        expect(await run.end).toEqual({ ...passed, code: 75 });
        const { out, done } = jobs.output(run.id, { out: 0, err: 0 }, 10_000);
        expect([out.startsWith(line), out.endsWith("\nkitshn has the code.\nran\n"), done]).toEqual([
          true,
          true,
          true,
        ]);
        // The commit gets the lines of the program only.
        expect(run.printed()!.log).toBe("ran");
        expect(steps).toEqual(["gets the code", "has the code"]);
      },
      SHIM.timeout,
    );
  });

  describe("a mirror", () => {
    const DAY = 24 * 3_600_000;
    /** A clock that a test moves, and the git commands of kitshn that are no part of a run. */
    function days(repo: ReturnType<typeof source>) {
      let ahead = 0;
      const cleanups: string[] = [];
      const runner: Runner = {
        ...bunRunner,
        async stream(argv, ...rest) {
          const code = await bunRunner.stream(argv, ...rest);
          if (argv.includes("gc")) cleanups.push(argv.at(-2)!);
          return code;
        },
      };
      const limits = { now: () => Date.now() + ahead, manyPacks: 3 };
      const made = world(repo.dir, runner, noPublish, noFunctions, limits);
      const mirror = join(made.data, "repos", "shop.git");
      const build = (sha = repo.main) => made.start("github.pushed", pushed(sha, "main"), "true").end;
      return { ...made, runner, mirror, build, cleanups, pass: (ms: number) => void (ahead += ms) };
    }
    const count = (mirror: string) => {
      const said = git(mirror, "count-objects", "-v");
      const of = (name: string) => Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(said)![1]);
      return { loose: of("count"), packs: of("packs") };
    };

    it(
      "gets cleaned up once a day after a run, and never by a fetch",
      async () => {
        const repo = source();
        git(repo.dir, "config", "uploadpack.allowFilter", "true");
        git(repo.dir, "config", "uploadpack.allowAnySHA1InWant", "true");
        const { build, cleanups, data, mirror, pass, start } = days(repo);
        await build();
        git(repo.dir, "checkout", "--quiet", "main");
        const change = (text: string) => {
          writeFileSync(join(repo.dir, "code"), text);
          git(repo.dir, "commit", "--quiet", "-am", text);
          return git(repo.dir, "rev-parse", "HEAD");
        };
        for (const text of ["a", "b", "c"]) await build(change(text));
        const old = git(repo.dir, "rev-parse", "HEAD");
        git(repo.dir, "reset", "--quiet", "--hard", repo.main);
        const forced = change("d");
        await build(forced);
        expect(cleanups).toEqual([]);
        const before = count(mirror);
        expect(before.packs).toBeGreaterThan(3);
        pass(DAY + 1);
        // A build that still borrows from the mirror keeps it as it is, also when another one ends.
        const go = join(data, "go");
        const long = start(
          "github.pushed",
          pushed(forced, "main"),
          `touch ${go}.in; while [ ! -e ${go} ]; do sleep 0.05; done; git log --oneline | wc -l`,
        );
        await until(() => existsSync(`${go}.in`), "the long build", SHIM.waitMs);
        await build(forced);
        await Bun.sleep(200);
        expect(cleanups).toEqual([]);
        writeFileSync(go, "");
        expect(await long.end).toEqual(passed);
        await until(() => cleanups.length > 0, "the cleanup", SHIM.waitMs);
        expect(cleanups).toEqual(["gc"]);
        expect(count(mirror).packs).toBeLessThan(before.packs);
        // Known limit: git never drops what came from GitHub without all files, also not after a forced push.
        expect(git(mirror, "cat-file", "-t", old)).toBe("commit");
        await build(forced);
        await Bun.sleep(100);
        expect(cleanups).toHaveLength(1);
        // Few packs, and many loose objects that nobody used for two weeks. Before them, a day needs no cleanup.
        pass(DAY + 1);
        await build(forced);
        await Bun.sleep(200);
        expect(cleanups).toHaveLength(1);
        const loose = join(data, "loose");
        mkdirSync(loose);
        // The daemon looks into one of the 256 folders, as git does. These all go there.
        const files: string[] = [];
        for (let n = 0; files.length < 30; n++) {
          const text = `loose ${n}`;
          const id = createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex");
          if (!id.startsWith("17")) continue;
          files.push(join(loose, String(n)));
          writeFileSync(files.at(-1)!, text);
        }
        git(mirror, "hash-object", "-w", ...files);
        expect(count(mirror).loose).toBeGreaterThanOrEqual(30);
        const longAgo = new Date(Date.now() - 15 * DAY);
        const objects = join(mirror, "objects");
        for (const folder of readdirSync(objects).filter((name) => /^[0-9a-f]{2}$/.test(name)))
          for (const name of readdirSync(join(objects, folder)))
            utimesSync(join(objects, folder, name), longAgo, longAgo);
        pass(DAY + 1);
        await build(forced);
        await until(() => cleanups.length > 1, "the second cleanup", SHIM.waitMs);
        expect(count(mirror).loose).toBeLessThan(10);
        expect(await build(forced)).toEqual(passed);
      },
      SHIM.timeout,
    );

    it(
      "goes after 30 days without a run, also when its card is gone, and comes back with the next run",
      async () => {
        const repo = source();
        const { build, data, mirror, pass, runner } = days(repo);
        const other = join(data, "repos", "gone.git");
        await build();
        // The daemon knows its mirrors by this line in their config.
        mkdirSync(other);
        writeFileSync(join(other, "config"), "[kitshn]\n\tmirror = gone\n");
        // A build of an older kitshn could put a link there. Nobody writes through it, and what it names stays.
        const outside = join(data, "outside");
        writeFileSync(outside, "mine");
        rmSync(join(mirror, "kitshn-used"));
        symlinkSync(outside, join(mirror, "kitshn-used"));
        await build();
        expect(readFileSync(outside, "utf8")).toBe("mine");
        const open = (ahead: number) =>
          checkouts({
            data,
            runner,
            log: () => {},
            remoteUrl: () => repo.dir,
            now: () => Date.now() + ahead,
          });
        // A mirror from before kitshn kept the time counts from now.
        open(0);
        await until(() => existsSync(join(other, "kitshn-used")), "the first look");
        pass(29 * DAY);
        await build();
        await Bun.sleep(100);
        expect([existsSync(mirror), existsSync(other)]).toEqual([true, true]);
        pass(2 * DAY);
        await build();
        await until(() => !existsSync(other), "the end of the other mirror", SHIM.waitMs);
        expect(existsSync(mirror)).toBe(true);
        // The daemon looks when it starts too.
        open(62 * DAY);
        await until(() => !existsSync(mirror), "the end of this mirror", SHIM.waitMs);
        expect(await build()).toEqual(passed);
      },
      SHIM.timeout,
    );
  });

  it("starts the daemon also when an old checkout stays", async () => {
    const data = tempFolder();
    const old = join(data, "event-runs", "r-old");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "file"), "");
    chmodSync(old, 0o500);
    onTestFinished(() => chmodSync(old, 0o700));
    const logs: string[] = [];
    checkouts({ data, runner: bunRunner, log: (line) => logs.push(line) });
    await until(() => logs.length > 0, "the failed sweep", SHIM.waitMs);
    expect(logs[0]).toContain("was not removed");
  });

  it(
    "publishes its files after exit 0 only, when nothing of it runs any more, and before the checkout goes",
    async () => {
      const repo = source();
      const steps: string[] = [];
      let pid = 0;
      const { start, left } = world(
        repo.dir,
        bunRunner,
        async ({ folder, files, tag, commit, token, holds }) => {
          pid = Number(readFileSync(join(folder, "pid"), "utf8"));
          await until(() => gone(pid), "the end of what the command left", SHIM.waitMs);
          steps.push(
            `publish ${files.join()} of ${tag} ${commit} ${readFileSync(join(folder, "app.dmg"), "utf8")}`,
          );
          expect(await holds()).toBe(true);
          await token();
          return { url: "https://github.com/x", files: [{ name: "app.dmg", size: 4 }] };
        },
      );
      const build = 'sleep 60 >/dev/null 2>&1 & echo $! > pid; printf "dmg " > app.dmg; env';
      const options = { files: ["*.dmg"], steps };
      const run = start("github.tagged", tagged(repo.tag, "v1"), build, options);
      expect(await run.end).toEqual({
        ...passed,
        release: { url: "https://github.com/x", files: [{ name: "app.dmg", size: 4 }] },
      });
      expect(pid).toBeGreaterThan(0);
      // The commit behind the annotated tag.
      expect(steps).toEqual([
        "the time of the command stops",
        `publish *.dmg of v1 ${repo.main} dmg `,
        "token",
      ]);
      expect(run.log()).not.toContain("fake-token-that-writes-the-release");
      expect(left()).toEqual([]);
      for (const code of [1, 75]) {
        const bad = start("github.tagged", tagged(repo.tag, "v1"), `touch app.dmg; exit ${code}`, options);
        expect(await bad.end).toEqual({ ...passed, code });
      }
      expect(await start("github.tagged", tagged(repo.tag, "v1"), "true").end).toEqual(passed);
      expect(steps).toHaveLength(3);
    },
    SHIM.timeout,
  );

  it(
    "keeps its exit when publishing breaks, so no other machine builds it again",
    async () => {
      const repo = source();
      const lease = new AbortController();
      const { start } = world(repo.dir, bunRunner, async ({ signal }) => {
        if (signal === lease.signal) lease.abort();
        throw new Error("Bun fell over");
      });
      const files = ["*.dmg"];
      expect(await start("github.tagged", tagged(repo.tag, "v1"), "true", { files }).end).toEqual({
        ...passed,
        release: { problem: "The build passed, but kitshn could not publish it: Bun fell over" },
      });
      // A stop is no end of the build.
      const stopped = start("github.tagged", tagged(repo.tag, "v1"), "true", { files, signal: lease.signal });
      await expect(stopped.end).rejects.toThrow("Bun fell over");
    },
    SHIM.timeout,
  );

  it(
    "never outlives its daemon, unlike any other Job",
    async () => {
      const data = tempFolder();
      const script = join(data, "daemon.ts");
      const module = (name: string) => JSON.stringify(join(import.meta.dirname, name));
      // A daemon of its own, so that this test can kill it.
      writeFileSync(
        script,
        `import { Jobs } from ${module("jobs.ts")};
         const jobs = new Jobs({ data: ${JSON.stringify(data)}, shimCommand: async () => ${JSON.stringify(selfCommand())}, log: () => {}, report: () => true });
         const argv = (name) => ["sh", "-c", "echo $$ > ${data}/" + name + "; exec sleep 60"];
         const rest = { cwd: "/", env: { PATH: process.env.PATH }, stdin: false };
         await jobs.start("run_1", { argv: argv("run"), ...rest, endsWithDaemon: true });
         await jobs.start("other", { argv: argv("other"), ...rest });
         console.log("ready");
         setInterval(() => {}, 1000);`,
      );
      const daemon = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
      onTestFinished(() => void daemon.kill("SIGKILL"));
      const pid = (name: string) => Number(readFileSync(join(data, name), "utf8"));
      const wrote = (name: string) => existsSync(join(data, name)) && pid(name) > 0;
      await new Promise((resolve) => daemon.stdout.once("data", resolve));
      await until(() => wrote("run") && wrote("other"), "both programs", SHIM.waitMs);
      onTestFinished(() => void process.kill(pid("other"), "SIGKILL"));
      expect(gone(pid("run"))).toBe(false);
      daemon.kill("SIGKILL");
      await until(() => gone(pid("run")), "the end of the run", SHIM.waitMs);
      expect(gone(pid("other"))).toBe(false);
      // The next daemon hears how it ended.
      const reports: unknown[] = [];
      const next = new Jobs({
        data,
        shimCommand: async () => selfCommand(),
        log: () => {},
        report: (jobId, event) => reports.push({ jobId, event }) > 0,
      });
      onTestFinished(() => next.close());
      await until(() => existsSync(join(next.folder("run_1"), "exit.json")), "the end on disk", SHIM.waitMs);
      await next.recover();
      expect(reports).toEqual([{ jobId: "run_1", event: { kind: "exit", code: null, signal: "KILL" } }]);
    },
    SHIM.timeout,
  );
});

const FUNCTIONS = `import { spawnSync, execFileSync } from "node:child_process";
import { defineApp, notHere, retry, service, subscribe } from "kitshn";
import { word } from "./lib.ts";
const on = "github.tagged";
const runOn = "mac";
export default defineApp(({ repo }) => service({
  command: ["x"],
  subscriptions: {
    build: subscribe({ on, runOn, files: ["*.zip"], run: async (event, ctx) => {
      console.log(word, repo.slug, event.data.tag, process.env.KITSHN_TAG, process.env.KITSHN_SHA, Object.keys(ctx).join(), process.env.SETUP);
      execFileSync("sh", ["build.sh"], { stdio: "inherit" });
      setInterval(() => {}, 60_000);
    } }),
    throws: subscribe({ on, runOn, run: () => { throw new Error("no such key " + process.env.KEY); } }),
    battery: subscribe({ on, runOn, run: () => {
      console.log("not on this machine: an older line");
      process.stdout.write("checking...");
      return notHere("on battery,\\r\\n  and " + process.env.KEY);
    } }),
    long: subscribe({ on, runOn, run: () => { throw new Error("no room: " + "x".repeat(70_000)); } }),
    again: subscribe({ on, runOn, run: (() => retry()) as never }),
    never: subscribe({ on, runOn, run: () => new Promise(() => {}) }),
    shell: subscribe({ on, runOn, run: async () => {
      const { $ } = await import("bun");
      await $\`test -f bunfig.toml && echo in the shell of bun\`;
    } }),
    waits: subscribe({ on, runOn, run: () => void spawnSync("sh", ["-c", "sleep 60 & echo $!; wait"], { stdio: "inherit" }) }),
  },
}));
`;

/** A repo whose `v1` is on the commit after the deploy, and that commit has other code in its recipe. */
function deployed() {
  const dir = tempFolder();
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "x");
    return git(dir, "rev-parse", "HEAD");
  };
  git(dir, "init", "--quiet", "--initial-branch=main");
  const revision = commit({
    "kitshn.recipe.ts": FUNCTIONS,
    "lib.ts": 'export const word: string = "deployed";\n',
    "build.sh": "echo old",
  });
  const sha = commit({
    "kitshn.recipe.ts": "throw new Error('the pushed code ran')",
    "lib.ts": "",
    // What Bun reads where it starts, and it may not keep the deployed function from starting.
    "bunfig.toml": 'preload = ["./not-there.ts"]',
    ".env": "SETUP=commit",
    "build.sh":
      'cat; echo "$KEY in $(pwd)"; echo $KEY; echo "::error file=$(pwd)/a.ts,line=3::broken"; touch app.zip',
  });
  git(dir, "tag", "v1");
  return { dir, revision, sha };
}

describe.skipIf(process.platform === "win32")("a function that builds a commit", () => {
  for (const kind of ["bun", "node"] as const) {
    const path = Bun.which(kind, { PATH: isolatedEnv("").PATH! });
    const functions: Functions = { runtime: () => ({ kind, path: path! }), zone: () => "example.com" };

    it.skipIf(path === null)(
      `runs with ${kind} as a command does: the deployed code, in the checkout of the commit`,
      async () => {
        const repo = deployed();
        let published = "";
        const { start, left } = world(
          repo.dir,
          bunRunner,
          async ({ folder, files, tag }) => {
            published = `${files.join()} ${tag} ${existsSync(join(folder, "app.zip"))}`;
            return { url: "https://github.com/x", files: [] };
          },
          functions,
        );
        const run = (name: string) =>
          start(
            "github.tagged",
            tagged(repo.sha, "v1"),
            { export: name, revision: repo.revision },
            {
              secrets: { KEY: "s3cret  value" },
              ...(name === "build" && { files: ["*.zip"] }),
            },
          );
        const build = run("build");
        expect(await build.end).toEqual({
          ...passed,
          release: { url: "https://github.com/x", files: [] },
        });
        const [first, second] = build.log().split("\n");
        expect(first).toBe(`deployed shop v1 v1 ${repo.sha} attempt undefined`);
        expect(second).toContain("[secret] in ");
        expect(published).toBe("*.zip v1 true");
        expect(build.printed()).toEqual({
          log: `${first}\n[secret] in .\n[secret]\n::error file=a.ts,line=3::broken`,
          notes: [{ level: "failure", path: "a.ts", startLine: 3, endLine: 3, message: "broken" }],
        });

        const failed = { ...passed, code: 1 };
        const throws = run("throws");
        expect(await throws.end).toEqual({ ...failed, why: "no such key [secret]" });
        expect(throws.printed()!.log).toContain("no such key [secret]");
        // Everybody reads the check: no folder of this machine, also of the code of the deploy.
        expect(throws.printed()!.log).toContain("kitshn.recipe.ts");
        expect(throws.printed()!.log).not.toContain("event-runs");
        const battery = run("battery");
        expect(await battery.end).toEqual({ ...passed, code: 75, why: "on battery, and [secret]" });
        expect(battery.printed()!.log).toContain("not on this machine: on battery,");
        const long = await run("long").end;
        expect(long).toEqual({ ...failed, why: `no room: ${"x".repeat(291)}` });
        for (const [name, says] of [
          ["again", "a build cannot retry"],
          ["nope", "has no function nope"],
        ] as const) {
          const wrong = run(name);
          expect(await wrong.end).toEqual({ ...failed, why: expect.stringContaining(says) });
        }
        // A promise that nothing settles is no pass.
        const never = run("never");
        expect(await never.end).toMatchObject({
          code: 13,
          why: "the function never came to an end. It waits for something that nothing will answer.",
        });
        expect(never.printed()!.log).toContain("the function never came to an end");
        if (kind === "bun") {
          const shell = run("shell");
          expect(await shell.end).toEqual(passed);
          expect(shell.log()).toBe("in the shell of bun\n");
        }
        expect(left()).toEqual([]);
      },
      SHIM.timeout,
    );
  }
  const bun: Functions = {
    runtime: () => ({ kind: "bun", path: process.execPath }),
    zone: () => "example.com",
  };

  it(
    "ends with every child when its lease goes",
    async () => {
      const repo = deployed();
      const { start, left, jobs } = world(repo.dir, bunRunner, noPublish, bun);
      const lease = new AbortController();
      const run = start(
        "github.tagged",
        tagged(repo.sha, "v1"),
        { export: "waits", revision: repo.revision },
        { signal: lease.signal },
      );
      await until(() => jobs.get(run.id) !== null && /\d+\n/.test(run.log()), "the output", SHIM.waitMs);
      const child = Number(run.log());
      lease.abort();
      expect(await run.end).toEqual({ _tag: "exited", code: null, signal: "KILL" });
      await until(() => gone(child), "the end of the child", SHIM.waitMs);
      expect(left()).toEqual([]);
    },
    SHIM.timeout,
  );

  it(
    "builds a commit of another repo with its own code, and gives keys only to a commit on the default branch",
    async () => {
      const [tools, shop] = [deployed(), source()];
      const { start } = world(
        (name) => (name === "acme/tools" ? tools.dir : shop.dir),
        bunRunner,
        noPublish,
        bun,
      );
      const handler = { export: "battery", revision: tools.revision, repo: "tools" };
      const run = (sha: string) =>
        start("github.tagged", tagged(sha, "v1"), handler, { secrets: { KEY: "s3cret-value" } }).end;
      expect(await run(shop.main)).toMatchObject({ code: 75 });
      await expect(run(shop.feature)).rejects.toThrow("only commits there get keys");
    },
    SHIM.timeout,
  );

  it("goes to the next machine without a checkout when this one has no Bun and no Node", async () => {
    const { start, data } = world("/nowhere");
    const run = start("github.tagged", tagged("a".repeat(40), "v1"), {
      export: "build",
      revision: "b".repeat(40),
    });
    await expect(run.end).rejects.toThrow(NO_RECIPE_RUNTIME);
    expect(existsSync(join(data, "repos"))).toBe(false);
  });
});
