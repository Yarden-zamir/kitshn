// The direct path (docs/v3/architecture.md section 3, K-1609): the link proxy. A local plugin such as T3 reaches a card on another
// machine through this daemon, which adds the machine's Access service token. The plugin holds no credential.
// A request to `/<cardId>/<path>` goes to `https://<address of the card>/<path>`, only for a card in the reach list
// that the Worker pushed. HTTP streams both ways; a WebSocket upgrade becomes a byte tunnel. Ported from the K-1609
// proxy of kitshn 2, with the card id in place of `<provider>/<machine id>`. The loopback mesh (mesh.ts) forwards with
// the same listener, by the Host `<slug>.kitshn.localhost` in place of the first path segment.
// A Session (section 3) goes through it too: `/<placeId>/session?pass=<id>` reaches the session host of that machine,
// so an agent with no machine token opens Sessions. Access sees this machine; the Pass decides.
import type { CardId } from "@kitshn/core/client";
import { SESSION_PATH, sessionHostname } from "@kitshn/core/client";
import { once } from "node:events";
import { chmodSync, chownSync, rmSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from "node:http";
import {
  type Server as NetServer,
  type Socket,
  connect as connectTcp,
  createServer as createListener,
} from "node:net";
import { Readable, type Writable } from "node:stream";
import { connect as connectTls } from "node:tls";
import { type Lasting, Requests, goes, isLeaving, stream, listen } from "../kept.ts";
import { connectSafeUnixSocket, safeUnixAgent } from "./apphost.ts";
import { HOSTNAME, type Peer } from "./protocol.ts";
import type { Until } from "./opening.ts";
import { errorText } from "./run.ts";
import type { Passes } from "./session-health.ts";
import { OWNER_ONLY, type SocketAccess } from "./socket.ts";
import type { TlsHelper } from "./tls-helper.ts";

/** The peer cards that this machine reaches, as the Worker pushed them. */
export class ReachTable {
  #peers = new Map<CardId, Peer>();
  readonly #listeners = new Set<(peers: readonly Peer[]) => void>();

  /** Nobody knows the peers before the first policy (policy.ts), and an empty list would read like the truth. */
  constructor(public authority: () => boolean = () => false) {}

  /** Replaces the list and tells the listeners when it changed. */
  replace(peers: readonly Peer[]) {
    const before = JSON.stringify([...this.#peers.values()]);
    this.#peers = new Map(peers.map((peer) => [peer.cardId, peer]));
    const now = [...this.#peers.values()];
    if (JSON.stringify(now) !== before || !this.authority())
      for (const listener of this.#listeners) listener(now);
  }

  list(): readonly Peer[] {
    return this.authority() ? [...this.#peers.values()] : [];
  }

  onChange(listener: (peers: readonly Peer[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get(cardId: CardId): Peer | null {
    return this.authority() ? (this.#peers.get(cardId) ?? null) : null;
  }
}

export interface LinkToken {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** K-621: at most this many connections at once, and a connection that sends nothing in this time closes. */
const LINK_CONNECTIONS = 64;
const LINK_FIRST_BYTE_MS = 30_000;

/** A request without an answer after this time asks whether its machine answers at all. */
const SILENT_MS = 5000;
/** The machine answers, so its app takes its time. */
const SLOW_MS = 60_000;
const NOTHING_THROUGH = "no answer comes through Cloudflare from the other machine.";

/** K-1610: the tool name of a forwarded call for History. The proxy reads it and never passes it on. */
export const AUDIT_HEADER = "kitshn-audit-name";

const HOP_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

/** Where a link request goes: the card (null for a Session, which History does not list) and the URL. */
export interface LinkFound {
  readonly cardId: CardId | null;
  readonly target: URL;
  /** The `Origin` that the target gets in place of the caller's, when the caller sent one (the loopback mesh). */
  readonly origin?: string;
  /**
   * A card of this same machine (the loopback mesh): the request goes to its loopback port, or to `unix` when set, and
   * never carries the machine token.
   */
  readonly local?: { readonly unix?: string };
  /** A `proxy` peer: the caller's `Authorization` and `Cookie` never reach it (the proxy adds its own secrets). */
  readonly proxy?: true;
  /**
   * Headers that kitshn adds after the caller's, such as the signed `X-Kitshn-Card-Call` of a Compose card's own proxy
   * bridge (mesh.ts). A caller's header of the same name never goes on.
   */
  readonly extraHeaders?: ExtraHeaders;
}

/** Headers of a forward that kitshn adds itself, or a function that signs them for each request. */
export type ExtraHeaders =
  | Readonly<Record<string, string>>
  | (() => Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>>);

const extraHeadersOf = async (extra: ExtraHeaders | undefined): Promise<Readonly<Record<string, string>>> =>
  extra === undefined ? {} : typeof extra === "function" ? await extra() : extra;

/** Why a link request goes nowhere: the HTTP status and the error text of the answer. */
export interface LinkRefusal {
  readonly error: string;
  readonly status: number;
  /** An app of this machine named no address yet. After a start it still does, so a request waits for that. */
  readonly early?: true;
}

/**
 * Where a request to `/<cardId>/<path>` goes, or why it cannot (`peerTarget`). A first segment with the
 * session path after a place id that is no peer goes to the session host of that place (`sessionHostname` in the zone).
 * Never throws: both the HTTP and the WebSocket path answer a refusal.
 */
export function linkTarget(
  reach: ReachTable,
  url: URL,
  scheme: "https" | "http",
  zone: string | null = null,
): LinkFound | LinkRefusal {
  if (!reach.authority()) return { error: "Machine policy expired.", status: 403 };
  const [, cardId = "", ...rest] = url.pathname.split("/");
  const peer = reach.get(cardId as CardId);
  if (peer === null && `/${rest.join("/")}` === SESSION_PATH) {
    const host = zone === null ? null : sessionHostname(cardId, zone);
    if (host === null) return { error: `the place ${cardId} has no session host.`, status: 403 };
    return { cardId: null, target: new URL(`${scheme}://${host}${SESSION_PATH}${url.search}`) };
  }
  if (peer === null) return { error: `this machine reaches no card ${cardId}.`, status: 403 };
  return peerTarget(peer, `/${rest.join("/")}${url.search}`, scheme);
}

/** The kitshn route of an `endpoint` card on the admin host (packages/edge/src/v3/plugins/proxy.ts). */
export const proxyBase = (cardId: string) => `/proxy/${cardId}`;

/**
 * The host and the base path of a peer address, or null. A card's own exposure is a bare `host`; only an `endpoint`
 * card has `<admin host>/endpoint/<its card id>`, and no other path counts. `http` is for tests only
 * (`LinkOptions.scheme`): their peers listen on a loopback port.
 */
export function peerAddress(
  peer: Peer,
  scheme: "https" | "http",
): { readonly host: string; readonly base: string } | null {
  const slash = peer.address.indexOf("/");
  const host = slash < 0 ? peer.address : peer.address.slice(0, slash);
  const base = slash < 0 ? "" : peer.address.slice(slash);
  const testPeer = scheme === "http" && host.startsWith("127.0.0.1:");
  if (!HOSTNAME.test(host) && !testPeer) return null;
  return base === "" || ((peer.capabilities ?? []).includes("proxy") && base === proxyBase(peer.cardId))
    ? { host, base }
    : null;
}

/**
 * The URL of `pathAndSearch` on the address of `peer`. The address must be a bare hostname (no scheme, port, user or
 * space), or the endpoint route of an `endpoint` card (`peerAddress`), and the path can change neither the host nor
 * leave that route, so the machine's credentials reach only the card's own address.
 */
export function peerTarget(
  peer: Peer,
  pathAndSearch: string,
  scheme: "https" | "http",
): LinkFound | LinkRefusal {
  if (peer.capabilities?.includes("place") && pathAndSearch.split("?")[0] !== SESSION_PATH)
    return { error: "A machine endpoint accepts only Sessions.", status: 403 };
  const address = peerAddress(peer, scheme);
  if (address === null)
    return {
      error: `the card ${peer.cardId} has the address ${peer.address}, which is no hostname.`,
      status: 502,
    };
  const { host, base } = address;
  let target: URL;
  try {
    target = new URL(`${scheme}://${host}${base}${pathAndSearch}`);
  } catch {
    return { error: `${pathAndSearch} makes no URL.`, status: 400 };
  }
  const inside = base === "" || target.pathname === base || target.pathname.startsWith(`${base}/`);
  if (target.host !== host || !inside)
    return { error: `${pathAndSearch} leaves ${peer.address}.`, status: 400 };
  return {
    cardId: peer.cardId,
    target,
    ...((peer.capabilities ?? []).includes("proxy") ? { proxy: true } : {}),
  };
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

/** Request headers that a `proxy` peer never gets from the caller: the proxy injects its own credentials. */
const PROXY_DROPPED: ReadonlySet<string> = new Set(["authorization", "cookie"]);

/**
 * The headers that go on: never the caller's own Access headers or session cookie, nor the headers of one hop. A
 * `proxy` peer gets no `Authorization` or `Cookie` of the caller. The extra headers of kitshn (`extraHeaders`) replace
 * any of the caller's of the same name, and the machine token goes last, so the peer sees this machine and nothing else.
 */
export function linkHeaders(
  rawHeaders: readonly string[],
  token: LinkToken | null,
  origin?: string,
  drop?: (lowerName: string) => boolean,
  options: { readonly proxy?: boolean; readonly extraHeaders?: Readonly<Record<string, string>> } = {},
): Array<[string, string]> {
  const headers: Array<[string, string]> = [];
  const extra = Object.entries(options.extraHeaders ?? {});
  const replaced = new Set(extra.map(([name]) => name.toLowerCase()));
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    const value = rawHeaders[index + 1]!;
    const lower = name.toLowerCase();
    if (
      lower.startsWith("cf-access-") ||
      lower === AUDIT_HEADER ||
      HOP_HEADERS.has(lower) ||
      replaced.has(lower) ||
      (options.proxy === true && PROXY_DROPPED.has(lower)) ||
      drop?.(lower) === true
    )
      continue;
    if (lower === "cookie") {
      const kept = withoutAccessCookie(value);
      if (kept) headers.push([name, kept]);
      continue;
    }
    headers.push([name, lower === "origin" && origin !== undefined ? origin : value]);
  }
  for (const [name, value] of extra) headers.push([name, value]);
  if (token !== null)
    headers.push(["CF-Access-Client-Id", token.clientId], ["CF-Access-Client-Secret", token.clientSecret]);
  return headers;
}

async function forwardBody(body: AsyncIterable<Uint8Array>, response: Writable, signal: AbortSignal) {
  for await (const chunk of body) if (!response.write(chunk)) await once(response, "drain", { signal });
  response.end();
}

export interface LinkOptions {
  readonly reach: ReachTable;
  readonly watchGrants?: (changed: () => void) => () => void;
  readonly token: () => LinkToken | null;
  readonly log: (text: string) => void;
  /** The zone of session hosts, from the last `accepted`; null before the first. */
  readonly zone?: () => string | null;
  /** K-1610: each forwarded call with its tool name (or `METHOD:/path`) and its status, 0 when the link failed. */
  readonly audit?: (cardId: CardId, name: string, status: number) => void;
  /** Whether a machine answers through its tunnel now (`largePasses`). */
  readonly through?: (machineId: string) => Promise<Passes>;
  /** Tests make `SILENT_MS` short. */
  readonly silentMs?: number;
  /** `http` only in tests. */
  readonly scheme?: "https" | "http";
  /** More request headers that never go on, by their lowercase name (a card's own mesh socket drops `cf-*`). */
  readonly dropHeader?: (lowerName: string) => boolean;
  /**
   * K-701: whether a new connection may talk to the listener at all, or why not. A refused connection gets HTTP 403 and
   * closes before any byte of it is read (the loopback mesh checks the OS user of the caller on Linux).
   */
  readonly admit?: (socket: Socket) => string | null;
  /** Lets a request wait for the first policy and for a local app after a start (opening.ts). */
  readonly until?: Until;
  /** Holds the TLS of a stream to another machine, so that it goes on over an update. */
  readonly helper?: Pick<TlsHelper, "open" | "idOf" | "goesOn">;
}

const isPipe = (path: string) => path.startsWith("\\\\.\\pipe\\");

/**
 * Serves the link proxy on a Unix socket (mode 0600 in the daemon's private folder by default, or mode 0660 in the
 * group socket folder when `access` enables group plugins) or a Windows named pipe (which gives access only to its
 * owner, SYSTEM and Administrators), with the forwarding of `linkListener`. Known limit: in 0660 mode, file mode and
 * group membership are the gate (no K-701 peer uid check).
 */
export function serveLinks(
  path: string,
  options: LinkOptions,
  access: SocketAccess = OWNER_ONLY,
): Promise<{ readonly stop: () => void }> {
  const scheme = options.scheme ?? "https";
  const { listener, lasting, stop } = linkListener(
    (request) => linkTarget(options.reach, requestUrl(request), scheme, options.zone?.() ?? null),
    options,
  );
  return new Promise((resolve, reject) => {
    // Bind synchronously under umask 0077 and restore immediately so umask never spans async work.
    const prevUmask = !isPipe(path) && process.platform !== "win32" ? process.umask(0o077) : null;
    try {
      listen(listener, { path }, lasting).then(() => {
        if (!isPipe(path)) {
          try {
            chmodSync(path, 0o600);
            if (access.group !== null) chownSync(path, process.getuid?.() ?? -1, access.group);
            if (access.mode !== 0o600) chmodSync(path, access.mode);
          } catch (error) {
            stop();
            rmSync(path, { force: true });
            reject(error);
            return;
          }
        }
        resolve({ stop });
      }, reject);
    } finally {
      if (prevUmask !== null) process.umask(prevUmask);
    }
  });
}

/** The URL of a request on a link listener; only its path and query count. */
export const requestUrl = (request: IncomingMessage) => new URL(request.url ?? "/", "http://link");

/**
 * Where one request goes: a target to forward to, a refusal, or a `reply` that the listener answers itself with
 * HTTP 200 and JSON (a WebSocket upgrade gets a refusal in its place).
 */
/** A request that the daemon answers itself, such as a signal of an app on its card's mesh socket (app-events.ts). */
export interface LinkHandled {
  readonly handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
}

export type LinkResolve = (
  request: IncomingMessage,
) => LinkFound | LinkRefusal | LinkHandled | { readonly reply: unknown };

/** What `resolve` reads of a request to find its way (mesh.ts `fromOtherSite`), and no login. */
type RouteRequest = Pick<IncomingMessage, "method" | "url" | "headers">;
const ROUTE_HEADERS = ["host", "origin", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"] as const;
interface LinkRoute {
  readonly cardId: CardId | null;
  readonly href: string;
  readonly unix: string | null;
}
const routeOf = ({ cardId, target, local }: LinkFound): LinkRoute => ({
  cardId,
  href: target.href,
  unix: local?.unix ?? null,
});
/** What the next version needs to know of a stream (kept.ts). */
interface LinkStream {
  readonly request: RouteRequest;
  readonly route: LinkRoute;
  /** Its name in the TLS helper. */
  readonly helped: string | undefined;
}
const streamOf = (
  { method, url, headers }: IncomingMessage,
  found: LinkFound,
  helped: string | undefined,
): LinkStream => ({
  helped,
  request: {
    method,
    url,
    headers: Object.fromEntries(
      ROUTE_HEADERS.flatMap((name) => (headers[name] ? [[name, headers[name]]] : [])),
    ),
  },
  route: routeOf(found),
});

/**
 * The listener of the link proxy: `serveLinks` and the loopback mesh (mesh.ts) differ only in where they listen and
 * how `resolve` finds the target. It forwards HTTP as streams both ways and a WebSocket upgrade as a byte tunnel,
 * with the machine token of `options` (`linkHeaders`), K-621 limits on connections and on a quiet connection, and
 * K-1610 audit of each forwarded call. A `node:net` listener takes each connection and gives it to the HTTP server,
 * which never listens itself, so the same code serves a pipe, a Unix socket and a TCP port. `close` stops both.
 */
export function linkListener(
  resolve: LinkResolve,
  options: LinkOptions,
): { readonly listener: NetServer; readonly lasting: Lasting; readonly stop: () => void } {
  const refuse = (response: ServerResponse, status: number, error: string) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error }));
  };
  const isEarly = (request: IncomingMessage) => {
    try {
      return "early" in resolve(request);
    } catch {
      return false;
    }
  };
  /** Waits for the first policy, and for the app behind it, as the tunnel gate does. False: the caller left. */
  const opened = async (request: IncomingMessage) => {
    const { socket } = request;
    await options.until?.(() => socket.destroyed || (options.reach.authority() && !isEarly(request)));
    return !socket.destroyed;
  };
  const active = new Set<() => void>();
  const leadsTo = (request: RouteRequest, route: LinkRoute) => {
    try {
      const next = resolve(request as IncomingMessage);
      return "target" in next && JSON.stringify(routeOf(next)) === JSON.stringify(route);
    } catch {
      // The old route is no longer usable.
      return false;
    }
  };
  const watch = (request: RouteRequest, route: LinkRoute, close: () => void) => {
    const check = () => {
      if (!leadsTo(request, route)) close();
    };
    active.add(check);
    return () => active.delete(check);
  };
  /**
   * #964: ends a request that gets no answer, once its machine gives none either, twice in a row. An app may think for
   * minutes, so silence alone ends nothing. Returns what stops the watch: the first byte of the answer, or the end.
   */
  const whileSilent = ({ cardId, target, proxy, local }: LinkFound, giveUp: () => void) => {
    const { through, silentMs = SILENT_MS } = options;
    const machineId = cardId === null || proxy || local ? undefined : options.reach.get(cardId)?.machineId;
    if (through === undefined || machineId === undefined) return () => {};
    const began = performance.now();
    let over = false;
    const look = async () => {
      const lost = (await through(machineId)) === "no" && (over || (await through(machineId)) === "no");
      if (over) return;
      if (!lost) {
        timer = setTimeout(look, SLOW_MS);
        return;
      }
      over = true;
      options.log(`link: ${target.host} failed: ${NOTHING_THROUGH}`);
      giveUp();
    };
    let timer = setTimeout(look, silentMs);
    return (left = false) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      const waited = performance.now() - began;
      // Many callers leave before the look ends, and nothing else would say that they got nothing.
      if (left && waited >= silentMs)
        options.log(
          `link: ${target.host} gave no answer in ${Math.round(waited / 1000)} s, and the caller left`,
        );
    };
  };
  const forward = async (request: IncomingMessage, response: ServerResponse) => {
    if (!(await opened(request))) return;
    let found: ReturnType<LinkResolve>;
    try {
      found = resolve(request);
    } catch {
      return refuse(response, 400, "malformed request.");
    }
    if ("reply" in found) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(found.reply));
      return;
    }
    if ("error" in found) return refuse(response, found.status, found.error);
    if ("handle" in found) {
      try {
        await found.handle(request, response);
      } catch (error) {
        options.log(`link: ${request.url ?? "/"} failed: ${errorText(error)}`);
        if (response.headersSent) response.destroy();
        else refuse(response, 500, "the daemon failed to answer.");
      }
      return;
    }
    // A card of this machine gets no machine token: it needs no Access login, and a local app must never read it.
    const token = found.local === undefined ? options.token() : null;
    if (found.local === undefined && !token) return refuse(response, 503, "the daemon has no machine token.");
    const method = request.method ?? "GET";
    // A call without a valid tool name goes to History under its method and path, never its query.
    const rawAudit = options.dropHeader?.(AUDIT_HEADER) === true ? undefined : request.headers[AUDIT_HEADER];
    const name = auditName(rawAudit) ?? `${method}:${found.target.pathname}`.slice(0, 100);
    const audit = (status: number) => {
      if (found.cardId !== null) options.audit?.(found.cardId, name, status);
    };
    const controller = new AbortController();
    const answered = whileSilent(found, () => {
      audit(0);
      refuse(response, 504, NOTHING_THROUGH);
      controller.abort();
    });
    const cancel = () => {
      if (response.writableFinished) return;
      answered(true);
      controller.abort();
    };
    const done = watch(request, routeOf(found), () => {
      controller.abort();
      response.destroy();
    });
    response.once("close", cancel);
    try {
      const extraHeaders = await extraHeadersOf(found.extraHeaders);
      const reqHeaders = linkHeaders(request.rawHeaders, token, found.origin, options.dropHeader, {
        proxy: found.proxy === true,
        extraHeaders,
      });
      // The whole body goes on as it is, and an upload to a Site must say its length.
      const length = request.headers["content-length"];
      if (length !== undefined && method !== "GET" && method !== "HEAD")
        reqHeaders.push(["Content-Length", length]);
      if (found.local?.unix !== undefined) {
        const unixSocket = await connectSafeUnixSocket(found.local.unix);
        await new Promise<void>((resolveReq, rejectReq) => {
          const outHeaders: Record<string, string | string[]> = {};
          for (const [header, value] of reqHeaders) {
            const existing = outHeaders[header];
            if (existing === undefined) outHeaders[header] = value;
            else if (Array.isArray(existing)) existing.push(value);
            else outHeaders[header] = [existing, value];
          }
          const upstream = httpRequest(
            {
              method,
              path: `${found.target.pathname}${found.target.search}`,
              headers: outHeaders,
              agent: safeUnixAgent(unixSocket),
            },
            (answer) => {
              const headers: Array<[string, string]> = [];
              for (let i = 0; i + 1 < answer.rawHeaders.length; i += 2) {
                const name = answer.rawHeaders[i]!;
                const value = answer.rawHeaders[i + 1]!;
                const lower = name.toLowerCase();
                if (lower === "set-cookie") {
                  if (!setsAccessSession(value)) headers.push([name, value]);
                } else if (!HOP_HEADERS.has(lower)) {
                  headers.push([name, value]);
                }
              }
              const status = answer.statusCode ?? 502;
              response.writeHead(status, headers.flat());
              audit(status);
              answer.on("error", (err) => rejectReq(err));
              answer.on("end", () => resolveReq());
              answer.pipe(response);
            },
          );
          const onAbort = () => {
            upstream.destroy();
            unixSocket.destroy();
            resolveReq();
          };
          controller.signal.addEventListener("abort", onAbort, { once: true });
          upstream.on("error", (err) => {
            controller.signal.removeEventListener("abort", onAbort);
            unixSocket.destroy();
            rejectReq(err);
          });
          upstream.on("close", () => controller.signal.removeEventListener("abort", onAbort));
          if (method === "GET" || method === "HEAD") upstream.end();
          else request.pipe(upstream);
        });
      } else {
        const answer = await fetch(found.target, {
          method,
          headers: reqHeaders,
          redirect: "manual",
          signal: controller.signal,
          // The bytes go on as the peer sends them, so a compressed answer keeps its own encoding header.
          decompress: false,
          ...(method === "GET" || method === "HEAD"
            ? {}
            : { body: Readable.toWeb(request) as ReadableStream, duplex: "half" }),
        } as RequestInit);
        answered();
        const headers: Array<[string, string]> = [];
        for (const [header, value] of answer.headers)
          if (header !== "set-cookie" && !HOP_HEADERS.has(header)) headers.push([header, value]);
        for (const cookie of answer.headers.getSetCookie())
          if (!setsAccessSession(cookie)) headers.push(["set-cookie", cookie]);
        response.writeHead(answer.status, headers.flat());
        audit(answer.status);
        if (answer.body) await forwardBody(answer.body, response, controller.signal);
        else response.end();
      }
    } catch (error) {
      if (!response.headersSent) audit(0);
      if (!controller.signal.aborted) {
        options.log(`link: ${found.target.host} failed: ${errorText(error)}`);
        if (response.headersSent) response.destroy();
        else refuse(response, 502, "the link to the other machine failed.");
      }
    } finally {
      answered();
      done();
      response.off("close", cancel);
    }
  };
  const server = createServer((request, response) => void forward(request, response));
  const requests = new Requests(server);
  server.on("upgrade", async (request: IncomingMessage, client: Socket, head: Buffer) => {
    if (!(await opened(request))) return;
    let resolved: ReturnType<LinkResolve>;
    try {
      resolved = resolve(request);
    } catch {
      client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    const found =
      "reply" in resolved || "handle" in resolved ? { error: "no WebSocket here.", status: 400 } : resolved;
    const token = "error" in found || found.local !== undefined ? null : options.token();
    if ("error" in found || (found.local === undefined && !token)) {
      client.end(`HTTP/1.1 ${"error" in found ? found.status : 503} Refused\r\nConnection: close\r\n\r\n`);
      return;
    }
    void upgrade(request, client, head, found, token);
  });
  const upgrade = async (
    request: IncomingMessage,
    client: Socket,
    head: Buffer,
    found: LinkFound,
    token: LinkToken | null,
  ) => {
    let extraHeaders: Readonly<Record<string, string>>;
    try {
      extraHeaders = await extraHeadersOf(found.extraHeaders);
    } catch (error) {
      options.log(`link: ${found.target.host} refused: ${errorText(error)}`);
      client.end("HTTP/1.1 503 Refused\r\nConnection: close\r\n\r\n");
      return;
    }
    const { target } = found;
    const tls = target.protocol === "https:";
    const port = Number(target.port || (tls ? 443 : 80));
    const unix = found.local?.unix;
    let upstream: Socket;
    let helped = false;
    if (unix !== undefined) {
      try {
        upstream = await connectSafeUnixSocket(unix);
      } catch (error) {
        options.log(`link: ${target.host} refused: ${errorText(error)}`);
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        return;
      }
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
    } else {
      let through: Socket | null = null;
      try {
        if (tls) through = (await options.helper?.open(target.hostname, port)) ?? null;
      } catch (error) {
        options.log(`link: ${target.host} failed: ${errorText(error)}`);
        const reason = JSON.stringify({ error: `the link to the other machine failed: ${errorText(error)}` });
        client.end(
          `HTTP/1.1 502 Bad Gateway\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(reason)}\r\nConnection: close\r\n\r\n${reason}`,
        );
        return;
      }
      // The access can end while the helper connects, and nobody watches the stream yet.
      if (client.destroyed || !leadsTo(request, routeOf(found))) {
        through?.destroy();
        client.destroy();
        return;
      }
      helped = through !== null;
      upstream =
        through ??
        (tls
          ? connectTls({ host: target.hostname, port, servername: target.hostname })
          : connectTcp({ host: target.hostname, port }));
    }
    const sendUpgrade = () => {
      const lines = [
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        "Connection: Upgrade",
      ];
      for (const [header, value] of linkHeaders(request.rawHeaders, token, found.origin, options.dropHeader, {
        proxy: found.proxy === true,
        extraHeaders,
      }))
        lines.push(`${header}: ${value}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      const answered = whileSilent(found, () => {
        const body = JSON.stringify({ error: NOTHING_THROUGH });
        client.end(
          `HTTP/1.1 504 Gateway Timeout\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        upstream.destroy();
      });
      client.once("close", () => answered(true));
      upstream.once("data", () => answered());
      tunnelAnswer(upstream, client, () => {
        client.unpipe(upstream);
        if (!tls || helped)
          return stream(listener, streamOf(request, found, options.helper?.idOf(upstream)), client, upstream);
        // Its keys are in this process, so it ends with this version.
        requests.streams(client);
        client.pipe(upstream).pipe(client);
      });
      client.pipe(upstream);
      upstream.resume();
    };
    if (unix !== undefined || helped) sendUpgrade();
    else upstream.once(tls ? "secureConnect" : "connect", sendUpgrade);
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    const done = watch(request, routeOf(found), close);
    client.once("close", done);
    upstream.on("error", (error: Error) => {
      options.log(`link: ${target.host} failed: ${errorText(error)}`);
      close();
    });
    client.on("error", close);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  };
  /** A stream of the version before goes on if its request still leads to the same place. */
  const resume = async (passed: LinkStream, client: Socket, upstream: Socket) => {
    const { request, route, helped } = passed;
    if (helped !== undefined) options.helper?.goesOn(helped, upstream);
    clients.add(client);
    client.once("close", () => clients.delete(client));
    await options.until?.(() => client.destroyed || leadsTo(request, route));
    if (!leadsTo(request, route)) return client.destroy();
    client.once(
      "close",
      watch(request, route, () => client.destroy()),
    );
    stream(listener, passed, client, upstream);
  };
  const clients = new Set<Socket>();
  const admit = (socket: Socket): string | null => {
    if (options.admit === undefined) return null;
    try {
      return options.admit(socket);
    } catch (error) {
      return `the caller could not be checked: ${errorText(error)}`;
    }
  };
  const listener = createListener((socket) => {
    const refused = admit(socket);
    if (refused !== null) {
      const body = JSON.stringify({ error: refused });
      socket.on("error", () => socket.destroy());
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }
    clients.add(socket);
    // A connection that never sends a byte holds a pipe instance for nothing.
    const quiet = setTimeout(() => socket.destroy(), LINK_FIRST_BYTE_MS);
    socket.once("data", () => clearTimeout(quiet));
    socket.on("close", () => {
      clearTimeout(quiet);
      clients.delete(socket);
    });
    socket.on("error", () => socket.destroy());
    server.emit("connection", socket);
  });
  listener.maxConnections = LINK_CONNECTIONS;
  // Existing streams also carry authority. Drop them on a reach or per-card grant change.
  const disconnect = () => {
    for (const check of active) check();
  };
  const offReach = options.reach.onChange(disconnect);
  const offGrants = options.watchGrants?.(disconnect);
  const stop = () => {
    offReach();
    offGrants?.();
    for (const socket of clients) if (!goes(socket)) socket.destroy();
    clients.clear();
    if (!isLeaving()) {
      server.closeAllConnections?.();
      // It never listened, but it closes the connections that rest, also those that go along.
      server.close();
    }
    listener.close();
  };
  return { listener, lasting: { requests, resume }, stop };
}

/** The answer head of an upgrade goes back without an Access session cookie; the bytes after it go on as they come. */
function tunnelAnswer(upstream: Socket, client: Socket, open: () => void) {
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
    open();
  };
  upstream.on("data", onData);
}
