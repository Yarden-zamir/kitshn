// The loopback mesh: a browser, CLI or script on this machine reaches a peer card (the reach list of link.ts) at
// `http://<slug>.kitshn.localhost:<port>`. Every `*.localhost` name resolves to loopback with no setup (RFC 6761), so
// this needs no root, no hosts file and no mDNS. For a peer on another machine the daemon adds the machine's Access
// token, as link.sock does, with the same forwarding (`linkListener`). A peer on this same machine (`local`) goes
// straight to its loopback port or Unix socket, with no token and no Cloudflare in between. Sessions stay on link.sock
// only: the mesh reaches peers of the reach list and nothing else.
import type { CardId, UidCheckMode } from "@kitshn/core/client";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { endianness } from "node:os";
import { basename, join } from "node:path";
import { listen } from "../kept.ts";
import { APP_EVENT_PATH, type AppEvents } from "./app-events.ts";
import { meshSocketFolder, meshSocketOf, prepareMeshFolder, safeUnixSocketPath } from "./apphost.ts";
import type { GrantTable } from "./grants.ts";
import {
  type LinkFound,
  type LinkOptions,
  type LinkRefusal,
  type ReachTable,
  linkListener,
  peerTarget,
  requestUrl,
  peerAnswers,
} from "./link.ts";
import { HOSTNAME, type MeshRoute, type Peer, type Service } from "./protocol.ts";
import { errorText } from "./run.ts";

// ── K-701: the OS user of a loopback caller (Linux) ──────────────────────────
//
// Any OS user of the machine may connect to a loopback port, and the mesh adds the machine token. On Linux the daemon
// finds the caller's own socket in `/proc/net/tcp` or `/proc/net/tcp6` and serves only its own OS user, with no FFI.
// It reads the client-side row only: local address = the caller's address and port, remote address = the listener's.
// The listener's own accepted row (the same pair reversed) belongs to the daemon, so it would pass every caller. Known
// limit: a container of the same user or a rootless Docker port forwarder runs as this user too, so it passes.

/** How the UID check reads the kernel's TCP tables; tests give their own. */
export interface ProcNet {
  readonly platform: NodeJS.Platform;
  /** Reads a file such as `/proc/net/tcp`; throws as `readFileSync` does. */
  readonly read: (path: string) => string;
  /** The OS user of this daemon (`process.getuid`). */
  readonly uid: () => number | undefined;
  /** Whether the kernel writes addresses in little-endian words (the CPU byte order). */
  readonly littleEndian: boolean;
}

export const hostProcNet: ProcNet = {
  platform: process.platform,
  read: (path) => readFileSync(path, "utf8"),
  uid: () => process.getuid?.(),
  littleEndian: endianness() === "LE",
};

/** ESTABLISHED, FIN_WAIT1 and FIN_WAIT2: the states of a client socket whose connection the listener just took. */
const CLIENT_STATES: ReadonlySet<string> = new Set(["01", "04", "05"]);

function ipv4Bytes(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^[0-9]{1,3}$/.test(part) ? Number(part) : -1));
  return bytes.every((byte) => byte >= 0 && byte <= 255) ? bytes : null;
}

function ipv6Bytes(text: string): number[] | null {
  const address = text.split("%")[0] ?? "";
  let head = address;
  let tail: number[] = [];
  const last = address.lastIndexOf(":");
  if (last >= 0 && address.slice(last + 1).includes(".")) {
    const v4 = ipv4Bytes(address.slice(last + 1));
    if (v4 === null) return null;
    tail = v4;
    head = address.slice(0, last + 1).endsWith("::") ? address.slice(0, last + 1) : address.slice(0, last);
  }
  const want = 8 - tail.length / 2;
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const left = groupsOf(halves[0] ?? "");
  const right = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  const missing = want - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right];
  if (!groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return null;
  return [
    ...groups.flatMap((group) => [Number.parseInt(group, 16) >> 8, Number.parseInt(group, 16) & 0xff]),
    ...tail,
  ];
}

