// The Cloudflare backend of an Active Site: one SQLite Durable Object per `site` card, named by the card id. The Worker
// (`site/router.ts`) and the `site` plugin reach it only after they checked access, so it trusts every call. It is
// lazy: nothing names it for a plain static site, so such a site has no object and no row.
import { DurableObject } from "cloudflare:workers";
import {
  PatchDepthError,
  encodeValue,
  meets,
  mergePatch,
  receives,
  viewOf,
  type ActiveSiteBackend,
  type Json,
  type KvEntry,
  type KvWrite,
  type KvWriteResult,
  type LiveMessage,
  type LiveViewer,
} from "../shared/active-site.ts";

/** The proven viewer of a live upgrade, as JSON. Only the router sets it: the object is not reachable from outside. */
export const VIEWER_HEADER = "x-kitshn-site-viewer";

const SCHEMA = `CREATE TABLE IF NOT EXISTS kv (
  scope      TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (scope, key)
)`;

type KvRow = { value_json: string; version: number; updated_at: number; updated_by: string | null };

/** A socket attachment stays far below the 16 KiB limit: V8 may keep a string at 2 bytes per UTF-16 unit. */
const ATTACHMENT_MAX_BYTES = 8 * 1024;
const NAME_MAX_CHARS = 80;
/** A client message is a small command; anything larger is ignored. */
const MESSAGE_MAX_CHARS = 1024;
/** Abuse caps for an Active Site DO: sockets per site, per principal/anonymous, and keys per scope. */
const MAX_SOCKETS = 200;
const MAX_SOCKETS_PER_PRINCIPAL = 10;
const MAX_ANONYMOUS_SOCKETS = 100;
const MAX_KEYS_PER_SCOPE = 500;

function boundedViewer(viewer: LiveViewer): LiveViewer {
  const bounded = { principalId: viewer.principalId, name: viewer.name?.slice(0, NAME_MAX_CHARS) ?? null };
  return JSON.stringify(bounded).length * 2 <= ATTACHMENT_MAX_BYTES
    ? bounded
    : { principalId: null, name: null };
}

function viewerOf(socket: WebSocket): LiveViewer {
  const attached = socket.deserializeAttachment() as Partial<LiveViewer> | null;
  return {
    principalId: typeof attached?.principalId === "string" ? attached.principalId : null,
    name: typeof attached?.name === "string" ? attached.name : null,
  };
}

function parseViewer(header: string | null): LiveViewer | null {
  if (header === null) return null;
  try {
    const parsed = JSON.parse(header) as Partial<LiveViewer>;
    if (parsed.principalId !== null && typeof parsed.principalId !== "string") return null;
    if (parsed.name !== null && typeof parsed.name !== "string") return null;
    return { principalId: parsed.principalId, name: parsed.name };
  } catch {
    return null;
  }
}

