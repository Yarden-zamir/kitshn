// The operational read and action routes of the v3 map (WP4.5A): History, Jobs, notifications, Web Push devices,
// "Sign out everywhere" (K-110), machines and the Library. Reads never write SQLite. Only the machine join changes the
// graph: a machine is no Member before it joins, so it cannot call `/op`, and the join records its own change.
import {
  PLACE_KIND,
  PRIVATE_ROOM_ID,
  type CardId,
  type ChangeId,
  type Graph,
  type MemberId,
} from "@kitshn/core";
import { Option, Schema } from "effect";
import { fingerprintOf, parsePublicKey } from "../../core/machine.ts";
import * as store from "../db/store.ts";
import { FILE_KIND, SITE_KIND } from "../plugins/files.ts";
import { CALLS_PER_RUN, type CfApiClient } from "../reconcile/engine.ts";
import { answerableAsks } from "./asks.ts";
import { SIGNED_OUT_KEY } from "./content.ts";
import { Writer } from "./changes.ts";
import { cardTitle, nameOf } from "./graph.ts";
import { placeOfClient } from "./connect.ts";
import { commit, pauseModeOf } from "./op.ts";
import { error } from "./router.ts";
import { isAdmin, visibleGraph } from "./state.ts";

/** Whether a daemon of a place is connected now, and the version that it reported. */
export interface MachineStatus {
  readonly online: boolean;
  readonly version: string | null;
}

export interface ParityContext {
  readonly sql: SqlStorage;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly machineStatus: (placeId: CardId) => MachineStatus;
  /** The Cloudflare client of the reconciler; null when the reconciler is off. */
  readonly cloudflare: CfApiClient | null;
}

/** Reads answer bare JSON, like `/api/state`; actions answer `{ ok, data }`, like `PUT /api/layout`. */
const ok = (data: unknown, status = 200) => Response.json({ ok: true, data }, { status });

async function readBody<S extends Schema.Decoder<unknown>>(request: Request, schema: S) {
  try {
    return Schema.decodeUnknownOption(schema)(await request.json());
  } catch {
    return Option.none();
  }
}

const DAY = 24 * 60 * 60 * 1000;

/** A positive integer query value, at most `max`; the fallback when it is missing; null when it is not one. */
function intParam(url: URL, name: string, fallback: number | null, max: number): number | null | "bad" {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value <= max ? value : "bad";
}

const PAGE_MAX = 200;
const PAGE_DEFAULT = 50;

/** The cards that a viewer reaches: every card for an admin, else the ones that `effectiveAudience` gives them. */
const reachableCards = (context: ParityContext) =>
  isAdmin(context.graph, context.viewer, context.now)
    ? [...context.graph.cards.values()]
    : visibleGraph(context.graph, context.viewer, context.now).cards;

/** Routes one parity request, or answers 404 for a path under a parity root that has no route. */
export async function parityRoute(request: Request, path: string, context: ParityContext): Promise<Response> {
  const method = request.method;
  const admin = () => isAdmin(context.graph, context.viewer, context.now);
  const adminOnly = (run: () => Response | Promise<Response>) =>
    admin() ? run() : error(403, "refused", "Only an owner of admin reads or does this.");

  if (path === "/api/changes" && method === "GET") return adminOnly(() => changes(request, context));
  if (path === "/api/jobs" && method === "GET") return jobs(request, context);
  if (path === "/api/notifications" && method === "GET") return notifications(context);
  if (path === "/api/notifications/mute" && method === "POST") return mute(request, context);
  if (path === "/api/push" && method === "GET") return pushDevices(context);
  if (path === "/api/push/subscribe" && method === "POST") return subscribe(request, context);
  if (path.startsWith(PUSH_DELETE_PREFIX) && method === "DELETE")
    return unsubscribe(decodeURIComponent(path.slice(PUSH_DELETE_PREFIX.length)), context);
  if (path === "/api/sessions/sign-out-all" && method === "POST") return adminOnly(() => signOutAll(context));
  if (path === "/api/machines" && method === "GET") return adminOnly(() => machines(context));
  if (path === "/api/machines/join-token" && method === "POST")
    return adminOnly(() => joinToken(request, context));
  if (path === "/api/library" && method === "GET") return library(context);
  return error(404, "not-found", `No route ${method} ${path}.`);
}