/** Bytes as `/proc/net/tcp[6]` writes them: hex of each 32-bit word in the byte order of the CPU. */
function procHex(bytes: readonly number[], littleEndian: boolean): string {
  let hex = "";
  for (let at = 0; at < bytes.length; at += 4) {
    const word = bytes.slice(at, at + 4);
    for (const byte of littleEndian ? word.toReversed() : word) hex += byte.toString(16).padStart(2, "0");
  }
  return hex.toUpperCase();
}

/**
 * The forms of an address in `/proc/net/tcp` (`v4`, for an IPv4 or IPv4-mapped address) and `/proc/net/tcp6` (`v6`,
 * IPv4 as `::ffff:a.b.c.d`), or null when it is no IP address.
 */
export function procAddress(
  address: string,
  littleEndian: boolean,
): { readonly v4: string | null; readonly v6: string } | null {
  const v4 = ipv4Bytes(address);
  if (v4 !== null)
    return {
      v4: procHex(v4, littleEndian),
      v6: procHex([...Array<number>(10).fill(0), 0xff, 0xff, ...v4], littleEndian),
    };
  const v6 = ipv6Bytes(address);
  if (v6 === null) return null;
  const mapped = v6.slice(0, 10).every((byte) => byte === 0) && v6[10] === 0xff && v6[11] === 0xff;
  return { v4: mapped ? procHex(v6.slice(12), littleEndian) : null, v6: procHex(v6, littleEndian) };
}

const portHex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");

/** The OS users of the rows of a `/proc/net/tcp[6]` text whose local and remote address are these, in a client state. */
export function clientRowUids(text: string, local: string, remote: string): number[] {
  const uids: number[] = [];
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    // Require a non-zero socket inode (field 9) so orphaned FIN_WAIT sockets reporting uid 0 cannot match root.
    if (fields.length < 10 || fields[9] === "0") continue;
    if (fields[1]?.toUpperCase() !== local || fields[2]?.toUpperCase() !== remote) continue;
    if (!CLIENT_STATES.has(fields[3] ?? "")) continue;
    const uid = Number(fields[7]);
    if (Number.isSafeInteger(uid)) uids.push(uid);
  }
  return uids;
}

/** One accepted TCP connection, as the listener sees it. */
export interface LoopbackConnection {
  /** The caller: its address and port. */
  readonly remoteAddress: string | undefined;
  readonly remotePort: number | undefined;
  /** The listener: its address and port. */
  readonly localAddress: string | undefined;
  readonly localPort: number | undefined;
}

/**
 * K-701: why a loopback caller may not use the mesh, or null when it may. On Linux the caller's own socket must be in
 * `/proc/net/tcp[6]`, as the client-side row of this connection, owned by the OS user of the daemon; anything else, an
 * unreadable table included, refuses (fail closed). Elsewhere the OS gives no such table, so it allows (`unsupported`).
 */
export function peerUidProblem(connection: LoopbackConnection, proc: ProcNet = hostProcNet): string | null {
  if (proc.platform !== "linux") return null;
  const own = proc.uid();
  if (own === undefined) return "the daemon has no OS user to compare the caller with.";
  const { remoteAddress, remotePort, localAddress, localPort } = connection;
  if (
    remoteAddress === undefined ||
    remotePort === undefined ||
    localAddress === undefined ||
    localPort === undefined
  )
    return "the connection names no addresses.";
  const peer = procAddress(remoteAddress, proc.littleEndian);
  const server = procAddress(localAddress, proc.littleEndian);
  if (peer === null || server === null) return "the connection has no IP addresses.";
  const uids: number[] = [];
  if (peer.v4 !== null && server.v4 !== null) {
    let text: string;
    try {
      text = proc.read("/proc/net/tcp");
    } catch {
      return "the daemon cannot read /proc/net/tcp to check the caller.";
    }
    uids.push(
      ...clientRowUids(text, `${peer.v4}:${portHex(remotePort)}`, `${server.v4}:${portHex(localPort)}`),
    );
  }
  let text6: string | null = null;
  try {
    text6 = proc.read("/proc/net/tcp6");
  } catch (error) {
    // A kernel with IPv6 off has no tcp6 table, and then no IPv6 caller either.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || peer.v4 === null)
      return "the daemon cannot read /proc/net/tcp6 to check the caller.";
  }
  if (text6 !== null)
    uids.push(
      ...clientRowUids(text6, `${peer.v6}:${portHex(remotePort)}`, `${server.v6}:${portHex(localPort)}`),
    );
  if (uids.length === 0) return "the caller's socket is not in /proc/net/tcp[6].";
  if (uids.some((uid) => uid !== own))
    return "the loopback mesh serves only the OS user of the daemon (K-701).";
  return null;
}

