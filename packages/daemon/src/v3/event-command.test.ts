// A command of an event with real git repositories and real job-shims: which commit it gets, who gets keys, and what
// becomes of it when its daemon or its lease goes.
import type { Printed } from "@kitshn/core";
import type { JobId } from "@kitshn/core/client";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { HandlerRun } from "./deliveries.ts";
import { CommitRefused, checkouts } from "./event-checkout.ts";
import { commandHandler } from "./event-command.ts";
import { Jobs } from "./jobs.ts";
import type { Publish } from "./release-files.ts";
import { type Runner, bunRunner } from "./run.ts";
import { selfCommand } from "./self.ts";
import { SHIM, git, noPublish, tempFolder, testJobs, until } from "./testkit.ts";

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

function world(remote: string, runner: Runner = bunRunner, publish: Publish = noPublish) {
  const data = tempFolder();
  const { jobs, reports } = testJobs(data);
  const checkout = checkouts({ data, runner, log: () => {}, remoteUrl: () => remote });
  const handler = commandHandler(jobs, checkout, publish);
  let runs = 0;
  const start = (
    type: string,
    event: object,
    command: string,
    {
      secrets = {} as Record<string, string>,
      signal = new AbortController().signal,
      defaultBranch = "main",
      heartbeat = async () => "ok",
      files = undefined as readonly string[] | undefined,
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
        handler: { kind: "command", run: command },
        checkpoint: null,
        timeoutMs: 60_000,
        files,
      },
      credentials: {
        secrets,
        secretKeys: Object.keys(secrets),
        repo: type.startsWith("github.")
          ? { fullName: "acme/shop", token: "t0k", expiresAt: "x", defaultBranch }
          : null,
      },
      file: null,
      signal,
      heartbeat,
      commandEnded: () => void steps.push("the time of the command stops"),
      releaseToken: async () => {
        steps.push("token");
        return { fullName: "acme/shop", token: "wr1te", expiresAt: "x" };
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
      expect(env.log()).not.toContain("t0k");
      expect(env.log()).not.toContain(btoa("x-access-token:t0k"));
      // Any other event names no commit.
      const other = start("job.ended", {}, 'pwd; echo "sha=$KITSHN_SHA"', {
        secrets: { KITSHN_SHA: "from a card" },
      });
      await other.end;
      expect(other.log()).toBe(`${process.env["HOME"]}\nsha=\n`);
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
    "leaves no folder of a checkout that failed, and lets no other fetch hold up its end",
    async () => {
      const repo = source();
      const fetching = Promise.withResolvers<void>();
      const fetches = Promise.withResolvers<void>();
      let mode: "broken" | "slow" | null = "broken";
      const runner: Runner = {
        ...bunRunner,
        async run(argv, options) {
          if (mode === "broken" && argv.includes("add"))
            return { code: 128, stdout: "", stderr: "No space left on device" };
          if (mode === "slow" && argv.includes("fetch")) {
            fetches.resolve();
            await fetching.promise;
          }
          return bunRunner.run(argv, options);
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
      expect(run.log()).not.toContain("wr1te");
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
