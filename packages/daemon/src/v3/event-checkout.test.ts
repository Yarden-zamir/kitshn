// The code of a private repo, from real Git: what a build can do to the next one, and what is left when a run stops or a
// daemon dies. Each fetch over HTTP starts Git about six times more, so only a test about the token, the address or a
// fetch that takes long has the `git http-backend` that wants the token.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type CheckoutOptions, type CheckoutRequest, checkouts } from "./event-checkout.ts";
import { type RunOptions, type Runner, bunRunner } from "./run.ts";
import { SHIM, git, repoOnce, tempFolder, until } from "./testkit.ts";

const TOKEN = "fake-token-that-reads-the-shop";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const CLEAN = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

/** A private GitHub with the repositories in `root`. `hold` keeps every answer to a fetch back until it is let go. */
function privateGitHub() {
  const root = tempFolder();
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
    root,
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

const empty = repoOnce((dir) => {
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "uploadpack.allowFilter", "true");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
});

function shop(limits: Partial<CheckoutOptions> = {}, hub?: ReturnType<typeof privateGitHub>) {
  const data = tempFolder();
  const { dir } = empty(join(hub?.root ?? tempFolder(), "shop.git"));
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
      if (name.includes("hooks/")) chmodSync(join(dir, name), 0o755);
    }
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "c");
    return readFileSync(join(dir, ".git", "refs", "heads", "main"), "utf8").trim();
  };
  // The code gives the token to github.com only. This GitHub has another address.
  const here = (options: RunOptions | undefined): RunOptions => ({
    ...options,
    env: Object.fromEntries(
      Object.entries(options?.env ?? {}).map(([key, value]) => [
        key,
        hub !== undefined && value === "http.https://github.com/.extraheader"
          ? `http.${hub.base}.extraheader`
          : value,
      ]),
    ),
  });
  /** Each git with the token, and where it ran. */
  const withToken: string[][] = [];
  let running = 0;
  const runner: Runner = {
    run: (argv, options) => bunRunner.run(argv, here(options)),
    async stream(argv, onChunk, signal, options) {
      if (JSON.stringify(options?.env).includes(BASIC)) withToken.push([...argv]);
      running += 1;
      try {
        return await bunRunner.stream(argv, onChunk, signal, here(options));
      } finally {
        running -= 1;
      }
    },
  };
  const remoteUrl = () => (hub === undefined ? dir : `${hub.base}${basename(dir)}`);
  const checkout = checkouts({ data, runner, log: () => {}, remoteUrl, ...limits });
  const build = (revision: string, line = "cat code", more: Partial<CheckoutRequest> = {}) =>
    checkout(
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
  const mirror = join(data, "repos", "shop.git");
  return { data, dir, commit, build, withToken, mirror, running: () => running };
}