// ── History ─────────────────────────────────────────────────────────────────

/**
 * The newest changes first, before the change id `before`, touching the card `cardId`. Known limit: a Wire that a later
 * change deleted no longer tells its target, so the card filter misses the change that created it. Revisit when a
 * patch entry records the target of a created Wire.
 */
function changes(request: Request, context: ParityContext): Response {
  const url = new URL(request.url);
  const limit = intParam(url, "limit", PAGE_DEFAULT, PAGE_MAX);
  const before = intParam(url, "before", null, Number.MAX_SAFE_INTEGER);
  if (limit === "bad" || limit === null || before === "bad")
    return error(400, "invalid", `limit is 1 to ${PAGE_MAX}; before is a change id.`);
  const cardId = url.searchParams.get("cardId");
  const rows = context.sql
    .exec<{
      id: number;
      at: number;
      member: string;
      summary: string;
      undoes: number | null;
      undone_by: number | null;
    }>(
      `SELECT c.id, c.at, c.member, c.summary, c.undoes,
         (SELECT u.id FROM changes u WHERE u.undoes = c.id ORDER BY u.id LIMIT 1) AS undone_by
       FROM changes c
       WHERE (? IS NULL OR c.id < ?)
         AND (? IS NULL OR EXISTS (
           SELECT 1 FROM json_each(c.patch) e
           WHERE (json_extract(e.value, '$.table') = 'cards' AND json_extract(e.value, '$.id') = ?)
              OR (json_extract(e.value, '$.table') = 'wires'
                  AND (json_extract(e.value, '$.before.targetId') = ?
                       OR EXISTS (SELECT 1 FROM wires w WHERE w.id = json_extract(e.value, '$.id') AND w.target_id = ?)))))
       ORDER BY c.id DESC LIMIT ?`,
      before,
      before,
      cardId,
      cardId,
      cardId,
      cardId,
      limit,
    )
    .toArray();
  const last = rows.at(-1);
  return Response.json({
    changes: rows.map((row) => ({
      id: String(row.id),
      at: row.at,
      member: row.member,
      memberName: nameOf(context.graph, row.member),
      summary: row.summary,
      undoes: row.undoes === null ? null : String(row.undoes),
      undoneBy: row.undone_by === null ? null : String(row.undone_by),
    })),
    next: rows.length === limit && last !== undefined ? String(last.id) : null,
  });
}

// ── Jobs ────────────────────────────────────────────────────────────────────

/** The newest jobs on cards and places that the viewer reaches, and the viewer's own jobs. */
function jobs(request: Request, context: ParityContext): Response {
  const url = new URL(request.url);
  const limit = intParam(url, "limit", PAGE_DEFAULT, PAGE_MAX);
  if (limit === "bad" || limit === null) return error(400, "invalid", `limit is 1 to ${PAGE_MAX}.`);
  const cardId = url.searchParams.get("cardId");
  const reach = JSON.stringify(reachableCards(context).map((card) => card.id));
  const ids = context.sql
    .exec<{ id: string }>(
      `SELECT id FROM jobs
       WHERE (card_id IN (SELECT value FROM json_each(?)) OR place_id IN (SELECT value FROM json_each(?))
              OR caller = ?)
         AND (? IS NULL OR card_id = ?)
       ORDER BY created_at DESC, id LIMIT ?`,
      reach,
      reach,
      context.viewer,
      cardId,
      cardId,
      limit,
    )
    .toArray();
  return Response.json({
    jobs: ids.flatMap(({ id }) => {
      const job = store.getJob(context.sql, id);
      return job === null ? [] : [{ ...job, callerName: nameOf(context.graph, job.caller) }];
    }),
  });
}

// ── Notifications ───────────────────────────────────────────────────────────

const NOTIFICATION_KINDS = ["ask", "job", "machine"] as const;
type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
/** Epoch ms of the end of a snooze, or `forever` for a mute. */
const MuteUntil = Schema.Union([Schema.Int, Schema.Literal("forever")]);
const Mutes = Schema.Struct({
  ask: Schema.optionalKey(MuteUntil),
  job: Schema.optionalKey(MuteUntil),
  machine: Schema.optionalKey(MuteUntil),
});
Mutes.fields satisfies Record<NotificationKind, unknown>;
type Mutes = typeof Mutes.Type;
const MuteInput = Schema.Struct({
  kind: Schema.Literals(NOTIFICATION_KINDS),
  /** null ends the mute or snooze. */
  until: Schema.NullOr(MuteUntil),
});

