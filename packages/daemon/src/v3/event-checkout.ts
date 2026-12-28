// The code of a repo for one run of an event. The daemon keeps a warm bare mirror of the repo at `repos/<cardId>.git` in
// its data folder, and fetches only branches and tags into it with the short-lived token of `deliveries.credentials`,
// which goes to git in its environment, never in argv or a file. The mirror has every commit and folder list, and only the
// files that a run needed: a big repository is mostly old files. Each run gets a new folder with exactly one commit and a
// small git folder of its own, which only borrows the objects of the mirror. So no git command of a build changes the
// mirror, and no git with the token runs in a folder that a build used. The folder goes when the run ends. A commit
// outside the branches and tags of the repo, such as the head of a pull request from a fork, never runs.
import { BUILT_IN_EVENTS, REQUEST_ID, expandSecretVariants, scrubSecrets, storageText } from "@kitshn/core";
import {
  chmodSync,
  copyFileSync,
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  // Git would look for that after each fetch. `tidy` does it once a day.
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
/** The daemon looks this often, after a run, whether a mirror needs a clean-up. */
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
/** Empty files in a mirror, whose times say when the daemon looked at it and when a run needed it. */
const [TIDIED, USED] = ["kitshn-tidied", "kitshn-used"] as const;
/** Git holds a lock on a ref only for a moment. One that is this old belongs to a git that got killed. */
const LOCK_MS = 60_000;
/** Git itself takes a clean-up that is older for dead. */
const CLEAN_UP_MS = 12 * 3_600_000;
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
  readonly lockMs?: number;
  /** The daemon stops: no git with a token outlives it. */
  readonly stopping?: AbortSignal;
  readonly now?: () => number;
  readonly manyPacks?: number;
}

/** The packs that git did not finish: a killed fetch leaves its own, with all that it got. */
function partialPacks(mirror: string) {
  const folder = join(mirror, "objects", "pack");
  try {
    return readdirSync(folder).flatMap((name) => {
      const file = join(folder, name);
      const stat = /^(tmp_|\.tmp-)/.test(name) ? statSync(file, { throwIfNoEntry: false }) : undefined;
      return stat === undefined ? [] : [{ file, size: stat.size, at: stat.mtimeMs }];
    });
  } catch {
    return [];
  }
}

/** What a git that failed left goes at once, so that a full disk does not stay full. Not what was there before it. */
function dropPartial(mirror: string, before: ReturnType<typeof partialPacks>) {
  for (const { file } of partialPacks(mirror))
    if (!before.some((each) => each.file === file)) rmSync(file, { force: true });
}

/** What the daemon says in the config of a git folder of ours. A file that is not there comes from this address. */
const configOf = (url: string, bare: boolean) => `[core]
\trepositoryformatversion = 1
\tbare = ${bare}
[remote "origin"]
\turl = "${url.replaceAll(/["\\]/g, "\\$&")}"
\tpromisor = true
\tpartialclonefilter = blob:none
`;

/** This in its config makes a folder the mirror of the card. A copy names another card, and a repository of somebody else none. */
const markOf = (cardId: string) => `[kitshn]\n\tmirror = ${cardId}\n`;

const namesIn = (folder: string) => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/**
 * A mirror as the daemon makes it, with its objects, branches and tags as they are. A build of an older kitshn could change
 * the rest: its config (another address, a filter or an ssh command), its hooks and attributes, the checkouts that hold a
 * branch, and refs that reach every later build, such as those of `git replace` and `git stash`.
 */
