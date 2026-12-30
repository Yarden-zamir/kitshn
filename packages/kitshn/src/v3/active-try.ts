// Local adapters for the same Active Site router, SQLite data and live events as the Worker and daemon.
import type { App } from "./recipe.ts";
import { serveTryView } from "./view-try.ts";
import { siteNavigation } from "@kitshn/core/paths";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, rmSync, existsSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DatabaseSync } from "node:sqlite";
import { CliError } from "../cli-error.ts";
import {
  ACTIVE_PREFIX,
  releaseHeaders,
  hasActiveFeatures,
  siteIndexes,
  secretsEqual,
  uploadsPrefix,
  type ActiveConfig,
  type HookDispatch,
  type ActiveSiteBackend,
  type LiveViewer,
} from "@kitshn/core/active-site";
import { EVERYONE_MEMBER_ID, type CardId, type MemberId, type Level } from "@kitshn/core/client";
import { DiskSiteBackend, SiteData, type LiveSocket } from "../../../edge/src/v3/shared/site-data.ts";
import {
  routeActiveSite,
  type ActiveSiteVisit,
  type SiteRuntime,
  type UploadBucket,
} from "../../../edge/src/v3/shared/site-router.ts";

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

export interface ActiveTryOptions {
  readonly proxyUpgrades?: boolean;
  readonly fallback?: Uint8Array;
  readonly localHooks?: ReadonlyMap<string, HookDispatch>;
  readonly config: ActiveConfig;
  readonly cardId: string;
  readonly dataDir: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly log: (line: string) => void;
  readonly identity?: string;
}

const testLevels = new Map<string, Level | null>([
  ["anonymous", "view"],
  ["view", "view"],
  ["use", "use"],
  ["visitor", "use"],
  ["owner", "control"],
  ["expired", null],
  ["paused", "use"],
]);

// Select the test identity at startup. A page cannot grant itself more access through request headers.
function testVisit({ cardId, config, identity = "use" }: ActiveTryOptions): ActiveSiteVisit {
  const anonymous = identity === "anonymous";
  const level = testLevels.get(identity);
  if (level === undefined)
    throw new CliError(`KITSHN_TRY_AS takes one of ${[...testLevels.keys()].join(", ")}.`);
  const visitor = identity === "visitor";
  const member = `local-${identity}` as MemberId;
  return {
    kind: "site",
    cardId: cardId as CardId,
    config,
    paused: identity === "paused",
    everyoneUses: visitor,
    everyoneLevel: anonymous || identity === "paused" ? "view" : null,
    logins: { plain: false, passkey: false },
    caller: {
      signedIn: !anonymous,
      principalId: anonymous ? null : member,
      leafId: anonymous ? EVERYONE_MEMBER_ID : member,
      name: anonymous || visitor ? null : member,
      kind: anonymous ? "everyone" : visitor ? "visitor" : "person",
      sets: [],
      level,
      passkey: false,
      passkeyLevel: level,
    },
  };
}

function localBucket(folder: string, cardId: string): UploadBucket {
  const prefix = uploadsPrefix(cardId);
  const pathOf = (key: string) => {
    const path = resolve(folder, key.slice(prefix.length));
    if (!key.startsWith(prefix) || !path.startsWith(folder + sep)) throw new Error("Invalid upload key.");
    return path;
  };
  return {
    async put(key, body) {
      const path = pathOf(key);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        await pipeline(
          Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>),
          createWriteStream(path, { mode: 0o600 }),
        );
      } catch (error) {
        rmSync(path, { force: true });
        throw error;
      }
    },
    async get(key, range) {
      const path = pathOf(key);
      if (!existsSync(path)) return null;
      const file = createReadStream(
        path,
        range === undefined ? {} : { start: range.offset, end: range.offset + range.length - 1 },
      );
      return { body: Readable.toWeb(file) as ReadableStream<Uint8Array> };
    },
    async delete(key) {
      rmSync(pathOf(key), { force: true });
    },
  };
}

