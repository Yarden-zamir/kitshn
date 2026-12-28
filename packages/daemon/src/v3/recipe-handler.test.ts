import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HandlerRun, Lease } from "./deliveries.ts";
import { isolatedEnv } from "./binary-fixture.ts";
import { CommitRefused, checkouts } from "./event-checkout.ts";
import { spawnGroup } from "./event-command.ts";
import type { ChildStart } from "./event-run.ts";
import { NO_RECIPE_RUNTIME } from "kitshn/recipe-callback";
import { recipeHandler, spawnEventRun } from "./recipe-handler.ts";
import { bunRunner } from "./run.ts";
import { fakeCheckouts, git, repoOnce, tempFolder } from "./testkit.ts";

/** A repo with one commit on `main`, and one commit that only `refs/pull/1/head` holds, as a fork's PR head. */
const source = repoOnce((dir) => {
  git(dir, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(dir, "kitshn.recipe.ts"), "export default 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "one");
  const main = git(dir, "rev-parse", "HEAD");
  const fork = git(dir, "commit-tree", "-p", main, "-m", "fork", `${main}^{tree}`);
  git(dir, "update-ref", "refs/pull/1/head", fork);
  return { main, fork };
});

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
      repo: {
        fullName: "acme/app",
        token: "fake-token-that-reads-the-shop",
        expiresAt: "x",
        defaultBranch: "main",
      },
    },
    file: null,
    signal: new AbortController().signal,
    heartbeat: async () => "ok",
    printed: () => {},
    commandEnded: () => {},
    gettingCode: () => {},
    releaseToken: () => Promise.reject(new Error("no release")),
  }) as HandlerRun;

