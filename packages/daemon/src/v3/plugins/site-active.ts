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
} from "@kitshn/core/active-site";
import { EVERYONE_MEMBER_ID, atLeast, higherLevel, type CardId, type Level } from "@kitshn/core/client";
import { SiteData, type LiveSocket } from "@kitshn/edge/site-data";
import {
  routeActiveSite,
  type ActiveSiteVisit,
  type SiteCaller,
  type SiteRuntime,
  type UploadBucket,
} from "@kitshn/edge/site-router";
import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
import { Schema } from "effect";
import type { JWTVerifyGetKey } from "jose";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  type AccessTable,
  type GrantTable,
  ACCESS_TOKEN_HEADER,
  accessKeys,
  verifyVisitor,
} from "../grants.ts";

/** A live socket of a machine site: its viewer rides on the Bun socket. */
export type SiteSocket = ServerWebSocket<{ readonly viewer: LiveViewer }>;

/** The answer of a live upgrade that the site server finishes with `server.upgrade`. */
const upgrades = new WeakMap<Response, LiveViewer>();

/** The viewer of a live upgrade that `MachineSiteBackend.live` admitted, or undefined for any other answer. */
export const upgradeOf = (response: Response): LiveViewer | undefined => upgrades.get(response);

/** A client message is a small command; anything larger is ignored. */
const MESSAGE_MAX_CHARS = 1024;

/** The folder of the data of a site: `site.db` and `uploads/`. Its backups take this folder. */
export const siteDataOf = (siteFolder: string) => join(siteFolder, "data");

/** Upload bytes in a folder: the object key below `uploadsPrefix(cardId)` is the path, and never leaves the folder. */
function folderBucket(folder: string, cardId: CardId): UploadBucket {
  const pathOf = (key: string) => {
    const prefix = uploadsPrefix(cardId);
    if (!key.startsWith(prefix)) throw new Error(`${key} is no upload of ${cardId}.`);
    const path = resolve(folder, key.slice(prefix.length));
    if (!path.startsWith(folder + sep)) throw new Error(`${key} leaves the uploads folder.`);
    return path;
  };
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

/** The data of one Active Site on this machine: `site.db`, its upload folder and its live sockets. */
export class MachineSiteBackend implements ActiveSiteBackend {
  readonly #db: Database;
  readonly #data: SiteData;
  readonly #sockets = new Set<SiteSocket>();
  readonly bucket: UploadBucket;

  constructor(folder: string, cardId: CardId) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(join(folder, "site.db"), { create: true, strict: false });
    this.#db.exec("PRAGMA journal_mode = WAL");
    const db = this.#db;
    this.#data = new SiteData(
      {
        all: (text, ...params) => db.prepare(text).all(...params) as never,
        iterate: (text, ...params) => db.prepare(text).iterate(...params) as never,
        transaction: (body) => db.transaction(body)(),
      },
      () => [...this.#sockets].map(liveSocket),
    );
    this.bucket = folderBucket(join(folder, "uploads"), cardId);
  }

  read = async (scope: string, key: string) => this.#data.read(scope, key);
  write: ActiveSiteBackend["write"] = async (write) => this.#data.write(write);
  rateLimit: ActiveSiteBackend["rateLimit"] = async (buckets, windowSec) =>
    this.#data.rateLimit(buckets, windowSec);
  getRow: ActiveSiteBackend["getRow"] = async (collection, id) => this.#data.getRow(collection, id);
  listRows: ActiveSiteBackend["listRows"] = async (query) => this.#data.listRows(query);
  writeRow: ActiveSiteBackend["writeRow"] = async (write) => this.#data.writeRow(write);
  runQuery: ActiveSiteBackend["runQuery"] = async (sql, params) => this.#data.runQuery(sql, params);
  recordUpload: ActiveSiteBackend["recordUpload"] = async (upload, maxTotalBytes) =>
    this.#data.recordUpload(upload, maxTotalBytes);
  getUpload: ActiveSiteBackend["getUpload"] = async (id) => this.#data.getUpload(id);
  deleteUpload: ActiveSiteBackend["deleteUpload"] = async (id, rule, caller) =>
    this.#data.deleteUpload(id, rule, caller);
  uploadStats: ActiveSiteBackend["uploadStats"] = async () => this.#data.uploadStats();
  exportSite: ActiveSiteBackend["exportSite"] = async () => this.#data.exportSite();
  importSite: ActiveSiteBackend["importSite"] = async (snapshot) => this.#data.importSite(snapshot);
  // A machine site has no hooks (`machineDataProblem`), so its queue stays empty.
  enqueue: ActiveSiteBackend["enqueue"] = async () => null;
  deliveries: ActiveSiteBackend["deliveries"] = async () => [];
  replay: ActiveSiteBackend["replay"] = async () => null;

  /** Admits the socket now; the site server finishes the upgrade when it sees the answer (`upgradeOf`). */
  live: ActiveSiteBackend["live"] = async (_request, viewer) => {
    const refused = this.#data.admitProblem(viewer);
    if (refused !== null) return new Response(refused, { status: 429 });
    const response = new Response(null, { status: 200 });
    upgrades.set(response, viewer);
    return response;
  };

  opened(socket: SiteSocket): void {
    this.#sockets.add(socket);
    this.#data.sendPresence();
  }

  /** `ping` answers `pong`, and `{"type":"ping"}` the presence, as the `SiteDO` does. */
  message(socket: SiteSocket, message: string | Buffer): void {
    if (typeof message !== "string" || message.length > MESSAGE_MAX_CHARS) return;
    if (message === "ping") {
      socket.send("pong");
      return;
    }
    let type: unknown;
    try {
      type = (JSON.parse(message) as { type?: unknown }).type;
    } catch {
      return;
    }
    if (type === "ping") this.#data.sendPresence(undefined, [liveSocket(socket)]);
  }

  closed(socket: SiteSocket): void {
    if (this.#sockets.delete(socket)) this.#data.sendPresence();
  }

  /** A grant change can revoke a viewer, and a socket keeps the viewer it opened with, so every socket goes. */
  closeSockets(): void {
    this.#data.closeSockets();
  }

  /** Writes the WAL into `site.db`, so a copy of the folder holds every committed write. */
  checkpoint(): void {
    this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  close(): void {
    this.#data.closeAll(1001, "site stopped");
    this.#db.close();
  }
}

const liveSocket = (socket: SiteSocket): LiveSocket => ({
  viewer: socket.data.viewer,
  send: (text) => socket.send(text),
  close: (code, reason) => socket.close(code, reason),
});

/** The Access token of a request: the header that Access adds, else the cookie of the host or its login app. */
function accessToken(request: Request): string | null {
  const header = request.headers.get(ACCESS_TOKEN_HEADER);
  if (header !== null && header !== "") return header;
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === "CF_Authorization" && value.length > 0) return value.join("=");
  }
  return null;
}