function resetMirror(mirror: string, url: string, cardId: string) {
  // Each file goes before it is written, so nothing follows a link that lies there.
  for (const name of ["hooks", "info", "worktrees", "config.worktree", "shallow", "HEAD", "config"])
    rmSync(join(mirror, name), { recursive: true, force: true });
  rmSync(join(mirror, "objects/info/alternates"), { force: true });
  for (const name of ["objects/pack", "objects/info", "refs/heads", "refs/tags"])
    mkdirSync(join(mirror, name), { recursive: true });
  writeFileSync(join(mirror, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(mirror, "config"), configOf(url, true) + markOf(cardId));
  for (const name of namesIn(join(mirror, "refs")))
    if (name !== "heads" && name !== "tags")
      rmSync(join(mirror, "refs", name), { recursive: true, force: true });
  const packed = join(mirror, "packed-refs");
  const stat = lstatSync(packed, { throwIfNoEntry: false });
  if (stat === undefined) return;
  // Without this file, the fetch gets the branches and tags again. The objects are there.
  if (!stat.isFile()) return rmSync(packed, { recursive: true, force: true });
  let ours = true;
  const before = readFileSync(packed, "utf8").split("\n");
  const after = before.filter((line) => {
    // A line with `^` belongs to the tag before it.
    if (!line.startsWith("^")) ours = /^(#|$|[0-9a-f]+ refs\/(heads|tags)\/)/.test(line);
    return ours;
  });
  if (after.length === before.length) return;
  rmSync(packed);
  writeFileSync(packed, after.join("\n"));
}

const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** The locks on the refs and the config of a mirror, which a git that got killed can leave. */
function lockFiles(mirror: string): string[] {
  const inside = (folder: string): string[] =>
    namesIn(join(mirror, folder)).flatMap((name) => {
      const path = join(folder, name);
      if (name.endsWith(".lock")) return [join(mirror, path)];
      return lstatSync(join(mirror, path), { throwIfNoEntry: false })?.isDirectory() ? inside(path) : [];
    });
  return [
    ...namesIn(mirror)
      .filter((name) => name.endsWith(".lock"))
      .map((name) => join(mirror, name)),
    ...inside("refs"),
  ];
}

/** Whether each branch and tag is in `packed-refs`: a fetch writes each one that is new or moved as a file of its own. */
function refsArePacked(mirror: string) {
  try {
    return readdirSync(join(mirror, "refs"), { recursive: true, withFileTypes: true }).every((entry) =>
      entry.isDirectory(),
    );
  } catch {
    return false;
  }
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
  lockMs = LOCK_MS,
  stopping = new AbortController().signal,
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
  /** One git change of a mirror at a time; two runs of one repo would race for its lock files. */
  const locks = new Map<string, Promise<unknown>>();
  const locked = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, next);
    return next;
  };
  const mark = (mirror: string, name: string) => {
    const [file, at] = [join(mirror, name), new Date(now())];
    // Never through a link that lies there.
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, "");
    utimesSync(file, at, at);
  };
  /** The time since then. A mirror without the file starts to count now, and so does one with a time in the future. */
  const since = (mirror: string, name: string) => {
    const at = lstatSync(join(mirror, name), { throwIfNoEntry: false })?.mtimeMs ?? Number.POSITIVE_INFINITY;
    if (at <= now()) return now() - at;
    mark(mirror, name);
    return 0;
  };
  /** How many checkouts borrow the objects of a mirror now. */
  const borrowers = new Map<string, number>();
  const borrows = (cardId: string, more: 1 | -1) =>
    void borrowers.set(cardId, (borrowers.get(cardId) ?? 0) + more);
  const borrowed = (cardId: string) => (borrowers.get(cardId) ?? 0) > 0;
  /** Whether the daemon made this folder for the card. It writes to no other one and removes no other one. */
  const isMirror = (cardId: string) => {
    const mirror = mirrorOf(cardId);
    try {
      return !isLink(mirror) && readFileSync(join(mirror, "config"), "utf8").includes(markOf(cardId));
    } catch {
      return false;
    }
  };
  /** Nothing else removes a mirror, also not when its card goes. */
  const dropUnused = async () => {
    await swept;
    // Behind a link are folders of somebody else.
    if (isLink(mirrors)) return;
    for (const name of namesIn(mirrors)) {
      const cardId = name.replace(/\.git$/, "");
      if (cardId === name || !REQUEST_ID.test(cardId)) continue;
      const mirror = mirrorOf(cardId);
      const look = locked(cardId, async () => {
        if (borrowed(cardId)) return;
        if (isLink(mirror)) return rmSync(mirror, { force: true });
        if (!isMirror(cardId) || since(mirror, USED) <= UNUSED_MS) return;
        // A removal that stops in the middle could take the mark first. Here, the next start sweeps up the rest.
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const gone = join(mkdtempSync(join(root, "r-")), name);
        renameSync(mirror, gone);
        await remove(dirname(gone));
      });
      // One that nobody can remove does not keep the others.
      await look.catch((error: unknown) => log(`the mirror ${mirror} was not removed: ${errorText(error)}`));
    }
  };
  /** The mirrors that git cleans up now. */
  const cleaning = new Set<string>();
  /**
   * After a run, at most once a day for each mirror, and only while no build borrows from it: git drops old objects that no
   * branch or tag leads to any more, and such a build may still look at its history.
   */
  const tidy = async (cardId: string) => {
    const mirror = mirrorOf(cardId);
    if (!isMirror(cardId) || since(mirror, TIDIED) < TIDY_MS) return;
    await locked(cardId, async () => {
      // Another run can have come first.
      if (stopping.aborted || borrowed(cardId) || !isMirror(cardId) || since(mirror, TIDIED) < TIDY_MS)
        return;
      mark(mirror, TIDIED);
      const packs = namesIn(join(mirror, "objects", "pack")).filter((name) => name.endsWith(".pack"));
      const loose = namesIn(join(mirror, "objects", "17"));
      if (packs.length <= manyPacks && loose.length < MANY_LOOSE) return;
      cleaning.add(cardId);
      const before = partialPacks(mirror);
      let code: number | null = null;
      try {
        let said = "";
        code = await runner.stream(
          ["git", "--git-dir", mirror, "gc", "--quiet"],
          (bytes) => void (said = (said + new TextDecoder().decode(bytes)).slice(-300)),
          AbortSignal.any([stopping, AbortSignal.timeout(TIDY_TIMEOUT_MS)]),
          { env: GIT_ENV },
        );
        if (code !== 0 && !stopping.aborted) log(`git did not clean up ${mirror}: ${said.trim()}`);
      } finally {
        cleaning.delete(cardId);
        if (code !== 0) dropPartial(mirror, before);
      }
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
     * A git that takes as long as it needs. It ends when it neither says anything nor writes to a pack for a while, with
     * `until`, or with the daemon. If it fails, the packs that it did not finish go.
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
      if (stopping.aborted) throw new Error("the daemon stops");
      const before = partialPacks(mirror);
      const stuck = new AbortController();
      const idle = setTimeout(() => stuck.abort(), idleMs);
      const written = () => partialPacks(mirror).reduce((sum, { size }) => sum + size, 0);
      let size = written();
      const look = setInterval(
        () => {
          const now = written();
          if (now !== size) idle.refresh();
          size = now;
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
      let code: number | null = null;
      try {
        code = await runner.stream(
          [...AWAKE, "git", ...argv] as unknown as readonly [string, ...string[]],
          (bytes) => {
            idle.refresh();
            said = (said + decoder.decode(bytes, { stream: true })).slice(-4000);
          },
          AbortSignal.any([stopping, stuck.signal, ...(until === undefined ? [] : [until])]),
          { env: { ...env, LC_ALL: "C" }, ...(stdin !== undefined && { stdin }) },
        );
      } catch (error) {
        throw failed(what, errorText(error), shown);
      } finally {
        clearTimeout(idle);
        clearInterval(look);
        progress.delete(cardId);
        // A clean-up of git that writes one at this moment fails, and git starts it again some time later.
        if (code !== 0) dropPartial(mirror, before);
      }
      if (stopping.aborted) throw new Error("the daemon stops");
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
    const ageOf = (file: string) =>
      Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Number.NEGATIVE_INFINITY);
    /**
     * Waits until no git holds a ref. A lock that is there for `lockMs` belongs to a git that got killed. A younger one can
     * be of the clean-up that git starts after a fetch, or of a git of the daemon before.
     */
    const unlock = async () => {
      // A clean-up holds these for as long as it works, and no fetch needs them.
      for (const folder of ["objects", "objects/info"])
        for (const name of namesIn(join(mirror, folder)))
          if (name.endsWith(".lock") && ageOf(join(mirror, folder, name)) > CLEAN_UP_MS)
            rmSync(join(mirror, folder, name), { force: true });
      const end = Date.now() + lockMs;
      progress.set(cardId, () => "It waits until the lock of a git that ended goes, for a minute at most.");
      try {
        for (;;) {
          const held = lockFiles(mirror);
          const young = Date.now() < end ? held.filter((file) => ageOf(file) < lockMs) : [];
          for (const file of held) if (!young.includes(file)) rmSync(file, { force: true });
          if (young.length === 0) return;
          await pause(Math.min(500, lockMs));
        }
      } finally {
        progress.delete(cardId);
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
      await unlock();
      goOn();
      resetMirror(mirror, url, cardId);
      mark(mirror, USED);
      since(mirror, TIDIED);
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
      if (!refsArePacked(mirror))
        await ok(["pack-refs", "--all"], "kitshn could not read the branches of the repository.");
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const made = mkdtempSync(join(root, "r-"));
      try {
        const own = join(made, ".git");
        // Git finds out what this file system does with names and with the right to run a file.
        const args = ["init", "--quiet", "--template=", made] as const;
        const init = await runner.run(["git", ...args], { env: GIT_ENV, timeoutMs: GIT_TIMEOUT_MS });
        if (init.code !== 0)
          throw failed("init", init.stderr, "kitshn could not make a folder for the code.");
        mkdirSync(join(own, "objects", "info"), { recursive: true });
        writeFileSync(
          join(own, "objects", "info", "alternates"),
          `${join(mirror, "objects").replaceAll("\\", "/")}\n`,
        );
        appendFileSync(join(own, "config"), configOf(url, false));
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
      borrows(cardId, 1);
      return { folder: made, commit: sha };
    };
    const tell = setInterval(() => {
      const says = progress.get(cardId)?.() ?? "";
      if (cleaning.has(cardId)) slow?.("The machine cleans up its copy of the repository first.");
      else slow?.(ours ? says : `Another run gets it from GitHub first. ${says}`.trim());
    }, slowMs);
    const stopped = Promise.withResolvers<never>();
    const leave = () => stopped.reject(new Error("the run stopped before its command started"));
    // Handled below, or never needed.
    stopped.promise.catch(() => {});
    if (signal.aborted) leave();
    signal.addEventListener("abort", leave, { once: true });
    const next = locked(cardId, prepare);
    const done = async (made: string) => {
      await remove(made);
      borrows(cardId, -1);
      later(tidy(cardId));
    };
    let ready: Awaited<typeof next>;
    try {
      ready = await Promise.race([next, stopped.promise]);
    } catch (error) {
      // The run can stop just when its code is ready, and then nobody else removes that. A run that is refused, or that
      // stops, has added packs too.
      later(
        next.then(
          ({ folder }) => done(folder),
          () => tidy(cardId),
        ),
      );
      throw error;
    } finally {
      clearInterval(tell);
      signal.removeEventListener("abort", leave);
    }
    const { folder, commit } = ready;
    try {
      return await work(folder, commit);
    } finally {
      await done(folder);
    }
  };
}
