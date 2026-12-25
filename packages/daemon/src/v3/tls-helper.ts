// A WebSocket to another machine has its TLS keys in the process that holds it, so no other process can go on with it.
// This helper holds nothing else: the daemon speaks to it in plain bytes, and hands that connection to its next version
// (kept.ts). The helper stays over updates too. It decides nothing and stores nothing. The daemon names the address of
// each stream, and the helper ends every stream when the daemon ends or lets the lease run out.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";
import { endTogether } from "../ends.ts";
import { carried, carry, isLeaving } from "../kept.ts";
import { errorText } from "./run.ts";

/** What the daemon and the helper say to each other, and the runtime with the TLS code. Another one gets a new helper. */
const VERSION = `1 ${Bun.version}`;
/** A stream does not wait longer for all of it: the daemon then holds the keys itself, until its next update. */
const ANSWER_MS = 2000;
/** A slow start still counts for later streams. */
const START_MS = 10_000;
/** The daemon ends each stream with its access. The helper only does it for one that hangs, so it can wait a moment. */
const GRACE_MS = 500;
/** What the daemon sent before it closed a stream gets this long to go out. */
const REST_MS = 800;
const LOOK_MS = 200;
const BEAT_MS = 5000;

/** On the first connection, whose first line is the secret. */
type Order =
  /** The next connection with this first line goes to this address. */
  | { readonly id: string; readonly host: string; readonly port: number }
  /**
   * The daemon closed this stream. The helper does not see it by itself while the other machine takes no data, and one
   * that only finished sending still waits for its answer.
   */
  | { readonly closed: string }
  /** Without a later one, every stream ends then. */
  | { readonly until: number }
  /** Whether another helper takes the new streams, so this one ends with its last. */
  | { readonly last: boolean };
type Reply = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Calls `line` with each line of the socket, until it says that the rest are other bytes. */
function readLines(socket: Socket, line: (text: string) => boolean | void) {
  let buffer = Buffer.alloc(0);
  const take = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let at; (at = buffer.indexOf(10)) >= 0;) {
      const text = buffer.subarray(0, at).toString();
      buffer = buffer.subarray(at + 1);
      if (line(text) !== true) continue;
      socket.off("data", take);
      socket.pause();
      if (buffer.length > 0) socket.unshift(buffer);
      return;
    }
    if (buffer.length > 65_536) socket.destroy();
  };
  socket.on("data", take);
}

/** `kitshn tls-helper`: the daemon starts it, never a person. */
export async function runTlsHelper(): Promise<void> {
  const { path, secret } = JSON.parse(await Bun.stdin.text()) as { path: string; secret: string };
  const targets = new Map<string, { readonly host: string; readonly port: number; readonly end: number }>();
  /** Both ends of each stream by its id. */
  const streams = new Map<string, readonly [near: Socket, far: Socket]>();
  const destroy = (id: string) => streams.get(id)?.forEach((socket) => socket.destroy());
  let daemon: Socket | null = null;
  let until = Date.now() + BEAT_MS * 2;
  let last = false;
  const end = () => {
    rmSync(path, { force: true });
    process.exit(0);
  };
  const obey = (order: Order) => {
    if ("until" in order) until = order.until;
    else if ("last" in order) last = order.last;
    else if ("closed" in order) setTimeout(destroy, REST_MS, order.closed);
    else {
      targets.set(order.id, { ...order, end: Date.now() + ANSWER_MS });
      daemon?.write(`${order.id}\n`);
    }
  };
  const open = (
    id: string,
    near: Socket,
    { host, port }: { readonly host: string; readonly port: number },
  ) => {
    const reply = (text: Reply) => `${JSON.stringify(text)}\n`;
    // A side that finished sending still gets everything from the other one.
    const far = connectTls({ host, port, servername: host, allowHalfOpen: true });
    streams.set(id, [near, far]);
    far.once("secureConnect", () => {
      near.write(reply({ ok: true }));
      near.pipe(far).pipe(near);
    });
    far.on("error", (error: NodeJS.ErrnoException) => {
      // Later, the daemon still gets what came before it.
      if (!far.authorized)
        near.end(reply({ ok: false, error: error.message || (error.code ?? "no connection") }));
    });
    endTogether(near, far);
    // `destroy` needs both until both closed.
    for (const [side, other] of [
      [near, far],
      [far, near],
    ] as const)
      side.once("close", () => other.destroyed && streams.delete(id));
  };
  const server = createServer({ allowHalfOpen: true }, (near) => {
    near.on("error", () => near.destroy());
    let id: string | null = null;
    // Only a stream has a use for one half.
    near.on("end", () => id ?? near.destroy());
    readLines(near, (text) => {
      if (daemon === near) return obey(JSON.parse(text) as Order);
      if (daemon === null && text === secret) {
        daemon = near;
        // It closes when the daemon ends, however that happens. Over an update it stays open.
        near.on("close", end);
        return;
      }
      const target = targets.get(text);
      targets.delete(text);
      if (target === undefined) near.destroy();
      else open((id = text), near, target);
      return true;
    });
  });
  process.umask(0o177);
  server.listen(path, () => console.log("ready"));
  setInterval(() => {
    const now = Date.now();
    if (now > until + GRACE_MS) for (const id of streams.keys()) destroy(id);
    for (const [id, target] of targets) if (now > target.end) targets.delete(id);
    if ((last && streams.size === 0) || (daemon === null && now > until)) end();
  }, LOOK_MS);
  await new Promise<never>(() => {});
}