/**
 * K-701: whether the loopback mesh checks the OS user of its callers: `off` when the mesh is off, `enforced` on Linux
 * with a readable `/proc/net/tcp`, else `unsupported` (macOS, Windows, or no procfs, where Linux refuses every caller).
 */
export function uidCheckStatus(meshOn = true, proc: ProcNet = hostProcNet): UidCheckMode {
  if (!meshOn) return "off";
  if (proc.platform !== "linux") return "unsupported";
  try {
    proc.read("/proc/net/tcp");
    return "enforced";
  } catch {
    return "unsupported";
  }
}

/** The check of `linkListener` (`LinkOptions.admit`) for one accepted socket. */
export const admitLoopback =
  (proc: ProcNet = hostProcNet) =>
  (socket: Socket): string | null =>
    peerUidProblem(
      {
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
        localAddress: socket.localAddress,
        localPort: socket.localPort,
      },
      proc,
    );

/** The port of the mesh by default and with `KITSHN_MESH_PORT=on`. */
export const MESH_PORT = 4783;
export const MESH_DOMAIN = "kitshn.localhost";

/**
 * The port from `KITSHN_MESH_PORT`: `MESH_PORT` by default, so the wired cards of a joined machine work locally out of
 * the box. `off` (or `0`) turns it off, for a shared machine whose other OS users must not reach peers with the
 * machine's token (K-701); a decimal port `1`..`65535` moves it.
 */
export function meshPortOf(env: Record<string, string | undefined>): number | null {
  const value = env["KITSHN_MESH_PORT"]?.trim() ?? "";
  const lower = value.toLowerCase();
  if (lower === "0" || lower === "off") return null;
  if (lower === "" || lower === "on") return MESH_PORT;
  if (!/^[0-9]+$/.test(value))
    throw new Error(
      `KITSHN_MESH_PORT is ${value}: give a decimal port from 1 to 65535, on (${MESH_PORT}), or off.`,
    );
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error(
      `KITSHN_MESH_PORT is ${value}: give a decimal port from 1 to 65535, on (${MESH_PORT}), or off.`,
    );
  return port;
}

const firstLabel = (address: string): string | null =>
  HOSTNAME.test(address) ? address.slice(0, address.indexOf(".")) : null;
const cardLabel = (peer: Peer) => peer.cardId.toLowerCase();
const meshUrl = (label: string, port: number) => `http://${label}.${MESH_DOMAIN}:${port}`;

/** The peers that `label` names: by card id first, then by exposed hostname label. */
function peersOf(peers: readonly Peer[], label: string): readonly Peer[] {
  const byCard = peers.filter((peer) => cardLabel(peer) === label);
  if (byCard.length > 0) return byCard;
  return peers.filter((peer) => firstLabel(peer.address) === label);
}

const routablePeer = (peer: Peer, scheme: "https" | "http"): boolean =>
  peer.local === true || peerAnswers(peer, scheme);

/** Where the mesh sends a request for a card of this machine: its loopback port or Unix socket, or null for none. */
export type LocalTargets = (cardId: string) => Service | null;

