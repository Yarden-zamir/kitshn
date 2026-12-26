// The code of a repo for one run of an event. The daemon keeps a warm bare mirror of the repo at `repos/<cardId>.git` in
// its data folder, and fetches only branches and tags into it with the short-lived token of `deliveries.credentials`,
// which goes to git in its environment, never in argv or a file. The mirror has every commit and folder list, and only the
// files that a run needed: a big repository is mostly old files. Each run gets a new folder with exactly one commit and a
// small git folder of its own, which only borrows the objects of the mirror. So no git command of a build changes the
// mirror, and no git with the token runs in a folder that a build used. The folder goes when the run ends. A commit
// outside the branches and tags of the repo, such as the head of a pull request from a fork, never runs.
import { BUILT_IN_EVENTS, expandSecretVariants, scrubSecrets, storageText } from "@kitshn/core";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
  // A replacement that a build made says nothing about the commit.
  GIT_NO_REPLACE_OBJECTS: "1",
  // Nothing of ours needs a program beside git.
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
  // `tidy` does it once a day.
  GIT_CONFIG_KEY_2: "maintenance.auto",
  GIT_CONFIG_VALUE_2: "false",
} as const;
const GIT_TIMEOUT_MS = 60_000;
/** A fetch or a checkout may take as long as it moves. Without a sign for this long, it ends. */
const IDLE_MS = 2 * 60_000;
/** How often a slow one says how far it is. */
const SLOW_MS = 30_000;
/** A partial pack that nobody wrote to for this long belongs to no git that still runs. */
const LEFT_MS = 10 * 60_000;
/** Git cleans a mirror up at most this often, and not at each fetch. */
const TIDY_MS = 24 * 3_600_000;
const TIDY_TIMEOUT_MS = 30 * 60_000;
/**
 * Each build adds a pack or two. `git maintenance run --auto` is no help: since 2.54 it never merges the packs that came
 * without all files, and it leaves old loose objects.
 */
const MANY_PACKS = 50;
/** Git spreads loose objects evenly over 256 folders. This many in one folder means about 6,700, the limit of git itself. */
const MANY_LOOSE = 27;
/** A mirror that no run needed for this long goes. The next run fetches it again. */
const UNUSED_MS = 30 * 24 * 3_600_000;
/** Empty files in a mirror, whose times say when git cleaned it up and when a run needed it. */
const [TIDIED, USED] = ["kitshn-tidied", "kitshn-used"] as const;
/** The git of a daemon that was killed dies soon after it. A lock from before this start goes once it is this old. */
const LOCK_MS = 60_000;
/** A Mac that nobody uses falls asleep in the middle of a long fetch. */
const AWAKE = process.platform === "darwin" ? ["/usr/bin/caffeinate", "-i"] : [];

