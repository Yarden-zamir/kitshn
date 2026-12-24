// The code of a repo for one run of an event. The daemon keeps a warm bare mirror of the repo at `repos/<cardId>.git` in
// its data folder, and fetches only branches and tags into it with the short-lived token of `deliveries.credentials`,
// which goes to git in its environment, never in argv or a file. Each run gets a new folder with exactly one commit, and
// the folder goes when the run ends. A commit outside the branches and tags of the repo, such as the head of a pull
// request from a fork, never runs.
import { BUILT_IN_EVENTS, expandSecretVariants, scrubSecrets } from "@kitshn/core";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import type { Credentials } from "./deliveries.ts";
import { type Runner, errorText } from "./run.ts";

/** The git of a mirror never reads the user's or the system's config (and so no hooks of them) and never prompts. */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
} as const;
const FETCH_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 60_000;

/** The variables that give git the token as an HTTP header for github.com only. */
function tokenEnv(token: string): Record<string, string> {
  return {
    ...GIT_ENV,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/** `owner/name` as GitHub spells a repo: the same rule as the `repo` field of the GitHub events. */
export const decodeFullName = Schema.decodeUnknownSync(BUILT_IN_EVENTS["github.pushed"].payload.fields.repo);

/** This commit never runs for this subscription, on any machine. */
export class CommitRefused extends Error {}

export interface CheckoutRequest {
  /** The repo card, which names the mirror. */
  readonly cardId: string;
  readonly repo: NonNullable<Credentials["repo"]>;
  /** The full hash of a commit, or of the tag object that names one. */
  readonly revision: string;
  /** The commit must be on this branch too. */
  readonly branch?: string;
  readonly signal: AbortSignal;
}

export interface CheckoutOptions {
  readonly data: string;
  readonly runner: Runner;
  readonly log: (text: string) => void;
  /** The URL of a repo; tests give a local folder. */
  readonly remoteUrl?: (fullName: string) => string;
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
  const locked = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    locks.set(key, next);
    return next;
  };

  return async ({ cardId, repo, revision, branch, signal }, work) => {
    const url = remoteUrl(decodeFullName(repo.fullName));
    const masks = expandSecretVariants([repo.token]);
    const mirrors = join(data, "repos");
    const mirror = join(mirrors, `${cardId}.git`);
    const git = (
      args: readonly string[],
      env: Record<string, string> = GIT_ENV,
      timeoutMs = GIT_TIMEOUT_MS,
    ) => runner.run(["git", "--git-dir", mirror, ...args], { env, timeoutMs });
    const ok = async (...given: Parameters<typeof git>) => {
      const ran = await git(...given);
      if (ran.code !== 0)
        throw new Error(scrubSecrets(`git ${given[0][0]} failed: ${ran.stderr.trim().slice(-300)}`, masks));
      return ran.stdout.trim();
    };
    const goOn = () => {
      if (signal.aborted) throw new Error("the run stopped before its command started");
    };

    const { folder, commit } = await locked(cardId, async () => {
      goOn();
      // The mirrors hold private code: only the daemon user reads them, as the data folder.
      mkdirSync(mirrors, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") chmodSync(mirrors, 0o700);
      await ok(["init", "--bare", "--quiet"]);
      // Prune removed refs before the check below.
      const refs = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
      await ok(
        ["fetch", "--prune", "--quiet", "--no-write-fetch-head", url, ...refs],
        tokenEnv(repo.token),
        FETCH_TIMEOUT_MS,
      );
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
        await ok(["worktree", "add", "--detach", "--force", made, sha], GIT_ENV, FETCH_TIMEOUT_MS);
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