/** A failed job shows for this long. */
const JOB_FAILURE_SHOWN_MS = 7 * DAY;

const mutesKey = (viewer: MemberId) => `notify_mutes:${viewer}`;

/** The stored mutes of a viewer. A row that does not decode throws, so a bad row never reads as "nothing muted". */
function readMutes(sql: SqlStorage, viewer: MemberId): Mutes {
  const raw = store.getMeta(sql, mutesKey(viewer));
  return raw === null ? {} : Schema.decodeUnknownSync(Schema.fromJsonString(Mutes))(raw);
}

/** The mutes that still hold at `now`: a snooze that ended reads as no mute, without a write. */
const activeMutes = (mutes: Mutes, now: number): Mutes =>
  Object.fromEntries(Object.entries(mutes).filter(([, until]) => until === "forever" || until > now));

type NotificationEvent = {
  readonly id: string;
  /** Epoch ms of the event; null for a state that holds now, such as a machine that is offline. */
  readonly at: number | null;
  readonly title: string;
  readonly muted: boolean;
} & (
  | { readonly kind: "ask"; readonly askId: string }
  | { readonly kind: "job"; readonly jobId: string; readonly cardId: string | null }
  | { readonly kind: "machine"; readonly placeId: CardId }
);

/**
 * Computed on each read from Asks, jobs and `/connect`, so nothing is stored per event. Known limit: an offline machine
 * has no time, because the kernel keeps no last-seen time. Revisit when `/connect` records it.
 */
function notifications(context: ParityContext): Response {
  const { sql, graph, viewer, now } = context;
  const mutes = activeMutes(readMutes(sql, viewer), now);
  const muted = (kind: NotificationKind) => mutes[kind] !== undefined;
  const reach = reachableCards(context);
  const reachIds = JSON.stringify(reach.map((card) => card.id));
  const failed = sql
    .exec<{ id: string }>(
      `SELECT id FROM jobs WHERE state = 'failed' AND created_at > ?
         AND (card_id IN (SELECT value FROM json_each(?)) OR place_id IN (SELECT value FROM json_each(?)) OR caller = ?)
       ORDER BY created_at DESC LIMIT ?`,
      now - JOB_FAILURE_SHOWN_MS,
      reachIds,
      reachIds,
      viewer,
      PAGE_DEFAULT,
    )
    .toArray()
    .flatMap(({ id }) => store.getJob(sql, id) ?? []);
  const events: NotificationEvent[] = [
    ...reach
      .filter((card) => card.kind === PLACE_KIND && !context.machineStatus(card.id).online)
      .map((card): NotificationEvent => ({
        kind: "machine",
        id: `machine:${card.id}`,
        at: null,
        title: `${cardTitle(card)} is offline`,
        placeId: card.id,
        muted: muted("machine"),
      })),
    ...answerableAsks(sql, graph, viewer, now).map((ask): NotificationEvent => ({
      kind: "ask",
      id: `ask:${ask.id}`,
      at: ask.createdAt,
      title: `${nameOf(graph, ask.caller)} asks to run ${ask.shape}`,
      askId: ask.id,
      muted: muted("ask"),
    })),
    ...failed.map((job): NotificationEvent => ({
      kind: "job",
      id: `job:${job.id}`,
      at: job.createdAt,
      title: `${job.kind} failed${job.summary === null ? "" : `: ${job.summary}`}`,
      jobId: job.id,
      cardId: job.cardId,
      muted: muted("job"),
    })),
  ];
  // States that hold now first, then the newest events.
  events.sort((a, b) => (b.at ?? Number.MAX_SAFE_INTEGER) - (a.at ?? Number.MAX_SAFE_INTEGER));
  return Response.json({ events, mutes });
}

async function mute(request: Request, context: ParityContext): Promise<Response> {
  const input = await readBody(request, MuteInput);
  if (Option.isNone(input))
    return error(
      400,
      "invalid",
      'Send { kind: "ask" | "job" | "machine", until: <epoch ms> | "forever" | null }.',
    );
  const { kind, until } = input.value;
  if (typeof until === "number" && until <= context.now)
    return error(400, "invalid", "A snooze ends in the future.");
  const { [kind]: _old, ...rest } = activeMutes(readMutes(context.sql, context.viewer), context.now);
  const mutes: Mutes = until === null ? rest : { ...rest, [kind]: until };
  store.putMeta(context.sql, mutesKey(context.viewer), JSON.stringify(mutes));
  return ok({ mutes });
}

