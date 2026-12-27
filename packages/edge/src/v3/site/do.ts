// The Cloudflare backend of an Active Site: one SQLite Durable Object per `site` card, named by the card id. The Worker
// (`shared/site-router.ts`) and the `site` plugin reach it only after they checked access, so it trusts every call. It is
// lazy: nothing names it for a plain static site, so such a site has no object and no row.
import { DurableObject } from "cloudflare:workers";
import {
  MAX_CRONS,
  nextCronTime,
  retryDelayMs,
  type CronFire,
  type CronSchedule,
  type DeliveryOutcome,
  type DeliveryProgress,
  type DeliveryStatus,
  type HookDelivery,
  type HookEnqueue,
  type HookResolution,
  type KvEntry,
  type KvWrite,
  type KvWriteResult,
  type LiveViewer,
  type QueryResult,
  type RowListQuery,
  type RowPage,
  type RowRule,
  type RowWrite,
  type RowWriteResult,
  type RuleCaller,
  type SiteImport,
  type RowShape,
  type ShapeChange,
  type ReceiptScope,
  type SiteReceipt,
  type SiteRow,
  type SiteSnapshot,
  type SiteUpload,
  type SiteSettings,
  type SiteRequest,
  type UploadCommit,
  type UploadStage,
  type SqlParam,
  type UploadDeleteResult,
  type HookEnvelope,
  type HookMessage,
} from "@kitshn/core/active-site";
import type { JobCause } from "../db/store.ts";
import {
  OUTBOX_SCHEMA,
  drainSubmissions,
  nextSubmission,
  recordSubmission,
  recordUploadEvent,
  type EdgeSiteBackend,
  type SiteSubmission,
  type SubmissionReply,
} from "./submissions.ts";
import type { Level } from "@kitshn/core";
import { withoutAddress } from "@kitshn/core/client";
import { DELIVERY_ID_HEADER, deliver, type Fetch } from "../shared/site-hooks.ts";
import { checkRequest, commitRequest } from "../shared/site-receipts.ts";
import { ADMISSION_MS, SITE_CLOSED, SITE_MOVES } from "../shared/site-closed.ts";
import {
  SiteData,
  snapshotDigest,
  type MovingData,
  type LiveSocket,
  type SiteVisitors,
} from "../shared/site-data.ts";
import { GoBack, cloudflareHistory, type GoBackStep, type PointInTime } from "./go-back.ts";

/** The proven viewer of a live upgrade, as JSON. Only the router sets it: the object is not reachable from outside. */
export const VIEWER_HEADER = "x-kitshn-site-viewer";

/** The crons of the site (K-1302: their next run shares the one alarm with hook retries). */
const CRON_SCHEMA = `CREATE TABLE IF NOT EXISTS cron_state (
  name        TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL,
  schedule    TEXT NOT NULL,
  last_run_at INTEGER,
  next_run_at INTEGER
)`;

type CronRow = {
  name: string;
  site_id: string;
  schedule: string;
  last_run_at: number | null;
  next_run_at: number | null;
};

