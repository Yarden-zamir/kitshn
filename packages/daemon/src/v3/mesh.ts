// The loopback mesh: a browser, CLI or script on this machine reaches a peer card (the reach list of link.ts) at
// `http://<slug>.kitshn.localhost:<port>`. Every `*.localhost` name resolves to loopback with no setup (RFC 6761), so
// this needs no root, no hosts file and no mDNS. For a peer on another machine the daemon adds the machine's Access
// token, as link.sock does, with the same forwarding (`linkListener`). A peer on this same machine (`local`) goes
// straight to its loopback port or Unix socket, with no token and no Cloudflare in between. Sessions stay on link.sock
// only: the mesh reaches peers of the reach list and nothing else.
import { Schema } from "effect";
import { CARD_CALL_HEADER, signCardCall } from "@kitshn/core/attest";
import type { CardId, UidCheckMode } from "@kitshn/core/client";
import type { MachinePrivateKey } from "@kitshn/core/machine";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { endianness } from "node:os";
import { basename, join } from "node:path";
import { APP_EVENT_PATH, type AppEvents } from "./app-events.ts";
import { meshSocketFolder, meshSocketOf, prepareMeshFolder, safeUnixSocketPath } from "./apphost.ts";
import type { GrantTable } from "./grants.ts";
import {
  type LinkFound,
  type LinkHandled,
  type LinkOptions,
  type LinkRefusal,
  type ReachTable,
  linkListener,
  peerTarget,
  requestUrl,
  peerAddress,
} from "./link.ts";
import { writeJsonFile } from "./job-shim.ts";
import { readJson } from "./plugins/common.ts";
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
/** The mesh name of a peer: its `slug` (an `endpoint` card), else the first label of its address. */
const peerLabel = (peer: Peer): string | null => peer.slug ?? firstLabel(peer.address);
const cardLabel = (peer: Peer) => peer.cardId.toLowerCase();
const meshUrl = (label: string, port: number) => `http://${label}.${MESH_DOMAIN}:${port}`;

/** The peers that `label` names: by card id first, then by exposed hostname label, then by card slug. */
function peersOf(peers: readonly Peer[], label: string): readonly Peer[] {
  const byCard = peers.filter((peer) => cardLabel(peer) === label);
  if (byCard.length > 0) return byCard;
  const byHost = peers.filter((peer) => firstLabel(peer.address) === label);
  if (byHost.length > 0) return byHost;
  return peers.filter((peer) => peer.slug === label);
}

const routablePeer = (peer: Peer, scheme: "https" | "http"): boolean =>
  peer.local === true || peerAddress(peer, scheme) !== null;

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
    const label = peerLabel(peer);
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
    return new Promise<
      | { readonly ok: true; readonly port: number; readonly entry: typeof entry }
      | { readonly ok: false; readonly error: NodeJS.ErrnoException }
    >((resolve) => {
      const onError = (error: NodeJS.ErrnoException) => {
        entry.stop();
        resolve({ ok: false, error });
      };
      entry.listener.once("error", onError);
      entry.listener.listen(listenPort, host, () => {
        entry.listener.off("error", onError);
        entry.listener.on("error", (error: Error) =>
          options.log(`the loopback mesh (${host}) failed: ${errorText(error)}`),
        );
        resolve({ ok: true, port: (entry.listener.address() as AddressInfo).port, entry });
      });
    });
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
// A container must not call with everything that its machine reaches: the place leaf may hold far more than one public
// app should. So each Compose card gets its own Unix sockets in its own folder, mounted read-only at `/run/kitshn`:
// - `mesh.sock` (`$KITSHN_MESH_SOCKET`) reaches the `proxy` cards of its `meshProxies` and takes `POST /_kitshn/event`,
//   a signal of the app (`app.event`, app-events.ts) as an event of the card that the socket names;
// - `proxy.sock` reaches the same proxies and nothing of kitshn itself (`/_kitshn/*` is 404). The Linux sidecar
//   `kitshn-mesh` of compose-release.ts forwards HTTP to it, so an app needs no Unix socket client.
// Docker Desktop (macOS, Windows) cannot bind-mount a host Unix socket, so there the card gets a loopback port of its own
// in place of the sidecar: `127.0.0.1:<port>/<secret>/<proxy>/...`, with a random secret of this boot that only the
// card's containers learn (`bridgeInfo`). It closes as soon as the card has no proxy.
// None of them reaches another card, a peer of the loopback mesh, or kitshn itself. The daemon adds the machine token, as
// the mesh does, and a token that it signs for this card (`X-Kitshn-Card-Call`), so the container holds no credential,
// needs no host network, and the machine needs no Wire on the proxy. The loopback mesh port never takes `/_kitshn/`:
// any OS user may call that port, so it names no card.