// ── Web Push devices (K-1907) ───────────────────────────────────────────────

export const PUSH_KIND = "push";
const PUSH_DELETE_PREFIX = "/api/push/";
/** The `meta` key of the VAPID private key that v2 wrote (K-1907) and the in-place import keeps. */
export const VAPID_META_KEY = "push_vapid_jwk";
/** One person rarely has more devices; the cap keeps one member from filling the row. */
export const PUSH_DEVICES_MAX = 20;

const Base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,200}$/));
export const PushDevice = Schema.Struct({
  id: Schema.String,
  endpoint: Schema.String,
  keys: Schema.Struct({ p256dh: Base64Url, auth: Base64Url }),
  label: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
});
const PushDevices = Schema.Array(PushDevice);
export type PushDevice = typeof PushDevice.Type;
const SubscribeInput = Schema.Struct({
  endpoint: Schema.String.check(
    Schema.isMaxLength(2048),
    Schema.makeFilter(
      (endpoint: string) => URL.canParse(endpoint) && new URL(endpoint).protocol === "https:",
      {
        expected: "an https URL",
      },
    ),
  ),
  keys: Schema.Struct({ p256dh: Base64Url, auth: Base64Url }),
  label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
});

const encoder = new TextEncoder();

/** The devices of a viewer, in one `plugin_kv` row per member. A row that does not decode throws. */
function readDevices(sql: SqlStorage, viewer: MemberId): readonly PushDevice[] {
  const blob = store.getPluginKv(sql, PUSH_KIND, viewer);
  if (blob === null) return [];
  return Schema.decodeUnknownSync(Schema.fromJsonString(PushDevices))(new TextDecoder().decode(blob));
}

export function writeDevices(sql: SqlStorage, viewer: string, devices: readonly PushDevice[]): void {
  if (devices.length === 0) store.deletePluginKv(sql, PUSH_KIND, viewer);
  else
    store.putPluginKv(sql, PUSH_KIND, viewer, encoder.encode(JSON.stringify(devices)).buffer as ArrayBuffer);
}

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (text: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));

const VapidJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Base64Url,
  y: Base64Url,
  d: Schema.String,
});

/**
 * The VAPID public key that browsers subscribe with: the uncompressed P-256 point (0x04, x, y) of the stored private
 * key, base64url. A stored key that is not P-256 throws, so a bad row never reads as "no key".
 */
function vapidPublicKey(jwkText: string | null): string | null {
  if (jwkText === null) return null;
  const { x, y } = Schema.decodeUnknownSync(Schema.fromJsonString(VapidJwk))(jwkText);
  const bytes = (text: string) =>
    Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  const point = new Uint8Array([4, ...bytes(x), ...bytes(y)]);
  return btoa(String.fromCharCode(...point))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

const deviceView = ({ id, endpoint, label, createdAt }: PushDevice) => ({ id, endpoint, label, createdAt });

function pushDevices(context: ParityContext): Response {
  return Response.json({
    vapidPublicKey: vapidPublicKey(store.getMeta(context.sql, VAPID_META_KEY)),
    devices: readDevices(context.sql, context.viewer).map(deviceView),
  });
}

/**
 * The id is a hash of the endpoint, so a browser that subscribes again replaces its own row. A row with the same
 * endpoint and another id (one that the v2 import carried over) goes too.
 */
async function subscribe(request: Request, context: ParityContext): Promise<Response> {
  const input = await readBody(request, SubscribeInput);
  if (Option.isNone(input))
    return error(400, "invalid", "Send { endpoint: <https URL>, keys: { p256dh, auth }, label? }.");
  const { endpoint, keys, label } = input.value;
  const id = (await sha256Hex(endpoint)).slice(0, 32);
  const others = readDevices(context.sql, context.viewer).filter(
    (device) => device.id !== id && device.endpoint !== endpoint,
  );
  if (others.length >= PUSH_DEVICES_MAX)
    return error(400, "invalid", `A member has at most ${PUSH_DEVICES_MAX} push devices. Remove one first.`);
  const device: PushDevice = { id, endpoint, keys, label: label ?? null, createdAt: context.now };
  writeDevices(context.sql, context.viewer, [...others, device]);
  return ok(deviceView(device), 201);
}

function unsubscribe(id: string, context: ParityContext): Response {
  const devices = readDevices(context.sql, context.viewer);
  const left = devices.filter((device) => device.id !== id);
  if (left.length === devices.length) return error(404, "not-found", `No push device ${id}.`);
  writeDevices(context.sql, context.viewer, left);
  return ok({ id });
}

// ── Sign out everywhere (K-110) ─────────────────────────────────────────────

const AppliedId = Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) });

