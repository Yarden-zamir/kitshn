// The PATH of a command on this machine (`machines/command-path`). A daemon that the system starts knows only the folders
// of the system, so a command would not find what the person installed. This asks their login shell for its PATH in the
// background and puts the folders that the daemon does not have at the end, so what a command finds today stays the same.
// No command waits for it. The first folder holds only a link to the program of this daemon, so `kitshn` is always that one.
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { daemonEnv } from "./event-command.ts";
import { writeJsonFile } from "./job-shim.ts";
import { errorText } from "./run.ts";

/** A shell file that needs longer is broken, or waits for a person. */
const LOOKUP_MS = 10_000;
/**
 * A command asks the shell again when its last answer is older than this. Not more often: a start file can leave a service
 * behind, such as `ssh-agent`, and each question leaves one more.
 */
const LOOKUP_AGE_MS = 24 * 3600_000;
/** More folders than this come from a loop in a shell file. */
const MAX_FOLDERS = 100;
/** The PATH stands behind this mark, whatever else a shell file prints. */
const MARK = "@kitshn-path:";
/**
 * Every shell reads this line in the same way, also fish. The `sleep` keeps the shell until `shellPath` ends it, so that
 * what a start file left behind is still below it.
 */
const SAYS_PATH = `sh -c 'printf "\\n${MARK}%s\\n" "$PATH"; exec sleep 20'`;
/** A shell file that prints more than this never comes to an end. */
const OUTPUT_MAX = 1024 * 1024;

/**
 * Whether only this user or root decides what is in the folder `path`. It walks as the system does: each folder and each
 * link on the way counts, also a link that only another link names. It throws when something on the way is not there.
 */
function isOurs(path: string, uid: number, adminGroups: ReadonlySet<number>): boolean {
  const todo = path.split("/");
  let at = "/";
  for (let links = 0; ;) {
    const { uid: owner, gid, mode, ...stat } = lstatOf(at);
    if (owner !== uid && owner !== 0) return false;
    if (stat.link !== null) {
      if (++links > 40) return false;
      todo.unshift(...stat.link.split("/"));
      at = isAbsolute(stat.link) ? "/" : dirname(at);
      continue;
    }
    let next = todo.shift();
    while (next === "" || next === ".") next = todo.shift();
    // In a sticky folder such as /tmp, nobody replaces what is not theirs. The folder of the programs itself is no such.
    if (next === undefined || (mode & 0o1000) === 0)
      if ((mode & 0o002) !== 0 || ((mode & 0o020) !== 0 && !adminGroups.has(gid))) return false;
    if (next === undefined) return stat.folder;
    at = next === ".." ? dirname(at) : join(at, next);
  }
}
function lstatOf(path: string) {
  const stat = lstatSync(path);
  return {
    uid: stat.uid,
    gid: stat.gid,
    mode: stat.mode,
    folder: stat.isDirectory(),
    link: stat.isSymbolicLink() ? readlinkSync(path) : null,
  };
}

/** The groups whose members can become root or this user anyway. A user of Linux often has a group of their own. */
function trustedGroups(uid: number): ReadonlySet<number> {
  const gid = process.getgid?.() ?? -1;
  return new Set([0, ...(process.platform === "darwin" ? [80] : []), ...(gid === uid ? [gid] : [])]);
}

/** The folders of a PATH that a command may use: absolute, there, once each, and nobody else can put a program there. */
export function safeFolders(path: string, uid = process.getuid?.() ?? -1): readonly string[] {
  const groups = trustedGroups(uid);
  const found = new Set<string>();
  for (const entry of new Set(path.split(delimiter))) {
    if (found.size >= MAX_FOLDERS) break;
    if (!isAbsolute(entry)) continue;
    const folder = entry.replace(/(?<=.)\/+$/, "");
    try {
      if (isOurs(folder, uid, groups)) found.add(folder);
    } catch {
      // It is not there.
    }
  }
  return [...found];
}

/** The first `kitshn` of a PATH, or null. */
function kitshnIn(path: string): string | null {
  for (const folder of path.split(delimiter).filter((each) => isAbsolute(each))) {
    const program = join(folder, "kitshn");
    try {
      accessSync(program, constants.X_OK);
      if (statSync(program).isFile()) return program;
    } catch {
      // Not in this one.
    }
  }
  return null;
}

