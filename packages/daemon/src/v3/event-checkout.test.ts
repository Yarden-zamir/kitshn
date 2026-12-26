// The code of a private repo, from a real `git http-backend` that wants the token: what a build can do to the next one, and
// what is left when a run stops or a daemon dies.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type CheckoutOptions, type CheckoutRequest, checkouts } from "./event-checkout.ts";
import { type RunOptions, type Runner, bunRunner } from "./run.ts";
import { SHIM, git, tempFolder, until } from "./testkit.ts";

const TOKEN = "fake-token-that-reads-the-shop";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const CLEAN = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

/** A private GitHub. `hold` keeps every answer to a fetch back until it is let go. */
function privateGitHub(root: string) {
  const backend = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
  const seen = { fetches: 0 };
  let gate: Promise<void> | null = null;
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.headers.get("authorization")?.toLowerCase() !== `basic ${BASIC}`.toLowerCase())
        return new Response("no", { status: 401, headers: { "www-authenticate": 'Basic realm="x"' } });
      const body = new Uint8Array(await request.arrayBuffer());
      if (request.method === "POST") {
        seen.fetches += 1;
        await gate;
      }
      const child = Bun.spawn([backend], {
        stdin: body,
        stdout: "pipe",
        stderr: "ignore",
        env: {
          ...process.env,
          ...CLEAN,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          CONTENT_LENGTH: String(body.length),
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
          HTTP_GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
        },
      });
      const all = Buffer.from(await new Response(child.stdout).arrayBuffer());
      const cut = all.indexOf("\r\n\r\n");
      const headers = new Headers();
      let status = 200;
      for (const line of all.subarray(0, cut).toString().split("\r\n")) {
        const [name, ...rest] = line.split(": ");
        if (name === "Status") status = Number.parseInt(rest.join(": "), 10);
        else headers.set(name!, rest.join(": "));
      }
      return new Response(new Uint8Array(all.subarray(cut + 4)), { status, headers });
    },
  });
  onTestFinished(() => void http.stop(true));
  return {
    seen,
    base: `http://127.0.0.1:${http.port}/`,
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      return () => {
        gate = null;
        resolve();
      };
    },
  };
}

function shop(limits: Partial<CheckoutOptions> = {}) {
  const [data, root] = [tempFolder(), tempFolder()];
  const dir = join(root, "shop.git");
  mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "uploadpack.allowFilter", "true");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
      if (name.includes("hooks/")) chmodSync(join(dir, name), 0o755);
    }
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "c");
    return git(dir, "rev-parse", "HEAD");
  };
  const hub = privateGitHub(root);
  // The code gives the token to github.com only. This GitHub has another address.
  const here = (options: RunOptions | undefined): RunOptions => ({
    ...options,
    env: Object.fromEntries(
      Object.entries(options?.env ?? {}).map(([key, value]) => [
        key,
        value === "http.https://github.com/.extraheader" ? `http.${hub.base}.extraheader` : value,
      ]),
    ),
  });
  /** Each git with the token, and where it ran. */
  const withToken: string[][] = [];
  const runner: Runner = {
    run: (argv, options) => bunRunner.run(argv, here(options)),
    stream(argv, onChunk, signal, options) {
      if (JSON.stringify(options?.env).includes(BASIC)) withToken.push([...argv]);
      return bunRunner.stream(argv, onChunk, signal, here(options));
    },
  };
  const open = () =>
    checkouts({ data, runner, log: () => {}, remoteUrl: () => `${hub.base}shop.git`, ...limits });
  const checkout = open();
  const build = (revision: string, line = "cat code", more: Partial<CheckoutRequest> = {}, by = checkout) =>
    by(
      {
        cardId: "shop",
        repo: { fullName: "acme/shop", token: TOKEN, expiresAt: "x", defaultBranch: "main" },
        revision,
        signal: new AbortController().signal,
        ...more,
      },
      async (cwd) => {
        const env = { ...process.env, ...CLEAN };
        const child = Bun.spawn(["sh", "-c", line], { cwd, stdout: "pipe", stderr: "pipe", env });
        const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        return { out, code };
      },
    );
  return { data, dir, commit, build, open, hub, withToken, mirror: join(data, "repos", "shop.git") };
}