/**
 * Ends every session of every Access application that kitshn made (K-408: only `cf_objects` rows, so never another
 * application), and every content login from before now (K-1004). It writes no `cf_objects` row, so it cannot race the
 * reconciler in the alarm. Known limits: no History entry and no stored retry list: the answer names the applications
 * that are left, and a second call revokes all again. Revisit when the History panel and the Access warnings need them.
 */
async function signOutAll(context: ParityContext): Promise<Response> {
  // Whole seconds, as Access writes `iat`, so a login in the same second as the sign-out stays (as in v2).
  store.putMeta(context.sql, SIGNED_OUT_KEY, String(Math.floor(context.now / 1000) * 1000));
  const client = context.cloudflare;
  if (client === null) return ok({ revoked: [], left: [] });
  const apps = store.cfObjectsOfKind(context.sql, "access_app").flatMap((row) => {
    const applied = Schema.decodeUnknownOption(AppliedId)(row.applied);
    return Option.isSome(applied) ? [{ key: row.key, id: applied.value.id }] : [];
  });
  const revoked: string[] = [];
  const left: string[] = [];
  // K-406: one request stays under the subrequest limit; the rest is left for the next call.
  for (const [index, app] of apps.entries()) {
    if (index >= CALLS_PER_RUN) {
      left.push(app.key);
      continue;
    }
    try {
      await client.revokeSessions(app.id);
      revoked.push(app.key);
    } catch (revokeError) {
      console.error(`v3 sign-out of ${app.key} failed`, revokeError);
      left.push(app.key);
    }
  }
  return ok({ revoked, left });
}

// ── Machines ────────────────────────────────────────────────────────────────

const JOIN_KIND = "join";
export const JOIN_TOKEN_TTL_MS = 60 * 60 * 1000;
const JoinRecord = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
});
const JoinInput = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
});

function machines(context: ParityContext): Response {
  const places = [...context.graph.cards.values()].filter((card) => card.kind === PLACE_KIND);
  return Response.json({
    machines: places.map((card) => ({
      id: card.id,
      name: cardTitle(card),
      roomId: card.roomId,
      ...context.machineStatus(card.id),
    })),
  });
}

/**
 * Mints a join token that shows once: only its SHA-256 hash stays, in `plugin_kv`. A pause stops it, because a new
 * machine raises access (K-1504). `POST /api/machines/join` redeems it.
 */
