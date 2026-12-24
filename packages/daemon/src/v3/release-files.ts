// The files of a passed run go into the GitHub release of its tag (docs/internals/events.md `events/release-files`).
// The machine sends them straight to GitHub, from the disk, with a token that it gets only now and keeps in memory. An
// update feed names the files before it, so they go one after the other, in the order of the list.
import { MAX_RELEASE_FILES, type Release, isRecord } from "@kitshn/core";
import { realpathSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import type { Credentials } from "./deliveries.ts";
import { isTransient } from "./machine-ops.ts";
import { errorText } from "./run.ts";

export interface ReleaseJob {
  /** The checkout, and the patterns in it (`files` of the subscription). */
  readonly folder: string;
  readonly files: readonly string[];
  readonly tag: string;
  /** What the tag named when the run started: a commit, or the object of an annotated tag. */
  readonly sha: string;
  /** A short-lived token that may write the contents of this one repo. */
  readonly token: () => Promise<NonNullable<Credentials["repo"]>>;
  /** Whether this machine still holds the run. Throws when kitshn cannot be reached. */
  readonly holds: () => Promise<boolean>;
  readonly signal: AbortSignal;
}

/** Answers what the release got, or why it did not get all of it. Throws only when the run stopped. */
export type Publish = (job: ReleaseJob) => Promise<Release | { readonly problem: string }>;

export interface PublishOptions {
  readonly api?: string;
  readonly fetch?: typeof fetch;
  /** The waits between the tries of one step that GitHub did not answer well. */
  readonly retryMs?: readonly number[];
  /** An upload that does not move for this long is broken. */
  readonly idleMs?: number;
}

const RETRY_MS = [2000, 10_000, 30_000] as const;
const IDLE_MS = 2 * 60_000;
const CALL_MS = 30_000;
/** GitHub takes an upload that started in time, so each file starts with a token that lives a while. */
const TOKEN_LEFT_MS = 10 * 60_000;
const PER_PAGE = 100;
/**
 * Each file goes up under this name first. So a broken upload never holds the real name, and a file that it replaces is
 * gone only for the time of two calls.
 */
const UPLOAD_PREFIX = "kitshn-upload-";

/** A sentence for a person. */
class Problem extends Error {}
/** This machine no longer holds the run. */
class Lost extends Error {}
const textOf = (error: unknown) => errorText(error).replace(/\.$/, "");
class GitHubFault extends Error {
  constructor(
    message: string,
    /** null: no answer. */
    readonly status: number | null,
    readonly transient: boolean,
  ) {
    super(message);
  }
}

interface Found {
  readonly name: string;
  readonly path: string;
  readonly size: number;
}

/** Where a file really is, inside the checkout. A link that leaves it, or goes nowhere, is refused. */
function realFile(root: string, match: string): string {
  let path: string | null = null;
  try {
    path = realpathSync(join(root, match));
  } catch {
    // It goes nowhere.
  }
  if (path !== null && path.startsWith(root + sep)) return path;
  throw new Problem(`The build passed, but ${match} is a link that leaves the checkout.`);
}

/** The files of the patterns in their order, those of one pattern by name. */
function find(folder: string, patterns: readonly string[]): Found[] {
  const root = realpathSync(folder);
  const found = new Map<string, Found>();
  const paths = new Set<string>();
  for (const pattern of patterns) {
    const matches = [...new Bun.Glob(pattern).scanSync({ cwd: root, dot: true, onlyFiles: false })]
      .map((match) => ({ match, path: realFile(root, match) }))
      .filter(({ path }) => !statSync(path).isDirectory())
      .toSorted((a, b) => (a.match < b.match ? -1 : 1));
    if (matches.length === 0) throw new Problem(`The build passed, but ${pattern} found no file.`);
    for (const { match, path } of matches) {
      // Two patterns may find the same file: it goes where the first one says.
      if (paths.has(match)) continue;
      paths.add(match);
      const name = basename(match);
      if (found.has(name))
        throw new Problem(
          `The build passed, but two files are called ${name}, and a release has no folders.`,
        );
      found.set(name, { name, path, size: statSync(path).size });
      if (found.size > MAX_RELEASE_FILES)
        throw new Problem(`The build passed, but files finds more than ${MAX_RELEASE_FILES} files.`);
    }
  }
  return [...found.values()];
}

/** The body of an upload, which reads the disk only as fast as GitHub takes it, and says when it moved. */
const moving = (path: string, moved: () => void) =>
  Bun.file(path)
    .stream()
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          moved();
          controller.enqueue(chunk);
        },
      }),
    );

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

