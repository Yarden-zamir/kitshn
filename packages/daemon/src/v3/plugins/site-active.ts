// The Active Site of a `site` card on this machine (docs/v3/architecture.md section 2.6): the same `/_kitshn/*` routes
// and the same data code as the Worker (`@kitshn/edge/site-router`, `@kitshn/edge/site-data`), on `bun:sqlite` and a
// folder. A site opens its database only when the grant table gives it `activeSite` (the `data` capability), so a
// static site has no `site.db`. The grant table also says who the visitor is: an Access token of the card (header or
// `CF_Authorization` cookie) under a tunnel, and `everyone` on a LAN door, where no Access runs.
import {
  ActiveConfigSchema,
  hasActiveFeatures,
  machineDataProblem,
  uploadsPrefix,
  type ActiveConfig,
  type ActiveSiteBackend,
  type LiveViewer,
  type SiteUpload,
} from "@kitshn/core/active-site";
import {
  EVERYONE_MEMBER_ID,
  atLeast,
  higherLevel,
  withoutAddress,
  type CardId,
  type Level,
} from "@kitshn/core/client";
import { bestLogin, contentTokens, type ContentLogin } from "@kitshn/edge/content-login";
import { DiskSiteBackend, SiteData, type LiveSocket } from "@kitshn/edge/site-data";
import {
  routeActiveSite,
  type ActiveSiteVisit,
  type SiteCaller,
  type SiteRuntime,
  type UploadBucket,
} from "@kitshn/edge/site-router";
import {
  OUTBOX_SCHEMA,
  drainSubmissions,
  recordSubmission,
  recordUploadEvent,
  type OutboxSql,
  type SiteSubmission,
  type SubmissionReply,
} from "@kitshn/edge/site-submissions";
import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { Schema } from "effect";
import { decodeJwt, type JWTVerifyGetKey } from "jose";
import { closeSync, fsyncSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  type AccessTable,
  type GrantTable,
  type Visitor,
  ACCESS_TOKEN_HEADER,
  accessKeys,
  verifyVisitor,
} from "../grants.ts";
import type { SiteCalls } from "../site-calls.ts";

/** A live socket of a machine site: its viewer rides on the Bun socket. */
export type SiteSocket = ServerWebSocket<{ readonly viewer: LiveViewer }>;

/** The answer of a live upgrade that the site server finishes with `server.upgrade`. */
const upgrades = new WeakMap<Response, LiveViewer>();

/** The viewer of a live upgrade that `MachineSiteBackend.live` admitted, or undefined for any other answer. */
export const upgradeOf = (response: Response): LiveViewer | undefined => upgrades.get(response);

/** The folder of the data of a site: `site.db` and `uploads/`. Its backups take this folder. */
export const siteDataOf = (siteFolder: string) => join(siteFolder, "data");

/** The path of the object key of an upload. It never leaves the folder. */
export function uploadPath(folder: string, cardId: CardId, key: string): string {
  const prefix = uploadsPrefix(cardId);
  if (!key.startsWith(prefix)) throw new Error(`${key} is no upload of ${cardId}.`);
  const path = resolve(folder, key.slice(prefix.length));
  if (!path.startsWith(folder + sep)) throw new Error(`${key} leaves the uploads folder.`);
  return path;
}

/** Upload bytes in a folder: the object key below `uploadsPrefix(cardId)` is the path. */
function folderBucket(folder: string, cardId: CardId): UploadBucket {
  const pathOf = (key: string) => uploadPath(folder, cardId, key);
  return {
    async put(key, body) {
      const path = pathOf(key);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        await Bun.write(path, new Response(body));
      } catch (error) {
        rmSync(path, { force: true });
        throw error;
      }
    },
    async get(key, range) {
      const file = Bun.file(pathOf(key));
      if (!(await file.exists())) return null;
      return {
        body: (range === undefined ? file : file.slice(range.offset, range.offset + range.length)).stream(),
      };
    },
    async delete(key) {
      // An upload is `<id>/<filename>`: its own folder goes, never the uploads folder itself.
      const path = pathOf(key);
      rmSync(dirname(path) === folder ? path : dirname(path), { recursive: true, force: true });
    },
  };
}