/** The config of a card's Active Site, or null when it turns on nothing or does not decode. */
export function activeConfigOfGrants(grants: GrantTable, cardId: CardId): ActiveConfig | null {
  const active = grants.get(cardId)?.activeSite;
  // The kernel refuses such a config; a site that holds one anyway serves no Active Site route.
  if (active === undefined || machineDataProblem(active.config) !== null) return null;
  const decoded = Schema.decodeUnknownOption(ActiveConfigSchema)(active.config);
  return decoded._tag === "Some" && hasActiveFeatures(decoded.value) ? decoded.value : null;
}

/**
 * The visit of a `/_kitshn/*` request, as `resolveActiveSite` of the Worker makes it from the map. Known limits: the
 * principal is the leaf (no identity groups its leaves), the name is the email, and `sets` is empty, since the grant
 * table holds only leaves; a passkey grant never counts, since the daemon gets no passkey audience. Revisit when the
 * grant table carries identities and passkey apps.
 */
export async function visitOf(
  grants: GrantTable,
  access: AccessTable,
  cardId: CardId,
  config: ActiveConfig,
  request: Request,
  keys: (teamDomain: string) => JWTVerifyGetKey = accessKeys,
): Promise<ActiveSiteVisit | null> {
  const table = grants.get(cardId);
  const active = table?.activeSite;
  if (table === null || active === undefined) return null;
  // A Pause closes a site that everyone cannot view, as the Worker does.
  const readClosed = active.paused && active.everyoneLevel === null;
  const token = accessToken(request);
  const visitor = grants.resolve(
    token === null ? null : await verifyVisitor(access, cardId, { [ACCESS_TOKEN_HEADER]: token }, keys),
  );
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
          signedIn: true,
          principalId: leaf.leafId,
          leafId: leaf.leafId,
          name: visitor.externalId,
          kind: visitor.verifier,
          sets: [],
          level: levelOf(visitor.passkey),
          passkey: visitor.passkey,
          passkeyLevel: levelOf(true),
        };
  const audiences = access.audiences(cardId);
  return {
    kind: "site",
    cardId,
    config,
    paused: active.paused,
    everyoneUses: active.everyoneLevel !== null && atLeast(active.everyoneLevel, "use"),
    everyoneLevel: readClosed ? null : active.everyoneLevel,
    logins: { plain: audiences.some((each) => !each.passkey), passkey: false },
    caller,
  };
}

/** The kernel calls that a machine site has none of: its config holds no hook, op button, inbound or notify. */
const EDGE_ONLY =
  "This runs on place-edge only; a site on a machine has no hooks, op buttons, inbound or notify.";

/** What the routes need on a machine: the backend and its folder bucket, and no kernel. */
export function machineRuntime(backend: MachineSiteBackend): SiteRuntime {
  return {
    login: null,
    backend: () => backend,
    resolveHook: async () => ({
      ok: false,
      status: 404,
      code: "not-found",
      message: EDGE_ONLY,
      permanent: true,
    }),
    fetch,
    bucket: backend.bucket,
    runOp: async () => ({ status: "error", httpStatus: 404, code: "not-found", message: EDGE_ONLY }),
    askState: async () => null,
    inboundSecretMatches: async () => false,
    notify: async () => 0,
    // Known limit: kitshn publishes `site.submitted`, so a site on a machine publishes none. Revisit when a machine
    // may publish a kernel event of its own cards.
    submitted: async () => {},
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
  return visible.href === url.href ? request : new Request(visible.href, request);
}

/** Answers one `/_kitshn/*` request of a machine site. */
export async function serveActive(
  request: Request,
  visit: ActiveSiteVisit,
  backend: MachineSiteBackend,
): Promise<Response> {
  return routeActiveSite(request, visit, machineRuntime(backend));
}

/** Whether `site.db` exists in the data folder of a site. */
export const hasDatabase = (dataFolder: string) => {
  try {
    return statSync(join(dataFolder, "site.db")).isFile();
  } catch {
    return false;
  }
};