/** The request of a `local` peer at its own service: `http://127.0.0.1:<port>` or the socket, never the machine token. */
export function localPeerTarget(
  peer: Peer,
  pathAndSearch: string,
  localTargets: LocalTargets,
): LinkFound | LinkRefusal {
  const service = localTargets(peer.cardId);
  if (service === null)
    return {
      error: `the card ${peer.cardId} runs on this machine but serves nothing yet.`,
      status: 502,
      early: true,
    };
  const host = service.kind === "port" ? `127.0.0.1:${service.port}` : "localhost";
  let target: URL;
  try {
    target = new URL(`http://${host}${pathAndSearch}`);
  } catch {
    return { error: `${pathAndSearch} makes no URL.`, status: 400 };
  }
  if (target.host !== host) return { error: `${pathAndSearch} leaves the card.`, status: 400 };
  if (service.kind === "unix") {
    const verified = safeUnixSocketPath(service.path);
    if (verified === null)
      return {
        error: `the socket of card ${peer.cardId} is missing or leaves its socket folder.`,
        status: 502,
      };
    return { cardId: peer.cardId, target, local: { unix: verified } };
  }
  return {
    cardId: peer.cardId,
    target,
    local: {},
  };
}

/** The route of each peer. A slug that names more than one peer, or another peer's card id, is ambiguous. */
export function meshRoutes(
  peers: readonly Peer[],
  port: number,
  scheme: "https" | "http" = "https",
): readonly MeshRoute[] {
  const valid = peers.filter((peer) => routablePeer(peer, scheme));
  return valid.map((peer) => {
    const label = firstLabel(peer.address);
    const named = label === null ? [] : peersOf(valid, label);
    const unique = named.length === 1 && named[0] === peer;
    return {
      slug: label ?? cardLabel(peer),
      cardId: peer.cardId,
      url: meshUrl(unique && label !== null ? label : cardLabel(peer), port),
      address: peer.address,
      capabilities: peer.capabilities ?? [],
      ...(label !== null && !unique ? { ambiguous: true as const } : {}),
    };
  });
}

/**
 * The peer that a `Host` header names, `index` for the bare `kitshn.localhost`, or why none. A Host outside
 * `*.kitshn.localhost` is refused, so a DNS name that rebinds to 127.0.0.1 reaches nothing. The reach list is read on
 * each request, so a Wire deleted on the map reaches nothing from its next request on.
 */
export function resolveMeshHost(
  reach: ReachTable,
  hostHeader: string | undefined,
  port: number,
): { readonly peer: Peer } | { readonly index: true } | LinkRefusal {
  const host = (hostHeader ?? "").toLowerCase();
  // The port of the Host does not matter: the listener has one port.
  const colon = host.lastIndexOf(":");
  const name = colon >= 0 ? host.slice(0, colon) : host;
  if (name === MESH_DOMAIN) return { index: true };
  const label = name.endsWith(`.${MESH_DOMAIN}`) ? name.slice(0, -MESH_DOMAIN.length - 1) : "";
  if (label === "" || label.includes("."))
    return {
      error: `the loopback mesh serves only <card>.${MESH_DOMAIN}, not ${hostHeader ?? "no Host"}.`,
      status: 403,
    };
  const found = peersOf(reach.list(), label);
  if (found.length === 0) return { error: `this machine reaches no card ${label}.`, status: 403 };
  if (found.length > 1)
    return {
      error: `${label} names more than one card: use ${found.map((peer) => `${cardLabel(peer)}.${MESH_DOMAIN}:${port}`).join(" or ")}.`,
      status: 409,
    };
  return { peer: found[0]! };
}

/**
 * Whether a browser sent this request from another site. A page of the mesh calls only its own origin: an `Origin`
 * of any other page, a cross-site iframe, or a non-GET/HEAD cross-site navigation would otherwise send the machine's
 * token for it.
 */
function fromOtherSite(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin !== undefined && origin.toLowerCase() !== `http://${(request.headers.host ?? "").toLowerCase()}`)
    return true;
  const site = request.headers["sec-fetch-site"];
  if (site !== "cross-site" && site !== "same-site") return false;
  const topLevelRead =
    (request.method === "GET" || request.method === "HEAD") &&
    request.headers["sec-fetch-mode"] === "navigate" &&
    request.headers["sec-fetch-dest"] === "document";
  return !topLevelRead;
}

export interface MeshServer {
  /** The port that the mesh listens on, or null when it could not listen. */
  readonly port: number | null;
  /** K-701: whether the mesh checks the OS user of each caller (`off` when it could not listen). */
  readonly uidCheck: UidCheckMode;
  readonly routes: () => readonly MeshRoute[];
  readonly stop: () => void;
}

