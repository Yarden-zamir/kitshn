// The loopback mesh: a browser, CLI or script on this machine reaches a peer card (the reach list of link.ts) at
// `http://<slug>.kitshn.localhost:<port>`. Every `*.localhost` name resolves to loopback with no setup (RFC 6761), so
// this needs no root, no hosts file and no mDNS. For a peer on another machine the daemon adds the machine's Access
// token, as link.sock does, with the same forwarding (`linkListener`). A peer on this same machine (`local`) goes
// straight to its loopback port or Unix socket, with no token and no Cloudflare in between. Sessions stay on link.sock
// only: the mesh reaches peers of the reach list and nothing else.
import type { CardId } from "@kitshn/core/client";
import { existsSync, readdirSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join } from "node:path";
import { APP_EVENT_PATH, type AppEvents } from "./app-events.ts";
import { meshSocketFolder, meshSocketOf, prepareMeshFolder } from "./apphost.ts";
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
import { HOSTNAME, type MeshRoute, type Peer, type Service } from "./protocol.ts";
import { errorText } from "./run.ts";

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
    return { error: `the card ${peer.cardId} runs on this machine but serves nothing yet.`, status: 502 };
  const host = service.kind === "port" ? `127.0.0.1:${service.port}` : "localhost";
  let target: URL;
  try {
    target = new URL(`http://${host}${pathAndSearch}`);
  } catch {
    return { error: `${pathAndSearch} makes no URL.`, status: 400 };
  }
  if (target.host !== host) return { error: `${pathAndSearch} leaves the card.`, status: 400 };
  return {
    cardId: peer.cardId,
    target,
    local: service.kind === "unix" ? { unix: service.path } : {},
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
  options: LinkOptions & { readonly localTargets?: LocalTargets },
): Promise<MeshServer> {
  const localTargets = options.localTargets ?? (() => null);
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
    const entry = linkListener(resolveRequest, options);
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
    return { port: null, routes: () => [], stop: () => {} };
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
    return { port: null, routes: () => [], stop: () => {} };
  }
  return {
    port: bound,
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
// app should. So each Compose card gets its own Unix socket, `$KITSHN_MESH_SOCKET`, that reaches only the `proxy` cards
// of its `meshProxies` (the Worker: the proxies that the card links with `uses` and that its machine calls). It never
// reaches another card, a peer of the loopback mesh, or kitshn itself. The daemon adds the machine token, as the mesh
// does, so the container holds no credential and needs no host network. One path is the daemon's own: `POST
// /_kitshn/event` sends a signal of the app (`app.event`, app-events.ts) as an event of the card that the socket names.
// The loopback mesh port never takes it: any OS user may call that port, so it names no card.

/** A card's own mesh socket never passes on the headers of Cloudflare and of kitshn itself. */
const cardMeshDrop = (lowerName: string) =>
  lowerName.startsWith("cf-") || lowerName.startsWith("x-kitshn-") || lowerName === "kitshn-audit-name";

/**
 * The `proxy` peers that the own mesh socket of `cardId` reaches now: its `meshProxies` that the reach list holds. Both
 * tables are read on each request, so a `uses` link or a Wire that goes reaches nothing from the next request on.
 */
export function cardMeshPeers(grants: GrantTable, reach: ReachTable, cardId: CardId): readonly Peer[] {
  const named = new Set<string>(
    (grants.get(cardId)?.meshProxies ?? []).map((entry) => (typeof entry === "string" ? entry : entry.cardId)),
  );
  return reach
    .list()
    .filter(
      (peer) => named.has(peer.cardId) && peer.local !== true && (peer.capabilities ?? []).includes("proxy"),
    );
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
  const host = (request.headers.host ?? "").toLowerCase();
  const colon = host.lastIndexOf(":");
  const name = colon >= 0 ? host.slice(0, colon) : host;
  let label: string;
  let pathAndSearch: string;
  if (name.endsWith(`.${MESH_DOMAIN}`)) {
    label = name.slice(0, -MESH_DOMAIN.length - 1);
    pathAndSearch = `${url.pathname}${url.search}`;
  } else {
    if (url.pathname === APP_EVENT_PATH && appEvents !== undefined)
      return { handle: (req, response) => appEvents.handle(cardId, req, response) };
    if (url.pathname.startsWith("/_kitshn/"))
      return { error: `the mesh socket takes only POST ${APP_EVENT_PATH} under /_kitshn/.`, status: 404 };
    const [, first = "", ...rest] = url.pathname.split("/");
    label = first.toLowerCase();
    pathAndSearch = `/${rest.join("/")}${url.search}`;
  }
  if (label === "")
    return (request.method === "GET" || request.method === "HEAD") && url.pathname === "/"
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
      error: `the card ${cardId} reaches no proxy ${label}: link the card to the proxy with uses, and give its machine use on the proxy.`,
      status: 403,
    };
  if (found.length > 1)
    return {
      error: `${label} names more than one proxy: use ${found.map(cardLabel).join(" or ")}.`,
      status: 409,
    };
  return peerTarget(found[0]!, pathAndSearch, scheme);
}

