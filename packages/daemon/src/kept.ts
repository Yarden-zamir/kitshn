// An update keeps the listening sockets of the daemon open (K-601). The old version stops taking connections, lets the
// running requests end, and starts the new one in the same process (`replace`). The sockets go along, so a new caller
// waits in the queue of the system until the new version listens on the same socket (`listen`). A connection that rests
// between two requests goes along too, and so do both ends of a stream (`stream`), such as a WebSocket. Without `bun:ffi`,
// all of them close and the new version opens the listening ones again.
import { dlopen, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import type { Server as HttpServer } from "node:http";
import { type Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { endTogether } from "./ends.ts";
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
  readonly streams?: readonly HeldStream[];
  readonly programs?: readonly Program[];
  /** The daemon's own connections to a program that stays (`carry`). */
  readonly own?: ReadonlyArray<readonly [name: string, info: unknown, fd: number]>;
  /** Children of the old version. Nobody else would take their end, and each would stay in the process table. */
  readonly children: readonly number[];
}
/** A stream: what its owner wants to know again, and each end with the bytes that came from it and went nowhere yet. */
interface HeldStream {
  readonly key: string;
  readonly info: unknown;
  readonly near: readonly [fd: number, sent: string];
  readonly far: readonly [fd: number, sent: string];
}
/** An app that goes on as a child of the next version, or waits there. `files`: its outputs, as the daemon reads them. */
export interface Program {
  readonly pid: number | null;
  readonly files: readonly number[];
  readonly info: unknown;
}
/**
 * Names two open files: the parcel, and a pipe with its key. The parcel can hold the login of a caller and the secrets
 * of an app, which never touch the disk. So its file is encrypted, and only the memory of the pipe has the key.
 */
const VARIABLE = "KITSHN_PARCEL";
/** One open file without a key, from a version before the apps. */
const PLAIN = "KITSHN_KEPT";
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
/** What a stream already read has to be on its way in this time. A stream never goes on with a gap, so it closes else. */
const QUIET_MS = 1000;
/** A request that ran this long already may not end in that time, such as an answer of a language model. */
const LONG_MS = 1000;
const REAP_MS = 30_000;

const symbols = {
  dup: { args: ["i32"], returns: "i32" },
  getpgid: { args: ["i32"], returns: "i32" },
  execve: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  pipe: { args: ["ptr"], returns: "i32" },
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
let held: HeldStream[] = [];
let own: NonNullable<Parcel["own"]> = [];
let programs: readonly Program[] = [];
let running: () => readonly Program[] = () => [];

/** What the owner of a server does for an update. */
export interface Lasting {
  readonly requests?: Work;
  /** Goes on with a stream of the old version (`stream`), once this version knows that it may. Else it closes both ends. */
  readonly resume?: (info: never, near: Socket, far: Socket) => void;
}
interface Door extends Lasting {
  readonly key: string;
}
const doors = new Map<Server, Door>();
interface Stream {
  readonly server: Server;
  readonly info: unknown;
  readonly far: Socket;
  /** Its bytes move: this version knows that it may go on. */
  readonly open: boolean;
}
/** The open streams by their near end. */
const streams = new Map<Socket, Stream>();
/** The connections of `carry`. */
const carrying = new Map<Socket, { readonly name: string; readonly info: unknown }>();
/** The connections that go along. Their owners must not close them. */
const going = new Set<Socket>();
/** Those of them that rest, with the key of their server, and the quiet streams. */
const rested = new Map<Socket, string>();
let streamsTaken = false;
const quiet = new Map<Socket, Stream & { readonly key: string }>();
/** The servers that take no new connection, while their last requests run. */
let closing: ReadonlyMap<Server, Door> = new Map();
/** Somebody stops the daemon (`stopForGood`). */
let ending = false;
let leaving: Array<readonly [string, number]> | null = null;

/** Takes what the old version left. The first step of a start, before anything can start a child. */
export function adopt(env: NodeJS.ProcessEnv = process.env): void {
  const [file = Number.NaN, key] = (env[VARIABLE] || env[PLAIN] || "x").split(":").map(Number);
  delete env[VARIABLE];
  delete env[PLAIN];
  if (!Number.isInteger(file) || libc() === null) return;
  let parcel: Parcel;
  try {
    const bytes = Buffer.alloc(fstatSync(file).size);
    readSync(file, bytes, 0, bytes.length, 0);
    closeSync(file);
    parcel = JSON.parse((key === undefined ? bytes : opensWith(key, bytes)).toString()) as Parcel;
  } catch {
    // Nobody knows what came along, so only a clean process can go on, and `exitLog` (boot.ts) does not keep this one
    // yet. The apps end first. A Job has its own group and stays. The error itself could show a part of the parcel.
    const c = libc()!;
    endNow(childrenOf(process.pid).filter((pid) => c.getpgid(pid) === c.getpgid(0)));
    console.error(
      "kitshn: this version cannot read what the version before it left, so it ends. The kitshn service starts again by itself. In a terminal, run: kitshn run",
    );
    process.exit(1);
  }
  for (const fd of parcel.files) {
    keepPrivate(fd);
    unused.add(fd);
  }
  for (const [key, fd] of parcel.listeners) listeners.set(key, fd);
  for (const [key, fd, sent] of parcel.resting)
    resting.set(key, [...(resting.get(key) ?? []), { fd, sent: Buffer.from(sent, "base64") }]);
  // A version from before the streams names none.
  held = [...(parcel.streams ?? [])];
  own = [...(parcel.own ?? [])];
  programs = parcel.programs ?? [];
  // Their owner comes later than the first callers, and an app without its pipe breaks.
  for (const fd of programs.flatMap(({ files }) => files)) unused.delete(fd);
  reap(new Set(parcel.children));
  // A caller must not wait at a door that this version does not have, or that its policy does not open.
  setTimeout(() => {
    for (const fd of unused) drop(fd);
    unused.clear();
    listeners.clear();
    resting.clear();
    held = [];
    own = [];
  }, OPENING_MS).unref();
}

function opensWith(pipe: number, sealed: Buffer): Buffer {
  const key = Buffer.alloc(32);
  readSync(pipe, key, 0, key.length, null);
  closeSync(pipe);
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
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

/** A pipe that no child gets by itself. Null where nothing can go along. */
export function openPipe() {
  const ends = new Int32Array(2);
  if (libc()?.pipe(ends) !== 0) return null;
  ends.forEach(keepPrivate);
  return { read: ends[0]!, write: ends[1]! };
}

/** The apps of the version before. `now` says at the last moment what goes along to the next one. */
export function takePrograms(now: () => readonly Program[]): readonly Program[] {
  const mine = programs;
  programs = [];
  running = now;
  return mine;
}

/**
 * A child that the version before started. The system keeps its number until somebody waits for it, and only this does.
 * So the number never means another process, and an app that ended during the switch still tells its exit code.
 */
export function childOf(pid: number, code?: number | null) {
  /** Its exit code, null after a signal. Undefined: it runs. An error says that it is no child any more. */
  const ended = (): number | null | undefined => {
    const status = new Int32Array(1);
    const got = code === undefined ? libc()!.waitpid(pid, status, 1) : 0;
    if (got !== 0) code = got === pid && (status[0]! & 0x7f) === 0 ? (status[0]! >> 8) & 0xff : null;
    return code;
  };
  const wait = async (): Promise<number | null> => {
    while (ended() === undefined) await Bun.sleep(100);
    return code!;
  };
  const kill = (signal: NodeJS.Signals): void => {
    if (ended() === undefined) process.kill(pid, signal);
  };
  return { pid, ended, exited: wait(), kill };
}
export type Child = ReturnType<typeof childOf>;

/** Whether the old version left this place open. */
export const holds = (place: Place) => listeners.has(keyOf(place));

interface RequestState {
  /** The requests without a whole answer. */
  open: number;
  /** When the last one began. */
  since: number;
  /** The bytes of a request that the server did not announce yet. The server read them, so it has to answer it. */
  next: Buffer | null;
  /** How much of a body is still to come. NaN: nobody can tell where it ends, so nobody can go on with the rest. */
  body: number;
}

/** What `leave` has to know of the work behind a server. */
export interface Work {
  /** How many requests run now, of those that ran for `ms` already. */
  working(ms?: number): number;
  /** Stops reading from each connection that rests, and gives it away. */
  take(): Socket[];
  /** From here on the connection is a stream, and no request that ends. */
  streams?(socket: Socket): void;
}

/**
 * Follows the requests of an HTTP server, to tell a connection that rests from one that works. A caller may send the
 * next request before it has the answer, so the end of an answer does not mean that the connection rests.
 */
export class Requests implements Work {
  readonly #sockets = new Map<Socket, RequestState>();

  constructor(server: HttpServer) {
    server.on("connection", (socket: Socket) => {
      const state: RequestState = { open: 0, since: 0, next: null, body: 0 };
      this.#sockets.set(socket, state);
      const read = (chunk: Buffer) => {
        if (this.#sockets.has(socket)) this.#read(state, chunk);
        // A stream now: it has no requests, and its bytes are not for here.
        else socket.off("data", read);
      };
      // Before the server reads them.
      socket.prependListener("data", read);
      socket.once("close", () => this.#sockets.delete(socket));
    });
    server.on("request", (request, response) => {
      const state = this.#sockets.get(request.socket);
      if (state === undefined) return;
      state.since = performance.now();
      state.open += 1;
      const bytes = state.next ?? Buffer.alloc(0);
      state.next = null;
      const end = bytes.indexOf("\r\n\r\n");
      // Without a length, only the server knows where the body ends.
      const known = end >= 0 && request.headers["transfer-encoding"] === undefined;
      state.body = known ? Number(request.headers["content-length"] ?? 0) : Number.NaN;
      if (known) this.#read(state, bytes.subarray(end + 4));
      response.once("close", () => {
        state.open -= 1;
        // At once: the next request on this connection is for the next version.
        takeResting(closing.values());
      });
    });
    // An upgrade that waits or connects works too, until it is a stream.
    server.on("upgrade", ({ socket }) => {
      const state = this.#sockets.get(socket);
      if (state !== undefined) state.open += 1;
    });
  }

  streams(socket: Socket) {
    this.#sockets.delete(socket);
  }

  #read(state: RequestState, bytes: Buffer) {
    if (Number.isNaN(state.body)) return;
    const next = bytes.subarray(state.body);
    state.body = Math.max(0, state.body - bytes.length);
    if (next.length === 0) return;
    if (state.next === null && state.open === 0) state.since = performance.now();
    state.next = state.next === null ? next : Buffer.concat([state.next, next]);
  }

  working(ms = 0) {
    const before = performance.now() - ms;
    return [...this.#sockets.values()].filter(
      ({ open, next, since }) => (open > 0 || next !== null) && since <= before,
    ).length;
  }

  take(): Socket[] {
    const taken: Socket[] = [];
    for (const [socket, { open, next, body }] of this.#sockets) {
      if (open > 0 || next !== null || socket.destroyed || socket.writableEnded) continue;
      this.#sockets.delete(socket);
      if (body !== 0) socket.end();
      else {
        socket.pause();
        taken.push(socket);
      }
    }
    return taken;
  }
}

/** Keeps a connection of the daemon itself open over updates, such as the one to its TLS helper. */
export function carry(name: string, info: unknown, socket: Socket): void {
  carrying.set(socket, { name, info });
  socket.once("close", () => carrying.delete(socket));
}

/** The connections that the old version kept under this name. */
export function carried(name: string): Array<{ readonly info: unknown; readonly socket: Socket }> {
  const mine = own.filter(([each]) => each === name);
  own = own.filter(([each]) => each !== name);
  return mine.flatMap(([, info, fd]) => {
    const socket = opened(fd, Buffer.alloc(0));
    return socket === null ? [] : [{ info, socket }];
  });
}

/** Whether this connection goes along to the next version, so its owner leaves it alone. */
export const goes = (socket: Socket) => going.has(socket);
export const isLeaving = () => leaving !== null;

/**
 * Listens at `place`: on the socket that the old version left, or on a new one. The file of a Unix socket goes when the
 * server closes, except when the next version takes it.
 */
export async function listen(server: Server, place: Place, lasting: Lasting = {}): Promise<void> {
  // One caller that it cannot take, such as with too many open files, ends no server.
  server.on("error", () => {});
  const path = "path" in place ? place.path : null;
  const mask = process.umask();
  const kept = inherit(server, place);
  // No `await` without one: the caller sets its umask only for this call.
  if (kept === false || !(await kept)) {
    if (path === null || process.platform === "win32") await bind(server, place, mask);
    else {
      // Another name first, because the runtime deletes the name that it knows when it closes. It is short, because a
      // path has little room (K-607). Known limit: a kill in this moment leaves a file that nobody uses.
      const first = join(dirname(path), `.k${randomBytes(3).toString("hex")}`);
      await bind(server, { path: first }, mask);
      try {
        renameSync(first, path);
      } catch (error) {
        await new Promise((done) => server.close(done));
        throw error;
      }
    }
  }
  const address = server.address();
  const key =
    "host" in place && typeof address === "object" && address !== null
      ? keyOf({ host: place.host, port: address.port })
      : keyOf(place);
  doors.set(server, { key, ...lasting });
  const close = server.close.bind(server);
  server.close = (done) => {
    doors.delete(server);
    if (path !== null && process.platform !== "win32" && (leaving === null || ending))
      rmSync(path, { force: true });
    return close(done);
  };
  for (const { fd, sent } of resting.get(key) ?? []) {
    const socket = opened(fd, sent);
    try {
      if (socket !== null) server.emit("connection", socket);
    } catch {
      // It costs this caller its connection, and nobody else theirs.
      socket?.destroy();
    }
  }
  resting.delete(key);
  const { resume } = lasting;
  if (resume === undefined) return;
  const mine = held.filter((stream) => stream.key === key);
  held = held.filter((stream) => stream.key !== key);
  for (const { info, near, far } of mine) {
    const [one, other] = [near, far].map(([fd, sent]) => opened(fd, Buffer.from(sent, "base64")));
    if (one && other) {
      // It belongs to this version now, and can still go to another one before anybody lets it go on.
      hold(server, info, one, other);
      resume(info as never, one, other);
    } else (one ?? other)?.destroy();
  }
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

/** The connection of an open file. Null: it is none, so it closes. */
function opened(fd: number, sent: Buffer): Socket | null {
  unused.delete(fd);
  try {
    const socket = new Socket({ fd, readable: true, writable: true });
    // A stream waits for the policy, and its end can come before that.
    socket.on("error", () => socket.destroy());
    if (sent.length > 0) socket.unshift(sent);
    return socket;
  } catch {
    drop(fd);
    return null;
  }
}

/** Only streams that both ends still have go along. */
function hold(server: Server, info: unknown, near: Socket, far: Socket) {
  streams.set(near, { server, info, far, open: false });
  near.once("close", () => streams.delete(near));
  endTogether(near, far);
}

/**
 * Copies the bytes between both ends, over updates too. `info` is what `resume` needs to find out whether the stream may
 * go on: the next version starts with no memory of who got it.
 */
export function stream(server: Server, info: unknown, near: Socket, far: Socket): void {
  // It waited for the policy when the next update took it. The next version decides, and no byte moves before that.
  if (quiet.has(near)) return;
  // One that begins after the others were taken would end in the middle, so it does not begin.
  if (near.destroyed || far.destroyed || streamsTaken) {
    if (!streamsTaken) return endTogether(near, far);
    near.destroy();
    far.destroy();
    return;
  }
  if (!streams.has(near)) hold(server, info, near, far);
  streams.set(near, { server, info, far, open: true });
  // Its server may be closed already, while the last requests run.
  (doors.get(server) ?? closing.get(server))?.requests?.streams?.(near);
  near.pipe(far).pipe(near);
}

/** Stops the streams that can go along. */
function takeStreams(all: ReadonlyMap<Server, Door>, which: (stream: Stream) => boolean = () => true) {
  for (const [near, stream] of streams) {
    const door = all.get(stream.server);
    if (door?.resume === undefined || !which(stream)) continue;
    near.unpipe(stream.far);
    stream.far.unpipe(near);
    near.pause();
    stream.far.pause();
    quiet.set(near, { ...stream, key: door.key });
    going.add(near).add(stream.far);
  }
}

/** Waits until what the stopped streams already read is on its way, and closes the others. */
async function quieten() {
  const busy = (near: Socket, far: Socket) => near.writableLength > 0 || far.writableLength > 0;
  const end = performance.now() + QUIET_MS;
  while ([...quiet].some(([near, { far }]) => !near.destroyed && busy(near, far)) && performance.now() < end)
    await Bun.sleep(5);
  for (const [near, { far }] of quiet)
    if (busy(near, far) || near.readableEnded || far.readableEnded) near.destroy();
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
  for (const { key, requests } of all)
    for (const socket of requests?.take() ?? []) {
      rested.set(socket, key);
      going.add(socket);
    }
};
const work = (all: Iterable<Door>, ms = 0) =>
  [...all].some(({ requests }) => (requests?.working(ms) ?? 0) > 0);

/** Takes no new connection and lets the running requests end. After this only `replace` may follow. */
export async function leave(): Promise<void> {
  if (ending || leaving !== null || libc() === null || !understands(process.execPath)) return;
  takeListeners();
  closing = new Map(doors);
  for (const server of closing.keys()) server.close();
  takeResting(closing.values());
  const end = performance.now() + LAST_REQUESTS_MS;
  while (work(closing.values()) && performance.now() < end) await Bun.sleep(5);
  takeStreams(closing);
  streamsTaken = true;
  await quieten();
}

/**
 * Somebody wants the daemon to stop. From here on nothing starts it in this process, also when it already leaves for an
 * update, or when the stop fails. Then the sockets that would have gone along lose their files, as after every stop.
 */
export function stopForGood(): void {
  ending = true;
  for (const [key] of leaving ?? [])
    if (key.startsWith("unix:")) rmSync(key.slice("unix:".length), { force: true });
}
export const stopsForGood = () => ending;

/** Runs `file` in this process, with the sockets. It only comes back when that fails, and then no app is left. */
export function replace(file: string, args: readonly string[]): void {
  if (ending) throw new Error("the daemon stops for good");
  try {
    handOver(file, args);
  } finally {
    endNow([...programs, ...running()].flatMap(({ pid }) => pid ?? []));
  }
}

function handOver(file: string, args: readonly string[]): void {
  const c = libc();
  if (c === null || (leaving === null && !understands(file))) {
    // Nobody took these apps yet, and that version starts its own.
    endNow(programs.flatMap(({ pid }) => pid ?? []));
    process.execve?.(file, [file, ...args], process.env);
    return;
  }
  if (leaving === null) {
    takeListeners();
    takeResting(doors.values());
    // This version crashed. Only a stream that it never touched is sure to have no gap.
    takeStreams(doors, ({ open }) => !open);
  }
  const apps = [...programs, ...running()];
  const children = childrenOf(process.pid).filter((id) => apps.every(({ pid }) => pid !== id));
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
      ...[...rested].flatMap(([socket, key]) => {
        const end = endOf(socket);
        return end === null ? [] : [[key, give(end[0]), end[1]] as const];
      }),
    ],
    streams: [
      ...held.map(({ near, far, ...stream }) => ({
        ...stream,
        near: [give(near[0]), near[1]] as const,
        far: [give(far[0]), far[1]] as const,
      })),
      ...[...quiet].flatMap(([socket, { key, info, far: other }]) => {
        const [near, far] = [endOf(socket), endOf(other)];
        if (near === null || far === null) return [];
        return [{ key, info, near: [give(near[0]), near[1]], far: [give(far[0]), far[1]] } as const];
      }),
    ],
    own: [
      ...own.map(([name, info, fd]) => [name, info, give(fd)] as const),
      ...[...carrying].flatMap(([socket, { name, info }]) => {
        const fd = socket.destroyed ? undefined : fdOf(socket);
        return fd === undefined ? [] : [[name, info, give(fd)] as const];
      }),
    ],
    programs: apps.map((app) => ({ ...app, files: app.files.map(give) })),
    children,
  };
  const folder = mkdtempSync(join(tmpdir(), "k3-"));
  const written = openSync(join(folder, "kept"), "w+", 0o600);
  rmSync(folder, { recursive: true });
  const [key, iv, pipe] = [randomBytes(32), randomBytes(12), openPipe()!];
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = [cipher.update(JSON.stringify(parcel)), cipher.final()];
  writeFileSync(written, Buffer.concat([iv, ...sealed, cipher.getAuthTag()]));
  writeSync(pipe.write, key);
  const env = { ...process.env, [VARIABLE]: `${c.dup(written)}:${c.dup(pipe.read)}` };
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

/** A connection that goes along, and all that came from it since nobody reads it. Null: it closed. */
function endOf(socket: Socket): readonly [fd: number, sent: string] | null {
  const pieces: Buffer[] = [];
  // One `read` gives only one piece of it.
  for (let piece; (piece = socket.read() as Buffer | null) !== null;) pieces.push(piece);
  const fd = socket.destroyed ? undefined : fdOf(socket);
  return fd === undefined ? null : [fd, Buffer.concat(pieces).toString("base64")];
}

/** Ends children, and waits for that. An app has one owner until it ended. */
function endNow(children: readonly number[]) {
  // An error says that it is no child any more.
  const left = () => children.filter((pid) => libc()?.waitpid(pid, new Int32Array(1), 1) === 0);
  for (const pid of left()) process.kill(pid, "SIGTERM");
  for (const end = Date.now() + 5000; left().length > 0 && Date.now() < end;) Bun.sleepSync(20);
  for (const pid of left()) process.kill(pid, "SIGKILL");
  while (left().length > 0) Bun.sleepSync(20);
}

function childrenOf(pid: number): number[] {
  // A small Linux has no `ps`.
  const lines =
    process.platform === "linux"
      ? readdirSync("/proc").flatMap((entry) => {
          const stat = /^\d+$/.test(entry) ? textOf(`/proc/${entry}/stat`) : "";
          // The name of the program is in brackets, and can hold brackets and spaces itself.
          return stat === ""
            ? []
            : [
                `${entry} ${
                  stat
                    .slice(stat.lastIndexOf(")") + 1)
                    .trim()
                    .split(" ")[1]
                }`,
              ];
        })
      : (spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 2000 }).stdout ?? "").split(
          "\n",
        );
  return lines.flatMap((line) => {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    return parent === pid && child !== undefined ? [child] : [];
  });
}
/** Empty for a process that ended meanwhile. */
function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
