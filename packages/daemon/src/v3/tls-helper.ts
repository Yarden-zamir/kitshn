// A WebSocket to another machine has its TLS keys in the process that holds it, so no other process can go on with it.
// This helper holds nothing else: the daemon speaks to it in plain bytes, and hands that connection to its next version
// (kept.ts). The helper stays over updates too. It decides nothing and stores nothing. The daemon names the address of
// each stream, and the helper ends every stream when the daemon ends or lets the lease run out.
import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { type Socket, connect, createServer } from "node:net";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";
import { carried, carry, isLeaving } from "../kept.ts";
import { errorText } from "./run.ts";

/** What the daemon and the helper say to each other, and the runtime with the TLS code. Another one gets a new helper. */
const VERSION = `1 ${Bun.version}`;
/** A stream does not wait longer for a helper: the daemon then holds the keys itself, until its next update. */
const ANSWER_MS = 2000;
const BEAT_MS = 5000;

/** On the first connection, whose first line is the secret. */
type Order =
  /** The next connection with this first line goes to this address. */
  | { readonly id: string; readonly host: string; readonly port: number }
  /** Without a later one, every stream ends then. */
  | { readonly until: number }
  /** Another helper takes the new streams, so this one ends with its last. */
  | { readonly last: true };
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
  const targets = new Map<string, { readonly host: string; readonly port: number }>();
  const streams = new Set<Socket>();
  let daemon: Socket | null = null;
  let until = Date.now() + BEAT_MS * 2;
  let last = false;
  const end = () => {
    rmSync(path, { force: true });
    process.exit(0);
  };
  const obey = (order: Order) => {
    if ("until" in order) until = order.until;
    else if ("last" in order) last = true;
    else {
      targets.set(order.id, order);
      daemon?.write(`${order.id}\n`);
    }
  };
  const open = (near: Socket, { host, port }: { readonly host: string; readonly port: number }) => {
    const reply = (text: Reply) => `${JSON.stringify(text)}\n`;
    streams.add(near);
    const far = connectTls({ host, port, servername: host });
    far.once("secureConnect", () => {
      near.write(reply({ ok: true }));
      near.pipe(far).pipe(near);
    });
    far.on("error", (error: NodeJS.ErrnoException) => {
      if (far.authorized) near.destroy();
      else near.end(reply({ ok: false, error: error.message || (error.code ?? "no connection") }));
    });
    far.on("close", () => near.destroySoon());
    near.on("close", () => {
      streams.delete(near);
      far.destroy();
    });
  };
  const server = createServer((near) => {
    near.on("error", () => near.destroy());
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
      else open(near, target);
      return true;
    });
  });
  process.umask(0o177);
  server.listen(path, () => console.log("ready"));
  setInterval(() => {
    if (Date.now() > until) for (const near of streams) near.destroy();
    if (last && streams.size === 0) end();
    if (daemon === null && Date.now() > until) end();
  }, 200);
  await new Promise<never>(() => {});
}

interface Running {
  readonly path: string;
  readonly daemon: Socket;
  /** The streams whose address the helper did not confirm yet. */
  readonly waiting: Map<string, () => void>;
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

/** The daemon's side. One helper has all streams; an old one of another version keeps only those that it has. */
export class TlsHelper {
  readonly #all = new Set<Running>();
  #current: Promise<Running | null> | null = null;
  readonly #beat: ReturnType<typeof setInterval>;

  constructor(private readonly options: TlsHelperOptions) {
    for (const { info, socket } of carried(NAME)) {
      const { path, version } = info as Info;
      const running = this.#follow(path, version, socket);
      if (version === VERSION && this.#current === null) this.#current = Promise.resolve(running);
      else this.#tell(running, { last: true });
    }
    this.#beat = setInterval(() => {
      for (const running of this.#all) this.#renew(running);
    }, BEAT_MS);
    this.#beat.unref?.();
  }

  /** The helpers that run for this daemon now. */
  get size() {
    return this.#all.size;
  }

  /**
   * A paused connection whose bytes go to `host` through TLS. Null: there is no helper. Throws when the host is not there.
   */
  async open(host: string, port: number): Promise<Socket | null> {
    const running = await (this.#current ??= this.#start());
    if (running === null) {
      this.#current = null;
      return null;
    }
    const id = randomBytes(32).toString("hex");
    this.#renew(running);
    this.#tell(running, { id, host, port });
    const known = await new Promise<boolean>((resolve) => {
      const late = setTimeout(() => resolve(false), ANSWER_MS);
      running.waiting.set(id, () => (clearTimeout(late), resolve(true)));
    });
    running.waiting.delete(id);
    if (!known) {
      // It closes its streams when it wakes up.
      running.daemon.destroy();
      return null;
    }
    const socket = connect(running.path);
    return new Promise((resolve, reject) => {
      const failed = (error: Error) => (socket.destroy(), reject(error));
      const closed = () => failed(new Error("the TLS helper closed the stream"));
      socket.once("error", failed).once("close", closed);
      socket.write(`${id}\n`);
      readLines(socket, (text) => {
        const reply = JSON.parse(text) as Reply;
        if (reply.ok) {
          socket.off("error", failed).off("close", closed);
          resolve(socket);
        } else failed(new Error(reply.error));
        return true;
      });
    });
  }

  stop() {
    clearInterval(this.#beat);
    if (!isLeaving()) for (const { daemon } of this.#all) daemon.destroy();
  }

  /** After a start there is no lease yet, and the helper goes on with the last one. */
  #renew(running: Running) {
    const until = this.options.lease();
    if (until > Date.now()) this.#tell(running, { until });
  }

  #tell({ daemon }: Running, order: Order) {
    if (!daemon.destroyed) daemon.write(`${JSON.stringify(order)}\n`);
  }

  #follow(path: string, version: string, daemon: Socket): Running {
    const running: Running = { path, daemon, waiting: new Map() };
    this.#all.add(running);
    carry(NAME, { path, version } satisfies Info, daemon);
    readLines(daemon, (id) => running.waiting.get(id)?.());
    daemon.on("error", () => daemon.destroy());
    daemon.once("close", () => {
      this.#all.delete(running);
      void this.#current?.then((current) => {
        if (current === running) this.#current = null;
      });
    });
    return running;
  }

  async #start(): Promise<Running | null> {
    // The path of a socket has little room (K-607).
    const path = join(this.options.data, `h.${randomBytes(3).toString("hex")}`);
    const secret = randomBytes(32).toString("hex");
    try {
      const child = Bun.spawn([...this.options.command, "tls-helper"], {
        stdin: new Blob([JSON.stringify({ path, secret })]),
        stdout: "pipe",
        stderr: "ignore",
        env: process.env,
      });
      child.unref();
      const reader = child.stdout.getReader();
      const ready = await Promise.race([reader.read(), Bun.sleep(ANSWER_MS).then(() => null)]);
      if (ready === null || ready.done) {
        child.kill();
        throw new Error("it did not start in time");
      }
      reader.releaseLock();
      chmodSync(path, 0o600);
      const daemon = connect(path);
      await new Promise<void>((resolve, reject) => daemon.once("connect", resolve).once("error", reject));
      daemon.write(`${secret}\n`);
      return this.#follow(path, VERSION, daemon);
    } catch (error) {
      this.options.log(
        `no TLS helper, so a stream to another machine ends with the next update: ${errorText(error)}`,
      );
      return null;
    }
  }
}