/** The proxies-only socket of a card, next to `mesh.sock` in its mesh folder. */
export const PROXY_SOCKET = "proxy.sock";
export const proxySocketOf = (data: string, cardId: CardId) =>
  join(meshSocketFolder(data, cardId), PROXY_SOCKET);

/** A card's own mesh socket never passes on the headers of Cloudflare and of kitshn itself. */
const cardMeshDrop = (lowerName: string) =>
  lowerName.startsWith("cf-") || lowerName.startsWith("x-kitshn-") || lowerName === "kitshn-audit-name";

/** Where a Compose card's own proxy bridge listens: the sidecar's socket (Linux), or a loopback port with its secret. */
export type BridgeInfo =
  | { readonly mode: "sidecar"; readonly socketPath: string }
  | { readonly mode: "loopback"; readonly port: number; readonly secret: string };

/**
 * The `proxy` peers that the own sockets of `cardId` reach now. Each entry of the grant table names the proxy and its
 * address itself, so the machine needs no Wire on it. The table is read on each request, so a `uses` link or a Wire that
 * goes reaches nothing from the next request on.
 */
export function cardMeshPeers(grants: GrantTable, cardId: CardId): readonly Peer[] {
  const peers: Peer[] = [];
  for (const entry of grants.get(cardId)?.meshProxies ?? []) {
    if (peers.some((peer) => peer.cardId === entry.cardId)) continue;
    peers.push({
      cardId: entry.cardId,
      machineId: "kitshn",
      address: entry.address,
      capabilities: ["proxy"],
      ...(entry.slug === null ? {} : { slug: entry.slug }),
    });
  }
  return peers;
}

/**
 * Where a request on the own mesh socket of `cardId` goes: `http://<slug>.kitshn.localhost/<path>`, or
 * `http://<any host>/<slug>/<path>` (a client that names no host on a Unix socket, such as `curl --unix-socket`). A
 * proxy is named by its slug or its card id. `/` lists the proxies that the socket reaches, and `/_kitshn/` is the
 * daemon's own: `appEvents` answers `/_kitshn/event`, and without it the path is refused.
 */
export function resolveCardMesh(
  peers: readonly Peer[],
  cardId: CardId,
  request: IncomingMessage,
  scheme: "https" | "http",
  appEvents?: AppEvents,
): LinkFound | LinkRefusal | LinkHandled | { readonly reply: unknown } {
  const url = requestUrl(request);
  return resolveCardMeshAt(peers, cardId, {
    method: request.method,
    host: request.headers.host,
    pathname: url.pathname,
    search: url.search,
    scheme,
    appEvents,
  });
}

function resolveCardMeshAt(
  peers: readonly Peer[],
  cardId: CardId,
  at: {
    readonly method: string | undefined;
    /** Null: route by the first path segment only (the loopback bridge, where the Host is the Docker host). */
    readonly host: string | undefined | null;
    readonly pathname: string;
    readonly search: string;
    readonly scheme: "https" | "http";
    readonly appEvents: AppEvents | undefined;
  },
): LinkFound | LinkRefusal | LinkHandled | { readonly reply: unknown } {
  const { method, pathname, search, scheme, appEvents } = at;
  const host = (at.host ?? "").toLowerCase();
  const colon = host.lastIndexOf(":");
  const name = colon >= 0 ? host.slice(0, colon) : host;
  let label: string;
  let pathAndSearch: string;
  if (at.host !== null && name.endsWith(`.${MESH_DOMAIN}`)) {
    label = name.slice(0, -MESH_DOMAIN.length - 1);
    pathAndSearch = `${pathname}${search}`;
  } else {
    if (pathname === APP_EVENT_PATH && appEvents !== undefined)
      return { handle: (req, response) => appEvents.handle(cardId, req, response) };
    if (pathname.startsWith("/_kitshn/"))
      return appEvents === undefined
        ? { error: "this socket serves only proxies, nothing under /_kitshn/.", status: 404 }
        : { error: `the mesh socket takes only POST ${APP_EVENT_PATH} under /_kitshn/.`, status: 404 };
    const [, first = "", ...rest] = pathname.split("/");
    label = first.toLowerCase();
    pathAndSearch = `/${rest.join("/")}${search}`;
  }
  if (label === "")
    return (method === "GET" || method === "HEAD") && pathname === "/"
      ? {
          reply: {
            cardId,
            proxies: peers.map((peer) => ({ slug: peer.slug ?? cardLabel(peer), cardId: peer.cardId })),
          },
        }
      : { error: "the mesh socket lists its proxies at / and serves nothing else there.", status: 404 };
  const found = label.includes(".") ? [] : peersOf(peers, label);
  if (found.length === 0)
    return {
      error: `the card ${cardId} reaches no proxy ${label}: link the card to the proxy with uses.`,
      status: 403,
    };
  if (found.length > 1)
    return {
      error: `${label} names more than one proxy: use ${found.map(cardLabel).join(" or ")}.`,
      status: 409,
    };
  return peerTarget(found[0]!, pathAndSearch, scheme);
}