export class SiteDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.storage.sql.exec(SCHEMA);
    // Plain `"ping"` keepalives answer `"pong"` without waking a hibernated DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private entry(scope: string, key: string): KvEntry | null {
    const [row] = this.ctx.storage.sql
      .exec<KvRow>(
        "SELECT value_json, version, updated_at, updated_by FROM kv WHERE scope = ? AND key = ?",
        scope,
        key,
      )
      .toArray();
    if (row === undefined) return null;
    return {
      value: JSON.parse(row.value_json) as Json,
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    };
  }

  /** RPC: one key, or null. */
  async read(scope: string, key: string): Promise<KvEntry | null> {
    return this.entry(scope, key);
  }

  /** RPC: one change, read and written with no await between, so two writers never interleave. */
  async write(write: KvWrite): Promise<KvWriteResult> {
    const { scope, key, change, ifMatch, by } = write;
    const sql = this.ctx.storage.sql;
    const current = this.entry(scope, key);
    if (!meets(current, ifMatch)) return { ok: false, reason: "conflict", current: viewOf(current) };
    const now = Date.now();
    if (change.kind === "delete") {
      if (current === null) return { ok: false, reason: "missing" };
      sql.exec("DELETE FROM kv WHERE scope = ? AND key = ?", scope, key);
      this.broadcast({ type: "kv", scope, key, value: null, version: 0, updatedAt: now, updatedBy: by });
      return { ok: true, entry: null };
    }
    if (current === null) {
      const [row] = sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM kv WHERE scope = ?", scope)
        .toArray();
      if ((row?.count ?? 0) >= MAX_KEYS_PER_SCOPE)
        return {
          ok: false,
          reason: "too-large",
          message: `This scope already holds the maximum of ${MAX_KEYS_PER_SCOPE} keys.`,
        };
    }
    let value: Json;
    try {
      value = change.kind === "put" ? change.value : mergePatch(current?.value, change.patch);
    } catch (error) {
      if (error instanceof PatchDepthError) return { ok: false, reason: "invalid", message: error.message };
      throw error;
    }
    const encoded = encodeValue(value);
    if ("problem" in encoded) return { ok: false, reason: "too-large", message: encoded.problem };
    const entry: KvEntry = { value, version: (current?.version ?? 0) + 1, updatedAt: now, updatedBy: by };
    sql.exec(
      `INSERT INTO kv (scope, key, value_json, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      scope,
      key,
      encoded.json,
      entry.version,
      now,
      by,
    );
    this.broadcast({ type: "kv", scope, key, ...entry });
    return { ok: true, entry };
  }

  /** RPC: disconnect open live sockets when Lockdown or a grant change revokes access. */
  async closeSockets(onlyAnonymous = false): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    const kept: WebSocket[] = [];
    let closedAny = false;
    for (const socket of sockets) {
      const viewer = viewerOf(socket);
      if (onlyAnonymous && viewer.principalId !== null) {
        kept.push(socket);
        continue;
      }
      closedAny = true;
      try {
        socket.close(1008, "access changed");
      } catch {
        // Already closed.
      }
    }
    if (closedAny && kept.length > 0) this.sendPresence(kept);
  }

  /** The live upgrade of a viewer that the router proved. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket.", { status: 426 });
    const viewer = parseViewer(request.headers.get(VIEWER_HEADER));
    if (viewer === null) return new Response("No viewer.", { status: 400 });
    const open = this.ctx.getWebSockets();
    if (open.length >= MAX_SOCKETS)
      return new Response("Too many live connections on this site.", { status: 429 });
    const sameViewer = open.filter((socket) => viewerOf(socket).principalId === viewer.principalId).length;
    const cap = viewer.principalId === null ? MAX_ANONYMOUS_SOCKETS : MAX_SOCKETS_PER_PRINCIPAL;
    if (sameViewer >= cap)
      return new Response("Too many live connections for this visitor.", { status: 429 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(boundedViewer(viewer));
    this.sendPresence(this.ctx.getWebSockets());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** `{"type":"ping"}` answers the sender with the presence; nothing else from a client counts. */
  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string" || data.length > MESSAGE_MAX_CHARS) return;
    let type: unknown;
    try {
      type = (JSON.parse(data) as { type?: unknown }).type;
    } catch {
      return;
    }
    if (type === "ping") this.sendPresence(this.ctx.getWebSockets(), [socket]);
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    this.left(socket);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.left(socket);
  }

  private left(socket: WebSocket): void {
    this.sendPresence(this.ctx.getWebSockets().filter((each) => each !== socket));
  }

  /**
   * Presence lives in the socket attachments only, so it costs no SQLite write and survives hibernation. Each open
   * socket counts; a closing one is left out by the caller.
   */
  private presence(sockets: readonly WebSocket[]): LiveMessage {
    const members = new Map<string, { principalId: string; name: string; sockets: number }>();
    let anonymous = 0;
    for (const socket of sockets) {
      const viewer = viewerOf(socket);
      if (viewer.principalId === null) {
        anonymous++;
        continue;
      }
      const seen = members.get(viewer.principalId);
      if (seen === undefined)
        members.set(viewer.principalId, {
          principalId: viewer.principalId,
          name: viewer.name ?? viewer.principalId,
          sockets: 1,
        });
      else seen.sockets++;
    }
    const sorted = [...members.values()].sort((a, b) => (a.principalId < b.principalId ? -1 : 1));
    return { type: "presence", members: sorted, anonymous };
  }

  /** Sends the presence of `roster` to `targets`: every socket of the roster, or the one that pinged. */
  private sendPresence(roster: readonly WebSocket[], targets: readonly WebSocket[] = roster): void {
    const text = JSON.stringify(this.presence(roster));
    for (const socket of targets) send(socket, text);
  }

  /**
   * A `kv` event goes to every socket that may see its scope: all for `shared`, only the owner's for a personal one.
   * Known limit: a socket keeps its viewer until it closes, so a revoked Wire stops its events only at the next
   * connect. Revisit when grant changes reach Active Sites.
   */
  private broadcast(message: Extract<LiveMessage, { type: "kv" }>): void {
    const text = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets())
      if (receives(viewerOf(socket), message.scope)) send(socket, text);
  }
}

function send(socket: WebSocket, text: string): void {
  try {
    socket.send(text);
  } catch {
    // A socket that closed meanwhile misses the event; the client reads fresh values when it connects again.
  }
}

/** The Cloudflare `ActiveSiteBackend` of one card. Naming the object creates nothing until the first call. */
export function cloudflareSiteBackend(
  namespace: DurableObjectNamespace<SiteDO>,
  cardId: string,
): ActiveSiteBackend {
  // The RPC stub types recurse through `Json`, which TypeScript cannot follow; the methods of `SiteDO` are the contract.
  const stub = namespace.getByName(cardId) as unknown as Pick<SiteDO, "read" | "write" | "fetch">;
  return {
    read: (scope, key) => stub.read(scope, key),
    write: (write) => stub.write(write),
    live: (request, viewer) => {
      // Only the upgrade headers pass: the object trusts the viewer header, so the client's headers stay behind.
      const headers = new Headers({ [VIEWER_HEADER]: JSON.stringify(viewer) });
      for (const name of [
        "upgrade",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
      ]) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      return stub.fetch(new Request(request.url, { headers }));
    },
  };
}