export interface CardMeshOptions extends LinkOptions {
  /** The data folder of the daemon: each socket is `meshSocketOf(data, cardId)`. */
  readonly data: string;
  readonly grants: GrantTable;
  /** Takes the signals of each card's app (`POST /_kitshn/event`); without it, the path is refused. */
  readonly appEvents?: AppEvents;
}

/**
 * Serves the own mesh socket of each card that the grant table gives `meshProxies` (mode 0666, so a container user of
 * rootless Docker connects), and stops and deletes the socket of every other card. Known limit: no socket on Windows,
 * where Compose apps get no Unix socket either (K-607).
 */
export class CardMeshSockets {
  readonly #open = new Map<CardId, { readonly path: string; readonly stop: () => void }>();
  readonly #options: CardMeshOptions;
  #syncing: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(options: CardMeshOptions) {
    this.#options = options;
  }

  /** Follows the grant table. Each sync waits for the one before, so two never serve one path. */
  sync(): Promise<void> {
    const run = this.#syncing.then(() => this.#sync());
    this.#syncing = run.catch(() => {});
    return run;
  }

  /** The cards whose socket serves now. */
  cards(): readonly CardId[] {
    return [...this.#open.keys()];
  }

  /** Stops every socket; a sync that comes later serves none. */
  stop(): void {
    this.#stopped = true;
    for (const open of this.#open.values()) open.stop();
    this.#open.clear();
  }

  async #sync(): Promise<void> {
    if (process.platform === "win32" || this.#stopped) return;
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
      if (wanted.has(cardId) && existsSync(open.path)) continue;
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

  async #serve(cardId: CardId): Promise<{ readonly path: string; readonly stop: () => void }> {
    const { data, grants, reach } = this.#options;
    const scheme = this.#options.scheme ?? "https";
    prepareMeshFolder(data, cardId);
    const path = meshSocketOf(data, cardId);
    rmSync(path, { force: true });
    const { listener, stop } = linkListener(
      (request) =>
        resolveCardMesh(
          cardMeshPeers(grants, reach, cardId),
          cardId,
          request,
          scheme,
          this.#options.appEvents,
        ),
      {
        ...this.#options,
        dropHeader: cardMeshDrop,
        watchGrants: (close) =>
          grants.onChange((ids) => {
            if (ids.includes(cardId)) close();
          }),
      },
    );
    // Bind under umask 0111 (0777 & ~0111 = 0666) instead of calling chmodSync after listen, so no symlink race can chmod another file.
    const priorUmask = process.umask(0o111);
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(path, () => {
          listener.off("error", reject);
          listener.on("error", (error: Error) =>
            this.#options.log(`the mesh socket of ${cardId} failed: ${errorText(error)}`),
          );
          resolve();
        });
      });
    } finally {
      process.umask(priorUmask);
    }
    return { path, stop };
  }
}