/**
 * Serves the mesh on `127.0.0.1:<port>` and `[::1]:<port>` when IPv6 loopback is available (0 picks a free port).
 * Binding both families matches OS resolvers that return `::1` first for `*.localhost` and prevents another local user
 * from squatting the IPv6 loopback port. Never crashes the daemon: listen errors log why and return `port: null`.
 */
export async function serveMesh(
  port: number,
  options: LinkOptions & { readonly localTargets?: LocalTargets; readonly procNet?: ProcNet },
): Promise<MeshServer> {
  const localTargets = options.localTargets ?? (() => null);
  const proc = options.procNet ?? hostProcNet;
  const admit = admitLoopback(proc);
  const scheme = options.scheme ?? "https";
  let bound = port;
  const routes = () => meshRoutes(options.reach.list(), bound, scheme);
  const resolveRequest = (request: IncomingMessage) => {
    const found = resolveMeshHost(options.reach, request.headers.host, bound);
    if ("error" in found) return found;
    if (fromOtherSite(request))
      return { error: "the loopback mesh answers only its own pages.", status: 403 };
    const url = requestUrl(request);
    if ("index" in found)
      return (request.method === "GET" || request.method === "HEAD") && url.pathname === "/"
        ? { reply: { routes: routes() } }
        : { error: `${MESH_DOMAIN} lists the mesh at / and serves nothing else.`, status: 404 };
    const target =
      found.peer.local === true
        ? localPeerTarget(found.peer, `${url.pathname}${url.search}`, localTargets)
        : peerTarget(found.peer, `${url.pathname}${url.search}`, scheme);
    if ("error" in target) return target;
    // The peer sees its own origin, as when a browser opens it directly; `fromOtherSite` checked the caller's.
    return { ...target, origin: target.target.origin };
  };
  const listenOn = (host: string, listenPort: number) => {
    const entry = linkListener(resolveRequest, { ...options, admit });
    return listen(entry.listener, { host, port: listenPort }, entry.lasting).then(
      () => {
        entry.listener.on("error", (error: Error) =>
          options.log(`the loopback mesh (${host}) failed: ${errorText(error)}`),
        );
        return { ok: true as const, port: (entry.listener.address() as AddressInfo).port, entry };
      },
      (error: NodeJS.ErrnoException) => {
        entry.stop();
        return { ok: false as const, error };
      },
    );
  };
  const v4 = await listenOn("127.0.0.1", port);
  if (!v4.ok) {
    const why =
      v4.error.code === "EADDRINUSE"
        ? `the port ${port} is in use (set KITSHN_MESH_PORT)`
        : errorText(v4.error);
    options.log(`the loopback mesh is off: ${why}`);
    return { port: null, uidCheck: "off", routes: () => [], stop: () => {} };
  }
  bound = v4.port;
  const v6 = await listenOn("::1", bound);
  if (!v6.ok && v6.error.code !== "EADDRNOTAVAIL" && v6.error.code !== "EAFNOSUPPORT") {
    v4.entry.stop();
    const why =
      v6.error.code === "EADDRINUSE"
        ? `the IPv6 loopback port ${bound} is in use (set KITSHN_MESH_PORT)`
        : errorText(v6.error);
    options.log(`the loopback mesh is off: ${why}`);
    return { port: null, uidCheck: "off", routes: () => [], stop: () => {} };
  }
  return {
    port: bound,
    uidCheck: uidCheckStatus(true, proc),
    routes,
    stop: () => {
      v4.entry.stop();
      if (v6.ok) v6.entry.stop();
    },
  };
}

// ── the own mesh socket of a card ────────────────────────────────────────────
//
// Each Compose card gets its own Unix socket in its own folder, mounted read-only at `/run/kitshn`: `mesh.sock`
// (`$KITSHN_MESH_SOCKET`) takes `POST /_kitshn/event`, a signal of the app (`app.event`, app-events.ts) as an event of
// the card that the socket names. It reaches no other card and nothing else of kitshn. The loopback mesh port never takes
// `/_kitshn/`: any OS user may call that port, so it names no card.

