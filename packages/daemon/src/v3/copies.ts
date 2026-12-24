// The machine that an owner chose also keeps the copies of kitshn (`copies.keep_on` of the edge). The Worker sends
// `copies.ready` to that machine only: after a connection and when there is a new copy. Then the daemon lists the copies
// at `/connect/copies` with its own service token and loads the ones that it lacks (copy-files.ts). It says with the
// session health what the newest one there is, and why a newer one is not.
import { COPIES_PATH, NO_COPIES_HEADER } from "@kitshn/core/client";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { Schema } from "effect";
import type { MachineIdentity } from "./connect.ts";
import { copiesIn, CopyFolderError, copyFolder, keepCopy, missingCopies } from "./copy-files.ts";
import { MAX_COPIES_FOLDER, type DaemonV3Message } from "./protocol.ts";
import { errorText } from "./run.ts";

const CONTROL_TIMEOUT_MS = 30_000;
/** Only after a failure, so that a disk with space again gets its copy before the next night. */
const RETRY_MS = 60 * 60_000;

const decodeOffer = Schema.decodeUnknownSync(
  Schema.Struct({
    installation: Schema.String,
    copies: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 ** 3 })),
        sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
      }),
    ),
  }),
);

export type CopiesReport = NonNullable<Extract<DaemonV3Message, { type: "session-health" }>["copies"]>;

/** Beside the data folder and not in it: whoever deletes the data of the daemon keeps the copies. */
export const copiesRoot = (data: string) => join(dirname(data), `${basename(data)}-copies`);

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
function problemOf(error: unknown): "disk-full" | "folder" | "download" {
  const code = codeOf(error);
  if (code === "ENOSPC" || code === "EDQUOT") return "disk-full";
  if (error instanceof CopyFolderError) return "folder";
  return ["EACCES", "EPERM", "EROFS", "EIO", "EEXIST", "ENOTDIR", "ENOENT"].includes(code)
    ? "folder"
    : "download";
}

/** kitshn has no copies for this machine: the owner chose another one, or none. */
class NotChosen extends Error {}

export interface CopyKeeper {
  /** Looks for new copies now, or once more after the look that runs. Never throws. */
  ready(): void;
  /** Resolves when no look runs. */
  idle(): Promise<void>;
  /** What the last look found. undefined: one runs, none ran yet, or kitshn has no copies for this machine. */
  report(): CopiesReport | undefined;
}

export function copyKeeper(options: {
  readonly identity: Pick<MachineIdentity, "server" | "clientId" | "clientSecret">;
  readonly root: string;
  readonly log: (text: string) => void;
  /** A look ended, so kitshn wants to hear its report. */
  readonly onReport: () => void;
  /** Leaves a new folder to this user only, on Windows. */
  readonly protect?: (folder: string) => Promise<void>;
  readonly fetch?: typeof fetch;
  readonly idleTimeoutMs?: number;
  readonly retryMs?: number;
}): CopyKeeper {
  const { identity, root, log } = options;
  const fetcher = options.fetch ?? fetch;
  let report: CopiesReport | undefined;

  async function get(path: string, signal: AbortSignal): Promise<Response> {
    const response = await fetcher(new URL(path, identity.server), {
      headers: { "CF-Access-Client-Id": identity.clientId, "CF-Access-Client-Secret": identity.clientSecret },
      redirect: "manual",
      signal,
    });
    if (response.headers.has(NO_COPIES_HEADER)) throw new NotChosen("kitshn has no copies for this machine");
    if (!response.ok || response.body === null) throw new Error(`kitshn answered HTTP ${response.status}`);
    return response;
  }

  async function load(folder: string, copy: Parameters<typeof keepCopy>[1]): Promise<void> {
    const abort = new AbortController();
    const headers = setTimeout(() => abort.abort(), CONTROL_TIMEOUT_MS);
    try {
      const response = await get(`${COPIES_PATH}/${encodeURIComponent(copy.name)}`, abort.signal).finally(
        () => clearTimeout(headers),
      );
      await keepCopy(folder, copy, response.body!, options.idleTimeoutMs);
      log(`keeps the copy ${copy.name} of kitshn (${copy.bytes} bytes)`);
    } finally {
      abort.abort();
    }
  }

  /** Loads what is missing, the newest first. One damaged copy does not hold back the others. `lacks`: one is missing. */
  async function look(): Promise<{ readonly report: CopiesReport; readonly lacks: boolean }> {
    const answer = await get(COPIES_PATH, AbortSignal.timeout(CONTROL_TIMEOUT_MS));
    const { installation, copies } = decodeOffer(await answer.json());
    const folder = await copyFolder(root, installation, options.protect);
    const missing = await missingCopies(folder, copies);
    const lacks = new Set(missing.map(({ name }) => name));
    const failed = new Map<string, ReturnType<typeof problemOf>>();
    for (const copy of missing) {
      try {
        await load(folder, copy);
        lacks.delete(copy.name);
      } catch (error) {
        if (error instanceof NotChosen) throw error;
        const problem = problemOf(error);
        failed.set(copy.name, problem);
        log(`the copy ${copy.name} of kitshn is not here: ${errorText(error)}`);
        // The older ones find no space and no folder either.
        if (problem !== "download") break;
      }
    }
    const newest = copies.map(({ name }) => name).reduce((a, b) => (a > b ? a : b), "");
    const shown = folder.startsWith(homedir() + sep) ? `~${folder.slice(homedir().length)}` : folder;
    const report: CopiesReport = {
      // A damaged file that did not come again is no copy.
      newest: (await copiesIn(folder)).find(({ name }) => !lacks.has(name))?.name ?? null,
      ...(shown.length > MAX_COPIES_FOLDER ? {} : { folder: shown }),
      problem: failed.get(newest) ?? null,
    };
    return { report, lacks: lacks.size > 0 };
  }

  let running: Promise<void> | null = null;
  let again = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  async function run(): Promise<void> {
    do {
      again = false;
      clearTimeout(retry);
      report = undefined;
      let lacks = false;
      try {
        ({ report, lacks } = await look());
      } catch (error) {
        if (error instanceof NotChosen) log(error.message);
        else {
          log(`could not look for copies of kitshn: ${errorText(error)}`);
          report = { problem: problemOf(error) };
          lacks = true;
        }
      }
      if (lacks) {
        retry = setTimeout(ready, options.retryMs ?? RETRY_MS);
        retry.unref?.();
      }
      // Checked and cleared with no await in between, so a wakeup during the look is never lost.
    } while (again);
    running = null;
    if (report !== undefined) options.onReport();
  }
  function ready() {
    if (running !== null) again = true;
    else running = run();
  }
  return { ready, idle: () => running ?? Promise.resolve(), report: () => report };
}
