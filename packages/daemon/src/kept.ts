// An update keeps the listening sockets of the daemon open (K-601). The old version stops taking connections, lets the
// running requests end, and starts the new one in the same process (`replace`). The sockets go along, so a new caller
// waits in the queue of the system until the new version listens on the same socket (`listen`). A connection that rests
// between two requests goes along too. Without `bun:ffi`, all of them close and the new version opens them again.
import { dlopen, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import type { Server as HttpServer, ServerResponse } from "node:http";
import { type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { OPENING_MS } from "./v3/opening.ts";

export type Place = { readonly path: string } | { readonly port: number; readonly host: string };
const keyOf = (place: Place) => ("path" in place ? `unix:${place.path}` : `tcp:${place.host}:${place.port}`);

/**
 * What the old version leaves for the new one. The numbers are open files of this process. Either version can be the
 * younger one, so a new kind of file gets a field of its own, and `files` names it for a version that does not know it.
 */
interface Parcel {
  /** Every open file of the parcel. */
  readonly files: readonly number[];
  readonly listeners: ReadonlyArray<readonly [key: string, fd: number]>;
  /** A resting connection, and what its caller sent after the old version stopped reading (base64). */
  readonly resting: ReadonlyArray<readonly [key: string, fd: number, sent: string]>;
  /** Children of the old version. Nobody else would take their end, and each would stay in the process table. */
  readonly children: readonly number[];
}
/** Names the open file with the parcel. The parcel itself can hold the login of a caller, so no variable has it. */
const VARIABLE = "KITSHN_KEPT";
/** A version from before this module would keep the open sockets without serving them, so it gets none. */
const understands = (file: string) => {
  try {
    return readFileSync(file).includes(VARIABLE);
  } catch {
    return false;
  }
};
/** The running requests get this long to end once the daemon takes no new ones. */
const LAST_REQUESTS_MS = 2000;
/** A request that ran this long already may not end in that time, such as an answer of a language model. */
const LONG_MS = 1000;
const REAP_MS = 30_000;

const symbols = {
  dup: { args: ["i32"], returns: "i32" },
  execve: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  ioctl: { args: ["i32", "u64"], returns: "i32" },
  waitpid: { args: ["i32", "ptr", "i32"], returns: "i32" },
} as const;
const mac = process.platform === "darwin";
let loaded: ReturnType<typeof open> | null | undefined;
const open = () => dlopen(mac ? "libSystem.dylib" : "libc.so.6", symbols).symbols;
function libc() {
  if (loaded === undefined)
    try {
      loaded = process.platform === "win32" ? null : open();
    } catch {
      loaded = null;
    }
  return loaded;
}
/** A copy of the file that survives `execve`: only a copy has no close-on-exec. */
const copyOf = (socket: Server | Socket): number | null => {
  const fd = fdOf(socket);
  const copy = fd === undefined ? -1 : (libc()?.dup(fd) ?? -1);
  return copy < 0 ? null : copy;
};
const fdOf = (socket: Server | Socket): number | undefined => {
  const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
  return typeof fd === "number" && fd >= 0 ? fd : undefined;
};
/** Closes the file in every child, and in another `execve` (FIOCLEX). */
const keepPrivate = (fd: number) => void libc()?.ioctl(fd, mac ? 0x20006601 : 0x5451);

/** A file that is closed already must not end the daemon. */
const drop = (fd: number) => {
  try {
    closeSync(fd);
  } catch {
    // Nothing is left to do.
  }
};

/** What came from the old version and nobody took yet. `unused` also has what this version does not know. */
const unused = new Set<number>();
const listeners = new Map<string, number>();
const resting = new Map<string, Array<{ readonly fd: number; readonly sent: Buffer }>>();

interface Door {
  readonly key: string;
  readonly requests: Requests | undefined;
}
const doors = new Map<Server, Door>();
/** The connections that go along. Their owners must not close them. */
const going = new Map<Socket, string>();
/** The servers that take no new connection, while their last requests run. */
let closing: readonly Door[] = [];
let leaving: Array<readonly [string, number]> | null = null;

/** Takes what the old version left. The first step of a start, before anything can start a child. */
export function adopt(env: NodeJS.ProcessEnv = process.env): void {
  const file = Number(env[VARIABLE] ?? Number.NaN);
  delete env[VARIABLE];
  if (!Number.isInteger(file) || libc() === null) return;
  let parcel: Parcel;
  try {
    const bytes = Buffer.alloc(fstatSync(file).size);
    readSync(file, bytes, 0, bytes.length, 0);
    closeSync(file);
    parcel = JSON.parse(bytes.toString()) as Parcel;
  } catch {
    return;
  }
  for (const fd of parcel.files) {
    keepPrivate(fd);
    unused.add(fd);
  }
  for (const [key, fd] of parcel.listeners) listeners.set(key, fd);
  for (const [key, fd, sent] of parcel.resting)
    resting.set(key, [...(resting.get(key) ?? []), { fd, sent: Buffer.from(sent, "base64") }]);
  reap(new Set(parcel.children));
  // A caller must not wait at a door that this version does not have, or that its policy does not open.
  setTimeout(() => {
    for (const fd of unused) drop(fd);
    unused.clear();
    listeners.clear();
    resting.clear();
  }, OPENING_MS).unref();
}

function reap(children: Set<number>) {
  const look = () => {
    for (const pid of children) if (libc()!.waitpid(pid, new Int32Array(1), 1) !== 0) children.delete(pid);
    if (children.size === 0) clearInterval(timer);
  };
  const timer = setInterval(look, REAP_MS);
  timer.unref();
  look();
}

/** Whether the old version left this place open. */
export const holds = (place: Place) => listeners.has(keyOf(place));

interface RequestState {
  /** The requests without a whole answer. */
  open: number;
  /** Bytes came of a request that the server does not know yet. */
  started: boolean;
  /** When the last one began. */
  since: number;
  answer?: ServerResponse;
}

/** Follows the requests of an HTTP server, to tell a connection that rests from one that works. */
export class Requests {
  readonly #sockets = new Map<Socket, RequestState>();

  constructor(server: HttpServer) {
    server.on("connection", (socket: Socket) => {
      const state: RequestState = {
        open: 0,
        started: false,
        since: 0,
      };
      this.#sockets.set(socket, state);
      // Before the server reads them. They belong to the next request once the last answer is written, and that can be
      // before it counts as closed.
      socket.prependListener("data", () => {
        if (state.started || (state.open > 0 && state.answer?.writableEnded !== true)) return;
        state.started = true;
        state.since = performance.now();
      });
      socket.once("close", () => this.#sockets.delete(socket));
    });
    server.on("request", (request, response) => {
      const state = this.#sockets.get(request.socket);
      if (state === undefined) return;
      state.started = false;
      state.since = performance.now();
      state.answer = response;
      state.open += 1;
      response.once("close", () => {
        state.open -= 1;
        // At once: the next request on this connection is for the next version.
        takeResting(closing);
      });
    });
    server.on("upgrade", ({ socket }) => this.#sockets.delete(socket));
  }

  /** How many requests run now, of those that ran for `ms` already. */
  working(ms = 0) {
    const before = performance.now() - ms;
    return [...this.#sockets.values()].filter(
      ({ open: count, started, since }) => (count > 0 || started) && since <= before,
    ).length;
  }

  /** Stops reading from each connection that rests, and gives it away. */
  take(): Socket[] {
    const taken = [...this.#sockets]
      .filter(([socket, state]) => state.open === 0 && !state.started && !socket.destroyed)
      .map(([socket]) => socket);
    for (const socket of taken) {
      socket.pause();
      this.#sockets.delete(socket);
    }
    return taken;
  }
}

/** Whether this connection goes along to the next version, so its owner leaves it alone. */
export const goes = (socket: Socket) => going.has(socket);
export const isLeaving = () => leaving !== null;

/**
 * Listens at `place`: on the socket that the old version left, or on a new one. The file of a Unix socket goes when the
 * server closes, except when the next version takes it.
 */
export async function listen(server: Server, place: Place, requests?: Requests): Promise<void> {
  // One caller that it cannot take, such as with too many open files, ends no server.
  server.on("error", () => {});
  const path = "path" in place ? place.path : null;
  const mask = process.umask();
  const kept = inherit(server, place);
  // No `await` without one: the caller sets its umask only for this call.
  if (kept === false || !(await kept)) {
    if (path === null || process.platform === "win32") await bind(server, place, mask);
    else {
      // Another name first, because the runtime deletes the name that it knows when it closes. The same socket always
      // gets the same one, so a start clears what a crash left. It is short, because a path has little room (K-607).
      const id = createHash("sha256").update(basename(path)).digest("hex").slice(0, 4);
      const first = join(dirname(path), `.k${id}`);
      rmSync(first, { force: true });
      await bind(server, { path: first }, mask);
      try {
        renameSync(first, path);
      } catch (error) {
        await new Promise((done) => server.close(done));
        rmSync(first, { force: true });
        throw error;
      }
    }
  }
  const address = server.address();
  const key =
    "host" in place && typeof address === "object" && address !== null
      ? keyOf({ host: place.host, port: address.port })
      : keyOf(place);
  doors.set(server, { key, requests });
  const close = server.close.bind(server);
  server.close = (done) => {
    doors.delete(server);
    if (path !== null && process.platform !== "win32" && leaving === null) rmSync(path, { force: true });
    return close(done);
  };
  for (const { fd, sent } of resting.get(key) ?? []) {
    unused.delete(fd);
    let socket: Socket | undefined;
    try {
      socket = new Socket({ fd, readable: true, writable: true });
      if (sent.length > 0) socket.unshift(sent);
      server.emit("connection", socket);
    } catch {
      // It costs this caller its connection, and nobody else theirs.
      if (socket === undefined) drop(fd);
      else socket.destroy();
    }
  }
  resting.delete(key);
}

/** Listens in this call, so the umask of the caller counts. Later, when `inherit` failed, it is `mask`. */
function bind(server: Server, at: Place | { readonly fd: number }, mask: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const now = process.umask(mask);
    try {
      server.listen(at, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(now);
    }
  });
}

/** Goes on with the socket of the old version. False: there is none that works, so the caller opens a new one. */
function inherit(server: Server, place: Place): Promise<boolean> | false {
  const fd = listeners.get(keyOf(place));
  if (fd === undefined) return false;
  listeners.delete(keyOf(place));
  unused.delete(fd);
  // Nobody finds a Unix socket without its file.
  if ("path" in place && !existsSync(place.path)) {
    drop(fd);
    return false;
  }
  return bind(server, { fd }, process.umask()).then(
    () => true,
    () => {
      drop(fd);
      return false;
    },
  );
}

/**
 * Waits for a moment without a long request, at most `ms`. A busy machine always has a short one, and those end while
 * the daemon takes no new ones (`leave`). A stream of another protocol does not count.
 */
export async function rest(ms: number): Promise<void> {
  const end = performance.now() + ms;
  while (work(doors.values(), LONG_MS) && performance.now() < end) await Bun.sleep(20);
}

function takeListeners() {
  leaving ??= [];
  // What the version before left and nobody took yet goes on.
  leaving.push(...listeners);
  for (const fd of listeners.values()) unused.delete(fd);
  listeners.clear();
  for (const [server, { key }] of doors) {
    const fd = copyOf(server);
    if (fd === null) continue;
    // The daemon can still start children until `replace`.
    keepPrivate(fd);
    leaving.push([key, fd]);
  }
}
const takeResting = (all: Iterable<Door>) => {
  for (const { key, requests } of all) for (const socket of requests?.take() ?? []) going.set(socket, key);
};
const work = (all: Iterable<Door>, ms = 0) =>
  [...all].some(({ requests }) => (requests?.working(ms) ?? 0) > 0);

/** Takes no new connection and lets the running requests end. After this only `replace` may follow. */
export async function leave(): Promise<void> {
  if (leaving !== null || libc() === null || !understands(process.execPath)) return;
  takeListeners();
  closing = [...doors.values()];
  for (const server of Array.from(doors.keys())) server.close();
  takeResting(closing);
  const end = performance.now() + LAST_REQUESTS_MS;
  while (work(closing) && performance.now() < end) await Bun.sleep(5);
}

/** Runs `file` in this process, with the sockets. Returns only when it cannot run. */
export function replace(file: string, args: readonly string[]): void {
  const c = libc();
  if (c === null || (leaving === null && !understands(file))) {
    process.execve?.(file, [file, ...args], process.env);
    return;
  }
  if (leaving === null) {
    takeListeners();
    takeResting(doors.values());
  }
  const children = childrenOf(process.pid);
  const files: number[] = [];
  /** Only a copy survives (`copyOf`). */
  const give = (fd: number) => {
    const copy = c.dup(fd);
    files.push(copy);
    return copy;
  };
  const parcel: Parcel = {
    files,
    listeners: leaving!.map(([key, fd]) => [key, give(fd)] as const),
    resting: [
      ...[...resting].flatMap(([key, all]) =>
        all.map(({ fd, sent }) => [key, give(fd), sent.toString("base64")] as const),
      ),
      ...[...going].flatMap(([socket, key]) => {
        const sent = readAll(socket);
        const fd = socket.destroyed ? undefined : fdOf(socket);
        return fd === undefined ? [] : [[key, give(fd), sent.toString("base64")] as const];
      }),
    ],
    children,
  };
  const folder = mkdtempSync(join(tmpdir(), "k3-"));
  const written = openSync(join(folder, "kept"), "w+", 0o600);
  rmSync(folder, { recursive: true });
  writeSync(written, JSON.stringify(parcel));
  const env = { ...process.env, [VARIABLE]: String(c.dup(written)) };
  const texts = (all: readonly string[]) => {
    const held = all.map((text) => Buffer.from(`${text}\0`));
    return { held, list: BigUint64Array.from([...held.map((text) => BigInt(ptr(text))), 0n]) };
  };
  const program = Buffer.from(`${file}\0`);
  const argv = texts([file, ...args]);
  const variables = texts(Object.entries(env).map(([name, value]) => `${name}=${value}`));
  c.execve(program, argv.list, variables.list);
  throw new Error(`${file} cannot run (${argv.held.length + variables.held.length} texts)`);
}

/** What came from a connection since nobody reads it. One `read` gives only one piece of it. */
function readAll(socket: Socket): Buffer {
  const pieces: Buffer[] = [];
  for (let piece; (piece = socket.read() as Buffer | null) !== null;) pieces.push(piece);
  return Buffer.concat(pieces);
}

function childrenOf(pid: number): number[] {
  const { stdout } = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 2000 });
  return (stdout ?? "").split("\n").flatMap((line) => {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    return parent === pid && child !== undefined ? [child] : [];
  });
}