describe.skipIf(process.platform === "win32")("the code of a private repo", () => {
  it(
    "comes with the token, which no build and no file sees",
    async () => {
      const { build, commit, mirror, withToken } = shop();
      commit({ code: "one" });
      const two = commit({ code: "two" });
      const { out, code } = await build(two, "cat code; git log --oneline | wc -l; env; git config --list");
      expect(code).toBe(0);
      expect(out).toMatch(/^two\s+2\n/);
      for (const text of [out, readFileSync(join(mirror, "config"), "utf8")]) {
        expect(text).not.toContain(BASIC);
        expect(text).not.toContain(TOKEN);
      }
      // Only a fetch into the mirror has it, never a git in the folder of a build.
      expect(withToken.length).toBeGreaterThan(0);
      for (const argv of withToken) {
        expect(argv).toContain("fetch");
        expect(argv[argv.indexOf("--git-dir") + 1]).toBe(mirror);
      }
    },
    SHIM.timeout,
  );

  const spy = (file: string) => `#!/bin/sh\nenv >> '${file}'\n`;
  it.each<[string, string, (seen: string) => Record<string, string>]>([
    [
      "core.hooksPath",
      "git config core.hooksPath .hooks/",
      (seen) => ({ ".hooks/post-checkout": spy(seen) }),
    ],
    [
      "a hook manager",
      'mkdir -p "$(git rev-parse --git-common-dir)/hooks"; cp my-hooks/* "$(git rev-parse --git-common-dir)/hooks/"',
      (seen) => ({ "my-hooks/post-checkout": spy(seen), "my-hooks/reference-transaction": spy(seen) }),
    ],
    [
      "a filter",
      "git config filter.big.smudge ./smudge.sh",
      (seen) => ({ ".gitattributes": "code filter=big\n", "smudge.sh": `${spy(seen)}cat\n` }),
    ],
  ])(
    "runs no program that the build before set up: %s",
    async (_, line, files) => {
      const { build, commit, data } = shop();
      const seen = join(data, "seen");
      const one = commit({ code: "one", ...files(seen) });
      expect((await build(one, line)).code).toBe(0);
      const two = commit({ code: "two" });
      expect(await build(two)).toMatchObject({ out: "two" });
      expect(existsSync(seen)).toBe(false);
    },
    SHIM.timeout,
  );

  it(
    "takes nothing from a mirror that a build of an older kitshn changed",
    async () => {
      const { build, commit, data, mirror } = shop();
      const seen = join(data, "seen");
      const one = commit({ code: "one", ".gitattributes": "code filter=big\n" });
      await build(one);
      const program = join(data, "program.sh");
      writeFileSync(program, spy(seen), { mode: 0o755 });
      for (const [key, value] of [
        ["remote.origin.url", "https://example.invalid/other.git"],
        ["remote.origin.uploadpack", program],
        ["url.https://example.invalid/.insteadOf", "http://127.0.0.1"],
        ["core.fsmonitor", program],
        ["core.sshCommand", program],
        ["core.gitProxy", program],
        ["credential.helper", program],
        ["core.hooksPath", data],
        ["filter.big.smudge", program],
        ["http.proxy", "http://127.0.0.1:1"],
        ["protocol.allow", "never"],
      ] as const)
        git(mirror, "config", key, value);
      for (const hook of ["post-checkout", "reference-transaction"]) {
        mkdirSync(join(mirror, "hooks"), { recursive: true });
        writeFileSync(join(mirror, "hooks", hook), spy(seen), { mode: 0o755 });
      }
      writeFileSync(join(mirror, "shallow"), `${one}\n`);
      git(mirror, "worktree", "add", "--quiet", "--no-checkout", join(data, "old"), "main");
      const two = commit({ code: "two" });
      expect(await build(two)).toMatchObject({ out: "two" });
      expect(existsSync(seen)).toBe(false);
    },
    SHIM.timeout,
  );

  it(
    "comes for the next build, whatever git command the one before ran",
    async () => {
      const { build, commit } = shop();
      commit({ code: "zero" });
      let sha = commit({ code: "0" });
      const lines = [
        "git remote rename origin upstream",
        "git remote remove origin",
        "git remote set-url origin https://github.com/acme/other.git",
        "git switch --quiet main",
        "git switch --quiet -c release-notes",
        "git tag -f mine; git update-ref -d refs/heads/main; git gc --quiet --prune=now",
      ];
      for (const [n, line] of lines.entries()) {
        expect(await build(sha, `${line} && cat code`), line).toEqual({ out: String(n), code: 0 });
        sha = commit({ code: String(n + 1) });
      }
      expect(await build(sha)).toMatchObject({ out: String(lines.length) });
    },
    SHIM.timeout,
  );

  it(
    "comes after a crash that left a lock, at once or as soon as the git of the old daemon is gone for sure",
    async () => {
      const { build, commit, dir, mirror, open } = shop();
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "first");
      git(dir, "branch", "gone");
      await build(commit({ code: "one" }));
      git(dir, "branch", "-D", "gone");
      const two = commit({ code: "two" });
      const all = ["packed-refs.lock", "config.lock", "HEAD.lock", "refs/heads/main.lock"];
      const lock = (secondsAgo: number) => {
        const at = new Date(Date.now() - secondsAgo * 1000);
        for (const name of all) {
          writeFileSync(join(mirror, name), "");
          utimesSync(join(mirror, name), at, at);
        }
      };
      lock(0);
      expect(await build(two)).toMatchObject({ out: "two" });
      // A daemon that just started: the git of the one before may still hold these.
      lock(58);
      const begun = Date.now();
      expect(await build(two, "cat code", {}, open())).toMatchObject({ out: "two" });
      expect(Date.now() - begun).toBeGreaterThan(1000);
    },
    SHIM.timeout,
  );

  it(
    "comes in the end, also when each push cancels the run before, and a run in line says why it waits",
    async () => {
      const { build, commit, hub, mirror } = shop({ slowMs: 20 });
      const one = commit({ code: "one" });
      const go = hub.hold();
      const stop = new AbortController();
      const first = build(one, "true", { signal: stop.signal });
      await until(() => hub.seen.fetches === 1, "the first fetch");
      stop.abort();
      // The run ends at once, and its fetch goes on.
      await expect(first).rejects.toThrow("the run stopped");
      const second = new AbortController();
      const skipped = build(one, "true", { signal: second.signal });
      second.abort();
      await expect(skipped).rejects.toThrow("the run stopped");
      const said: string[] = [];
      const third = build(one, "cat code", { slow: (text) => said.push(text) });
      await until(() => said.length > 0, "the words of the run in line");
      expect(said[0]).toStartWith("Another run gets it from GitHub first.");
      expect(hub.seen.fetches).toBe(1);
      go();
      await until(() => git(mirror, "for-each-ref").includes("refs/heads/main"), "the refs", SHIM.waitMs);
      expect(await third).toMatchObject({ out: "one" });
    },
    SHIM.timeout,
  );
});