interface Asset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
}
const assetOf = (value: unknown): Asset => {
  if (
    !isRecord(value) ||
    typeof value["id"] !== "number" ||
    typeof value["name"] !== "string" ||
    typeof value["size"] !== "number"
  )
    throw new GitHubFault("GitHub sent a file without a name", null, true);
  return { id: value["id"], name: value["name"], size: value["size"] };
};

export function releasePublisher({
  api = "https://api.github.com",
  fetch: fetcher = fetch,
  retryMs = RETRY_MS,
  idleMs = IDLE_MS,
}: PublishOptions = {}): Publish {
  return async ({ folder, files, tag, sha, token, holds, signal }) => {
    /** One step, with a few more tries while the fault may pass. */
    const tries = async <T>(step: () => Promise<T>): Promise<T> => {
      for (let tried = 0; ; tried++) {
        signal.throwIfAborted();
        try {
          return await step();
        } catch (error) {
          signal.throwIfAborted();
          const wait = retryMs[tried];
          const passes = error instanceof GitHubFault ? error.transient : isTransient(error);
          if (error instanceof Problem || wait === undefined || !passes) throw error;
          await pause(wait, signal);
        }
      }
    };

    let access: NonNullable<Credentials["repo"]> | null = null;
    const repo = async () => {
      if (access === null || Date.parse(access.expiresAt) - Date.now() < TOKEN_LEFT_MS)
        try {
          access = await tries(token);
        } catch (error) {
          signal.throwIfAborted();
          throw new Problem(`The build passed, but kitshn got no token for its release: ${textOf(error)}.`);
        }
      return access;
    };
    const call = async (
      method: string,
      path: string,
      body?: object | { readonly file: Found },
    ): Promise<unknown> => {
      const { fullName, token: secret } = await repo();
      const file = body !== undefined && "file" in body ? (body as { readonly file: Found }).file : null;
      const abort = new AbortController();
      const limit = file === null ? CALL_MS : idleMs;
      let timer = setTimeout(() => abort.abort(), limit);
      const moved = () => {
        clearTimeout(timer);
        timer = setTimeout(() => abort.abort(), limit);
      };
      const type = file === null ? "application/json" : "application/octet-stream";
      let response: Response;
      let text: string;
      try {
        response = await fetcher(path.startsWith("http") ? path : `${api}/repos/${fullName}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${secret}`,
            accept: "application/vnd.github+json",
            "user-agent": "kitshn",
            ...(body === undefined ? {} : { "content-type": type }),
            ...(file === null ? {} : { "content-length": String(file.size) }),
          },
          // Never `Bun.file` itself: over TLS, Bun reads the whole file into memory first.
          ...(body === undefined
            ? {}
            : { body: file === null ? JSON.stringify(body) : moving(file.path, moved) }),
          redirect: "manual",
          signal: AbortSignal.any([signal, abort.signal]),
          // The timer above decides. Bun ends a request after five minutes.
          timeout: false,
        } as RequestInit);
        text = await response.text();
      } catch (error) {
        throw new GitHubFault(
          abort.signal.aborted ? `nothing moved for ${limit / 1000} s` : errorText(error),
          null,
          true,
        );
      } finally {
        clearTimeout(timer);
      }
      let answer: unknown = null;
      try {
        answer = text === "" ? null : JSON.parse(text);
      } catch {
        // A proxy answered.
      }
      if (response.ok) return answer;
      const { status, headers } = response;
      const errors = isRecord(answer) && Array.isArray(answer["errors"]) ? answer["errors"] : [];
      const said = [
        isRecord(answer) ? answer["message"] : null,
        ...errors.map((each) => (isRecord(each) ? (each["message"] ?? each["code"]) : each)),
      ]
        .filter((part) => typeof part === "string")
        .join(", ");
      const limited =
        status === 429 ||
        (status === 403 && (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0"));
      throw new GitHubFault(
        `HTTP ${status}${said === "" ? "" : ` ${said}`}`,
        status,
        status >= 500 || limited,
      );
    };
    const missing = (error: unknown) => {
      if (error instanceof GitHubFault && error.status === 404) return null;
      throw error;
    };

    /** Only the machine that holds the run publishes. While nobody can say so it waits, until its lease is over. */
    const held = async () => {
      for (;;) {
        signal.throwIfAborted();
        const answer = await holds().catch((error: unknown) => {
          if (isTransient(error)) return null;
          throw new Lost(errorText(error));
        });
        if (answer === true) return;
        if (answer === false) throw new Lost("another machine has the run");
        await pause(retryMs[0] ?? 0, signal);
      }
    };

    /** The release of the tag. Without one, kitshn makes it, or takes the one that somebody made meanwhile. */
    const release = async () => {
      const path = tag.split("/").map(encodeURIComponent).join("/");
      const ref = await call("GET", `/git/ref/tags/${path}`).catch(missing);
      const now = isRecord(ref) && isRecord(ref["object"]) ? ref["object"]["sha"] : null;
      // GitHub would make a missing tag again, on the default branch.
      if (now !== sha)
        throw new Problem(
          `The build passed, but the tag ${tag} ${now === null ? "is gone" : "names another commit now"}, so nothing went into its release.`,
        );
      const read = () => call("GET", `/releases/tags/${encodeURIComponent(tag)}`).catch(missing);
      let found = await read();
      if (found === null)
        found = await call("POST", "/releases", {
          tag_name: tag,
          name: tag,
          prerelease: tag.includes("-"),
        }).catch(async (error: unknown) => {
          const other = error instanceof GitHubFault && error.status === 422 ? await read() : null;
          if (other === null) throw error;
          return other;
        });
      if (
        !isRecord(found) ||
        typeof found["id"] !== "number" ||
        typeof found["upload_url"] !== "string" ||
        typeof found["html_url"] !== "string"
      )
        throw new GitHubFault("GitHub sent a release without an address", null, true);
      const upload = found["upload_url"].replace(/\{.*$/, "");
      // The token goes with the upload.
      if (![new URL(api).host, "uploads.github.com"].includes(new URL(upload).host))
        throw new Problem("The build passed, but GitHub named another host for the upload.");
      return { id: found["id"], url: found["html_url"], upload };
    };

    const publish = async (into: Awaited<ReturnType<typeof release>>, file: Found) => {
      const assets = async () => {
        const all: Asset[] = [];
        for (let page = 1; ; page++) {
          const some = await call("GET", `/releases/${into.id}/assets?per_page=${PER_PAGE}&page=${page}`);
          if (!Array.isArray(some)) throw new GitHubFault("GitHub sent no list of files", null, true);
          all.push(...some.map(assetOf));
          if (some.length < PER_PAGE) return all;
        }
      };
      const remove = async (each: readonly Asset[]) => {
        for (const { id } of each) await call("DELETE", `/releases/assets/${id}`).catch(missing);
      };
      // GitHub writes some characters of a name in its own way.
      const plain = (name: string) => name.replaceAll(/[^A-Za-z0-9]+/g, ".");
      const upload = UPLOAD_PREFIX + file.name;
      const sent = await tries(async () => {
        await remove(
          (await assets()).filter(
            ({ name }) => name.startsWith(UPLOAD_PREFIX) && plain(name) === plain(upload),
          ),
        );
        const asset = assetOf(
          await call("POST", `${into.upload}?name=${encodeURIComponent(upload)}`, { file }),
        );
        if (asset.size !== file.size) throw new GitHubFault("only a part of it arrived", null, true);
        return asset;
      });
      // The upload can take long.
      await held();
      const name = sent.name.startsWith(UPLOAD_PREFIX) ? sent.name.slice(UPLOAD_PREFIX.length) : file.name;
      await tries(async () => {
        const all = await assets();
        await remove(all.filter((each) => each.name === name && each.id !== sent.id));
        await call("PATCH", `/releases/assets/${sent.id}`, { name });
      });
      return { name, size: file.size };
    };

    /** What GitHub did not take, for the sentence. */
    let what = "the release";
    try {
      const found = find(folder, files);
      await held();
      const into = await tries(release);
      const done: { name: string; size: number }[] = [];
      for (const file of found) {
        what = file.name;
        await held();
        done.push(await publish(into, file));
      }
      return { url: into.url, files: done };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Lost) throw error;
      if (error instanceof Problem) return { problem: error.message.slice(0, 1000) };
      return {
        problem: `The build passed, but GitHub did not take ${what}: ${textOf(error)}.`.slice(0, 1000),
      };
    }
  };
}