export interface CardMeshOptions extends LinkOptions {
  /** The data folder of the daemon: each socket is `meshSocketOf(data, cardId)`. */
  readonly data: string;
  readonly grants: GrantTable;
  /** Takes the signals of each card's app (`POST /_kitshn/event`). */
  readonly appEvents: AppEvents;
  /** The OS of the sockets; `process.platform` when missing (tests). */
  readonly platform?: NodeJS.Platform;
}

/** The Compose cards of the grant table: only they have `hostAccess`, also an empty one. */
export const meshCards = (grants: GrantTable): readonly CardId[] =>
  grants
    .all()
    .filter((table) => table.hostAccess !== undefined)
    .map((table) => table.cardId);

/**
 * Serves the own socket of each Compose card of the grant table (mode 0666, so a container user of rootless Docker
 * connects), and stops and deletes the sockets of every other card. Known limit: no socket on Windows (K-607).
 */
export class CardMeshSockets {
  readonly #open = new Map<CardId, () => void>();
  readonly #options: CardMeshOptions;
  readonly #platform: NodeJS.Platform;
  #syncing: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(options: CardMeshOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
  }

  /** Follows the grant table. Each sync waits for the one before, so two never serve one path. */
  sync(): Promise<void> {
    const run = this.#syncing.then(() => this.#sync());
    this.#syncing = run.catch(() => {});
    return run;
  }

  /** The cards whose sockets serve now. */
  cards(): readonly CardId[] {
    return [...this.#open.keys()];
  }

  /** Stops every socket; a sync that comes later serves none. */
  stop(): void {
    this.#stopped = true;
    for (const stop of this.#open.values()) stop();
    this.#open.clear();
  }

  async #sync(): Promise<void> {
    if (this.#stopped || this.#platform === "win32") return;
    const { data, grants, log } = this.#options;
    // Loss of contact closes sockets. Keep the directories mounted by local containers for the next lease.
    const current = grants.authority();
    const wanted = new Set(meshCards(grants));
    for (const [cardId, stop] of this.#open) {
      if (wanted.has(cardId) && existsSync(meshSocketOf(data, cardId))) continue;
      stop();
      this.#open.delete(cardId);
      if (!wanted.has(cardId)) {
        if (current) rmSync(meshSocketFolder(data, cardId), { recursive: true, force: true });
        log(`the mesh socket of ${cardId} is closed`);
      }
    }
    // Sweep orphaned mesh socket folders left behind by cards removed while the daemon was down.
    const meshRoot = join(data, "m");
    if (current && existsSync(meshRoot)) {
      const wantedDirs = new Set([...wanted].map((cardId) => basename(meshSocketFolder(data, cardId))));
      for (const entry of readdirSync(meshRoot))
        if (!wantedDirs.has(entry)) rmSync(join(meshRoot, entry), { recursive: true, force: true });
    }
    for (const cardId of wanted) {
      if (this.#open.has(cardId)) continue;
      try {
        const stop = await this.#serve(cardId);
        if (this.#stopped) stop();
        else this.#open.set(cardId, stop);
      } catch (error) {
        log(`the mesh socket of ${cardId} is off: ${errorText(error)}`);
      }
    }
  }

  async #serve(cardId: CardId): Promise<() => void> {
    const { appEvents, data, log } = this.#options;
    prepareMeshFolder(data, cardId);
    const { listener, lasting, stop } = linkListener(
      (request) =>
        requestUrl(request).pathname === APP_EVENT_PATH
          ? { handle: (req, response) => appEvents.handle(cardId, req, response) }
          : { error: `the mesh socket takes only POST ${APP_EVENT_PATH}.`, status: 404 },
      this.#options,
    );
    // Bind under umask 0111 (0777 & ~0111 = 0666) instead of calling chmodSync after listen, so no symlink race can chmod
    // another file. The socket is made in this one step, as the others are.
    const priorUmask = process.umask(0o111);
    const opened = listen(listener, { path: meshSocketOf(data, cardId) }, lasting);
    process.umask(priorUmask);
    try {
      await opened;
      listener.on("error", (error: Error) => log(`the mesh socket of ${cardId} failed: ${errorText(error)}`));
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }
}
