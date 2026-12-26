// The code of a repo for one run of an event. The daemon keeps a warm bare mirror of the repo at `repos/<cardId>.git` in
// its data folder, and fetches only branches and tags into it with the short-lived token of `deliveries.credentials`,
// which goes to git in its environment, never in argv or a file. The mirror has every commit and folder list, and only the
// files that a run needed: a big repository is mostly old files. Each run gets a new folder with exactly one commit, and
// the folder goes when the run ends. A commit outside the branches and tags of the repo, such as the head of a pull
// request from a fork, never runs.
import { BUILT_IN_EVENTS, expandSecretVariants, scrubSecrets, storageText } from "@kitshn/core";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Schema } from "effect";
import type { Credentials } from "./deliveries.ts";
import { type Runner, errorText } from "./run.ts";

/** The git of a mirror never reads the user's or the system's config (and so no hooks of them) and never prompts. */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  // A commit that the branches and tags do not have stays unknown. Git would ask GitHub for it.
  GIT_NO_LAZY_FETCH: "1",
} as const;
const GIT_TIMEOUT_MS = 60_000;
/** A fetch or a checkout may take as long as it moves. Without a sign for this long, it ends. */
const IDLE_MS = 2 * 60_000;
/** How often a slow one says how far it is. */
const SLOW_MS = 30_000;
/** A partial pack that nobody wrote to for this long belongs to no git that still runs. A build can fetch too. */
const LEFT_MS = 10 * 60_000;