/** The variables that give git the token as an HTTP header for github.com only. */
function tokenEnv(token: string): Record<string, string> {
  return {
    ...GIT_ENV,
    GIT_NO_LAZY_FETCH: "0",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_3: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_3: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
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
  /** Called now and then while the code takes long, with what git says about it, or that another run comes first. */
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
  readonly now?: () => number;
  readonly manyPacks?: number;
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

/** The whole config of a git folder of ours. A file that is not there comes from this address. */
const configOf = (url: string, bare: boolean) => `[core]
\trepositoryformatversion = 1
\tbare = ${bare}
[remote "origin"]
\turl = "${url.replaceAll(/["\\]/g, "\\$&")}"
\tpromisor = true
\tpartialclonefilter = blob:none
`;

/**
 * A mirror as the daemon makes it, with its objects and refs as they are. A build of an older kitshn could change the rest:
 * its config (another address, a filter or an ssh command), its hooks and attributes, and the checkouts that hold a branch.
 */
function resetMirror(mirror: string, url: string) {
  for (const name of ["hooks", "info", "worktrees", "config.worktree", "shallow", "objects/info/alternates"])
    rmSync(join(mirror, name), { recursive: true, force: true });
  for (const name of ["objects/pack", "objects/info", "refs/heads", "refs/tags"])
    mkdirSync(join(mirror, name), { recursive: true });
  writeFileSync(join(mirror, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(mirror, "config"), configOf(url, true));
}

/** The lock files that a git of ours can leave when it gets killed. */
function lockFiles(mirror: string): string[] {
  const inside = (folder: string, deep: boolean): string[] => {
    try {
      return readdirSync(join(mirror, folder), { withFileTypes: true }).flatMap((entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) return deep ? inside(path, true) : [];
        return path.endsWith(".lock") ? [join(mirror, path)] : [];
      });
    } catch {
      return [];
    }
  };
  return [
    ...inside("", false),
    ...inside("refs", true),
    ...inside("objects", false),
    ...inside("objects/info", true),
  ];
}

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
  now = Date.now,
  manyPacks = MANY_PACKS,
}: CheckoutOptions): Checkouts {
  const root = join(data, "event-runs");
  const mirrors = join(data, "repos");
  const mirrorOf = (cardId: string) => join(mirrors, `${cardId}.git`);
  /** The folder is private to one run, so nothing waits for its removal, and no lock holds it up. */
  const remove = (folder: string) =>
    rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
      log(`the checkout ${folder} was not removed: ${errorText(error)}`),
    );
  // A daemon that stopped during a run left its checkout. A sweep that fails costs space and no run.
  const swept = remove(root);
  const begun = Date.now();
  /** One git change of a mirror at a time; two runs of one repo would race for its lock files. */
  const locks = new Map<string, Promise<unknown>>();
  const locked = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, next);
    return next;
  };
  const mark = (mirror: string, name: string) => {
    const at = new Date(now());
    writeFileSync(join(mirror, name), "");
    utimesSync(join(mirror, name), at, at);
  };
  /** The time since then. One from before this file existed starts to count now. */
  const since = (mirror: string, name: string) => {
    const stat = statSync(join(mirror, name), { throwIfNoEntry: false });
    if (stat === undefined) mark(mirror, name);
    return stat === undefined ? 0 : now() - stat.mtimeMs;
  };
  /** Nothing else removes a mirror, also not when its card goes. */
  const dropUnused = async () => {
    let names: string[];
    try {
      names = readdirSync(mirrors).filter((name) => name.endsWith(".git"));
    } catch {
      return;
    }
    for (const name of names)
      await locked(name.slice(0, -".git".length), async () => {
        if (since(join(mirrors, name), USED) > UNUSED_MS) await remove(join(mirrors, name));
      });
  };
  /** After a run, at most once a day for each mirror. */
  const tidy = async (cardId: string) => {
    const mirror = mirrorOf(cardId);
    if (since(mirror, TIDIED) < TIDY_MS) return;
    await locked(cardId, async () => {
      // Two runs can end together.
      if (since(mirror, TIDIED) < TIDY_MS) return;
      mark(mirror, TIDIED);
      const git = (...args: string[]) =>
        runner.run(["git", "--git-dir", mirror, ...args], { env: GIT_ENV, timeoutMs: TIDY_TIMEOUT_MS });
      const files = (folder: string, end: string) => {
        const at = join(mirror, "objects", folder);
        return existsSync(at) ? readdirSync(at).filter((name) => name.endsWith(end)).length : 0;
      };
      if (files("pack", ".pack") <= manyPacks && files("17", "") < MANY_LOOSE) return;
      const ran = await git("gc", "--quiet");
      if (ran.code !== 0) log(`git did not clean up ${mirror}: ${ran.stderr.trim().slice(-300)}`);
    });
    await dropUnused();
  };
  const later = (work: Promise<void>) =>
    void work.catch((error: unknown) => log(`a mirror was not cleaned up: ${errorText(error)}`));
  later(dropUnused());

  /** What the git that gets data for a mirror says now. */
  const progress = new Map<string, () => string>();

  return async ({ cardId, repo, revision, branch, signal, slow }, work) => {
    const url = remoteUrl(decodeFullName(repo.fullName));
    const masks = expandSecretVariants([repo.token]);
    const mirror = mirrorOf(cardId);
    const failed = (what: string, said: string, shown: string) =>
      new NoCode(scrubSecrets(`git ${what} failed: ${said.trim().slice(-300)}`, masks), shown);
    const git = (args: readonly string[]) =>
      runner.run(["git", "--git-dir", mirror, ...args], { env: GIT_ENV, timeoutMs: GIT_TIMEOUT_MS });
    const ok = async (args: readonly string[], shown: string) => {
      const ran = await git(args);
      if (ran.code !== 0) throw failed(args[0]!, ran.stderr, shown);
      return ran.stdout.trim();
    };
    const goOn = () => {
      if (signal.aborted) throw new Error("the run stopped before its command started");
    };
    /**
     * A git that takes as long as it needs. It ends when it neither says anything nor writes to a pack for a while, or
     * with `until`. A partial pack stays for `LEFT_MS`: a git that nobody knows of any more could still write to it.
     */
    const moves = async (
      what: "fetch" | "checkout",
      argv: readonly string[],
      {
        env = GIT_ENV,
        stdin,
        until,
      }: { readonly env?: Record<string, string>; readonly stdin?: string; readonly until?: AbortSignal },
    ) => {
      const stuck = new AbortController();
      const idle = setTimeout(() => stuck.abort(), idleMs);
      const written = () => partialPacks(mirror).reduce((sum, { size }) => sum + size, 0);
      let size = written();
      const look = setInterval(
        () => {
          const bytes = written();
          if (bytes !== size) idle.refresh();
          size = bytes;
        },
        Math.min(5000, idleMs / 4),
      );
      let said = "";
      progress.set(cardId, () => {
        const line = said.split(/[\r\n]+/).findLast((each) => /: +\d/.test(each));
        return scrubSecrets(line ?? (size > 0 ? storageText(size) : ""), masks).trim();
      });
      const decoder = new TextDecoder();
      const shown = `The ${what} of the repository failed.`;
      let code: number | null;
      try {
        code = await runner.stream(
          [...AWAKE, "git", ...argv] as unknown as readonly [string, ...string[]],
          (bytes) => {
            idle.refresh();
            said = (said + decoder.decode(bytes, { stream: true })).slice(-4000);
          },
          until === undefined ? stuck.signal : AbortSignal.any([until, stuck.signal]),
          { env: { ...env, LC_ALL: "C" }, ...(stdin !== undefined && { stdin }) },
        );
      } catch (error) {
        throw failed(what, errorText(error), shown);
      } finally {
        clearTimeout(idle);
        clearInterval(look);
        progress.delete(cardId);
      }
      if (until?.aborted) goOn();
      if (stuck.signal.aborted) {
        const minutes = Math.round(idleMs / 60_000);
        const why = `no data came for ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
        throw new NoCode(`git ${what} stopped: ${why}`, `The ${what} of the repository stopped: ${why}.`);
      }
      if (code !== 0) throw failed(what, said, shown);
    };
    /** The files of a commit that the mirror does not have. The list of a big repository is long, so nothing cuts it. */
    const missing = async (sha: string) => {
      const ids: string[] = [];
      let rest = "";
      const decoder = new TextDecoder();
      const code = await runner.stream(
        ["git", "--git-dir", mirror, "rev-list", "--objects", "--no-walk", "--missing=print", sha],
        (bytes, output) => {
          if (output === "stderr") return;
          const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
          rest = lines.pop()!;
          for (const line of lines) if (line.startsWith("?")) ids.push(line.slice(1));
        },
        AbortSignal.timeout(GIT_TIMEOUT_MS),
        { env: GIT_ENV },
      );
      if (code !== 0) throw failed("rev-list", "", "kitshn could not read the files of the commit.");
      return ids;
    };
    /** No git of this daemon runs in the mirror now, so what an ended one locked goes. */
    const unlock = async () => {
      for (;;) {
        const waits = lockFiles(mirror).filter((file) => {
          const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
          if (at === undefined) return false;
          if (at < begun && at > Date.now() - LOCK_MS) return true;
          rmSync(file, { force: true });
          return false;
        });
        if (waits.length === 0) return;
        await pause(1000);
      }
    };

    let ours = false;
    const prepare = async () => {
      goOn();
      ours = true;
      // The mirrors hold private code: only the daemon user reads them, as the data folder.
      mkdirSync(mirrors, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(mirrors, 0o700);
      await swept;
      resetMirror(mirror, url);
      mark(mirror, USED);
      since(mirror, TIDIED);
      await unlock();
      for (const { file, at } of partialPacks(mirror))
        if (at < Date.now() - LEFT_MS) rmSync(file, { force: true });
      // Every commit of every branch and tag, for the checks below, and no files. Prune removed refs before them. A run that
      // stops leaves its fetch to the next one: pushes that cancel each other would else never fill a mirror.
      const refs = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
      const fetch = ["fetch", "--progress", "--no-write-fetch-head", "--filter=blob:none"];
      const env = tokenEnv(repo.token);
      await moves("fetch", ["--git-dir", mirror, ...fetch, "--prune", "origin", ...refs], { env });
      goOn();
      const found = await git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
      const sha = found.stdout.trim();
      const contains = ["for-each-ref", "--count=1", "--contains", sha, "refs/heads/", "refs/tags/"];
      if (
        found.code !== 0 ||
        !(await ok(contains, "kitshn could not check which branches and tags have the commit."))
      )
        throw new CommitRefused(`commit ${revision} is on no branch or tag of the repo, so it does not run`);
      if (
        branch !== undefined &&
        (await git(["merge-base", "--is-ancestor", sha, `refs/heads/${branch}`])).code !== 0
      )
        throw new CommitRefused(
          `commit ${sha} is not on ${branch}, and only commits there get keys, so it does not run`,
        );
      // Its files, all at once. The checkout then needs no token.
      const files = await missing(sha);
      if (files.length > 0)
        await moves(
          "fetch",
          [
            "--git-dir",
            mirror,
            "-c",
            "fetch.negotiationAlgorithm=noop",
            ...fetch,
            "--no-tags",
            "--stdin",
            "origin",
          ],
          { env, stdin: `${files.join("\n")}\n` },
        );
      goOn();
      // One file for all refs, which the checkout gets as a copy.
      await ok(["pack-refs", "--all"], "kitshn could not read the branches of the repository.");
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const made = mkdtempSync(join(root, "r-"));
      try {
        const own = join(made, ".git");
        mkdirSync(join(own, "objects", "info"), { recursive: true });
        mkdirSync(join(own, "refs"));
        writeFileSync(
          join(own, "objects", "info", "alternates"),
          `${join(mirror, "objects").replaceAll("\\", "/")}\n`,
        );
        writeFileSync(join(own, "config"), configOf(url, false));
        writeFileSync(join(own, "HEAD"), `${sha}\n`);
        const refsFile = join(mirror, "packed-refs");
        if (existsSync(refsFile)) copyFileSync(refsFile, join(own, "packed-refs"));
        const checkout = ["-C", made, "checkout", "--progress", "--detach", "--force", sha];
        await moves("checkout", checkout, { until: signal });
        goOn();
      } catch (error) {
        await remove(made);
        throw error;
      }
      return { folder: made, commit: sha };
    };
    const tell = setInterval(() => {
      const says = progress.get(cardId)?.() ?? "";
      slow?.(ours ? says : `Another run gets it from GitHub first. ${says}`.trim());
    }, slowMs);
    const stopped = Promise.withResolvers<never>();
    const leave = () => stopped.reject(new Error("the run stopped before its command started"));
    // Handled below, or never needed.
    stopped.promise.catch(() => {});
    if (signal.aborted) leave();
    signal.addEventListener("abort", leave, { once: true });
    let ready: Awaited<ReturnType<typeof prepare>>;
    try {
      const next = locked(cardId, prepare);
      next.catch(() => {});
      ready = await Promise.race([next, stopped.promise]);
    } finally {
      clearInterval(tell);
      signal.removeEventListener("abort", leave);
    }
    const { folder, commit } = ready;
    try {
      return await work(folder, commit);
    } finally {
      await remove(folder);
      later(tidy(cardId));
    }
  };
}