/** The way of a new row or file to its handlers. kitshn matches the subscriptions. */
export interface SiteEvents {
  /** Whether some subscription takes this type now; null while kitshn is unreachable, so the event waits. */
  takes(type: "site.submitted" | "site.uploaded"): boolean | null;
  publish(event: SiteSubmission): Promise<SubmissionReply>;
}
const NO_EVENTS: SiteEvents = { takes: () => false, publish: async () => "ack" };

/** Waits until the disk holds a file, or the names in a folder. Windows cannot do the second. */
export function toDisk(path: string): void {
  if (process.platform === "win32") return;
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** The data of one Active Site on this machine: `site.db`, its upload folder and its live sockets. */
export class MachineSiteBackend extends DiskSiteBackend {
  readonly #db: Database;
  readonly data: SiteData;
  readonly #sockets = new Set<SiteSocket>();
  readonly bucket: UploadBucket;
  readonly #outbox: OutboxSql;
  #draining = false;
  #closed = false;
  /** The logins whose rows and keys belong to the person behind them already. */
  readonly #adopted = new Set<string>();

  constructor(
    folder: string,
    readonly cardId: CardId,
    private readonly events: SiteEvents = NO_EVENTS,
  ) {
    super();
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(join(folder, "site.db"), { create: true, strict: false });
    this.#db.exec("PRAGMA journal_mode = WAL");
    const db = this.#db;
    this.data = new SiteData(
      {
        all: (text, ...params) => db.prepare(text).all(...params) as never,
        iterate: (text, ...params) => db.prepare(text).iterate(...params) as never,
        transaction: (body) => db.transaction(body)(),
      },
      () => [...this.#sockets].map(liveSocket),
    );
    while (this.data.flatten());
    this.bucket = folderBucket(join(folder, "uploads"), cardId);
    this.#outbox = {
      exec(text, ...params) {
        const rows = db.prepare(text).all(...params) as never[];
        return { toArray: () => rows };
      },
    };
    db.exec(OUTBOX_SCHEMA);
  }

  /** A person can have several logins. What this login made before kitshn told this machine who is behind it is theirs. */
  adopt(leafId: string, principalId: string): void {
    if (leafId === principalId || this.#adopted.has(leafId)) return;
    this.data.adopt(leafId, principalId);
    this.#adopted.add(leafId);
  }

  protected override noteRow(...[row, cause]: Parameters<DiskSiteBackend["noteRow"]>): void {
    if (this.events.takes("site.submitted") === false) return;
    recordSubmission(this.#outbox, this.cardId, row, cause);
    queueMicrotask(() => void this.drain());
  }
  protected override noteUpload(upload: SiteUpload): void {
    if (this.events.takes("site.uploaded") === false) return;
    recordUploadEvent(this.#outbox, upload);
    queueMicrotask(() => void this.drain());
  }

  /** Sends the events that wait, oldest first, until one does not arrive. That one stays first in line. */
  async drain(): Promise<void> {
    if (this.#draining || this.#closed || this.events.takes("site.submitted") === null) return;
    this.#draining = true;
    const send = (event: SiteSubmission) => this.events.publish(event);
    await drainSubmissions(this.#outbox, send, Infinity, () => this.#closed).finally(() => {
      this.#draining = false;
    });
  }

  /** What became of a queued call, for whoever made it and has the page open here. */
  async hookChanged(...[message, principal]: Parameters<SiteData["broadcastHook"]>): Promise<void> {
    this.data.broadcastHook(message, principal);
  }

  /** Admits the socket now; the site server finishes the upgrade when it sees the answer (`upgradeOf`). */
  live: ActiveSiteBackend["live"] = async (_request, viewer) => {
    const refused = this.data.admitProblem(viewer);
    if (refused !== null) return new Response(refused, { status: 429 });
    const response = new Response(null, { status: 200 });
    upgrades.set(response, viewer);
    return response;
  };

  opened(socket: SiteSocket): void {
    if (this.data.admitProblem(socket.data.viewer) !== null) {
      socket.close(1013, "too many connections");
      return;
    }
    this.#sockets.add(socket);
    this.data.rosterChanged(socket.data.viewer);
  }

  message(socket: SiteSocket, message: string | Buffer): void {
    if (this.#sockets.has(socket)) this.data.message(liveSocket(socket), message);
  }

  closed(socket: SiteSocket): void {
    if (this.#sockets.delete(socket)) this.data.rosterChanged(socket.data.viewer);
  }

  /** A grant change can revoke a viewer, and a socket keeps the viewer it opened with, so every socket goes. */
  closeSockets(): void {
    this.data.closeSockets();
    this.#sockets.clear();
  }

  /** Writes the WAL into `site.db`, so a copy of the folder holds every committed write. */
  checkpoint(): void {
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  /** Writes the whole database into one new file, which no connection has open. */
  saveTo(path: string): void {
    this.#db.prepare("VACUUM INTO ?").run(path);
    toDisk(path);
  }

  close(): void {
    this.#closed = true;
    this.data.closeAll(1001, "site stopped");
    this.#sockets.clear();
    this.#db.close();
  }
}

const liveSocket = (socket: SiteSocket): LiveSocket => ({
  viewer: socket.data.viewer,
  send: (text) => socket.send(text),
  close: (code, reason) => socket.close(code, reason),
});

/** The config of a card's Active Site, or null when it turns on nothing or does not decode. */
export function activeConfigOfGrants(grants: GrantTable, cardId: CardId): ActiveConfig | null {
  const active = grants.get(cardId)?.activeSite;
  // The kernel refuses such a config; a site that holds one anyway serves no Active Site route.
  if (active === undefined || machineDataProblem(active.config) !== null) return null;
  const decoded = Schema.decodeUnknownOption(ActiveConfigSchema)(active.config);
  return decoded._tag === "Some" && hasActiveFeatures(decoded.value) ? decoded.value : null;
}

/** The login that counts among the tokens of a request, chosen as the Worker does, and what the grants call it. */
async function loginOf(
  grants: GrantTable,
  access: AccessTable,
  cardId: CardId,
  request: Request,
  keys: (teamDomain: string) => JWTVerifyGetKey,
) {
  const logins: ContentLogin[] = [];
  let service: Visitor | null = null;
  for (const token of contentTokens(request)) {
    const visitor = await verifyVisitor(access, cardId, { [ACCESS_TOKEN_HEADER]: token }, keys);
    if (visitor === null) continue;
    if (visitor.verifier !== "person") service ??= visitor;
    else {
      const { iat = 0, exp = 0 } = decodeJwt(token);
      logins.push({
        email: visitor.externalId,
        passkey: visitor.passkey,
        issuedAt: iat,
        expiresAt: exp,
        token,
      });
    }
  }
  const login = bestLogin(logins);
  const visitor: Visitor | null =
    login === null ? service : { verifier: "person", externalId: login.email, passkey: login.passkey };
  return { login, visitor: grants.resolve(visitor) };
}

/**
 * The visit of a `/_kitshn/*` request, as `siteVisit` of the Worker makes it from the map: the grant table names the
 * person behind each login (`people`).
 */
export async function visitOf(
  grants: GrantTable,
  access: AccessTable,
  cardId: CardId,
  config: ActiveConfig,
  request: Request,
  keys: (teamDomain: string) => JWTVerifyGetKey = accessKeys,
): Promise<{ readonly visit: ActiveSiteVisit; readonly login: ContentLogin | null } | null> {
  const table = grants.get(cardId);
  const active = table?.activeSite;
  if (table === null || active === undefined) return null;
  // A Pause closes a site that everyone cannot view, as the Worker does.
  const readClosed = active.paused && active.everyoneLevel === null;
  const { login, visitor } = await loginOf(grants, access, cardId, request, keys);
  if (grants.get(cardId) !== table) return null;
  const rows =
    visitor === null
      ? []
      : table.rows.filter(
          (row) => row.verifier === visitor.verifier && row.externalId === visitor.externalId,
        );
  const levelOf = (passkey: boolean): Level | null => {
    if (readClosed) return null;
    let best = active.everyoneLevel;
    for (const row of rows)
      if (!row.needsPasskey || passkey) best = best === null ? row.level : higherLevel(best, row.level);
    return best;
  };
  const leaf = rows[0];
  const person = leaf && active.people?.[leaf.leafId];
  const caller: SiteCaller =
    visitor === null || leaf === undefined
      ? {
          signedIn: false,
          principalId: null,
          leafId: EVERYONE_MEMBER_ID,
          name: null,
          kind: "everyone",
          sets: [],
          level: levelOf(false),
          passkey: false,
          passkeyLevel: levelOf(false),
        }
      : {
          ...(person ?? { principalId: leaf.leafId, kind: visitor.verifier, sets: [] }),
          // An older kitshn sends the whole address of a guest, or no name.
          name: withoutAddress(person?.name ?? visitor.externalId, visitor.verifier === "person"),
          signedIn: true,
          leafId: leaf.leafId,
          level: levelOf(visitor.passkey),
          passkey: visitor.passkey,
          passkeyLevel: levelOf(true),
        };
  const visit: ActiveSiteVisit = {
    kind: "site",
    cardId,
    config,
    paused: active.paused,
    everyoneUses: active.everyoneLevel !== null && atLeast(active.everyoneLevel, "use"),
    everyoneLevel: readClosed ? null : active.everyoneLevel,
    logins: active.logins ?? { plain: false, passkey: false },
    caller,
  };
  return { visit, login };
}

/** What the routes need on a machine: its own storage. kitshn answers the rest before they get to it (`atKitshn`). */
export function machineRuntime(
  backend: MachineSiteBackend,
  login: ContentLogin | null = null,
  calls: SiteCalls | null = null,
): SiteRuntime {
  return {
    login,
    backend: () => backend,
    bucket: backend.bucket,
    behindKitshn: calls !== null,
    unavailable: "This Site has no kitshn that runs its hooks, op buttons and notifications.",
    inboundSecretMatches: async (name, token) =>
      calls !== null && calls.secretMatches(backend.cardId, { name, token }),
  };
}

/**
 * The URL of a request as its browser sent it: the host of the request, and HTTPS behind the tunnel (cloudflared says
 * so in `X-Forwarded-Proto`). The routes compare the `Origin` of a write with it.
 */
export function visitorRequest(request: Request): Request {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const proto = request.headers.get("x-forwarded-proto") === "https" ? "https" : "http";
  if (host === null) return request;
  const visible = new URL(`${url.pathname}${url.search}`, `${proto}://${host}`);
  // Cloudflare names the address of a visitor. In the local network the proxy of this machine does, for the same limits.
  const address = request.headers.get("x-forwarded-for");
  if (address === null || request.headers.has("cf-connecting-ip"))
    return visible.href === url.href ? request : new Request(visible.href, request);
  const named = new Request(visible.href, request);
  named.headers.set("cf-connecting-ip", address);
  return named;
}

/** Answers one `/_kitshn/*` request of a machine site. */
export async function serveActive(
  request: Request,
  visit: ActiveSiteVisit,
  backend: MachineSiteBackend,
  login: ContentLogin | null = null,
  calls: SiteCalls | null = null,
): Promise<Response> {
  const { signedIn, principalId, leafId } = visit.caller;
  if (signedIn && principalId !== null) backend.adopt(leafId, principalId);
  return routeActiveSite(request, visit, machineRuntime(backend, login, calls));
}

/** Whether `site.db` exists in the data folder of a site. */
export const hasDatabase = (dataFolder: string) => {
  try {
    return statSync(join(dataFolder, "site.db")).isFile();
  } catch {
    return false;
  }
};