const unavailable =
  "kitshn try supports only local sibling sync hooks. Test Access, other hooks, op buttons, Asks and Web Push on place-edge.";

export class ActiveTrySite extends DiskSiteBackend {
  readonly data: SiteData;
  readonly visit: ActiveSiteVisit;
  readonly sockets = new Set<LiveSocket>();
  readonly upgrades = new WeakMap<Response, LiveViewer>();
  private readonly runtime: SiteRuntime;

  constructor(options: ActiveTryOptions, db: DatabaseSync, visit: ActiveSiteVisit) {
    super();
    this.visit = visit;
    this.data = new SiteData(
      {
        all: (text, ...params) => db.prepare(text).all(...params) as never,
        iterate: (text, ...params) => db.prepare(text).iterate(...params) as never,
        transaction: (body) => {
          db.exec("BEGIN");
          try {
            body();
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        },
      },
      () => [...this.sockets],
    );
    while (this.data.flatten());
    if (!this.data.syncIndexes(siteIndexes(options.config))) options.log("Site compound indexes unavailable");
    this.runtime = {
      login: { unavailable },
      backend: () => this,
      bucket: localBucket(resolve(options.dataDir, "uploads"), options.cardId),
      unavailable,
      ...(options.localHooks ? { localHooks: options.localHooks } : {}),
      inboundSecretMatches: async (name, token) => {
        const auth = options.config.inbound?.[name]?.auth;
        if (auth === undefined || auth === "wire") return false;
        const key = auth.secretStore.key;
        return Object.hasOwn(options.secrets, key) && secretsEqual(token, options.secrets[key]!);
      },
    };
  }

  live: ActiveSiteBackend["live"] = async (_request, viewer) => {
    const refused = this.data.admitProblem(viewer);
    if (refused !== null) return new Response(refused, { status: 429 });
    const response = new Response(null);
    this.upgrades.set(response, viewer);
    return response;
  };

  async route(request: Request): Promise<Response> {
    return routeActiveSite(request, this.visit, this.runtime);
  }
}

// ── The front server: `/_kitshn/*` here, every other path to wrangler ────────

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** One WebSocket text frame from the server: no mask, as RFC 6455 wants. */
function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.byteLength;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65_536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : Buffer.concat([
            Buffer.from([0x80 | opcode, 127]),
            (() => {
              const size = Buffer.alloc(8);
              size.writeBigUInt64BE(BigInt(length));
              return size;
            })(),
          ]);
  return Buffer.concat([head, payload]);
}

/**
 * Serves a WebSocket on `socket` for the live events of the site. It reads the client frames (masked, unfragmented:
 * the SDK sends only short `ping` texts) and answers `ping` with `pong`, as the Durable Object does.
 */
function serveLive(site: ActiveTrySite, viewer: LiveViewer, socket: Socket, key: string, head: Buffer) {
  const accept = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const live: LiveSocket = {
    viewer,
    close: () => socket.end(frame(0x8, Buffer.alloc(0))),
    send: (text) => {
      if (socket.writable) socket.write(frame(0x1, Buffer.from(text)));
    },
  };
  const gone = () => {
    if (!site.sockets.delete(live)) return;
    site.data.rosterChanged(viewer);
  };
  socket.on("close", gone);
  socket.on("error", gone);
  site.sockets.add(live);
  site.data.rosterChanged(viewer);
  let pending = Buffer.from(head);
  const read = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 2) return;
      const opcode = pending[0]! & 0x0f;
      let length = pending[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > 1024) {
        socket.destroy();
        return;
      }
      const masked = (pending[1]! & 0x80) !== 0;
      const end = offset + (masked ? 4 : 0) + length;
      if (pending.length < end) return;
      const mask = masked ? pending.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(pending.subarray(end - length, end));
      if (mask !== null) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
      pending = pending.subarray(end);
      if (opcode === 0x8) {
        gone();
        socket.end(frame(0x8, Buffer.alloc(0)));
        return;
      }
      if (opcode === 0x9) socket.write(frame(0xa, payload));
      if (opcode === 0x1) site.data.message(live, payload.toString());
    }
  };
  socket.on("data", read);
  if (pending.length > 0) read(Buffer.alloc(0));
}

