import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HandlerRun, Lease } from "./deliveries.ts";
import { spawnGroup } from "./event-command.ts";
import type { ChildStart } from "./event-run.ts";
import { recipeHandler, spawnEventRun } from "./recipe-handler.ts";
import { bunRunner } from "./run.ts";
import { tempFolder } from "./testkit.ts";

/** git with no config of this user or system, so their hooks never run. */
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, env: GIT_ENV })
    .toString()
    .trim();

/** A repo with one commit on `main`, and one commit that only `refs/pull/1/head` holds, as a fork's PR head. */
function source() {
  const dir = tempFolder();
  git(dir, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(dir, "kitshn.recipe.ts"), "export default 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "one");
  const main = git(dir, "rev-parse", "HEAD");
  const fork = git(dir, "commit-tree", "-p", main, "-m", "fork", `${main}^{tree}`);
  git(dir, "update-ref", "refs/pull/1/head", fork);
  return { dir, main, fork };
}

const run = (revision: string, event: { type: string; data: unknown }): HandlerRun =>
  ({
    lease: {
      deliveryId: "d1",
      attempt: 1,
      leaseUntil: 1,
      event: {
        id: "e1",
        source: "kitshn",
        v: 1,
        subject: "repo1",
        time: 1,
        seq: 0,
        causationId: null,
        depth: 0,
        ...event,
      },
      handler: { kind: "recipe", repo: "repo1", export: "ci", revision },
      checkpoint: null,
      credentials: true,
    } as unknown as Lease,
    credentials: {
      secrets: { API_KEY: "s3cret", MODE: "production" },
      secretKeys: ["API_KEY"],
      repo: { fullName: "acme/app", token: "t0k", expiresAt: "x" },
    },
    signal: new AbortController().signal,
    heartbeat: async () => "ok",
  }) as HandlerRun;

describe.skipIf(process.platform === "win32")("recipe handler", () => {
  it("runs the pushed commit in a checkout, and never a commit that no branch or tag holds", async () => {
    const repo = source();
    const data = tempFolder();
    const seen: { start: ChildStart; env: Record<string, string>; file: string }[] = [];
    const handler = recipeHandler({
      data,
      runner: bunRunner,
      zone: () => "example.com",
      log: () => {},
      remoteUrl: () => repo.dir,
      baseEnv: async () => ({ PATH: process.env["PATH"] ?? "" }),
      child: async (folder, start, env) => {
        seen.push({ start, env: { ...env }, file: readFileSync(join(folder, "kitshn.recipe.ts"), "utf8") });
        return { _tag: "ack" };
      },
    });

    const pushed = {
      repo: "acme/app",
      repoId: "42",
      ref: "refs/heads/main",
      branch: "main",
      sha: repo.main,
      before: null,
      pusher: "ana",
    };
    expect(await handler(run(repo.main, { type: "github.pushed", data: pushed }))).toEqual({ _tag: "ack" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.file).toBe("export default 1;\n");
    expect(seen[0]!.start).toMatchObject({
      name: "ci",
      inputs: { zone: "example.com", repo: { owner: "acme", slug: "app" } },
    });
    expect(seen[0]!.env).toMatchObject({ API_KEY: "s3cret", KITSHN_DELIVERY_ID: "d1", KITSHN_ATTEMPT: "1" });
    // The token never reaches the callback.
    expect(JSON.stringify(seen[0]!.env)).not.toContain("t0k");

    const pr = {
      repo: "acme/app",
      repoId: "42",
      pr: 1,
      action: "opened",
      baseRef: "main",
      headRef: "x",
      headSha: repo.fork,
      fork: true,
      author: "eve",
      trusted: true,
    };
    const refused = await handler(run(repo.fork, { type: "github.pr_synced", data: pr }));
    expect(refused).toMatchObject({ _tag: "term", reason: expect.stringContaining("on no branch") });
    expect(seen).toHaveLength(1);

    // Both a new push and a retry of an unrelated event still execute the deployed revision.
    writeFileSync(join(repo.dir, "kitshn.recipe.ts"), "export default 2;\n");
    git(repo.dir, "commit", "-am", "two");
    const next = git(repo.dir, "rev-parse", "HEAD");
    expect(await handler(run(repo.main, { type: "github.pushed", data: { ...pushed, sha: next } }))).toEqual({
      _tag: "ack",
    });
    expect(await handler(run(repo.main, { type: "job.ended", data: {} }))).toEqual({ _tag: "ack" });
    expect(seen.map((each) => each.file)).toEqual(Array(3).fill("export default 1;\n"));
    expect(await handler(run("HEAD", { type: "job.ended", data: {} }))).toMatchObject({ _tag: "term" });
    // Every checkout is gone.
    expect(readdirSync(join(data, "event-runs"))).toEqual([]);
    expect(existsSync(join(data, "repos", "repo1.git", "HEAD"))).toBe(true);
    if (process.platform !== "win32") expect(statSync(join(data, "repos")).mode & 0o777).toBe(0o700);
  }, 30_000);

  it("masks the secrets of the delivery in the term reason of the callback, and no plain value", async () => {
    const repo = source();
    const handler = recipeHandler({
      data: tempFolder(),
      runner: bunRunner,
      zone: () => "example.com",
      log: () => {},
      remoteUrl: () => repo.dir,
      baseEnv: async () => ({ PATH: process.env["PATH"] ?? "" }),
      child: async () => ({
        _tag: "term",
        reason: `the API refused s3cret (${btoa("s3cret")}) in production`,
      }),
    });
    expect(await handler(run(repo.main, { type: "job.ended", data: {} }))).toEqual({
      _tag: "term",
      reason: "the API refused [secret] ([secret]) in production",
    });
  });

  it("serves event-run over IPC: start, heartbeats and the outcome", async () => {
    const folder = tempFolder();
    const fixture = join(folder, "child.ts");
    const eventRun = new URL("./event-run.ts", import.meta.url).pathname;
    writeFileSync(
      fixture,
      `import { runEventRun } from ${JSON.stringify(eventRun)};
await runEventRun(process.argv[2], async () => async (options) => {
  const status = await options.heartbeat({ step: options.attempt });
  return status === "ok" ? { _tag: "snooze", delay: 10000 } : { _tag: "retry" };
});
process.exit(0);
`,
    );
    const beats: unknown[] = [];
    const child = spawnEventRun((argv, options) =>
      spawnGroup([process.execPath, fixture, argv.at(-1)!], options),
    );
    const outcome = await child(
      folder,
      {
        name: "ci",
        inputs: { zone: "z", zones: ["z"], repo: { owner: "o", name: "n", slug: "n" } },
        event: {},
        attempt: 2,
        checkpoint: null,
      },
      { PATH: process.env["PATH"] ?? "" },
      {
        signal: new AbortController().signal,
        heartbeat: async (checkpoint?: unknown) => {
          beats.push(checkpoint);
          return "ok";
        },
      },
    );
    expect(beats).toEqual([{ step: 2 }]);
    expect(outcome).toEqual({ _tag: "snooze", delay: 10000 });
  });

  it("does not spawn a child when the abort signal is already aborted", async () => {
    let spawned = false;
    const child = spawnEventRun(() => {
      spawned = true;
      throw new Error("should not spawn");
    });
    const controller = new AbortController();
    controller.abort();
    const outcome = await child(
      tempFolder(),
      {
        name: "ci",
        inputs: { zone: "z", zones: ["z"], repo: { owner: "o", name: "n", slug: "n" } },
        event: {},
        attempt: 1,
        checkpoint: null,
      },
      {},
      { signal: controller.signal, heartbeat: async () => "ok" },
    );
    expect(spawned).toBe(false);
    expect(outcome).toEqual({ _tag: "retry" });
  });
});