describe.skipIf(process.platform === "win32")("the code of a private repo", () => {
  it(
    "comes with the token, which no build and no file sees",
    async () => {
      const { build, commit, mirror, withToken } = shop({}, privateGitHub());
      commit({ code: "one" });
      const two = commit({ code: "two" });
      const { out, code } = await build(two, "cat code; git log --oneline | wc -l; env; git config --list");
      expect(code).toBe(0);
      expect(out).toMatch(/^two\s*2\n/);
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
      const { build, commit, data, mirror } = shop({}, privateGitHub());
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
    "comes after a crash that left a lock, once nobody can hold it any more, and says why it waits",
    async () => {
      const { build, commit, dir, mirror } = shop({ lockMs: 1500, slowMs: 50 });
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "first");
      git(dir, "branch", "gone");
      await build(commit({ code: "one" }));
      git(dir, "branch", "-D", "gone");
      const two = commit({ code: "two" });
      const lock = (at: Date, ...names: string[]) => {
        for (const name of names) {
          writeFileSync(join(mirror, name), "");
          utimesSync(join(mirror, name), at, at);
        }
      };
      const timed = async () => {
        const [said, begun] = [[] as string[], Date.now()];
        const got = await build(two, "cat code", { slow: (text) => said.push(text) });
        expect(got).toMatchObject({ out: "two" });
        return { said: said.join("\n"), ms: Date.now() - begun };
      };
      const all = ["packed-refs.lock", "config.lock", "HEAD.lock", "refs/heads/main.lock"];
      lock(new Date(Date.now() - 60_000), ...all);
      expect((await timed()).said).not.toContain("the lock of a git");
      // Also one from the future ends.
      lock(new Date(Date.now() + 3_600_000), ...all);
      const young = await timed();
      expect(young.said).toContain("It waits until the lock of a git that ended goes");
      expect(young.ms).toBeGreaterThan(1400);
      // A clean-up that still works holds this one, and no build waits for it or takes it.
      lock(new Date(Date.now() - 60_000), "objects/maintenance.lock");
      expect((await timed()).said).not.toContain("the lock of a git");
      expect(existsSync(join(mirror, "objects/maintenance.lock"))).toBe(true);
      lock(new Date(Date.now() - 13 * 3_600_000), "objects/maintenance.lock");
      await timed();
      expect(existsSync(join(mirror, "objects/maintenance.lock"))).toBe(false);
    },
    SHIM.timeout,
  );

  it(
    "has the settings that git finds out about the file system",
    async () => {
      const { build, commit, data } = shop();
      const one = commit({ Readme: "one" });
      git(data, "init", "--quiet", "fresh");
      const about = (text: string) =>
        text
          .split("\n")
          .filter((line) => /^core\.(ignorecase|precomposeunicode|filemode|symlinks)=/.test(line))
          .toSorted();
      const { out } = await build(one, "git config --local --list");
      const fresh = about(git(join(data, "fresh"), "config", "--local", "--list"));
      expect(fresh.length).toBeGreaterThan(0);
      expect(about(out)).toEqual(fresh);
      if (process.platform !== "darwin") return;
      // Without them, git would track both names of the one file.
      const renamed = await build(one, "mv Readme readme; git add -A; git ls-files");
      expect(renamed.out.trim().split("\n")).toHaveLength(1);
    },
    SHIM.timeout,
  );

  it(
    "never comes with refs of an old build, and never writes through a link in the mirror",
    async () => {
      const { build, commit, data, mirror } = shop();
      const one = commit({ code: "one" });
      const two = commit({ code: "two" });
      await build(two);
      const refs = () => build(two, "git for-each-ref --format='%(refname)'; git log --format=%H | wc -l");
      const clean = await refs();
      for (const packs of [false, true]) {
        git(mirror, "replace", "-f", two, one);
        git(mirror, "update-ref", "refs/stash", one);
        if (packs) git(mirror, "pack-refs", "--all");
        expect(await refs()).toEqual(clean);
        expect(git(mirror, "for-each-ref")).not.toMatch(/refs\/(replace|stash)/);
      }
      for (const name of ["HEAD", "config", "packed-refs"]) {
        const outside = join(data, `outside-${name}`);
        writeFileSync(outside, "mine");
        rmSync(join(mirror, name));
        symlinkSync(outside, join(mirror, name));
        expect(await refs(), name).toEqual(clean);
        expect(readFileSync(outside, "utf8"), name).toBe("mine");
        expect(lstatSync(join(mirror, name)).isSymbolicLink(), name).toBe(false);
      }
    },
    SHIM.timeout,
  );

  it(
    "packs the refs again only after a fetch that brought one, and each build has all of them",
    async () => {
      const { build, commit, dir, mirror } = shop();
      const one = commit({ code: "one" });
      // Git writes a new file each time.
      const packed = () => statSync(join(mirror, "packed-refs")).ino;
      const refs = async () => (await build(one, "git for-each-ref --format='%(refname)'")).out.split("\n");
      const main = await refs();
      const first = packed();
      expect(await refs()).toEqual(main);
      expect(packed()).toBe(first);
      git(dir, "branch", "a/b");
      git(dir, "tag", "v1");
      expect(await refs()).toEqual(["refs/heads/a/b", "refs/heads/main", "refs/tags/v1", ""]);
      expect(packed()).not.toBe(first);
      git(dir, "branch", "-D", "a/b");
      git(dir, "tag", "-d", "v1");
      expect(await refs()).toEqual(main);
    },
    SHIM.timeout,
  );

  it(
    "leaves no git with the token when the daemon stops, and nothing big of a fetch that failed",
    async () => {
      const stopping = new AbortController();
      const hub = privateGitHub();
      const { build, commit, mirror, running } = shop({ stopping: stopping.signal }, hub);
      const one = commit({ code: "one" });
      const go = hub.hold();
      const first = build(one);
      await until(() => hub.seen.fetches === 1, "the fetch");
      expect(running()).toBe(1);
      writeFileSync(join(mirror, "objects", "pack", "tmp_pack_new"), "what came so far");
      stopping.abort();
      await expect(first).rejects.toThrow("the daemon stops");
      expect(running()).toBe(0);
      expect(existsSync(join(mirror, "objects", "pack", "tmp_pack_new"))).toBe(false);
      await expect(build(one)).rejects.toThrow("the daemon stops");
      go();
      expect(hub.seen.fetches).toBe(1);
    },
    SHIM.timeout,
  );

  it(
    "comes in the end, also when each push cancels the run before, and a run in line says why it waits",
    async () => {
      const hub = privateGitHub();
      const { build, commit, mirror } = shop({ slowMs: 20 }, hub);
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