/** The processes below `pid`. A shell with job control gives each of its programs a process group of its own. */
async function below(pid: number): Promise<readonly number[]> {
  try {
    const ps = Bun.spawn(["ps", "-Ao", "pid=,ppid="], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const rows = (await new Response(ps.stdout).text())
      .split("\n")
      .map((row) => row.trim().split(/\s+/).map(Number));
    const found = new Set([pid]);
    for (let size = 0; size !== found.size;) {
      size = found.size;
      for (const [each = 0, parent = 0] of rows) if (found.has(parent)) found.add(each);
    }
    return [...found].slice(1);
  } catch {
    return [];
  }
}

/**
 * The PATH of a login shell with its interactive files, where many installers write. It gets no input, no terminal and a
 * process group of its own, which ends with the answer or after `timeoutMs`. null: no answer. Nothing else is kept.
 */
export async function shellPath(
  shell: string,
  env: Readonly<Record<string, string>>,
  cwd: string,
  timeoutMs = LOOKUP_MS,
): Promise<string | null> {
  const child = Bun.spawn([shell, "-lic", SAYS_PATH], {
    cwd,
    env: { ...env, KITSHN_READS_PATH: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    // A session of its own (setsid), so it has no terminal to take over.
    detached: true,
  });
  const reader = child.stdout.getReader();
  const end = async () => {
    for (const pid of [...(await below(child.pid)), -child.pid])
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It is gone.
      }
  };
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), timeoutMs);
  // What a shell file left in the background can hold the pipe open.
  void child.exited.then(() => setTimeout(() => void reader.cancel().catch(() => {}), 200));
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || (size += value.byteLength) > OUTPUT_MAX) return null;
      text += decoder.decode(value, { stream: true });
      const path = new RegExp(`^${MARK}(.*)\n`, "m").exec(text)?.[1];
      if (path !== undefined) return path;
      // Only a line that is not whole yet can still become the answer.
      text = text.slice(text.lastIndexOf("\n") + 1);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    await end();
    void reader.cancel().catch(() => {});
  }
}

/** What the last lookup found, as `command-path.json` keeps it for the next start of the daemon. */
interface Found {
  readonly path: string;
}

export interface CommandPathOptions {
  /** The private folder of the daemon. */
  readonly data: string;
  readonly home: string;
  readonly log: (text: string) => void;
  /** The program of this daemon. Missing: it runs from source, and then `kitshn` stays the one of the PATH. */
  readonly program?: string;
  readonly env?: () => Record<string, string>;
  readonly shell?: () => string;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export class CommandPath {
  readonly #file: string;
  readonly #own: string | null;
  #path = "";
  #askedAt = Number.NEGATIVE_INFINITY;
  #running: Promise<void> | null = null;
  /** What stands in the log already, so a broken shell file fills it with one line. */
  #problem = "";

  constructor(private readonly options: CommandPathOptions) {
    this.#file = join(options.data, "command-path.json");
    this.#own = this.#link();
    if (process.platform === "win32") return;
    try {
      this.#path = String((JSON.parse(readFileSync(this.#file, "utf8")) as Found).path ?? "");
    } catch {
      // The first start.
    }
    this.look();
  }

  /** A folder with only the link `kitshn`, or null. Known limit: Windows lets only an administrator make a link. */
  #link(): string | null {
    const { program, data, log } = this.options;
    if (program === undefined || process.platform === "win32") return null;
    const folder = join(data, "bin");
    const link = join(folder, "kitshn");
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const target = realpathSync(program);
      try {
        if (readlinkSync(link) === target) return folder;
      } catch {
        // There is none yet.
      }
      rmSync(`${link}.new`, { force: true });
      symlinkSync(target, `${link}.new`);
      renameSync(`${link}.new`, link);
      return folder;
    } catch (error) {
      log(`commands find the kitshn of the PATH, because its link could not be made: ${errorText(error)}`);
      return null;
    }
  }

  /**
   * The environment of a command: that of the daemon, with the folders of the person at the end of its PATH. It looks at
   * the folders each time, because somebody can open one to others. Known limit: a network folder in the PATH that gives no
   * answer holds up the daemon here. Revisit with a check outside of the daemon if a machine has one.
   */
  env(): Record<string, string> {
    this.look();
    const env = (this.options.env ?? daemonEnv)();
    if (process.platform === "win32") return env;
    // As the daemon has it, also with an empty entry.
    const own = env["PATH"] ?? "";
    const more = safeFolders(this.#path).filter((folder) => !own.split(delimiter).includes(folder));
    const path = [this.#own ?? "", own, ...more].filter((part) => part !== "").join(delimiter);
    return path === "" ? env : { ...env, PATH: path };
  }

  /** Another `kitshn` that a terminal of this person starts, for `kitshn status`. null: none, or it is this one. */
  other(): string | null {
    const { program } = this.options;
    const first = program === undefined ? null : kitshnIn(this.#path);
    try {
      return first === null || realpathSync(first) === realpathSync(program!) ? null : first;
    } catch {
      return null;
    }
  }

  /** Asks the shell in the background, unless its last answer is new enough. A failure counts as one too. */
  look(): void {
    const now = (this.options.now ?? Date.now)();
    if (
      process.platform === "win32" ||
      this.#running !== null ||
      Math.abs(now - this.#askedAt) < LOOKUP_AGE_MS
    )
      return;
    this.#askedAt = now;
    this.#running = this.#ask().finally(() => (this.#running = null));
  }

  /** The end of the lookup that runs now. */
  settled = (): Promise<void> => this.#running ?? Promise.resolve();

  async #ask(): Promise<void> {
    const { home, timeoutMs } = this.options;
    const log = (problem: string) => {
      if (problem !== this.#problem) this.options.log(problem);
      this.#problem = problem;
    };
    try {
      const shell = (this.options.shell ?? loginShell)();
      const path = await shellPath(shell, (this.options.env ?? daemonEnv)(), home, timeoutMs);
      if (path === null)
        return log("the login shell did not say its PATH, so commands keep the folders that they have");
      this.#path = path;
      this.#problem = "";
      writeJsonFile(this.#file, { path } satisfies Found);
    } catch (error) {
      log(`the login shell could not say its PATH: ${errorText(error)}`);
    }
  }
}

const loginShell = () => userInfo().shell || "/bin/sh";