/** The variables that give git the token as an HTTP header for github.com only. */
function tokenEnv(token: string): Record<string, string> {
  return {
    ...GIT_ENV,
    GIT_NO_LAZY_FETCH: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/** `owner/name` as GitHub spells a repo: the same rule as the `repo` field of the GitHub events. */
export const decodeFullName = Schema.decodeUnknownSync(BUILT_IN_EVENTS["github.pushed"].payload.fields.repo);

/** This commit never runs for this subscription, on any machine. */
export class CommitRefused extends Error {}
/** This machine has no code for the run. `shown` names nothing, so whoever sees the commit or the app may read it. */
export class NoCode extends Error {
  constructor(
    message: string,
    readonly shown: string,
  ) {
    super(message);
  }
}

export interface CheckoutRequest {
  /** The repo card, which names the mirror. */
  readonly cardId: string;
  readonly repo: NonNullable<Credentials["repo"]>;
  /** The full hash of a commit, or of the tag object that names one. */
  readonly revision: string;
  /** The commit must be on this branch too. */
  readonly branch?: string;
  readonly signal: AbortSignal;
  /** Called now and then while the code takes long, with what git says about it. */
  readonly slow?: (progress: string) => void;
}

export interface CheckoutOptions {
  readonly data: string;
  readonly runner: Runner;
  readonly log: (text: string) => void;
  /** The URL of a repo; tests give a local folder. */
  readonly remoteUrl?: (fullName: string) => string;
  readonly idleMs?: number;
  readonly slowMs?: number;
}

/** The packs that git did not finish: a killed fetch leaves its own, with all that it got. */
function partialPacks(mirror: string) {
  const folder = join(mirror, "objects", "pack");
  try {
    return readdirSync(folder).flatMap((name) => {
      const file = join(folder, name);
      const stat = name.startsWith("tmp_") ? statSync(file, { throwIfNoEntry: false }) : undefined;
      return stat === undefined ? [] : [{ file, size: stat.size, at: stat.mtimeMs }];
    });
  } catch {
    return [];
  }
}

const hasRemote = (mirror: string, url: string) => {
  try {
    return readFileSync(join(mirror, "config"), "utf8").includes(`\turl = ${url}\n`);
  } catch {
    return false;
  }
};

/** Runs `work` in a new checkout, with the hash of its commit. Throws `CommitRefused`, or why git failed. */
export type Checkouts = <T>(
  request: CheckoutRequest,
  work: (folder: string, commit: string) => Promise<T>,
) => Promise<T>;

export function checkouts({
  data,
  runner,
  log,
  remoteUrl = (fullName) => `https://github.com/${fullName}.git`,
  idleMs = IDLE_MS,
  slowMs = SLOW_MS,
}: CheckoutOptions): Checkouts {
  const root = join(data, "event-runs");
  /** The folder is private to one run, so nothing waits for its removal, and no lock holds it up. */
  const remove = (folder: string) =>
    rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
      log(`the checkout ${folder} was not removed: ${errorText(error)}`),
    );
  // A daemon that stopped during a run left its checkout. A sweep that fails costs space and no run.
  const swept = remove(root);
  /** One git change of a mirror at a time; two runs of one repo would race for its lock files. */
  const locks = new Map<string, Promise<unknown>>();
  const locked = async <T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
    const before = (locks.get(key) ?? Promise.resolve()).catch(() => {});
    const next = before.then(work);
    locks.set(key, next);
    // A run that stops leaves the line at once. Its work comes later, sees the stop and does nothing.
    next.catch(() => {});
    const stopped = Promise.withResolvers<void>();
    const leave = () => stopped.resolve();
    signal.addEventListener("abort", leave, { once: true });
    await Promise.race([before, stopped.promise]);
    signal.removeEventListener("abort", leave);
    if (signal.aborted) throw new Error("the run stopped before its command started");
    return next;
  };

  return async ({ cardId, repo, revision, branch, signal, slow }, work) => {
    const url = remoteUrl(decodeFullName(repo.fullName));
    const masks = expandSecretVariants([repo.token]);
    const mirrors = join(data, "repos");
    const mirror = join(mirrors, `${cardId}.git`);
    const git = (args: readonly string[]) =>
      runner.run(["git", "--git-dir", mirror, ...args], { env: GIT_ENV, timeoutMs: GIT_TIMEOUT_MS });
    const failed = (what: string, said: string) =>
      new NoCode(
        scrubSecrets(`git ${what} failed: ${said.trim().slice(-300)}`, masks),
        `The ${what} of the repository failed.`,
      );
    const ok = async (args: readonly string[]) => {
      const ran = await git(args);
      if (ran.code !== 0) throw failed(args[0] === "worktree" ? "checkout" : args[0]!, ran.stderr);
      return ran.stdout.trim();
    };
    const goOn = () => {
      if (signal.aborted) throw new Error("the run stopped before its command started");
    };
    /**
     * A git that gets data from GitHub. It ends when the run stops, or when it neither says anything nor writes to a
     * pack for a while. Then the pack that it did not finish goes too, because the next try starts a new one.
     */
    const moves = async (what: "fetch" | "checkout", argv: readonly string[]) => {
      const before = new Set(partialPacks(mirror).map(({ file }) => file));
      const stuck = new AbortController();
      const idle = setTimeout(() => stuck.abort(), idleMs);
      const written = () => partialPacks(mirror).reduce((sum, { size }) => sum + size, 0);
      let size = written();
      // The files of a checkout come without a word.
      const look = setInterval(
        () => {
          const now = written();
          if (now !== size) idle.refresh();
          size = now;
        },
        Math.min(5000, idleMs / 4),
      );
      let said = "";
      const tell = setInterval(() => {
        const progress = said.split(/[\r\n]+/).findLast((line) => /: +\d/.test(line));
        slow?.(scrubSecrets(progress ?? (size > 0 ? storageText(size) : ""), masks).trim());
      }, slowMs);
      const decoder = new TextDecoder();
      let code: number | null;
      try {
        code = await runner.stream(
          ["git", ...argv] as unknown as readonly [string, ...string[]],
          (bytes) => {
            idle.refresh();
            said = (said + decoder.decode(bytes, { stream: true })).slice(-4000);
          },
          AbortSignal.any([signal, stuck.signal]),
          { env: { ...tokenEnv(repo.token), LC_ALL: "C" } },
        );
      } catch (error) {
        throw failed(what, errorText(error));
      } finally {
        clearTimeout(idle);
        clearInterval(look);
        clearInterval(tell);
      }
      if (code === 0 && !stuck.signal.aborted && !signal.aborted) return;
      const end = Date.now();
      // Whoever still writes to a new one is a build that fetches too.
      await pause(Math.min(1000, idleMs));
      for (const { file, at } of partialPacks(mirror))
        if (!before.has(file) && at <= end) rmSync(file, { force: true });
      goOn();
      if (!stuck.signal.aborted) throw failed(what, said);
      const minutes = Math.round(idleMs / 60_000);
      const why = `no data came for ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
      throw new NoCode(`git ${what} stopped: ${why}`, `The ${what} of the repository stopped: ${why}.`);
    };

    const { folder, commit } = await locked(cardId, signal, async () => {
      goOn();
      // The mirrors hold private code: only the daemon user reads them, as the data folder.
      mkdirSync(mirrors, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(mirrors, 0o700);
      if (!hasRemote(mirror, url)) {
        await ok(["init", "--bare", "--quiet"]);
        // Git gets a file that is not there from this address, for the checkout and for a build that looks at old files.
        await ok(["config", "remote.origin.url", url]);
      }
      for (const { file, at } of partialPacks(mirror))
        if (at < Date.now() - LEFT_MS) rmSync(file, { force: true });
      // Every commit of every branch and tag, for the checks below, and no files. Prune removed refs before them.
      const refs = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
      const fetch = ["fetch", "--prune", "--progress", "--no-write-fetch-head", "--filter=blob:none"];
      await moves("fetch", ["--git-dir", mirror, ...fetch, "origin", ...refs]);
      goOn();
      const found = await git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
      const sha = found.stdout.trim();
      if (
        found.code !== 0 ||
        !(await ok(["for-each-ref", "--count=1", "--contains", sha, "refs/heads/", "refs/tags/"]))
      )
        throw new CommitRefused(`commit ${revision} is on no branch or tag of the repo, so it does not run`);
      if (
        branch !== undefined &&
        (await git(["merge-base", "--is-ancestor", sha, `refs/heads/${branch}`])).code !== 0
      )
        throw new CommitRefused(
          `commit ${sha} is not on ${branch}, and only commits there get keys, so it does not run`,
        );
      goOn();
      await swept;
      // The mirror forgets the checkouts of the runs that ended.
      await git(["worktree", "prune"]);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const made = mkdtempSync(join(root, "r-"));
      try {
        await ok(["worktree", "add", "--no-checkout", "--detach", "--force", made, sha]);
        // Now its files come, all at once.
        await moves("checkout", ["-C", made, "checkout", "--progress", "--detach", "--force", sha]);
      } catch (error) {
        await remove(made);
        throw error;
      }
      return { folder: made, commit: sha };
    });
    try {
      return await work(folder, commit);
    } finally {
      await remove(folder);
    }
  };
}