/** Whether `given` is `secret`, in time that does not depend on where they differ. */
function sameSecret(given: string, secret: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Where a request on the loopback bridge of `cardId` goes: `/<secret>/<proxy>/<path>`, as on `proxy.sock`. A wrong
 * secret is 404, so the port tells another local caller nothing; a browser request is refused, so no page reaches it.
 */
export function resolveCardBridge(
  peers: readonly Peer[],
  cardId: CardId,
  request: IncomingMessage,
  secret: string,
  scheme: "https" | "http",
): LinkFound | LinkRefusal | LinkHandled | { readonly reply: unknown } {
  const url = requestUrl(request);
  const [, first = "", ...rest] = url.pathname.split("/");
  if (!sameSecret(first, secret)) return { error: "not found.", status: 404 };
  if (request.headers["sec-fetch-site"] !== undefined || request.headers.origin !== undefined)
    return { error: "the proxy bridge of a card answers no browser.", status: 403 };
  return resolveCardMeshAt(peers, cardId, {
    method: request.method,
    host: null,
    pathname: `/${rest.join("/")}`,
    search: url.search,
    scheme,
    appEvents: undefined,
  });
}

export interface CardMeshOptions extends LinkOptions {
  /** The data folder of the daemon: each socket is `meshSocketOf(data, cardId)`. */
  readonly data: string;
  readonly grants: GrantTable;
  /** Takes the signals of each card's app (`POST /_kitshn/event`); without it, the path is refused. */
  readonly appEvents?: AppEvents;
  /**
   * Signs `X-Kitshn-Card-Call` for each forward of a card (`signCardCall`): this place, the card and the proxy. Missing,
   * or a machine with no key: the forward goes with the machine token only, so the proxy needs a Wire of the machine.
   */
  readonly cardCall?: {
    readonly placeId: string;
    readonly key: () => MachinePrivateKey | null;
    readonly now?: () => number;
  };
  /** The OS of the sockets and bridges; `process.platform` when missing (tests). */
  readonly platform?: NodeJS.Platform;
}

/** Private to the daemon (0600), and never in a log: whoever knows a secret reaches the proxies of that card. */
export const BRIDGES_FILE = "bridges.json";
const KeptBridge = Schema.Struct({
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  secret: Schema.String.check(Schema.isPattern(/^[\w-]{43}$/)),
});
type KeptBridge = typeof KeptBridge.Type;
function keptBridges(file: string, log: (text: string) => void): Readonly<Record<string, KeptBridge>> {
  try {
    return Schema.decodeUnknownSync(Schema.Record(Schema.String, KeptBridge))(readJson<unknown>(file, {}));
  } catch {
    log(`${file} is broken, so each proxy bridge gets a new port`);
    return {};
  }
}

interface OpenSockets {
  readonly paths: readonly string[];
  readonly stop: () => void;
}
interface OpenBridge {
  readonly port: number;
  readonly secret: string;
  readonly stop: () => void;
}

/**
 * Serves the own sockets of each card that the grant table gives `meshProxies` (mode 0666, so a container user of
 * rootless Docker connects), and stops and deletes the sockets of every other card. On macOS and Windows a card with at
 * least one proxy also gets its loopback bridge. The containers learn its port and secret only from a deploy, so
 * `bridges.json` keeps both for the next start. Known limit: no socket on Windows (K-607).
 */
export class CardMeshSockets {
  readonly #open = new Map<CardId, OpenSockets>();
  readonly #bridges = new Map<CardId, OpenBridge>();
  readonly #options: CardMeshOptions;
  readonly #platform: NodeJS.Platform;
  #syncing: Promise<void> = Promise.resolve();
  #stopped = false;
  #kept: Readonly<Record<string, KeptBridge>>;

  constructor(options: CardMeshOptions) {
    this.#options = options;
    this.#kept = keptBridges(join(options.data, BRIDGES_FILE), options.log);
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

  /** The cards whose loopback bridge serves now (macOS, Windows). */
  bridges(): readonly CardId[] {
    return [...this.#bridges.keys()];
  }

  /**
   * How the containers of `cardId` reach its proxies now: the sidecar's socket on Linux, the loopback bridge elsewhere,
   * or null for a card with no proxy, or whose socket or bridge does not serve.
   */
  bridgeInfo(cardId: CardId): BridgeInfo | null {
    if ((this.#options.grants.get(cardId)?.meshProxies ?? []).length === 0) return null;
    if (this.#platform === "linux") {
      const open = this.#open.get(cardId);
      const socketPath = proxySocketOf(this.#options.data, cardId);
      return open?.paths.includes(socketPath) ? { mode: "sidecar", socketPath } : null;
    }
    const bridge = this.#bridges.get(cardId);
    return bridge === undefined ? null : { mode: "loopback", port: bridge.port, secret: bridge.secret };
  }

  /** Stops every socket and bridge; a sync that comes later serves none. */
  stop(): void {
    this.#stopped = true;
    for (const open of this.#open.values()) open.stop();
    this.#open.clear();
    for (const bridge of this.#bridges.values()) bridge.stop();
    this.#bridges.clear();
  }

  async #sync(): Promise<void> {
    if (this.#stopped) return;
    if (this.#platform !== "win32") await this.#syncSockets();
    if (this.#platform !== "linux") await this.#syncBridges();
  }

  async #syncSockets(): Promise<void> {
    const { data, grants, log } = this.#options;
    // Loss of contact closes sockets. Keep the directories mounted by local containers for the next lease.
    const current = grants.authority();
    const wanted = new Set(
      grants
        .all()
        .filter((table) => table.meshProxies !== undefined)
        .map((table) => table.cardId),
    );
    for (const [cardId, open] of this.#open) {
      if (wanted.has(cardId) && open.paths.every((path) => existsSync(path))) continue;
      open.stop();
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
        const served = await this.#serve(cardId);
        if (this.#stopped) served.stop();
        else this.#open.set(cardId, served);
      } catch (error) {
        log(`the mesh socket of ${cardId} is off: ${errorText(error)}`);
      }
    }
  }

  async #syncBridges(): Promise<void> {
    const { grants, log } = this.#options;
    const wanted = new Set(
      grants
        .all()
        .filter((table) => (table.meshProxies ?? []).length > 0)
        .map((table) => table.cardId),
    );
    for (const [cardId, bridge] of this.#bridges) {
      if (wanted.has(cardId)) continue;
      bridge.stop();
      this.#bridges.delete(cardId);
      log(`the proxy bridge of ${cardId} is closed`);
    }
    // Without a policy nobody knows which cards are left.
    if (grants.authority())
      this.#keep(Object.fromEntries(Object.entries(this.#kept).filter(([id]) => wanted.has(id as CardId))));
    for (const cardId of wanted) {
      if (this.#bridges.has(cardId)) continue;
      try {
        const bridge = await this.#serveBridge(cardId);
        if (this.#stopped) return bridge.stop();
        try {
          // First on disk: a bridge that the next start cannot open again does not count, and the next sync opens one.
          this.#keep({ ...this.#kept, [cardId]: { port: bridge.port, secret: bridge.secret } });
        } catch (error) {
          bridge.stop();
          throw error;
        }
        this.#bridges.set(cardId, bridge);
      } catch (error) {
        log(`the proxy bridge of ${cardId} is off: ${errorText(error)}`);
      }
    }
  }

  #keep(next: Readonly<Record<string, KeptBridge>>) {
    if (JSON.stringify(next) === JSON.stringify(this.#kept)) return;
    writeJsonFile(join(this.#options.data, BRIDGES_FILE), next);
    this.#kept = next;
  }

  /** The forward of a card to a proxy, with the card-call token of this card and that proxy. */
  #signed(
    cardId: CardId,
    found: LinkFound | LinkRefusal | LinkHandled | { readonly reply: unknown },
  ): LinkFound | LinkRefusal | LinkHandled | { readonly reply: unknown } {
    const cardCall = this.#options.cardCall;
    if (cardCall === undefined || !("target" in found) || found.cardId === null) return found;
    const proxyId = found.cardId;
    return {
      ...found,
      extraHeaders: async () => {
        const key = cardCall.key();
        if (key === null) return {};
        const now = cardCall.now?.() ?? Date.now();
        return {
          [CARD_CALL_HEADER]: await signCardCall(key, { placeId: cardCall.placeId, cardId, proxyId }, now),
        };
      },
    };
  }

  #listenerOptions(cardId: CardId): LinkOptions {
    const { grants } = this.#options;
    return {
      ...this.#options,
      dropHeader: cardMeshDrop,
      watchGrants: (close) =>
        grants.onChange((ids) => {
          if (ids.includes(cardId)) close();
        }),
    };
  }

  async #serve(cardId: CardId): Promise<OpenSockets> {
    const { data, grants } = this.#options;
    const scheme = this.#options.scheme ?? "https";
    prepareMeshFolder(data, cardId);
    const peers = () => cardMeshPeers(grants, cardId);
    const served: Array<{ readonly path: string; readonly stop: () => void }> = [];
    try {
      served.push(
        await this.#listenSocket(cardId, meshSocketOf(data, cardId), (request) =>
          this.#signed(cardId, resolveCardMesh(peers(), cardId, request, scheme, this.#options.appEvents)),
        ),
      );
      served.push(
        await this.#listenSocket(cardId, proxySocketOf(data, cardId), (request) =>
          this.#signed(cardId, resolveCardMesh(peers(), cardId, request, scheme)),
        ),
      );
    } catch (error) {
      for (const each of served) each.stop();
      throw error;
    }
    return { paths: served.map((each) => each.path), stop: () => served.forEach((each) => each.stop()) };
  }

  async #listenSocket(
    cardId: CardId,
    path: string,
    resolve: Parameters<typeof linkListener>[0],
  ): Promise<{ readonly path: string; readonly stop: () => void }> {
    rmSync(path, { force: true });
    const { listener, stop } = linkListener(resolve, this.#listenerOptions(cardId));
    // Bind under umask 0111 (0777 & ~0111 = 0666) instead of calling chmodSync after listen, so no symlink race can chmod another file.
    const priorUmask = process.umask(0o111);
    try {
      await new Promise<void>((done, reject) => {
        listener.once("error", reject);
        listener.listen(path, () => {
          listener.off("error", reject);
          listener.on("error", (error: Error) =>
            this.#options.log(`the mesh socket of ${cardId} failed: ${errorText(error)}`),
          );
          done();
        });
      });
    } catch (error) {
      stop();
      throw error;
    } finally {
      process.umask(priorUmask);
    }
    return { path, stop };
  }

  async #serveBridge(cardId: CardId, again = true): Promise<OpenBridge> {
    const { grants } = this.#options;
    const scheme = this.#options.scheme ?? "https";
    const kept = again ? this.#kept[cardId] : undefined;
    const secret = kept?.secret ?? randomBytes(32).toString("base64url");
    const { listener, stop } = linkListener(
      (request) =>
        this.#signed(
          cardId,
          resolveCardBridge(cardMeshPeers(grants, cardId), cardId, request, secret, scheme),
        ),
      this.#listenerOptions(cardId),
    );
    const port = await new Promise<number>((done, reject) => {
      listener.once("error", reject);
      listener.listen(kept?.port ?? 0, "127.0.0.1", () => {
        listener.off("error", reject);
        listener.on("error", (error: Error) =>
          this.#options.log(`the proxy bridge of ${cardId} failed: ${errorText(error)}`),
        );
        done((listener.address() as AddressInfo).port);
      });
    }).catch((error: unknown) => {
      stop();
      if (kept === undefined) throw error;
      return null;
    });
    if (port !== null) return { port, secret, stop };
    // Whoever has the port now may hear the old secret from the containers, so that one ends too.
    this.#options.log(
      `the proxy bridge of ${cardId} lost its port: deploy the app again to reach its proxies`,
    );
    return this.#serveBridge(cardId, false);
  }
}