interface Running {
  readonly path: string;
  readonly daemon: Socket;
  /** The streams whose address the helper did not confirm yet. */
  readonly waiting: Map<string, (known: boolean) => void>;
}
interface Info {
  readonly path: string;
  readonly version: string;
}

export interface TlsHelperOptions {
  /** The private folder of the daemon. */
  readonly data: string;
  readonly command: readonly [string, ...string[]];
  /** When the access that the daemon has now ends. */
  readonly lease: () => number;
  readonly log: (text: string) => void;
}

const NAME = "tls-helper";

type Starting = { readonly child: Bun.Subprocess; readonly path: string } | null;

/** The daemon's side. One helper has all streams; an old one of another version keeps only those that it has. */
export class TlsHelper {
  readonly #all = new Set<Running>();
  #current: Promise<Running | null> | null = null;
  readonly #ids = new WeakMap<Socket, string>();
  /** A helper that does not serve yet, so nothing else would end it. */
  #starting: Starting = null;
  #stopped = false;
  #beat: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: TlsHelperOptions) {
    for (const { info, socket } of carried(NAME)) {
      const { path, version } = info as Info;
      const running = this.#follow(path, version, socket);
      const goesOn = version === VERSION && this.#current === null;
      if (goesOn) this.#current = Promise.resolve(running);
      this.#tell(running, { last: !goesOn });
    }
    this.renew();
  }

  /** The helpers that run for this daemon now. */
  get size() {
    return this.#all.size;
  }

  /**
   * Tells the helpers how long the access lasts: at once when a policy comes, and again when it says that it ends or
   * changes. After a start there is no policy yet, and they go on with the last word.
   */
  renew() {
    clearTimeout(this.#beat);
    if (this.#stopped) return;
    const until = this.options.lease();
    const left = until - Date.now();
    if (left > 0) for (const running of this.#all) this.#tell(running, { until });
    this.#beat = setTimeout(() => this.renew(), left > 0 ? Math.min(left + 1, BEAT_MS) : BEAT_MS);
    this.#beat.unref?.();
  }

  /**
   * A paused connection whose bytes go to `host` through TLS. Null: no helper answered in time, so the daemon does it
   * itself. Throws only when the host refused, or has the wrong certificate.
   */
  async open(host: string, port: number): Promise<Socket | null> {
    const over = new AbortController();
    const asked = this.#ask(host, port, over.signal);
    const late = Symbol();
    const socket = await Promise.race([asked, Bun.sleep(ANSWER_MS).then(() => late)]);
    if (typeof socket !== "symbol") return socket;
    // Only this stream gives up. The helper forgets it, and the others go on.
    over.abort();
    asked.then(
      (answer) => answer?.destroy(),
      () => {},
    );
    return null;
  }

  /** What names a stream of `open` to its helper, also in the next version of the daemon (`goesOn`). */
  idOf(socket: Socket): string | undefined {
    return this.#ids.get(socket);
  }

  /** Tells the helper when the daemon closes this stream. */
  goesOn(id: string, socket: Socket) {
    this.#ids.set(socket, id);
    // Only the helper that has it knows the id.
    const tell = () => this.#all.forEach((running) => this.#tell(running, { closed: id }));
    if (socket.destroyed) tell();
    else socket.once("close", tell);
  }

  async #ask(host: string, port: number, over: AbortSignal): Promise<Socket | null> {
    const starting = (this.#current ??= this.#start());
    const running = await starting;
    if (running === null && this.#current === starting) this.#current = null;
    if (running === null || over.aborted) return null;
    const id = randomBytes(32).toString("hex");
    const known = await new Promise<boolean>((resolve) => {
      running.waiting.set(id, resolve);
      over.addEventListener("abort", () => resolve(false));
      this.#tell(running, { id, host, port });
      if (running.daemon.destroyed) resolve(false);
    });
    running.waiting.delete(id);
    if (!known) return null;
    const socket = connect(running.path);
    this.goesOn(id, socket);
    over.addEventListener("abort", () => socket.destroy());
    return new Promise((resolve, reject) => {
      const away = () => (socket.destroy(), resolve(null));
      socket.once("error", away).once("close", away);
      socket.write(`${id}\n`);
      readLines(socket, (text) => {
        const reply = JSON.parse(text) as Reply;
        socket.off("error", away).off("close", away);
        if (reply.ok) {
          resolve(socket);
        } else {
          socket.on("error", () => {}).destroy();
          reject(new Error(reply.error));
        }
        return true;
      });
    });
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#beat);
    this.#end(this.#starting);
    if (!isLeaving()) for (const { daemon } of this.#all) daemon.destroy();
  }

  #end(starting: Starting) {
    if (starting === null) return;
    starting.child.kill();
    rmSync(starting.path, { force: true });
  }

  #tell({ daemon }: Running, order: Order) {
    if (!daemon.destroyed) daemon.write(`${JSON.stringify(order)}\n`);
  }

  #follow(path: string, version: string, daemon: Socket): Running {
    const running: Running = { path, daemon, waiting: new Map() };
    this.#all.add(running);
    carry(NAME, { path, version } satisfies Info, daemon);
    readLines(daemon, (id) => running.waiting.get(id)?.(true));
    daemon.on("error", () => daemon.destroy());
    daemon.once("close", () => {
      this.#all.delete(running);
      for (const answer of running.waiting.values()) answer(false);
      void this.#current?.then((current) => {
        if (current === running) this.#current = null;
      });
    });
    return running;
  }

  async #start(): Promise<Running | null> {
    if (this.#stopped) return null;
    // The path of a socket has little room (K-607).
    const path = join(this.options.data, `h.${randomBytes(3).toString("hex")}`);
    const secret = randomBytes(32).toString("hex");
    let starting: Starting = null;
    try {
      const child = Bun.spawn([...this.options.command, "tls-helper"], {
        stdin: new Blob([JSON.stringify({ path, secret })]),
        stdout: "pipe",
        stderr: "ignore",
        env: process.env,
      });
      this.#starting = starting = { child, path };
      child.unref();
      const reader = child.stdout.getReader();
      const ready = await Promise.race([reader.read(), Bun.sleep(START_MS).then(() => null)]);
      if (ready === null || ready.done) throw new Error("it did not start");
      reader.releaseLock();
      const daemon = connect(path);
      await new Promise<void>((resolve, reject) => daemon.once("connect", resolve).once("error", reject));
      if (this.#stopped) {
        daemon.destroy();
        throw new Error("the daemon stops");
      }
      daemon.write(`${secret}\n`);
      const running = this.#follow(path, VERSION, daemon);
      this.renew();
      return running;
    } catch (error) {
      this.#end(starting);
      if (!this.#stopped)
        this.options.log(
          `no TLS helper, so a stream to another machine ends with the next update: ${errorText(error)}`,
        );
      return null;
    } finally {
      this.#starting = null;
    }
  }
}