type DeliveryRow = {
  id: string;
  site_id: string;
  hook: string;
  confirmed: number;
  status: DeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_retry_at: number | null;
  hop: number;
  target_card: string | null;
  target_place: string | null;
  payload_json: string;
  /** K-414: the kind of `payload_json`; null for a call queued before it was kept. */
  envelope: string | null;
  last_status: number | null;
  last_error: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

const PENDING = "status IN ('queued', 'retrying')";
/** A site holds at most this many calls that wait, and keeps this many finished ones for the log and Replay. */
export const MAX_PENDING = 200;
export const KEEP_FINISHED = 200;
/** One alarm tries at most this many calls, so one run stays inside the subrequest limit. */
const ATTEMPTS_PER_RUN = 20;
/**
 * A flush on reconnect makes the waiting calls due this long after the machine connects, so its tunnel can come up
 * first and the first try does not spend an attempt on a 502.
 */
export const FLUSH_DELAY_MS = 5_000;
/** While an attempt runs, an alarm stays planned this far ahead, so a restart in the middle of it strands no call. */
export const SAFETY_ALARM_MS = 60_000;
/** The columns of a delivery without its payload, so a listing never loads the bodies. */
const DELIVERY_COLUMNS = `confirmed, id, site_id, hook, status, attempts, max_attempts, next_retry_at, hop, target_card,
  target_place, last_status, last_error, created_by, created_at, updated_at`;
const PRUNE_FINISHED = `DELETE FROM hook_deliveries WHERE status IN ('delivered', 'failed') AND id NOT IN (
  SELECT id FROM hook_deliveries WHERE status IN ('delivered', 'failed') ORDER BY updated_at DESC LIMIT ?)`;

/**
 * How long a call waits on a problem that spends no attempt (kitshn paused, the machine offline, the card's hook
 * token not made yet), or null for any other problem.
 * Offline waits longest: the machine's reconnect flushes the call anyway.
 */
export function holdMs(code: string): number | null {
  switch (code) {
    case "paused":
      return 15 * 60_000;
    case "offline":
      return 60 * 60_000;
    case "token-pending":
    case "approvals":
      return 5 * 60_000;
    default:
      return null;
  }
}

/** K-414: the kind of a stored call. A call queued before kitshn kept it counts as `raw` (`deliver`). */
const envelopeOfRow = (stored: string | null): HookEnvelope | null =>
  stored === "kitshn" || stored === "raw" ? stored : null;

const deliveryOf = (row: Omit<DeliveryRow, "payload_json">): HookDelivery => ({
  id: row.id,
  hook: row.hook,
  status: row.status === "delivered" && row.confirmed ? "completed" : row.status,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  nextRetryAt: row.next_retry_at,
  targetCard: row.target_card,
  targetPlace: row.target_place,
  lastStatus: row.last_status,
  lastError: row.last_error,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** The kernel calls of the alarm: where a hook goes now, and what a cron sends now, read fresh from the map. */
interface HookResolver {
  siteRowShapes(id: string): Promise<{ shapes: Record<string, RowShape>; observed: number }>;
  /** Whether data that went through this change of the time is the data of now (`GoBack.mayAct`). */
  siteMayAct(siteId: string, change: number): Promise<boolean>;
  /** Who owns the data of a Site that moves. `wait`: kitshn cannot say it yet. */
  siteOwner(siteId: string): Promise<"cloudflare" | "machine" | "wait">;
  publishSiteSubmission(event: SiteSubmission): Promise<SubmissionReply>;
  resolveHook(siteId: string, hook: string, withTurnstile: boolean): Promise<HookResolution>;
  resolveCron(siteId: string, name: string, scheduledAt: number): Promise<CronFire | "paused" | null>;
  /** Tells the pages of a Site on a machine what became of a call. */
  siteHookChanged(siteId: string, message: HookMessage, principal: string | null): Promise<unknown>;
}

const MOVE_KEY = "move";
/** A Site on a machine asks this often, for a kitshn that came back from a copy of before the move. */
const OWNER_CHECK_MS = 24 * 60 * 60_000;

/** A socket attachment stays far below the 16 KiB limit: V8 may keep a string at 2 bytes per UTF-16 unit. */
const ATTACHMENT_MAX_BYTES = 8 * 1024;
const NAME_MAX_CHARS = 80;

const LEVELS: readonly unknown[] = ["view", "use", "control"] satisfies Level[];
const levelOf = (value: unknown): Level | null => (LEVELS.includes(value) ? (value as Level) : null);

function boundedViewer(viewer: LiveViewer): LiveViewer | null {
  const bounded = {
    ...viewer,
    name: viewer.name?.slice(0, NAME_MAX_CHARS) ?? null,
  };
  return JSON.stringify(bounded).length * 2 <= ATTACHMENT_MAX_BYTES ? bounded : null;
}

function viewerOf(socket: WebSocket): LiveViewer {
  const attached = socket.deserializeAttachment() as Partial<LiveViewer> | null;
  return {
    principalId: typeof attached?.principalId === "string" ? attached.principalId : null,
    // A socket from before this version can still hold an address, because it stays open through an update.
    name: typeof attached?.name === "string" ? withoutAddress(attached.name) : null,
    level: levelOf(attached?.level),
    ...(attached?.player && { player: attached.player }),
  };
}

function parseViewer(header: string | null): LiveViewer | null {
  if (header === null) return null;
  try {
    const parsed = JSON.parse(header) as Partial<LiveViewer>;
    if (parsed.principalId !== null && typeof parsed.principalId !== "string") return null;
    if (parsed.name !== null && typeof parsed.name !== "string") return null;
    if (parsed.level !== null && levelOf(parsed.level) === null) return null;
    const player = parsed.player;
    if (
      player !== undefined &&
      (!player ||
        typeof player.table !== "string" ||
        !/^[0-9a-f]{32}$/.test(player.table) ||
        typeof player.id !== "string" ||
        !Number.isInteger(player.choice) ||
        player.choice < 0 ||
        player.choice > 255 ||
        !Number.isFinite(player.windowStart) ||
        !Number.isInteger(player.changes) ||
        player.changes < 0)
    )
      return null;
    return boundedViewer({
      principalId: parsed.principalId,
      name: parsed.name,
      level: parsed.level ?? null,
      ...(parsed.player && { player: parsed.player }),
    });
  } catch {
    return null;
  }
}

export class SiteDO extends DurableObject {
  /** Queued calls with an attempt under way, so an alarm and a flush never send one twice at the same time. */
  private readonly inflight = new Set<string>();
  /** The first new-row event can be on its way to the kernel. */
  private publishing = false;
  /** The calls of schedules can be on their way. */
  private firing = false;
  /** The Site runs on a machine, so its pages are there. The last call that knew it said so. */
  private onMachine = false;
  /** The visitors blocked a moment ago, until no older answer of the kernel lets them in (`closeVisitor`). */
  private readonly shut = new Map<string, number>();
  /** The KV keys, rows, queries, uploads and live events of the site (`shared/site-data.ts`). */
  private readonly store: SiteData;
  /** The app goes back to an earlier time (`site/go-back.ts`). */
  private readonly time: GoBack;

  /** The Site moves to a machine or is there. Only kitshn opens it for changes again, and no clock does (`siteOwner`). */
  private move: { readonly siteId: string; readonly askAt: number } | null;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.move = ctx.storage.kv.get(MOVE_KEY) ?? null;
    ctx.storage.sql.exec(CRON_SCHEMA);
    ctx.storage.sql.exec(OUTBOX_SCHEMA);
    this.store = new SiteData(
      {
        all: (text, ...params) => ctx.storage.sql.exec(text, ...params).toArray() as never,
        iterate: (text, ...params) => ctx.storage.sql.exec(text, ...params),
        transaction: (body) => ctx.storage.transactionSync(body),
      },
      (table) => ctx.getWebSockets(table).map(liveSocket),
    );
    this.openDeliveries();
    this.time = new GoBack({
      storage: ctx.storage,
      data: this.store,
      history: () => this.history(),
      out: () => ({ calls: this.inflight, event: this.publishing, crons: this.firing }),
      wake: () => this.schedule(),
      bucket: (env as { BUCKET?: R2Bucket }).BUCKET ?? null,
    });
    if (this.flattens) this.store.flatten();
    if (this.flattens && !this.time.closed)
      void ctx.blockConcurrencyWhile(() =>
        // Without an alarm the next start goes on, and the Site opens now.
        this.schedule().catch((error: unknown) => console.error("v3 site: older values wait", error)),
      );
    // Plain `"ping"` keepalives answer `"pong"` without waking a hibernated DO.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** The data for a call. While the app goes back in time, no call reads or writes what is about to be replaced. */
  private get data(): SiteData {
    if (this.time.closed) throw new Error(SITE_CLOSED);
    return this.store;
  }

  /** Values from before a limit are left to change (`SiteData.flatten`). A Site that moves keeps its data as it is. */
  private get flattens(): boolean {
    return this.store.deep && this.move === null;
  }

  /** The data for a change. */
  private get open(): SiteData {
    if (this.move !== null) throw new Error(SITE_MOVES);
    return this.data;
  }

  private setMove(move: SiteDO["move"]): Promise<void> {
    if (move === null) this.ctx.storage.kv.delete(MOVE_KEY);
    else this.ctx.storage.kv.put(MOVE_KEY, move);
    this.move = move;
    return this.schedule();
  }

  /** RPC of the kernel: stops the changes until `until`, and answers the digest of what the machine must hold then. */
  async holdChanges(siteId: string, until: number): Promise<string | null> {
    const snapshot = this.data.exportMove();
    await this.setMove({ siteId, askAt: until });
    return snapshot && snapshotDigest(snapshot);
  }

  /** RPC of the kernel after a move that failed, and the alarm. Without an answer it stays closed for changes. */
  async settleMove(): Promise<void> {
    const { move } = this;
    if (move === null) return;
    const ask = async () => this.resolver().siteOwner(move.siteId);
    const owner = await ask().catch(() => "wait" as const);
    // Another move can have started meanwhile.
    if (this.move !== move) return;
    const askAt = Date.now() + (owner === "machine" ? OWNER_CHECK_MS : SAFETY_ALARM_MS);
    await this.setMove(owner === "cloudflare" ? null : { ...move, askAt });
  }

  /** RPC of the Worker, for the machine that takes the Site. */
  async exportMove(): Promise<MovingData | null> {
    return this.data.exportMove();
  }

  /** RPC of the kernel before a move: the bytes of the keys, the rows and the list of files. */
  async dataSize(): Promise<number> {
    const all = this.data.exportSite();
    return all ? new TextEncoder().encode(JSON.stringify(all)).byteLength : this.data.exportSize();
  }

  /** RPC of the kernel, 7 days after a move. The queue and the schedules stay, because they serve the machine too. */
  async dropCopy(): Promise<void> {
    this.store.importSite({ version: 1, kv: [], rows: [] });
    this.ctx.storage.sql.exec("DELETE FROM uploads");
  }

  /** The history of the database; tests replace it, because the local runtime has none. */
  protected history(): PointInTime {
    return cloudflareHistory(this.ctx);
  }

  /** RPC of the kernel: one step of going back (`kernel/site-go-back.ts`). */
  async goBack(step: GoBackStep) {
    return this.time.run(step);
  }

  async read(scope: string, key: string): Promise<KvEntry | null> {
    return this.data.read(scope, key);
  }

  async write(write: KvWrite): Promise<KvWriteResult> {
    return this.open.write(write);
  }

  async getRow(collection: string, id: string): Promise<SiteRow | null> {
    return this.data.getRow(collection, id);
  }

  async listRows(query: RowListQuery): Promise<RowPage | { readonly problem: string }> {
    return this.data.listRows(query);
  }

  async receipt(scope: ReceiptScope, id: string): Promise<SiteReceipt | null> {
    return this.data.receipt(scope, id);
  }
  async stageUpload(request: SiteRequest, upload: SiteUpload, maxBytes: number): Promise<UploadStage> {
    return this.open.stageUpload(request, upload, maxBytes);
  }
  async finishUpload(
    request: SiteRequest,
    upload: SiteUpload,
    digest: string,
    maxBytes: number,
  ): Promise<UploadCommit> {
    return this.announce(upload, (announce) =>
      this.open.finishUpload(request, upload, digest, maxBytes, announce),
    );
  }
  async retireUploads(removed: string[]): Promise<string[]> {
    return this.data.retireUploads(removed);
  }
  async abandonUpload(object: string, absent: boolean): Promise<void> {
    this.data.abandonUpload(object, absent);
  }
  async attachment(id: string): Promise<"attached" | "unattached" | "removed"> {
    return this.data.attachment(id);
  }
  async bindOp(request: SiteRequest, intent: string): Promise<boolean | "recovery-limit"> {
    return this.data.bindOp(request, intent);
  }
  async issueRequest(scope: ReceiptScope) {
    return this.data.issueRequest(scope);
  }
  async createdRow(scope: ReceiptScope, id: string, collection: string) {
    return this.data.createdRow(scope, id, collection);
  }

  // New RPC names prevent an older object from ignoring a handle or an attachment guard.
  async editWithReceipt(write: RowWrite, siteId: string, cause: JobCause | null) {
    return this.writeRow(write, siteId, cause);
  }
  async enqueueWithReceipt(call: HookEnqueue) {
    return this.enqueue(call);
  }
  async cleanupUpload(id: string, rule: RowRule, caller: RuleCaller) {
    return this.open.deleteUpload(id, rule, caller);
  }
  async writeRow(write: RowWrite, siteId: string, cause: JobCause | null): Promise<RowWriteResult> {
    if (this.data.pendingShapes) await this.resolveShapes();
    if (write.change.kind !== "create") return this.open.writeRow(write);
    const storage = this.ctx.storage;
    // SQLite-backed storage includes SQL and the alarm in the same transaction. A failed wake rolls back both rows.
    const result = await storage.transaction(async () => {
      const written = this.open.writeRow(write, (row) => recordSubmission(storage.sql, siteId, row, cause));
      if (written.ok && !written.replayId) await this.wakeQueue();
      return written;
    });
    if (result.ok && result.row !== null) this.data.rowCreated(result.row, write.guard.read);
    return result;
  }

  /** Records an upload and its event in one transaction. */
  private announce<T>(upload: SiteUpload, record: (announce: () => void) => T): Promise<T> {
    const storage = this.ctx.storage;
    return storage.transaction(async () => {
      let announced = false;
      const result = record(() => {
        recordUploadEvent(storage.sql, upload);
        announced = true;
      });
      if (announced) await this.wakeQueue();
      return result;
    });
  }

  private async wakeQueue(): Promise<void> {
    const storage = this.ctx.storage;
    const current = await storage.getAlarm();
    const due = nextSubmission(storage.sql);
    if (due === null) throw new Error("Missing site submission.");
    if (current === null || current > due) await storage.setAlarm(due);
  }

  async runQuery(
    sql: string,
    params: Readonly<Record<string, SqlParam>>,
  ): Promise<QueryResult | { readonly problem: string }> {
    return this.data.runQuery(sql, params);
  }

  async recordUpload(upload: SiteUpload, maxTotalBytes?: number, quota?: string): Promise<"ok" | "quota"> {
    return this.announce(upload, (announce) => {
      const recorded = this.open.recordUpload(upload, maxTotalBytes, quota);
      if (recorded === "ok") announce();
      return recorded;
    });
  }

  async stageFile(upload: SiteUpload, maxBytes: number) {
    return this.open.stageFile(upload, maxBytes);
  }

  async finishFile(upload: SiteUpload, maxBytes: number) {
    return this.open.finishFile(upload, maxBytes);
  }

  async getUpload(id: string): Promise<SiteUpload | null> {
    return this.data.getUpload(id);
  }

  async deleteUpload(id: string, rule: RowRule, caller: RuleCaller): Promise<UploadDeleteResult> {
    return this.open.deleteUpload(id, rule, caller);
  }

  async uploadStats(): Promise<{ readonly count: number; readonly totalBytes: number }> {
    return this.data.uploadStats();
  }

  async exportSite(): Promise<SiteSnapshot | null> {
    return this.data.exportSite();
  }

  /** The newest settings that arrived. In memory: a call that waits here ends with this object. */
  private settingsAt = 0;
  /** RPC of the kernel: the settings of the Site. Two can arrive in the wrong order. false: it did not take them. */
  async syncSettings(siteId: string, { at, indexes, crons }: SiteSettings): Promise<boolean> {
    if (at < this.settingsAt) return false;
    this.settingsAt = at;
    // Both before the first wait, so no other settings come between them.
    const indexed = indexes === null || this.data.syncIndexes(indexes);
    await this.syncCrons(siteId, crons);
    return indexed;
  }

  async checkShapes(change: ShapeChange): Promise<string | null> {
    return this.data.prepareShapes(change);
  }

  private async resolveShapes() {
    const pending = this.data.pendingShapes;
    if (!pending) return;
    const { shapes, observed } = await this.resolver().siteRowShapes(pending.siteId);
    this.data.settleShapes(pending, shapes, observed);
  }

  async importSite(snapshot: SiteImport): Promise<{ readonly problem: string } | null> {
    if (this.data.pendingShapes) await this.resolveShapes();
    return this.open.importSite(snapshot);
  }

  async signedInDayFull(max: number, person?: { readonly id: string; readonly max: number }) {
    return this.data.signedInDayFull(max, person);
  }

  async countSignedInWrite(max: number, person?: string): Promise<boolean> {
    return this.data.countSignedInWrite(max, person);
  }

  async visitors(blocked: readonly string[], limit: number): Promise<SiteVisitors> {
    return this.data.visitors(blocked, limit);
  }

  /**
   * RPC of the kernel, once it blocked this visitor or let them back in. The kernel can have allowed a connection just
   * before that arrives only now, so the object refuses new ones for as long as the Worker acts on an old answer.
   */
  async closeVisitor(principalId: string, blocked: boolean): Promise<void> {
    if (!blocked) return void this.shut.delete(principalId);
    this.shut.set(principalId, Date.now() + ADMISSION_MS);
    this.store.closeSockets((viewer) => viewer.principalId === principalId);
  }

  async rateLimit(
    buckets: readonly { readonly key: string; readonly max: number }[],
    windowSec: number,
  ): Promise<boolean> {
    return this.data.rateLimit(buckets, windowSec);
  }

  /**
   * RPC of the kernel, once the Undo window of a deleted site card ended: closes every socket and deletes all storage
   * and the alarm. The tables come back empty, so a late call still finds them.
   */
  async purgeAll(): Promise<void> {
    this.store.closeAll(1001, "site deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.inflight.clear();
    this.move = null;
    this.time.reset();
    this.store.reset();
    this.openDeliveries();
    this.ctx.storage.sql.exec(CRON_SCHEMA);
    this.ctx.storage.sql.exec(OUTBOX_SCHEMA);
  }

  // ── Hooks ──────────────────────────────────────────────────────────────────

  /** How the object reaches the kernel; tests replace it. */
  protected resolver(): HookResolver {
    const kernel = (this.env as { KITSHN?: DurableObjectNamespace }).KITSHN;
    if (kernel === undefined) throw new Error("SiteDO has no KITSHN binding.");
    return kernel.getByName("kitshn") as unknown as HookResolver;
  }

  /** The `fetch` of an attempt, looked up at each call so a test spy applies. */
  protected fetcher(): Fetch {
    return (input, init) => fetch(input, init);
  }

  private openDeliveries() {
    const sql = this.ctx.storage.sql;
    const cols = sql.exec("PRAGMA table_info(hook_deliveries)").toArray();
    // Keep delivered as the stored status so an older alarm can still prune and replay it.
    if (!cols.some((c) => c["name"] === "confirmed"))
      sql.exec("ALTER TABLE hook_deliveries ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0");
    if (!cols.some((c) => c["name"] === "request_id"))
      sql.exec("ALTER TABLE hook_deliveries ADD COLUMN request_id TEXT");
    sql.exec(`CREATE TRIGGER IF NOT EXISTS hook_requeued AFTER UPDATE OF status ON hook_deliveries
      WHEN NEW.status='queued' AND NEW.confirmed=1 BEGIN UPDATE hook_deliveries SET confirmed=0 WHERE id=NEW.id; END`);
    // Keep a bounded, redacted outcome after the operator log rotates.
    sql.exec(`CREATE TRIGGER IF NOT EXISTS hook_archived AFTER DELETE ON hook_deliveries
      WHEN OLD.request_id IS NOT NULL AND OLD.status IN ('delivered','failed') BEGIN
        UPDATE site_receipts SET result=json_set(result,'$.final',json_object('id',OLD.id,'hook',OLD.hook,
          'status',CASE WHEN OLD.confirmed=1 THEN 'completed' ELSE OLD.status END,
          'attempts',OLD.attempts,'lastStatus',OLD.last_status,'updatedAt',OLD.updated_at)) WHERE id=OLD.request_id;
      END`);
  }

  async delivery(id: string) {
    void this.data;
    const row = this.row(id);
    return row ? deliveryOf(row) : null;
  }

  private row(id: string): DeliveryRow | null {
    const [row] = this.ctx.storage.sql
      .exec<DeliveryRow>("SELECT * FROM hook_deliveries WHERE id = ?", id)
      .toArray();
    return row ?? null;
  }

  private queueFull(): boolean {
    const [pending] = this.ctx.storage.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM hook_deliveries WHERE ${PENDING}`)
      .toArray();
    return (pending?.count ?? 0) >= MAX_PENDING;
  }

  /** RPC: stores a queued call, due now, so the alarm tries it at once. Null when the queue is full. */
  async enqueue(call: HookEnqueue): Promise<DeliveryProgress | "invalid" | "recovery-limit" | null> {
    const sql = this.ctx.storage.sql;
    this.onMachine = call.onMachine ?? this.onMachine;
    const id = crypto.randomUUID();
    const row = await this.ctx.storage.transaction(async () => {
      void this.data;
      const now = Date.now();
      const request = call.request;
      if (request) {
        const proof = checkRequest(
          this.data.sql,
          request.scope,
          request.id,
          now,
          { hook: call.hook, payload: request.payload },
          request.quota,
        );
        if (proof.status === "committed" && proof.result.kind === "queued")
          return this.row(proof.result.deliveryId) ?? proof.result.final ?? ("invalid" as const);
        if (proof.status === "limit") return "recovery-limit" as const;
        if (proof.status !== "new") return "invalid" as const;
        if (this.queueFull()) return null;
        commitRequest(this.data.sql, request.id, proof, { kind: "queued", hook: call.hook, deliveryId: id });
      } else if (this.queueFull()) return null;
      sql.exec(
        `INSERT INTO hook_deliveries (id, site_id, hook, status, attempts, max_attempts, next_retry_at, hop, target_card,
         target_place, payload_json, envelope, created_by, created_at, updated_at, request_id)
       VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        call.siteId,
        call.hook,
        call.maxAttempts,
        now,
        call.hop,
        call.targetCard,
        call.targetPlace,
        call.body,
        // An older router names no kind during a rollout: store NULL, which goes out as raw.
        call.envelope ?? null,
        call.createdBy,
        now,
        now,
        request?.id ?? null,
      );
      sql.exec(PRUNE_FINISHED, KEEP_FINISHED);
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > now) await this.ctx.storage.setAlarm(now);
      return this.row(id);
    });
    if (!row || typeof row === "string" || !("site_id" in row)) return row;
    if (row.id === id) this.broadcastHook(row);
    return deliveryOf(row);
  }

  /**
   * RPC: the newest calls first. `rowid` grows with each call, also within one millisecond, and it comes back with the
   * data of an earlier time. A replay keeps the place of its call.
   */
  async deliveries(filter: {
    readonly hook?: string;
    readonly status?: DeliveryStatus;
    readonly limit: number;
  }): Promise<readonly HookDelivery[]> {
    void this.data;
    const where: string[] = [];
    const bindings: (string | number)[] = [];
    if (filter.hook !== undefined) {
      where.push("hook = ?");
      bindings.push(filter.hook);
    }
    if (filter.status !== undefined) {
      where.push("(CASE WHEN confirmed=1 AND status='delivered' THEN 'completed' ELSE status END) = ?");
      bindings.push(filter.status);
    }
    const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
    return this.ctx.storage.sql
      .exec<Omit<DeliveryRow, "payload_json">>(
        `SELECT ${DELIVERY_COLUMNS} FROM hook_deliveries ${clause} ORDER BY rowid DESC LIMIT ?`,
        ...bindings,
        filter.limit,
      )
      .toArray()
      .map(deliveryOf);
  }

  /** RPC: a delivered, completed or failed call goes back in the queue with fresh attempts, due now; null when it cannot. */
  async replay(id: string, onMachine = this.onMachine): Promise<HookDelivery | null | "full"> {
    void this.data;
    this.onMachine = onMachine;
    const row = this.row(id);
    if (row === null || this.inflight.has(id) || (row.status !== "delivered" && row.status !== "failed"))
      return null;
    if (this.queueFull()) return "full";
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE hook_deliveries SET status = 'queued', attempts = 0, next_retry_at = ?, last_status = NULL,
         last_error = NULL, updated_at = ? WHERE id = ?`,
      now,
      now,
      id,
    );
    const queued = this.row(id) as DeliveryRow;
    this.broadcastHook(queued);
    await this.schedule();
    return deliveryOf(queued);
  }

  /**
   * RPC of the kernel: the machine of `placeId` connected again, so every waiting call to one of its cards comes due
   * in `FLUSH_DELAY_MS` instead of at its next retry. Returns how many calls it moved. A closed app takes it too: the
   * call goes out once the app is open again.
   */
  async flushTargetPlace(placeId: string): Promise<number> {
    const due = Date.now() + FLUSH_DELAY_MS;
    const moved = this.ctx.storage.sql.exec(
      `UPDATE hook_deliveries SET next_retry_at = ? WHERE ${PENDING} AND target_place = ? AND next_retry_at > ?`,
      due,
      placeId,
      due,
    ).rowsWritten;
    if (moved > 0) await this.schedule();
    return moved;
  }

  /**
   * The crons of the site. A new or changed schedule counts from now; a cron that the config no longer holds goes. An app
   * that is closed while it goes back takes no settings (`data` throws). It gets those of now when it opens again.
   */
  async syncCrons(siteId: string, crons: readonly CronSchedule[]): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const names = new Set(crons.slice(0, MAX_CRONS).map((cron) => cron.name));
    for (const { name } of sql.exec<{ name: string }>("SELECT name FROM cron_state").toArray())
      if (!names.has(name)) sql.exec("DELETE FROM cron_state WHERE name = ?", name);
    for (const cron of crons.slice(0, MAX_CRONS)) {
      const [current] = sql.exec<CronRow>("SELECT * FROM cron_state WHERE name = ?", cron.name).toArray();
      if (current?.schedule === cron.schedule && current.site_id === siteId) continue;
      sql.exec(
        `INSERT INTO cron_state (name, site_id, schedule, last_run_at, next_run_at) VALUES (?, ?, ?, NULL, ?)
         ON CONFLICT (name) DO UPDATE SET site_id = excluded.site_id, schedule = excluded.schedule,
           next_run_at = excluded.next_run_at`,
        cron.name,
        siteId,
        cron.schedule,
        nextCronTime(cron.schedule, now),
      );
    }
    await this.schedule();
  }

  /** RPC (tests and diagnostics): the crons and their next runs. */
  async crons(): Promise<
    readonly { name: string; schedule: string; lastRunAt: number | null; nextRunAt: number | null }[]
  > {
    return this.ctx.storage.sql
      .exec<CronRow>("SELECT * FROM cron_state ORDER BY name")
      .toArray()
      .map((row) => ({
        name: row.name,
        schedule: row.schedule,
        lastRunAt: row.last_run_at,
        nextRunAt: row.next_run_at,
      }));
  }

  /**
   * Runs every due cron once. Each one moves to its next run from now before it fires, so a crash or a failed run
   * never fires the same run twice, and a Pause or a long sleep skips the missed runs instead of sending a backlog.
   */
  private async runCrons(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due = sql
      .exec<CronRow>(
        "SELECT * FROM cron_state WHERE next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?",
        now,
        MAX_CRONS,
      )
      .toArray();
    for (const row of due)
      sql.exec(
        "UPDATE cron_state SET next_run_at = ?, last_run_at = ? WHERE name = ?",
        nextCronTime(row.schedule, now),
        now,
        row.name,
      );
    await Promise.all(
      due.map((row) =>
        this.fireCron(row, now).catch((error: unknown) => {
          console.error(`v3 site cron ${row.name} failed`, error);
        }),
      ),
    );
  }

  /**
   * One cron run: the kernel resolves what it sends; a `queue` hook queues it, a `sync` hook sends it once now. An app
   * that closes meanwhile skips the run, as a Pause does.
   */
  private async fireCron(row: CronRow, now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const fire = await this.resolver().resolveCron(row.site_id, row.name, row.next_run_at ?? now);
    if (this.time.closed) return;
    if (fire === null) {
      sql.exec("DELETE FROM cron_state WHERE name = ?", row.name);
      return;
    }
    if (fire === "paused") return;
    if (fire.schedule !== row.schedule)
      sql.exec(
        "UPDATE cron_state SET schedule = ?, next_run_at = ? WHERE name = ?",
        fire.schedule,
        nextCronTime(fire.schedule, now),
        row.name,
      );
    if (fire.delivery === "queue") {
      const queued = await this.enqueue({
        siteId: row.site_id,
        hook: fire.hook,
        body: fire.body,
        envelope: fire.envelope,
        hop: 0,
        maxAttempts: fire.maxAttempts,
        targetCard: null,
        targetPlace: null,
        createdBy: null,
      });
      if (queued === null) console.warn(`v3 site cron ${row.name} dropped: the hook queue is full`);
      return;
    }
    const resolution = await this.resolver().resolveHook(row.site_id, fire.hook, false);
    if (this.time.closed) return;
    if (!resolution.ok) {
      console.warn(`v3 site cron ${row.name} not sent: ${resolution.code}`);
      return;
    }
    const outcome = await deliver(resolution.dispatch, fire.body, 0, this.fetcher(), fire.envelope);
    if (!outcome.ok) console.warn(`v3 site cron ${row.name} got ${outcome.status ?? outcome.error}`);
  }

  /** The Site of the first work that is due, or null. The object does not know its own Card. */
  private dueSite(now: number): string | null {
    const [due] = this.ctx.storage.sql
      .exec<{ site_id: string }>(
        `SELECT site_id FROM hook_deliveries WHERE ${PENDING} AND next_retry_at <= ?1
         UNION ALL SELECT site_id FROM cron_state WHERE next_run_at <= ?1
         UNION ALL SELECT json_extract(event, '$.siteId') FROM
           (SELECT event, due FROM site_outbox ORDER BY position LIMIT 1) WHERE due <= ?1
         LIMIT 1`,
        now,
      )
      .toArray();
    return due?.site_id ?? null;
  }

  private async mayAct(siteId: string): Promise<boolean> {
    try {
      return await this.time.mayAct((change) => this.resolver().siteMayAct(siteId, change));
    } catch (error) {
      console.error(`v3 site ${siteId} did not hear whether its work may start; it asks again`, error);
      return false;
    }
  }

  /** Share one alarm between bounded batches of hook calls and submissions, and all due crons. */
  override async alarm(): Promise<void> {
    // A step of going back plans the next alarm when the app opens again.
    if (this.time.closed) return;
    if (this.flattens) {
      this.store.flatten();
      return this.schedule();
    }
    if (this.move !== null && this.move.askAt <= Date.now()) await this.settleMove();
    const siteId = this.dueSite(Date.now());
    if (siteId === null) return this.schedule();
    if (!(await this.mayAct(siteId))) {
      // Nothing is written: this can be old data, and what it has due can have gone out long ago.
      if ((await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(Date.now() + SAFETY_ALARM_MS);
      return;
    }
    // Read only now: the data can have settled while the question was under way.
    const now = Date.now();
    const due = this.ctx.storage.sql
      .exec<DeliveryRow>(
        `SELECT * FROM hook_deliveries WHERE ${PENDING} AND next_retry_at <= ? ORDER BY next_retry_at LIMIT ?`,
        now,
        ATTEMPTS_PER_RUN + this.inflight.size,
      )
      .toArray()
      .filter((row) => !this.inflight.has(row.id))
      .slice(0, ATTEMPTS_PER_RUN);
    const sql = this.ctx.storage.sql;
    const pending = nextSubmission(sql);
    const safety = pending !== null && pending <= now ? now + SAFETY_ALARM_MS : null;
    if (safety !== null) await this.ctx.storage.setAlarm(safety);
    this.publishing = this.firing = true;
    try {
      await Promise.all([
        ...due.map((row) => this.attempt(row)),
        this.runCrons(now).finally(() => (this.firing = false)),
        drainSubmissions(
          sql,
          (event) => this.resolver().publishSiteSubmission(event),
          ATTEMPTS_PER_RUN,
          () => this.time.closed,
        ).finally(() => (this.publishing = false)),
      ]);
    } finally {
      await this.schedule(safety);
    }
  }

  /**
   * K-1302: one alarm for the next due hook, submission or cron, and for values that are left to change. A call
   * under way keeps its due time, so a restart in the middle of an attempt tries it again (at least once, never lost);
   * while one runs, a safety alarm stays.
   */
  private async schedule(replaceSafety: number | null = null): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    const waiting = this.ctx.storage.sql
      .exec<{ id: string; next_retry_at: number | null }>(
        `SELECT id, next_retry_at FROM hook_deliveries WHERE ${PENDING}`,
      )
      .toArray()
      .filter((row) => !this.inflight.has(row.id) && row.next_retry_at !== null)
      .reduce<number | null>(
        (min, row) => (min === null || row.next_retry_at! < min ? row.next_retry_at : min),
        null,
      );
    const safety = this.inflight.size > 0 ? Date.now() + SAFETY_ALARM_MS : null;
    const [cron] = this.ctx.storage.sql
      .exec<{ next: number | null }>("SELECT MIN(next_run_at) AS next FROM cron_state")
      .toArray();
    const submission = nextSubmission(this.ctx.storage.sql);
    const times = [
      waiting,
      safety,
      cron?.next ?? null,
      submission,
      this.move?.askAt ?? null,
      this.flattens ? Date.now() : null,
    ].filter((time): time is number => time !== null);
    const next = times.length === 0 ? null : Math.min(...times);
    if (next === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    if (current === null || next < current || current === replaceSafety)
      await this.ctx.storage.setAlarm(next);
  }

  /**
   * One attempt of a waiting call: resolve where it goes now, send it, and write the result. A held problem (Pause, an
   * offline machine, a token not made yet) waits without spending an attempt. Never throws.
   */
  private async attempt(row: DeliveryRow): Promise<void> {
    this.inflight.add(row.id);
    let outcome: Pick<DeliveryOutcome, "ok" | "retryable" | "status" | "error" | "completed">;
    let target = { card: row.target_card, place: row.target_place };
    let hold: number | null = null;
    try {
      const resolution = await this.resolver().resolveHook(row.site_id, row.hook, false);
      this.onMachine = resolution.onMachine === true;
      if (this.time.closed) {
        // The app closed meanwhile. The call did not go out, so it counts as waiting.
        this.inflight.delete(row.id);
        return;
      }
      // `replay` counts as a new call, because a person sends it.
      if (row.updated_at < (resolution.since ?? 0))
        outcome = {
          ok: false,
          retryable: false,
          status: null,
          error: "This call waited since before the hook began to work as it does now, so it is not sent.",
        };
      else if (resolution.ok) {
        target = { card: resolution.targetCard, place: resolution.targetPlace };
        const dispatch = {
          ...resolution.dispatch,
          // Each attempt names its call, so a target can drop a second copy (delivery is at least once).
          headers: { ...resolution.dispatch.headers, [DELIVERY_ID_HEADER]: row.id },
        };
        outcome = await deliver(
          dispatch,
          row.payload_json,
          row.hop,
          this.fetcher(),
          envelopeOfRow(row.envelope),
        );
      } else {
        hold = holdMs(resolution.code);
        if (resolution.held !== undefined)
          target = { card: resolution.held.targetCard, place: resolution.held.targetPlace };
        outcome = { ok: false, retryable: !resolution.permanent, status: null, error: resolution.message };
      }
    } catch (error) {
      console.error(`v3 site hook ${row.hook} attempt failed`, error);
      outcome = { ok: false, retryable: true, status: null, error: "kitshn could not resolve the hook." };
    }
    try {
      // The row may have gone (pruned) or changed while the attempt ran.
      const current = this.row(row.id);
      if (current === null || current.attempts !== row.attempts || current.updated_at !== row.updated_at)
        return;
      const now = Date.now();
      // Held calls (paused / offline / token-pending) do not spend retry attempts, but expire after 7 days so a
      // permanently offline target cannot fill the site's pending queue forever.
      const MAX_HOLD_AGE_MS = 7 * 24 * 60 * 60 * 1000;
      if (hold !== null && now - row.created_at < MAX_HOLD_AGE_MS) {
        // The status and attempts stay; update target_card/target_place so a moved card still flushes on reconnect.
        this.ctx.storage.sql.exec(
          `UPDATE hook_deliveries SET next_retry_at = ?, last_error = ?, target_card = ?, target_place = ?,
             updated_at = ? WHERE id = ?`,
          now + hold,
          outcome.error,
          target.card,
          target.place,
          now,
          row.id,
        );
        return;
      }
      if (hold !== null) {
        this.ctx.storage.sql.exec(
          `UPDATE hook_deliveries SET status = 'failed', next_retry_at = NULL, last_error = ?,
             target_card = ?, target_place = ?, updated_at = ? WHERE id = ?`,
          "Held delivery expired.",
          target.card,
          target.place,
          now,
          row.id,
        );
        this.ctx.storage.sql.exec(PRUNE_FINISHED, KEEP_FINISHED);
        const expired = this.row(row.id);
        if (expired !== null) this.broadcastHook(expired);
        return;
      }
      const attempts = row.attempts + 1;
      const status: DeliveryStatus = outcome.ok
        ? "delivered"
        : !outcome.retryable || attempts >= row.max_attempts
          ? "failed"
          : "retrying";
      this.ctx.storage.sql.exec(
        `UPDATE hook_deliveries SET status = ?, attempts = ?, next_retry_at = ?, last_status = ?, last_error = ?,
           target_card = ?, target_place = ?, updated_at = ?, confirmed=? WHERE id = ?`,
        status,
        attempts,
        status === "retrying" ? now + retryDelayMs(attempts) : null,
        outcome.status,
        outcome.error,
        target.card,
        target.place,
        now,
        outcome.completed ? 1 : 0,
        row.id,
      );
      if (status !== "retrying") this.ctx.storage.sql.exec(PRUNE_FINISHED, KEEP_FINISHED);
      const written = this.row(row.id);
      if (written !== null) this.broadcastHook(written);
    } finally {
      this.inflight.delete(row.id);
    }
  }

  /** A caller can follow its own deliveries without learning another visitor's activity. */
  private broadcastHook(row: Omit<DeliveryRow, "payload_json">): void {
    const { id, hook, attempts, last_status: lastStatus, updated_at: updatedAt } = row;
    const { status } = deliveryOf(row);
    const message: HookMessage = {
      type: "hook",
      delivery: { id, hook, status, attempts, lastStatus, updatedAt },
    };
    if (!this.onMachine) return this.store.broadcastHook(message, row.created_by);
    // A page that hears nothing still reads the status itself.
    this.ctx.waitUntil(
      this.resolver()
        .siteHookChanged(row.site_id, message, row.created_by)
        .catch((error: unknown) => console.error(`v3 site hook ${hook} not told to its machine`, error)),
    );
  }

  /** RPC: disconnect open live sockets when Lockdown or a grant change revokes access. */
  async closeSockets(onlyAnonymous = false): Promise<void> {
    this.store.closeSockets((viewer) => !onlyAnonymous || viewer.principalId === null);
  }

  /** The live upgrade of a viewer that the router proved. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket.", { status: 426 });
    if (this.time.closed) return new Response(SITE_CLOSED, { status: 503, headers: { "retry-after": "5" } });
    const viewer = parseViewer(request.headers.get(VIEWER_HEADER));
    if (viewer === null) return new Response("No viewer.", { status: 400 });
    for (const [id, until] of this.shut) if (until <= Date.now()) this.shut.delete(id);
    if (viewer.principalId !== null && this.shut.has(viewer.principalId))
      return new Response("This needs view on the site.", { status: 403 });
    const refused = this.data.admitProblem(viewer);
    if (refused !== null) return new Response(refused, { status: 429 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, viewer.player ? [viewer.player.table] : []);
    server.serializeAttachment(viewer);
    this.data.rosterChanged(viewer);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    this.store.message(liveSocket(socket), data);
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    this.left(socket);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.left(socket);
  }

  /** Presence lives in the socket attachments only, so it costs no SQLite write and survives hibernation. */
  private left(socket: WebSocket): void {
    this.store.rosterChanged(
      viewerOf(socket),
      this.ctx
        .getWebSockets()
        .filter((each) => each !== socket)
        .map(liveSocket),
    );
  }
}

/** A hibernating socket as the live socket of `SiteData`: its viewer is its attachment. */
const liveSocket = (socket: WebSocket): LiveSocket => ({
  viewer: viewerOf(socket),
  saveViewer: (viewer) => socket.serializeAttachment(viewer),
  send: (text) => socket.send(text),
  close: (code, reason) => {
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  },
});

/** The Cloudflare `ActiveSiteBackend` of one card. Naming the object creates nothing until the first call. */
export function cloudflareSiteBackend(
  namespace: DurableObjectNamespace<SiteDO>,
  cardId: string,
): EdgeSiteBackend {
  // The RPC stub types recurse through `Json`, which TypeScript cannot follow; the methods of `SiteDO` are the contract.
  const stub = namespace.getByName(cardId) as unknown as Pick<
    SiteDO,
    | "read"
    | "write"
    | "fetch"
    | "rateLimit"
    | "delivery"
    | "enqueueWithReceipt"
    | "editWithReceipt"
    | "enqueue"
    | "deliveries"
    | "replay"
    | "getRow"
    | "listRows"
    | "writeRow"
    | "receipt"
    | "stageUpload"
    | "finishUpload"
    | "retireUploads"
    | "abandonUpload"
    | "attachment"
    | "bindOp"
    | "countSignedInWrite"
    | "visitors"
    | "signedInDayFull"
    | "issueRequest"
    | "createdRow"
    | "runQuery"
    | "recordUpload"
    | "stageFile"
    | "finishFile"
    | "getUpload"
    | "cleanupUpload"
    | "uploadStats"
    | "exportSite"
    | "exportMove"
    | "importSite"
  >;
  return {
    read: (scope, key) => stub.read(scope, key),
    write: (write) => stub.write(write),
    signedInDayFull: (max, person) => stub.signedInDayFull(max, person),
    countSignedInWrite: (max, person) => stub.countSignedInWrite(max, person),
    visitors: (blocked, limit) => stub.visitors(blocked, limit),
    rateLimit: (buckets, windowSec) => stub.rateLimit(buckets, windowSec),
    delivery: (id) => stub.delivery(id),
    enqueue: (call) => (call.request ? stub.enqueueWithReceipt(call) : stub.enqueue(call)),
    deliveries: (filter) => stub.deliveries(filter),
    replay: (id, onMachine) => stub.replay(id, onMachine),
    getRow: (collection, id) => stub.getRow(collection, id),
    listRows: (query) => stub.listRows(query),
    writeRow: (write, cause = null) =>
      write.request && write.change.kind !== "create"
        ? stub.editWithReceipt(write, cardId, cause)
        : stub.writeRow(write, cardId, cause),
    receipt: (scope, id) => stub.receipt(scope, id),
    stageUpload: (request, upload, maxBytes) => stub.stageUpload(request, upload, maxBytes),
    finishUpload: (request, upload, digest, maxBytes) => stub.finishUpload(request, upload, digest, maxBytes),
    retireUploads: (removed) => stub.retireUploads(removed),
    abandonUpload: (object, absent) => stub.abandonUpload(object, absent),
    attachment: (id) => stub.attachment(id),
    bindOp: (request, intent) => stub.bindOp(request, intent),
    issueRequest: (scope) => stub.issueRequest(scope),
    createdRow: (scope, id, collection) => stub.createdRow(scope, id, collection),
    runQuery: (sql, params) => stub.runQuery(sql, params),
    recordUpload: (upload, maxTotalBytes, quota) => stub.recordUpload(upload, maxTotalBytes, quota),
    stageFile: (upload, maxBytes) => stub.stageFile(upload, maxBytes),
    finishFile: (upload, maxBytes) => stub.finishFile(upload, maxBytes),
    getUpload: (id) => stub.getUpload(id),
    deleteUpload: (id, rule, caller) => stub.cleanupUpload(id, rule, caller),
    uploadStats: () => stub.uploadStats(),
    exportSite: () => stub.exportSite(),
    exportMove: () => stub.exportMove(),
    importSite: (snapshot) => stub.importSite(snapshot),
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