describe.skipIf(process.platform === "win32")("recipe handler", () => {
  it("runs only reachable deployed revisions", async () => {
    const repo = source();
    const data = tempFolder();
    const seen: { start: ChildStart; env: Record<string, string>; file: string }[] = [];
    const handler = recipeHandler({
      checkouts: checkouts({ data, runner: bunRunner, log: () => {}, remoteUrl: () => repo.dir }),
      zone: () => "example.com",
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
    expect(seen[0]!.start).not.toHaveProperty("file");
    // The token never reaches the callback.
    expect(JSON.stringify(seen[0]!.env)).not.toContain("fake-token-that-reads-the-shop");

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
    const refused = handler(run(repo.fork, { type: "github.pr_synced", data: pr }));
    await expect(refused).rejects.toThrow(CommitRefused);
    await expect(refused).rejects.toThrow("on no branch");
    expect(seen).toHaveLength(1);

    // Both a new push and a retry of an unrelated event still execute the deployed revision.
    writeFileSync(join(repo.dir, "kitshn.recipe.ts"), "export default 2;\n");
    git(repo.dir, "commit", "-am", "two");
    const next = git(repo.dir, "rev-parse", "HEAD");
    expect(await handler(run(repo.main, { type: "github.pushed", data: { ...pushed, sha: next } }))).toEqual({
      _tag: "ack",
    });
    expect(await handler(run("HEAD", { type: "job.ended", data: {} }))).toEqual({
      _tag: "term",
      reason: "the callback has no immutable revision",
    });
    expect(seen.map((each) => each.file)).toEqual(Array(2).fill("export default 1;\n"));
    // Every checkout is gone.
    expect(readdirSync(join(data, "event-runs"))).toEqual([]);
    expect(existsSync(join(data, "repos", "repo1.git", "HEAD"))).toBe(true);
    if (process.platform !== "win32") expect(statSync(join(data, "repos")).mode & 0o777).toBe(0o700);
  }, 30_000);

  it("gives a run its file only while it has its lease, and masks delivery secrets on failure", async () => {
    const revision = "a".repeat(40);
    const seen: { start: ChildStart; env: Record<string, string> }[] = [];
    let failure: string | undefined;
    const handler = recipeHandler({
      checkouts: fakeCheckouts(tempFolder(), { [revision]: {} }),
      zone: () => "example.com",
      baseEnv: async () => ({}),
      child: async (_folder, start, env) => {
        seen.push({ start, env: { ...env } });
        return failure === undefined ? { _tag: "ack" } : { _tag: "term", reason: failure };
      },
    });
    const uploaded = run(revision, { type: "site.uploaded", data: {} });
    expect(await handler({ ...uploaded, file: "/copy/scan.pdf" })).toEqual({ _tag: "ack" });
    expect(seen.pop()).toMatchObject({
      start: { file: { path: "/copy/scan.pdf" } },
      env: { KITSHN_FILE: "/copy/scan.pdf" },
    });
    // The lease can go during the fetch and the checkout. Only a run with a file asks again.
    const lost = { ...uploaded, heartbeat: async () => "fenced" as const };
    expect(await handler({ ...lost, file: "/copy/scan.pdf" })).toEqual({ _tag: "retry" });
    expect(seen).toEqual([]);
    expect(await handler(lost)).toEqual({ _tag: "ack" });
    expect(seen.pop()!.start).not.toHaveProperty("file");
    failure = `the API refused s3cret (${btoa("s3cret")}) in production`;
    expect(await handler(run(revision, { type: "job.ended", data: {} }))).toEqual({
      _tag: "term",
      reason: "the API refused [secret] ([secret]) in production",
    });
  });

  const RECIPE = `import { ack, defineApp, service, snooze, subscribe, term } from "kitshn";
import { tag } from "./lib.ts";
export default defineApp(service({
  command: ["sleep", "1d"],
  subscriptions: {
    ci: subscribe({
      on: "github.pushed",
      runOn: "mac-1",
      run: async (event, ctx) => {
        const status = await ctx.heartbeat({ step: ctx.attempt, tag: tag() });
        return ctx.attempt > 1 ? ack() : snooze(status === "ok" ? "10s" : "1h");
      },
    }),
    nothing: subscribe({ on: "github.pushed", runOn: "mac-1", run: async () => { setInterval(() => {}, 60000); } }),
    throws: subscribe({ on: "github.pushed", runOn: "mac-1", run: async () => { throw new Error("s3cret"); } }),
    file: subscribe({ on: "site.uploaded", runOn: "mac-1", run: (event, ctx) => term(ctx.file.path) }),
    shell: subscribe({ on: "github.pushed", runOn: "mac-1", run: "make" }),
  },
}));
`;
  const START = (name: string, attempt: number): ChildStart => ({
    name,
    inputs: { zone: "z", zones: ["z"], repo: { owner: "o", name: "n", slug: "n" } },
    event: {},
    attempt,
    checkpoint: null,
  });
  for (const kind of ["bun", "node"] as const) {
    const path = Bun.which(kind, { PATH: isolatedEnv("").PATH! });
    it.skipIf(path === null)(
      `runs the function of a subscription with ${kind} over IPC`,
      async () => {
        const folder = tempFolder();
        writeFileSync(join(folder, "kitshn.recipe.ts"), RECIPE);
        writeFileSync(join(folder, "lib.ts"), 'export const tag = (): string => "lib";\n');
        const beats: unknown[] = [];
        const child = spawnEventRun(spawnGroup, () => ({ kind, path: path! }));
        const call = (name: string, attempt: number, extra: Partial<ChildStart> = {}) =>
          child(
            folder,
            { ...START(name, attempt), ...extra },
            { PATH: process.env["PATH"] ?? "" },
            {
              signal: new AbortController().signal,
              heartbeat: async (checkpoint?: unknown) => {
                beats.push(checkpoint);
                return "ok";
              },
            },
          );
        expect(await call("ci", 1)).toEqual({ _tag: "snooze", delay: 10_000 });
        expect(await call("ci", 2)).toEqual({ _tag: "ack" });
        expect(await call("file", 1, { file: { path: "/copy/scan.pdf" } })).toEqual({
          _tag: "term",
          reason: "/copy/scan.pdf",
        });
        expect(await call("nothing", 1)).toEqual({ _tag: "ack" });
        // A throw and a function that the recipe lacks both retry, with no message that could hold a secret.
        expect(await call("throws", 1)).toEqual({ _tag: "retry" });
        expect(await call("shell", 1)).toEqual({ _tag: "retry" });
        expect(beats).toEqual([
          { step: 1, tag: "lib" },
          { step: 2, tag: "lib" },
        ]);
      },
      30_000,
    );
  }

  it("kills a running callback on cancellation and removes the checkout after exit", async () => {
    const repo = source();
    writeFileSync(join(repo.dir, "kitshn.recipe.ts"), RECIPE);
    writeFileSync(join(repo.dir, "lib.ts"), 'export const tag = () => "lib";');
    git(repo.dir, "add", ".");
    git(repo.dir, "commit", "-qm", "callback");
    const data = tempFolder();
    const handler = recipeHandler({
      checkouts: checkouts({ data, runner: bunRunner, log: () => {}, remoteUrl: () => repo.dir }),
      zone: () => "example.com",
    });
    const controller = new AbortController();
    const outcome = await handler({
      ...run(git(repo.dir, "rev-parse", "HEAD"), { type: "job.ended", data: {} }),
      signal: controller.signal,
      heartbeat: async () => {
        controller.abort();
        return "canceled";
      },
    });
    expect(controller.signal.aborted).toBe(true);
    expect(outcome).toEqual({ _tag: "retry" });
    expect(readdirSync(join(data, "event-runs"))).toEqual([]);
  }, 30_000);

  it("ends the delivery with a clear reason on a machine with no runtime", async () => {
    const outcome = await spawnEventRun(
      () => {
        throw new Error("should not spawn");
      },
      () => null,
    )(
      tempFolder(),
      START("ci", 1),
      {},
      { signal: new AbortController().signal, heartbeat: async () => "ok" },
    );
    expect(outcome).toEqual({ _tag: "term", reason: NO_RECIPE_RUNTIME });
  });

  it.each([
    [true, { _tag: "retry" }],
    [undefined, { _tag: "term", reason: NO_RECIPE_RUNTIME }],
  ] as const)("with a Node too old and unproven: %s, ends as %o", async (unproven, expected) => {
    const child = spawnEventRun(
      (_argv, { ipc }) => {
        ipc?.({ type: "unsupported" });
        return { exited: Promise.resolve(0), kill: () => {}, send: () => {} } as never;
      },
      () => ({ kind: "node", path: "/usr/bin/node", ...(unproven && { unproven }) }),
    );
    const outcome = await child(
      tempFolder(),
      START("ci", 1),
      {},
      { signal: new AbortController().signal, heartbeat: async () => "ok" },
    );
    expect(outcome).toEqual(expected);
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
