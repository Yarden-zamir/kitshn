// Path A (docs/v3/architecture.md section 3): the link proxy. A local plugin such as T3 reaches a card on another
// machine through this daemon, which adds the machine's Access service token. The plugin holds no credential.
// A request to `/<cardId>/<path>` goes to `https://<address of the card>/<path>`, only for a card in the reach list
// that the Worker pushed. HTTP streams both ways; a WebSocket upgrade becomes a byte tunnel. Ported from the K-1609
// proxy of kitshn 2, with the card id in place of `<provider>/<machine id>`.
// A Session (plan #401) goes through it too: `/<session host>/session?pass=<id>` reaches the session endpoint of that
// machine, so an agent with no machine token opens Sessions. Access sees this machine; the Pass decides.
import type { CardId } from "@kitshn/core/client";
import { SESSION_HOST_PREFIX, SESSION_PATH, sessionHostname } from "@kitshn/edge/session";
import { once } from "node:events";
import { chmodSync, chownSync, rmSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { type Socket, connect as connectTcp, createServer as createListener } from "node:net";
import { Readable, type Writable } from "node:stream";
import { connect as connectTls } from "node:tls";
import { HOSTNAME, type Peer } from "./protocol.ts";
import { errorText } from "./run.ts";
import { OWNER_ONLY, type SocketAccess } from "./socket.ts";

/** The peer cards that this machine reaches, as the Worker pushed them. */
export class ReachTable {
  #peers = new Map<CardId, Peer>();
  readonly #listeners = new Set<(peers: readonly Peer[]) => void>();

  /** Replaces the list and tells the listeners when it changed. */
  replace(peers: readonly Peer[]) {
    const before = JSON.stringify(this.list());
    this.#peers = new Map(peers.map((peer) => [peer.cardId, peer]));
    const now = this.list();
    if (JSON.stringify(now) !== before) for (const listener of this.#listeners) listener(now);
  }

  list(): readonly Peer[] {
    return [...this.#peers.values()];
  }

  onChange(listener: (peers: readonly Peer[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get(cardId: CardId): Peer | null {
    return this.#peers.get(cardId) ?? null;
  }
}

export interface LinkToken {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** K-621: at most this many connections at once, and a connection that sends nothing in this time closes. */
const LINK_CONNECTIONS = 64;
const LINK_FIRST_BYTE_MS = 30_000;

/** K-1610: the tool name of a forwarded call for History. The proxy reads it and never passes it on. */
export const AUDIT_HEADER = "kitshn-audit-name";

const HOP_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

/**
 * Where a link request goes, or why it cannot. The address of a peer must be a bare hostname (no scheme, path, port,
 * user or space), so a reach list can never send the machine's credentials anywhere else. A first segment with the
 * session prefix names a session host: only `sessionHostname` of the zone, and only its session path. Never throws:
 * both the HTTP and the WebSocket path answer a refusal. `cardId` is null for a Session, which History does not list.
 */
export function linkTarget(
  reach: ReachTable,
  url: URL,
  scheme: "https" | "http",
  zone: string | null = null,
):
  | { readonly cardId: CardId | null; readonly target: URL }
  | { readonly error: string; readonly status: number } {
  const [, cardId = "", ...rest] = url.pathname.split("/");
  if (cardId.startsWith(SESSION_HOST_PREFIX)) {
    const suffix = zone === null ? null : `.${zone}`;
    const placeId =
      suffix !== null && cardId.endsWith(suffix)
        ? cardId.slice(SESSION_HOST_PREFIX.length, -suffix.length)
        : null;
    if (placeId === null || zone === null || sessionHostname(placeId, zone) !== cardId)
      return { error: `${cardId} is no session host of this kitshn.`, status: 403 };
    if (`/${rest.join("/")}` !== SESSION_PATH)
      return { error: `a session host takes only ${SESSION_PATH}.`, status: 404 };
    return { cardId: null, target: new URL(`${scheme}://${cardId}${SESSION_PATH}${url.search}`) };
  }
  const peer = reach.get(cardId as CardId);
  if (peer === null) return { error: `this machine reaches no card ${cardId}.`, status: 403 };
  // `http` is for tests only (`LinkOptions.scheme`): their peers listen on a loopback port.
  const testPeer = scheme === "http" && peer.address.startsWith("127.0.0.1:");
  if (!HOSTNAME.test(peer.address) && !testPeer)
    return {
      error: `the card ${peer.cardId} has the address ${peer.address}, which is no hostname.`,
      status: 502,
    };
  let target: URL;
  try {
    target = new URL(`${scheme}://${peer.address}/${rest.join("/")}${url.search}`);
  } catch {
    return { error: `${url.pathname} makes no URL.`, status: 400 };
  }
  // A path cannot change the host: the proxy reaches only the card's own address.
  if (target.host !== peer.address) return { error: `${url.pathname} leaves ${peer.address}.`, status: 400 };
  return { cardId: peer.cardId, target };
}

/** K-1610: a tool name for History: one word of at most 100 characters, else none. */
export const auditName = (value: string | readonly string[] | undefined): string | null =>
  typeof value === "string" &&
  value !== "" &&
  value.length <= 100 &&
  value.trim() === value &&
  !value.includes(" ")
    ? value
    : null;

const setsAccessSession = (cookie: string) => cookie.trimStart().startsWith("CF_Authorization=");

/** The cookies of a `Cookie` header without `CF_Authorization`, or null when none is left. */
export function withoutAccessCookie(cookie: string): string | null {
  const kept = cookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "" && !part.startsWith("CF_Authorization="));
  return kept.length > 0 ? kept.join("; ") : null;
}

/**
 * The headers that go on: never the caller's own Access headers or session cookie, nor the headers of one hop. The
 * machine token goes last, so the peer sees this machine and nothing else.
 */
export function linkHeaders(rawHeaders: readonly string[], token: LinkToken): Array<[string, string]> {
  const headers: Array<[string, string]> = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    const value = rawHeaders[index + 1]!;
    const lower = name.toLowerCase();
    if (lower.startsWith("cf-access-") || lower === AUDIT_HEADER || HOP_HEADERS.has(lower)) continue;
    if (lower === "cookie") {
      const kept = withoutAccessCookie(value);
      if (kept) headers.push([name, kept]);
      continue;
    }
    headers.push([name, value]);
  }
  headers.push(["CF-Access-Client-Id", token.clientId], ["CF-Access-Client-Secret", token.clientSecret]);
  return headers;
}

async function forwardBody(body: AsyncIterable<Uint8Array>, response: Writable, signal: AbortSignal) {
  for await (const chunk of body) if (!response.write(chunk)) await once(response, "drain", { signal });
  response.end();
}

export interface LinkOptions {
  readonly reach: ReachTable;
  readonly token: () => LinkToken | null;
  readonly log: (text: string) => void;
  /** The zone of session hosts, from the last `accepted`; null before the first. */
  readonly zone?: () => string | null;
  /** K-1610: each forwarded call with its tool name (or `METHOD:/path`) and its status, 0 when the link failed. */
  readonly audit?: (cardId: CardId, name: string, status: number) => void;
  /** `http` only in tests. */
  readonly scheme?: "https" | "http";
}

const isPipe = (path: string) => path.startsWith("\\\\.\\pipe\\");

/**
 * Serves the link proxy on a Unix socket (mode 0600 in the daemon's private folder by default, or mode 0660 in the
 * group socket folder when `access` enables group plugins) or a Windows named pipe (which gives access only to its
 * owner, SYSTEM and Administrators). A `node:net` listener takes each connection and gives it to the HTTP server,
 * which never listens itself, so the same code serves a pipe. Known limit: in 0660 mode, file mode and group
 * membership are the gate (no K-701 peer uid check).
 */
export function serveLinks(
  path: string,
  options: LinkOptions,
  access: SocketAccess = OWNER_ONLY,
): Promise<{ readonly stop: () => void }> {
  const scheme = options.scheme ?? "https";
  const refuse = (response: ServerResponse, status: number, error: string) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error }));
  };
  const forward = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://link");
    const found = linkTarget(options.reach, url, scheme, options.zone?.() ?? null);
    if ("error" in found) return refuse(response, found.status, found.error);
    const token = options.token();
    if (!token) return refuse(response, 503, "the daemon has no machine token.");
    const method = request.method ?? "GET";
    // A call without a valid tool name goes to History under its method and path, never its query.
    const rest = url.pathname.split("/").slice(2).join("/");
    const name = auditName(request.headers[AUDIT_HEADER]) ?? `${method}:/${rest}`.slice(0, 100);
    const audit = (status: number) => {
      if (found.cardId !== null) options.audit?.(found.cardId, name, status);
    };
    const controller = new AbortController();
    const cancel = () => {
      if (!response.writableFinished) controller.abort();
    };
    response.once("close", cancel);
    try {
      const answer = await fetch(found.target, {
        method,
        headers: linkHeaders(request.rawHeaders, token),
        redirect: "manual",
        signal: controller.signal,
        // The bytes go on as the peer sends them, so a compressed answer keeps its own encoding header.
        decompress: false,
        ...(method === "GET" || method === "HEAD"
          ? {}
          : { body: Readable.toWeb(request) as ReadableStream, duplex: "half" }),
      } as RequestInit);
      const headers: Array<[string, string]> = [];
      for (const [header, value] of answer.headers)
        if (header !== "set-cookie" && !HOP_HEADERS.has(header)) headers.push([header, value]);
      for (const cookie of answer.headers.getSetCookie())
        if (!setsAccessSession(cookie)) headers.push(["set-cookie", cookie]);
      response.writeHead(answer.status, headers.flat());
      audit(answer.status);
      if (answer.body) await forwardBody(answer.body, response, controller.signal);
      else response.end();
    } catch (error) {
      if (!response.headersSent) audit(0);
      if (!controller.signal.aborted) {
        options.log(`link: ${found.target.host} failed: ${errorText(error)}`);
        if (response.headersSent) response.destroy();
        else refuse(response, 502, "the link to the other machine failed.");
      }
    } finally {
      response.off("close", cancel);
    }
  };
  const server = createServer((request, response) => void forward(request, response));
  server.on("upgrade", (request: IncomingMessage, client: Socket, head: Buffer) => {
    const found = linkTarget(
      options.reach,
      new URL(request.url ?? "/", "http://link"),
      scheme,
      options.zone?.() ?? null,
    );
    const token = options.token();
    if ("error" in found || !token) {
      client.end(`HTTP/1.1 ${"error" in found ? found.status : 503} Refused\r\nConnection: close\r\n\r\n`);
      return;
    }
    const { target } = found;
    const port = Number(target.port || (scheme === "https" ? 443 : 80));
    const upstream =
      scheme === "https"
        ? connectTls({ host: target.hostname, port, servername: target.hostname })
        : connectTcp({ host: target.hostname, port });
    upstream.once(scheme === "https" ? "secureConnect" : "connect", () => {
      const lines = [
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        "Connection: Upgrade",
      ];
      for (const [header, value] of linkHeaders(request.rawHeaders, token)) lines.push(`${header}: ${value}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      tunnelAnswer(upstream, client);
      client.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on("error", (error: Error) => {
      options.log(`link: ${target.host} failed: ${errorText(error)}`);
      close();
    });
    client.on("error", close);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  const listener = createListener((socket) => {
    // A connection that never sends a byte holds a pipe instance for nothing.
    const quiet = setTimeout(() => socket.destroy(), LINK_FIRST_BYTE_MS);
    socket.once("data", () => clearTimeout(quiet));
    socket.on("close", () => clearTimeout(quiet));
    socket.on("error", () => socket.destroy());
    server.emit("connection", socket);
  });
  listener.maxConnections = LINK_CONNECTIONS;
  if (!isPipe(path)) rmSync(path, { force: true });
  return new Promise((resolve, reject) => {
    listener.once("error", reject);
    // Bind synchronously under umask 0077 and restore immediately so umask never spans async work.
    const prevUmask = !isPipe(path) && process.platform !== "win32" ? process.umask(0o077) : null;
    try {
      listener.listen(path, () => {
        if (!isPipe(path)) {
          try {
            chmodSync(path, 0o600);
            if (access.group !== null) chownSync(path, process.getuid?.() ?? -1, access.group);
            if (access.mode !== 0o600) chmodSync(path, access.mode);
          } catch (error) {
            listener.close();
            server.close();
            rmSync(path, { force: true });
            reject(error);
            return;
          }
        }
        resolve({
          stop: () => {
            listener.close();
            server.close();
          },
        });
      });
    } finally {
      if (prevUmask !== null) process.umask(prevUmask);
    }
  });
}

/** The answer head of an upgrade goes back without an Access session cookie; the bytes after it go on as they come. */
function tunnelAnswer(upstream: Socket, client: Socket) {
  let head = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    upstream.off("data", onData);
    const lines = head
      .subarray(0, end)
      .toString("latin1")
      .split("\r\n")
      .filter((line) => !(line.toLowerCase().startsWith("set-cookie:") && setsAccessSession(line.slice(11))));
    client.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
    const rest = head.subarray(end + 4);
    if (rest.length > 0) client.write(rest);
    upstream.pipe(client);
  };
  upstream.on("data", onData);
}