/** A Web `Request` of a Node request, with its body as a stream. */
function webHeaders(req: IncomingMessage) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  return headers;
}
function webRequest(req: IncomingMessage, origin: string): Request {
  const headers = webHeaders(req);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", origin).href, {
    method: req.method ?? "GET",
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" } : {}),
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body === null) res.end();
  else
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
      res,
    );
}

/** True once `upstream` takes connections, false if `server` closes before. wrangler can download for minutes first. */
async function whenUp(server: Server, upstream: URL): Promise<boolean> {
  while (server.listening) {
    const up = await new Promise<boolean>((done) => {
      const socket = connect({ host: upstream.hostname, port: Number(upstream.port || 80) }, () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => done(false));
    });
    if (up) return true;
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

/** Passes a request to wrangler, or to the dev server of `--upstream`. */
function proxy(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: URL,
  fallback?: Uint8Array,
  release?: string,
) {
  const out = httpRequest(
    { host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers },
    (answer) => {
      if (release) {
        const headers = new Headers();
        // The preview owns its release, even when the upstream also serves a Site.
        delete answer.headers["x-kitshn-release"];
        releaseHeaders(headers, release);
        const timing = answer.headers["server-timing"];
        if (timing) headers.append("server-timing", String(timing));
        delete answer.headers["server-timing"];
        headers.forEach((value, key) => res.setHeader(key, value));
      }
      if (
        fallback &&
        answer.statusCode === 404 &&
        (req.method === "GET" || req.method === "HEAD") &&
        req.url?.startsWith("/") &&
        !req.url.startsWith("//") &&
        siteNavigation({ url: upstream.origin + req.url, method: req.method, headers: webHeaders(req) })
      ) {
        answer.resume();
        res.writeHead(200, {
          ...HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-length": String(fallback.byteLength),
        });
        res.end(req.method === "HEAD" ? undefined : fallback);
        return;
      }
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    },
  );
  out.on("error", () => {
    if (!res.headersSent) res.socket?.destroy();
    else res.destroy();
  });
  req.on("close", () => {
    if (!req.complete) out.destroy();
  });
  req.pipe(out);
}

/** Preserve Vite's token, subprotocol and any bytes already read on either side of the upgrade. */
function proxyUpgrade(req: IncomingMessage, socket: Socket, head: Buffer, upstream: URL) {
  const out = httpRequest({
    host: upstream.hostname,
    port: upstream.port,
    method: req.method,
    path: req.url,
    headers: req.headers,
  });
  socket.once("close", () => out.destroy());
  out.on("error", () => socket.destroy());
  out.on("response", (answer) => {
    answer.resume();
    socket.end(`HTTP/1.1 ${answer.statusCode ?? 502} Upgrade refused\r\nConnection: close\r\n\r\n`);
  });
  out.on("upgrade", (answer, peer, first) => {
    if (socket.destroyed) return peer.destroy();
    peer.on("error", () => socket.destroy());
    peer.on("close", () => socket.destroy());
    socket.on("close", () => peer.destroy());
    socket.write("HTTP/1.1 101 Switching Protocols\r\n");
    for (let i = 0; i < answer.rawHeaders.length; i += 2)
      socket.write(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}\r\n`);
    socket.write("\r\n");
    if (first.length) socket.write(first);
    if (head.length) peer.write(head);
    peer.pipe(socket).pipe(peer);
  });
  out.end();
}

/** Static Sites need only the HTTP front end, without an identity or a local database. */
export async function startStaticTry(
  port: number,
  upstream: URL,
  fallback: Uint8Array | undefined,
  view?: App["view"],
) {
  const server = createServer((req, res) => {
    if (serveTryView(view, req, res)) return;
    void up.then((ready) => ready && !res.destroyed && proxy(req, res, upstream, fallback));
  });
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(port, "127.0.0.1", done);
  });
  const up = whenUp(server, upstream);
  return async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
}

export interface ActiveTryServer {
  readonly port: number;
  readonly site: ActiveTrySite;
  readonly close: () => Promise<void>;
}

/**
 * Starts the front server of an Active Site on `port` (0: any free port). `upstream` serves the static files
 * (`wrangler dev`). Needs `node:sqlite` (Node 22.13 or later).
 */
export async function startActiveTry(
  options: ActiveTryOptions & {
    readonly port: number;
    readonly upstream: string;
    readonly view?: App["view"];
  },
): Promise<ActiveTryServer> {
  if (!hasActiveFeatures(options.config)) throw new CliError("The site turns on no Active Site feature.");
  const visit = testVisit(options);
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    throw new CliError("kitshn try runs an Active Site with node:sqlite: use Node 22.13 or later.");
  }
  mkdirSync(options.dataDir, { recursive: true });
  const db = new sqlite.DatabaseSync(join(options.dataDir, "site.sqlite"));
  // A test may read this file while the Site writes. With the write-ahead log of a machine Site, a reader never stops a
  // write, and a write waits for another writer.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
  const site = new ActiveTrySite(options, db, visit);
  const release = crypto.randomUUID();
  const upstream = new URL(options.upstream);
  const server: Server = createServer((req, res) => {
    const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
    if (serveTryView(options.view, req, res)) return;
    if (!(req.url ?? "/").startsWith(ACTIVE_PREFIX))
      return void up.then(
        (ready) => ready && !res.destroyed && proxy(req, res, upstream, options.fallback, release),
      );
    site
      .route(webRequest(req, origin))
      .then((response) => send(res, response))
      .catch(() => {
        options.log(`${req.method} Active Site request failed.`);
        if (!res.headersSent) res.writeHead(500, HEADERS);
        res.end();
      });
  });
  const upgraded = new Set<Socket>();
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    // Always absorb socket errors (e.g. client resets during a refused upgrade) so kitshn try never crashes.
    socket.on("error", () => {});
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const refuse = (status: number, text: string) =>
      socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    if (options.proxyUpgrades && !url.pathname.startsWith(ACTIVE_PREFIX)) {
      upgraded.add(socket);
      socket.on("close", () => upgraded.delete(socket));
      return proxyUpgrade(req, socket, head, upstream);
    }
    if (url.pathname !== `${ACTIVE_PREFIX}live`) return refuse(404, "Not Found");
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket")
      return refuse(426, "Upgrade Required");
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    site
      .route(webRequest(req, url.origin))
      .then((response) => {
        const viewer = site.upgrades.get(response);
        if (viewer === undefined) return refuse(response.status, "Upgrade refused");
        if (site.data.admitProblem(viewer) !== null) return refuse(429, "Too Many Requests");
        if (!socket.destroyed) serveLive(site, viewer, socket, key, head);
      })
      .catch(() => socket.destroy());
  });
  try {
    await new Promise<void>((done, failed) => {
      server.once("error", failed);
      server.listen(options.port, "127.0.0.1", () => done());
    });
  } catch (error) {
    db.close();
    throw new CliError(
      `Could not listen on 127.0.0.1:${options.port}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const up = whenUp(server, upstream);
  if (Object.keys(options.config.crons ?? {}).length > 0)
    options.log("kitshn try cannot run crons. Test them on place-edge.");
  return {
    port: (server.address() as AddressInfo).port,
    site,
    close: async () => {
      server.closeAllConnections();
      for (const socket of upgraded) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      db.close();
    },
  };
}