async function joinToken(request: Request, context: ParityContext): Promise<Response> {
  if (pauseModeOf(context.sql) !== "off")
    return error(423, "paused", "kitshn is paused, so no machine joins.");
  const input = await readBody(request, JoinInput);
  if (Option.isNone(input)) return error(400, "invalid", "Send { name? } as JSON.");
  const token = `kjt_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  const expiresAt = context.now + JOIN_TOKEN_TTL_MS;
  const record: typeof JoinRecord.Type = {
    name: input.value.name ?? null,
    createdBy: context.viewer,
    createdAt: context.now,
    expiresAt,
  };
  const hash = await sha256Hex(token);
  const sql = context.sql;
  // Tokens that ended go on each mint, so the rows stay few without a sweep.
  for (const row of sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
    "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
    JOIN_KIND,
  )) {
    const old = Schema.decodeUnknownSync(Schema.fromJsonString(JoinRecord))(
      new TextDecoder().decode(row.blob),
    );
    if (old.expiresAt <= context.now) store.deletePluginKv(sql, JOIN_KIND, row.scope_key);
  }
  store.putPluginKv(sql, JOIN_KIND, hash, encoder.encode(JSON.stringify(record)).buffer as ArrayBuffer);
  return ok({ token, expiresAt }, 201);
}

/** The machine route that a joining daemon calls with its own Access service token, before it is a Member. */
export const JOIN_PATH = "/api/machines/join";

const RedeemInput = Schema.Struct({
  token: Schema.String.check(Schema.isMaxLength(200)),
  /** K-1702: the public half of the machine key pair, base64url of 32 bytes. */
  publicKey: Schema.String,
});

/**
 * Redeems a join token once: a new place card in Private and its place leaf, with the machine key that `/connect`
 * checks (K-1704, K-1708). `clientId` is the Access service token that the Worker verified, so `/connect` later finds
 * the place by it. One transaction deletes the token and writes the place, so a replay finds no token. Known limit: the
 * place gets no `serviceTokenId`, so Access policies cannot name it yet (K-402). Revisit when the join also creates the
 * machine's service token.
 */
export async function joinMachine(
  request: Request,
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  graph: Graph,
  clientId: string,
  now: number,
): Promise<
  Response | { readonly placeId: CardId; readonly memberId: MemberId; readonly changeId: ChangeId }
> {
  const sql = storage.sql;
  if (pauseModeOf(sql) !== "off") return error(423, "paused", "kitshn is paused, so no machine joins.");
  const input = await readBody(request, RedeemInput);
  if (Option.isNone(input)) return error(400, "invalid", "Send { token, publicKey } as JSON.");
  const publicKey = parsePublicKey(input.value.publicKey);
  if (publicKey === null) return error(400, "invalid", "publicKey is not base64url of 32 bytes.");
  const hash = await sha256Hex(input.value.token);
  const fingerprint = await fingerprintOf(publicKey);
  // Everything below is synchronous, so no other request redeems the same token in between.
  const blob = store.getPluginKv(sql, JOIN_KIND, hash);
  if (blob === null) return error(403, "refused", "This join token is unknown or used.");
  const record = Schema.decodeUnknownSync(Schema.fromJsonString(JoinRecord))(new TextDecoder().decode(blob));
  if (record.expiresAt <= now) {
    store.deletePluginKv(sql, JOIN_KIND, hash);
    return error(403, "refused", "This join token expired. Mint a new one.");
  }
  if (placeOfClient(graph, clientId) !== null)
    return error(409, "invalid", "This service token already belongs to a place.");
  return storage.transactionSync(() => {
    store.deletePluginKv(sql, JOIN_KIND, hash);
    const placeId = crypto.randomUUID() as CardId;
    const memberId = crypto.randomUUID() as MemberId;
    const name = record.name ?? "machine";
    const writer = new Writer(sql);
    writer.card(placeId, {
      id: placeId,
      kind: PLACE_KIND,
      placeId: null,
      roomId: PRIVATE_ROOM_ID,
      public: false,
      body: { name, machine: { clientId, key: { kind: "public", publicKey, fingerprint, since: now } } },
    });
    writer.member(memberId, {
      member: { id: memberId, kind: "leaf", verifier: "place", externalId: placeId, body: { name } },
      memberIds: [],
    });
    const changeId = commit(
      sql,
      writer,
      record.createdBy as MemberId,
      `machine.join ${name} ${placeId}`,
      now,
      null,
    );
    return { placeId, memberId, changeId };
  });
}

// ── Library ─────────────────────────────────────────────────────────────────

const LibraryBody = Schema.Struct({
  hostname: Schema.optionalKey(Schema.NullOr(Schema.String)),
  size: Schema.optionalKey(Schema.Number),
});

/**
 * The `file` and `site` cards that the viewer reaches. Known limit: `files.publish` does not record a size yet, so
 * `size` is null unless the card body has one. Revisit when the files plugin writes the size of a publish.
 */
function library(context: ParityContext): Response {
  const items = reachableCards(context)
    .filter((card) => card.kind === FILE_KIND || card.kind === SITE_KIND)
    .map((card) => {
      const body = Option.getOrElse(Schema.decodeUnknownOption(LibraryBody)(card.body), () => ({}));
      const hostname = "hostname" in body ? (body.hostname ?? null) : null;
      return {
        id: card.id,
        kind: card.kind,
        name: cardTitle(card),
        roomId: card.roomId,
        public: card.public,
        url: hostname === null ? null : `https://${hostname}`,
        size: "size" in body ? (body.size ?? null) : null,
      };
    });
  return Response.json({ items });
}
